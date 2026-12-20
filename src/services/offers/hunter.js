// ==============================================================================
// Caçador Automático de Ofertas Shopee (Piloto Automático Configurável)
// Só utiliza filtros cujos dados a Open API oficial (productOfferV2) retorna.
// Nunca dispara automaticamente sem ativação explícita no painel.
// ==============================================================================

const crypto = require('crypto');
const logger = require('../../utils/logger');
const { formatOfferMessage, scoreOffer } = require('../shopee/formatter');
const { similarProductTitles } = require('../queue/dispatcher');
const { alternatives, relevant } = require('./search_alternatives');

const DEFAULT_HUNTER_CONFIG = {
  enabled: false,
  intervalMinutes: 60,
  minCommissionPercent: 5,
  minPrice: 0,
  maxPrice: 0,
  minSales: 0,
  maxPerRun: 3,
  sortType: 5, // 5 = maior comissão na API Shopee
  destinationJids: [],
  subId: 'cacadorauto',
  lastRunAt: null,
  lastRunSummary: null,
};

class OfferHunter {
  constructor({ repository, redis, shopeeClient, dispatcher }) {
    this.repository = repository;
    this.redis = redis;
    this.shopee = shopeeClient;
    this.dispatcher = dispatcher;
  }

  async getConfig() {
    // Cache de 60 min: o agendador confere a cada minuto, mas o banco
    // (Neon) precisa dormir entre envios. Salvar pelo painel atualiza o cache.
    const now = Date.now();
    if (this._configCache && now - this._configCacheAt < 60 * 60 * 1000) {
      return { ...this._configCache };
    }
    const saved = await this.repository.getSetting('hunter_config', null);
    const cfg = { ...DEFAULT_HUNTER_CONFIG, ...(saved || {}) };
    this._configCache = cfg;
    this._configCacheAt = now;
    return { ...cfg };
  }

  async saveConfig(patch = {}) {
    const cur = await this.getConfig();
    const next = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
      intervalMinutes: Math.max(10, Math.min(1440, Number(patch.intervalMinutes ?? cur.intervalMinutes) || 60)),
      minCommissionPercent: Math.max(0, Math.min(100, Number(patch.minCommissionPercent ?? cur.minCommissionPercent) || 0)),
      minPrice: Math.max(0, Number(patch.minPrice ?? cur.minPrice) || 0),
      maxPrice: Math.max(0, Number(patch.maxPrice ?? cur.maxPrice) || 0),
      minSales: Math.max(0, Number.parseInt(patch.minSales ?? cur.minSales, 10) || 0),
      maxPerRun: Math.max(1, Math.min(10, Number.parseInt(patch.maxPerRun ?? cur.maxPerRun, 10) || 3)),
      sortType: [1, 2, 3, 4, 5].includes(Number(patch.sortType ?? cur.sortType))
        ? Number(patch.sortType ?? cur.sortType)
        : 5,
      destinationJids: Array.isArray(patch.destinationJids) ? patch.destinationJids : cur.destinationJids,
      subId: typeof patch.subId === 'string' && patch.subId.trim() ? patch.subId.trim().slice(0, 64) : cur.subId,
      lastRunAt: cur.lastRunAt,
      lastRunSummary: cur.lastRunSummary,
    };
    await this.repository.setSetting('hunter_config', next);
    this._configCache = next;
    this._configCacheAt = Date.now();
    return next;
  }

  _matchesFilters(product, cfg, kwConfig) {
    const minCommFrac = Math.max(
      (Number(cfg.minCommissionPercent) || 0) / 100,
      Number(kwConfig.min_commission_rate) || 0
    );
    const minPrice = Math.max(Number(cfg.minPrice) || 0, Number(kwConfig.min_price) || 0);
    const maxPrice = Number(kwConfig.max_price) > 0 ? Number(kwConfig.max_price) : Number(cfg.maxPrice) || 0;
    const minSales = Math.max(Number(cfg.minSales) || 0, Number(kwConfig.min_sales) || 0);

    if (minCommFrac > 0 && (product.commissionRate === null || product.commissionRate < minCommFrac)) {
      return false;
    }
    if (minPrice > 0 && product.priceMin < minPrice) {
      return false;
    }
    if (maxPrice > 0 && product.priceMin > maxPrice) {
      return false;
    }
    if (minSales > 0 && (product.sales === null || product.sales < minSales)) {
      return false;
    }
    return true;
  }

  async runCycle({ forceManual = false } = {}) {
    const cfg = await this.getConfig();
    if (!forceManual && !cfg.enabled) {
      return { skipped: true, reason: 'hunter_disabled' };
    }

    const cycleStartedAt = new Date().toISOString();
    const lockKey = 'lock:hunter_cycle';
    const lockToken = `${process.pid}-${Date.now()}`;
    if (this.redis) {
      const ok = await this.redis.setIfAbsent(lockKey, lockToken, 120);
      if (!ok) return { skipped: true, reason: 'hunter_locked' };
    }

    try {
      const allKeywords = await this.repository.listHunterKeywords();
      const activeKeywords = allKeywords.filter((k) => k.active);
      if (activeKeywords.length === 0) {
        return { skipped: true, reason: 'no_keywords', found: 0, enqueued: 0 };
      }

      const blockedTerms = await this.repository.getSetting('blocked_product_terms', []);
      const searchPages = await this.repository.getSetting('hunter_search_pages', {});
      const candidates = [];
      const seenItems = new Set();

      let searchFailures = 0;
      let alternativeBudget = 6; // Limita chamadas adicionais por ciclo.
      // Alterna a ordem entre ciclos para que todas as palavras tenham chance de tentar variantes.
      const rotation = Math.floor(Date.parse(cycleStartedAt) / (Math.max(10, Number(cfg.intervalMinutes) || 60) * 60000)) % activeKeywords.length;
      const orderedKeywords = activeKeywords.slice(rotation).concat(activeKeywords.slice(0, rotation));
      for (const kw of orderedKeywords) {
        const page = Math.max(1, Number.parseInt(searchPages[kw.id], 10) || 1);
        let anySucceeded = false;
        let accepted = 0;
        const terms = [kw.keyword, ...alternatives(kw.keyword)];
        for (let index = 0; index < terms.length; index++) {
          if (index > 0 && (accepted > 0 || alternativeBudget <= 0)) break;
          if (index > 0) alternativeBudget--;
          let res;
          try {
            res = await this.shopee.searchProducts({
              keyword: terms[index], page: index === 0 ? page : 1,
              limit: 50, sortType: cfg.sortType, useCache: true,
            });
            anySucceeded = true;
            if (index === 0) {
              searchPages[kw.id] = res.pageInfo?.hasNextPage ? page + 1 : 1;
            }
          } catch (err) {
            if (String(err.code) !== '10000') throw err;
            logger.warn(`[CACADOR] Busca indisponível para ${terms[index]}: ${err.message}`);
            continue;
          }
          for (const p of res.offers || []) {
            if (index > 0 && !relevant(p.title, kw.keyword)) continue;
            const itemKey = `${p.shopId}:${p.itemId}`;
            if (seenItems.has(itemKey)) continue;
            if (blockedTerms.some(term => term && String(p.title || '').toLowerCase().includes(String(term).toLowerCase()))) continue;
            if (!this._matchesFilters(p, cfg, kw)) continue;
            seenItems.add(itemKey);
            accepted++;
            candidates.push({ product: p, keyword: kw.keyword, score: scoreOffer(p) });
          }
        }
        if (!anySucceeded) searchFailures++;

      }

      if (searchFailures === activeKeywords.length) {
        throw new Error('Todas as buscas falharam na Shopee.');
      }

      await this.repository.setSetting('hunter_search_pages', searchPages);
      candidates.sort((a, b) => b.score - a.score);

      const destinations =
        cfg.destinationJids && cfg.destinationJids.length > 0
          ? cfg.destinationJids
          : (await this.repository.listWhatsAppGroups()).filter((g) => g.is_destination).map((g) => g.jid);
      const previousTitles = await Promise.all(destinations.map(async jid => {
        const result = await this.repository.getOfferTitlesForDestination(null, jid, 0);
        return result.previous;
      }));

      const selected = [];
      for (const cand of candidates) {
        if (selected.length >= cfg.maxPerRun) break;
        const dedupHash = crypto
          .createHash('sha256')
          .update(`item:${cand.product.itemId}`)
          .digest('hex');

        const dup = await this.repository.hasRecentOfferByHash(dedupHash, 24);
        if (dup) continue;
        if (selected.some(item => similarProductTitles(item.product.title, cand.product.title))) continue;
        if (previousTitles.length && previousTitles.every(titles =>
          titles.some(title => similarProductTitles(title, cand.product.title)))) continue;
        selected.push({ ...cand, dedupHash });
      }

      if (cfg.enabled && destinations.length === 0 && selected.length > 0) {
        logger.warn('[CACADOR] Nenhum grupo de destino configurado; ofertas serão salvas sem envios.');
      }

      let enqueued = 0;
      const savedOffers = [];

      for (const item of selected) {
        const p = item.product;
        const linkRes = await this.shopee.generateShortLink({
          originUrl: p.productUrl,
          subIds: cfg.subId ? [cfg.subId] : [],
        });
        const shortLink = linkRes.shortLink;

        const savedProd = await this.repository.upsertProduct({
          ...p,
          affiliateUrl: shortLink,
          metadata: { score: item.score, keyword: item.keyword },
        });

        const formattedMessage = formatOfferMessage({ ...p, affiliateUrl: shortLink });
        const offer = await this.repository.createOffer({
          productId: savedProd.id,
          sourceType: 'hunter',
          sourceRef: item.keyword,
          title: p.title,
          priceText: p.priceMin > 0 ? `R$ ${p.priceMin.toFixed(2)}` : '',
          commissionRate: p.commissionRate,
          originalUrl: p.productUrl,
          affiliateUrl: shortLink,
          imageUrl: p.imageUrl || '',
          formattedMessage,
          dedupHash: item.dedupHash,
        });
        savedOffers.push(offer);

        // Só enfileira disparos automáticos se o piloto estiver ativado explicitamente
        if (cfg.enabled && destinations.length > 0 && this.dispatcher) {
          for (const destJid of destinations) {
            // Chave estável produto+destino: o mesmo produto nunca entra
            // duas vezes para o mesmo grupo, mesmo com oferta nova.
            const result = await this.dispatcher.enqueue({
              offerId: offer.id,
              destinationJid: destJid,
              text: formattedMessage,
              imageUrl: p.imageUrl || '',
              shopId: p.shopId || null,
              itemId: p.itemId || null,
              origin: 'hunter',
            });
            if (result.inserted) enqueued++;
          }
        }
      }

      const summary = {
        ranAt: new Date().toISOString(),
        keywordsChecked: activeKeywords.length,
        candidatesFound: candidates.length,
        offersSelected: selected.length,
        enqueued,
      };
      await this.repository.setSetting('hunter_config', {
        ...cfg,
        lastRunAt: cycleStartedAt,
        lastRunSummary: summary,
      });

      logger.info(`[CACADOR] Ciclo concluído: ${selected.length} oferta(s) salva(s), ${enqueued} envio(s) enfileirado(s).`);
      return { ...summary, offers: savedOffers };
    } finally {
      if (this.redis) {
        await this.redis.deleteIfEquals(lockKey, lockToken).catch(() => {});
      }
    }
  }
}

module.exports = { OfferHunter, DEFAULT_HUNTER_CONFIG };
