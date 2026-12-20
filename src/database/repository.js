// ==============================================================================
// Repositório Relacional Único (Neon PostgreSQL + Fallback em Memória para Testes)
// ==============================================================================

// Chave do advisory lock que serializa a trava global de envio no PostgreSQL.
// Sem Redis, é o banco que garante 1 envio total por intervalo entre instâncias.
const GLOBAL_SEND_LOCK_KEY = 727272001;

function toIso(ms) {
  return new Date(ms).toISOString();
}

function normalizeTimestampMs(value, fallbackMs) {
  if (value === null || value === undefined || value === '') return fallbackMs;
  const ms = value instanceof Date ? value.getTime() : Number.isFinite(Number(value)) && typeof value !== 'string'
    ? Number(value)
    : Date.parse(value);
  return Number.isFinite(ms) ? ms : fallbackMs;
}

// Primeiro horário livre para um lote importado, sem furar a trava global:
// respeita o último envio submetido, os jobs já prontos (que ocupam os
// próximos intervalos) e o agendamento futuro mais distante já na fila.
function computeFirstImportSlotMs({ nowMs, earliestAtMs = null, lastSubmittedMs = null, readyCount = 0, latestFutureMs = null, intervalMs }) {
  const gateReadyMs = lastSubmittedMs ? lastSubmittedMs + intervalMs : nowMs;
  let slotMs = Math.max(nowMs, gateReadyMs) + readyCount * intervalMs;
  if (latestFutureMs) slotMs = Math.max(slotMs, latestFutureMs + intervalMs);
  if (earliestAtMs) slotMs = Math.max(slotMs, earliestAtMs);
  return slotMs;
}

function summarizeSpacedResults(results, intervalMs) {
  const inserted = results.filter((r) => r.inserted);
  return {
    results,
    insertedCount: inserted.length,
    duplicateCount: results.length - inserted.length,
    intervalMs,
    firstScheduledAt: inserted.length ? inserted[0].scheduledAt : null,
    lastScheduledAt: inserted.length ? inserted[inserted.length - 1].scheduledAt : null,
  };
}

class Repository {
  constructor({ pgClient = null } = {}) {
    this.pg = pgClient;
    this._memory = {
      adminUsers: new Map(),
      settings: new Map(),
      shopeeCredentials: {
        id: 1,
        app_id: '',
        secret_key_encrypted: '',
        default_sub_id: 'whatsappgrupos',
        sub_ids_json: [],
        last_tested_at: null,
        last_test_status: 'untested',
        last_test_error: '',
        updated_at: new Date().toISOString(),
      },
      groups: new Map(),
      keywords: [],
      products: [],
      offers: [],
      conversions: [],
      queueJobs: [],
      publications: [],
      auditLogs: [],
      baileysAuth: new Map(),
      seq: { user: 1, keyword: 1, product: 1, offer: 1, conversion: 1, job: 1, pub: 1, audit: 1 },
    };
  }

  usePg() {
    return Boolean(this.pg && this.pg.isPostgresActive());
  }

  // ---------------- USUÁRIOS ADMIN ----------------
  async getAdminByUsername(username = 'admin') {
    if (this.usePg()) {
      const res = await this.pg.query('SELECT * FROM admin_users WHERE username = $1 LIMIT 1', [username]);
      return res.rows[0] || null;
    }
    return this._memory.adminUsers.get(username) || null;
  }

  async upsertAdminUser({ username = 'admin', passwordHash, mustChangePassword = false }) {
    if (this.usePg()) {
      const res = await this.pg.query(
        `INSERT INTO admin_users (username, password_hash, must_change_password)
         VALUES ($1, $2, $3)
         ON CONFLICT (username) DO UPDATE
           SET password_hash = EXCLUDED.password_hash,
               must_change_password = EXCLUDED.must_change_password,
               updated_at = NOW()
         RETURNING *`,
        [username, passwordHash, Boolean(mustChangePassword)]
      );
      return res.rows[0];
    }
    const existing = this._memory.adminUsers.get(username);
    const now = new Date().toISOString();
    const record = {
      id: existing ? existing.id : this._memory.seq.user++,
      username,
      password_hash: passwordHash,
      must_change_password: Boolean(mustChangePassword),
      created_at: existing ? existing.created_at : now,
      updated_at: now,
    };
    this._memory.adminUsers.set(username, record);
    return { ...record };
  }

  // ---------------- CONFIGURAÇÕES GERAIS ----------------
  async getSetting(key, defaultValue = null) {
    if (this.usePg()) {
      const res = await this.pg.query('SELECT value_json FROM app_settings WHERE key = $1 LIMIT 1', [key]);
      return res.rows[0] ? res.rows[0].value_json : defaultValue;
    }
    return this._memory.settings.has(key) ? this._memory.settings.get(key) : defaultValue;
  }

  async setSetting(key, value) {
    if (this.usePg()) {
      await this.pg.query(
        `INSERT INTO app_settings (key, value_json)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE
           SET value_json = EXCLUDED.value_json,
               updated_at = NOW()`,
        [key, JSON.stringify(value ?? {})]
      );
      return value;
    }
    this._memory.settings.set(key, structuredClone(value ?? {}));
    return value;
  }

  // ---------------- CREDENCIAIS SHOPEE ----------------
  async getShopeeCredentials() {
    if (this.usePg()) {
      const res = await this.pg.query('SELECT * FROM shopee_credentials WHERE id = 1 LIMIT 1');
      return res.rows[0] || null;
    }
    return { ...this._memory.shopeeCredentials };
  }

  async saveShopeeCredentials({ appId, secretKeyEncrypted, defaultSubId, subIds = [] }) {
    if (this.usePg()) {
      const res = await this.pg.query(
        `INSERT INTO shopee_credentials (id, app_id, secret_key_encrypted, default_sub_id, sub_ids_json)
         VALUES (1, $1, $2, $3, $4::jsonb)
         ON CONFLICT (id) DO UPDATE SET
           app_id = EXCLUDED.app_id,
           secret_key_encrypted = CASE
             WHEN EXCLUDED.secret_key_encrypted <> '' THEN EXCLUDED.secret_key_encrypted
             ELSE shopee_credentials.secret_key_encrypted
           END,
           default_sub_id = EXCLUDED.default_sub_id,
           sub_ids_json = EXCLUDED.sub_ids_json,
           updated_at = NOW()
         RETURNING *`,
        [appId || '', secretKeyEncrypted || '', defaultSubId || 'whatsappgrupos', JSON.stringify(subIds || [])]
      );
      return res.rows[0];
    }
    const cur = this._memory.shopeeCredentials;
    cur.app_id = appId || '';
    if (secretKeyEncrypted) cur.secret_key_encrypted = secretKeyEncrypted;
    cur.default_sub_id = defaultSubId || 'whatsappgrupos';
    cur.sub_ids_json = Array.isArray(subIds) ? [...subIds] : [];
    cur.updated_at = new Date().toISOString();
    return { ...cur };
  }

  async updateShopeeTestStatus({ status, error = '' }) {
    if (this.usePg()) {
      await this.pg.query(
        `INSERT INTO shopee_credentials (id, last_tested_at, last_test_status, last_test_error)
         VALUES (1, NOW(), $1, $2)
         ON CONFLICT (id) DO UPDATE SET
           last_tested_at = NOW(),
           last_test_status = EXCLUDED.last_test_status,
           last_test_error = EXCLUDED.last_test_error,
           updated_at = NOW()`,
        [status, error || '']
      );
      return;
    }
    this._memory.shopeeCredentials.last_tested_at = new Date().toISOString();
    this._memory.shopeeCredentials.last_test_status = status;
    this._memory.shopeeCredentials.last_test_error = error || '';
  }

  // ---------------- GRUPOS WHATSAPP ----------------
  async syncWhatsAppGroups(groups = []) {
    if (this.usePg()) {
      return this.pg.withTransaction(async (client) => {
        for (const g of groups) {
          await client.query(
            `INSERT INTO whatsapp_groups (jid, name, participants_count, last_seen_at)
             VALUES ($1, $2, $3, NOW())
             ON CONFLICT (jid) DO UPDATE SET
               name = EXCLUDED.name,
               participants_count = EXCLUDED.participants_count,
               last_seen_at = NOW(),
               updated_at = NOW()`,
            [g.jid, g.name || g.jid, Number(g.participantsCount) || 0]
          );
        }
        const res = await client.query('SELECT * FROM whatsapp_groups ORDER BY name ASC');
        return res.rows;
      });
    }
    const now = new Date().toISOString();
    for (const g of groups) {
      const existing = this._memory.groups.get(g.jid);
      this._memory.groups.set(g.jid, {
        jid: g.jid,
        name: g.name || g.jid,
        participants_count: Number(g.participantsCount) || 0,
        is_source: existing ? existing.is_source : false,
        is_destination: existing ? existing.is_destination : false,
        rules_json: existing ? existing.rules_json : {},
        last_seen_at: now,
        updated_at: now,
      });
    }
    return this.listWhatsAppGroups();
  }

  async listWhatsAppGroups() {
    if (this.usePg()) {
      const res = await this.pg.query('SELECT * FROM whatsapp_groups ORDER BY name ASC, jid ASC');
      return res.rows;
    }
    return [...this._memory.groups.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async updateWhatsAppGroupConfig(jid, { name, isSource, isDestination, rules } = {}) {
    if (this.usePg()) {
      const res = await this.pg.query(
        `INSERT INTO whatsapp_groups (jid, name, is_source, is_destination, rules_json)
         VALUES ($1::varchar, COALESCE($2::varchar, $1::varchar), COALESCE($3, FALSE), COALESCE($4, FALSE), COALESCE($5::jsonb, '{}'::jsonb))
         ON CONFLICT (jid) DO UPDATE SET
           name = COALESCE($2, whatsapp_groups.name),
           is_source = COALESCE($3, whatsapp_groups.is_source),
           is_destination = COALESCE($4, whatsapp_groups.is_destination),
           rules_json = COALESCE($5::jsonb, whatsapp_groups.rules_json),
           updated_at = NOW()
         RETURNING *`,
        [
          jid,
          name ?? null,
          typeof isSource === 'boolean' ? isSource : null,
          typeof isDestination === 'boolean' ? isDestination : null,
          rules ? JSON.stringify(rules) : null,
        ]
      );
      return res.rows[0];
    }
    const existing = this._memory.groups.get(jid) || {
      jid,
      name: name || jid,
      participants_count: 0,
      is_source: false,
      is_destination: false,
      rules_json: {},
      last_seen_at: new Date().toISOString(),
    };
    const updated = {
      ...existing,
      name: name ?? existing.name,
      is_source: typeof isSource === 'boolean' ? isSource : existing.is_source,
      is_destination: typeof isDestination === 'boolean' ? isDestination : existing.is_destination,
      rules_json: rules ? { ...rules } : existing.rules_json,
      updated_at: new Date().toISOString(),
    };
    this._memory.groups.set(jid, updated);
    return { ...updated };
  }

  // ---------------- PALAVRAS-CHAVE DO CAÇADOR ----------------
  async listHunterKeywords() {
    if (this.usePg()) {
      const res = await this.pg.query('SELECT * FROM hunter_keywords ORDER BY id DESC');
      return res.rows;
    }
    return [...this._memory.keywords].sort((a, b) => b.id - a.id);
  }

  async addHunterKeyword({ keyword, minCommissionRate = 0, minPrice = 0, maxPrice = 0, minSales = 0, active = true }) {
    const clean = String(keyword || '').trim();
    if (!clean) throw new Error('Palavra-chave obrigatória.');
    if (this.usePg()) {
      const res = await this.pg.query(
        `INSERT INTO hunter_keywords (keyword, min_commission_rate, min_price, max_price, min_sales, active)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (keyword) DO UPDATE SET
           min_commission_rate = EXCLUDED.min_commission_rate,
           min_price = EXCLUDED.min_price,
           max_price = EXCLUDED.max_price,
           min_sales = EXCLUDED.min_sales,
           active = EXCLUDED.active,
           updated_at = NOW()
         RETURNING *`,
        [clean, Number(minCommissionRate) || 0, Number(minPrice) || 0, Number(maxPrice) || 0, Number(minSales) || 0, Boolean(active)]
      );
      return res.rows[0];
    }
    const now = new Date().toISOString();
    const existing = this._memory.keywords.find((k) => k.keyword.toLowerCase() === clean.toLowerCase());
    if (existing) {
      Object.assign(existing, {
        keyword: clean,
        min_commission_rate: Number(minCommissionRate) || 0,
        min_price: Number(minPrice) || 0,
        max_price: Number(maxPrice) || 0,
        min_sales: Number(minSales) || 0,
        active: Boolean(active),
        updated_at: now,
      });
      return { ...existing };
    }
    const rec = {
      id: this._memory.seq.keyword++,
      keyword: clean,
      min_commission_rate: Number(minCommissionRate) || 0,
      min_price: Number(minPrice) || 0,
      max_price: Number(maxPrice) || 0,
      min_sales: Number(minSales) || 0,
      active: Boolean(active),
      created_at: now,
      updated_at: now,
    };
    this._memory.keywords.push(rec);
    return { ...rec };
  }

  async deleteHunterKeyword(id) {
    const numId = Number(id);
    if (this.usePg()) {
      const res = await this.pg.query('DELETE FROM hunter_keywords WHERE id = $1 RETURNING id', [numId]);
      return res.rowCount > 0;
    }
    const before = this._memory.keywords.length;
    this._memory.keywords = this._memory.keywords.filter((k) => k.id !== numId);
    return this._memory.keywords.length < before;
  }

  // ---------------- PRODUTOS, OFERTAS E CONVERSÕES ----------------
  async upsertProduct(p) {
    if (this.usePg()) {
      const res = await this.pg.query(
        `INSERT INTO products (
           item_id, shop_id, title, shop_name, price_min, price_max,
           discount_percent, commission_rate, commission_estimated, sales,
           rating, product_url, affiliate_url, image_url, metadata_json, last_seen_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,NOW())
         ON CONFLICT (item_id, shop_id) DO UPDATE SET
           title = EXCLUDED.title,
           shop_name = EXCLUDED.shop_name,
           price_min = EXCLUDED.price_min,
           price_max = EXCLUDED.price_max,
           discount_percent = EXCLUDED.discount_percent,
           commission_rate = EXCLUDED.commission_rate,
           commission_estimated = EXCLUDED.commission_estimated,
           sales = EXCLUDED.sales,
           rating = EXCLUDED.rating,
           product_url = EXCLUDED.product_url,
           affiliate_url = CASE WHEN EXCLUDED.affiliate_url <> '' THEN EXCLUDED.affiliate_url ELSE products.affiliate_url END,
           image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), products.image_url),
           metadata_json = EXCLUDED.metadata_json,
           last_seen_at = NOW()
         RETURNING *`,
        [
          String(p.itemId),
          String(p.shopId || ''),
          p.title,
          p.shopName || '',
          Number(p.priceMin) || 0,
          Number(p.priceMax) || 0,
          p.discountPercent ?? null,
          p.commissionRate ?? null,
          p.commissionEstimated ?? null,
          p.sales ?? null,
          p.rating ?? null,
          p.productUrl,
          p.affiliateUrl || '',
          p.imageUrl || '',
          JSON.stringify(p.metadata || {}),
        ]
      );
      return res.rows[0];
    }
    const now = new Date().toISOString();
    let rec = this._memory.products.find(
      (x) => x.item_id === String(p.itemId) && x.shop_id === String(p.shopId || '')
    );
    if (!rec) {
      rec = {
        id: this._memory.seq.product++,
        item_id: String(p.itemId),
        shop_id: String(p.shopId || ''),
        first_seen_at: now,
      };
      this._memory.products.push(rec);
    }
    Object.assign(rec, {
      title: p.title,
      shop_name: p.shopName || '',
      price_min: Number(p.priceMin) || 0,
      price_max: Number(p.priceMax) || 0,
      discount_percent: p.discountPercent ?? null,
      commission_rate: p.commissionRate ?? null,
      commission_estimated: p.commissionEstimated ?? null,
      sales: p.sales ?? null,
      rating: p.rating ?? null,
      product_url: p.productUrl,
      affiliate_url: p.affiliateUrl || rec.affiliate_url || '',
      image_url: p.imageUrl || rec.image_url || '',
      metadata_json: p.metadata || {},
      last_seen_at: now,
    });
    return { ...rec };
  }

  async createOffer(offer) {
    if (this.usePg()) {
      const res = await this.pg.query(
        `INSERT INTO offers (
           product_id, source_type, source_ref, title, price_text,
           commission_rate, original_url, affiliate_url, image_url, formatted_message, dedup_hash
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [
          offer.productId || null,
          offer.sourceType,
          offer.sourceRef || '',
          offer.title || '',
          offer.priceText || '',
          offer.commissionRate ?? null,
          offer.originalUrl || '',
          offer.affiliateUrl,
          offer.imageUrl || '',
          offer.formattedMessage,
          offer.dedupHash,
        ]
      );
      return res.rows[0];
    }
    const rec = {
      id: this._memory.seq.offer++,
      product_id: offer.productId || null,
      source_type: offer.sourceType,
      source_ref: offer.sourceRef || '',
      title: offer.title || '',
      price_text: offer.priceText || '',
      commission_rate: offer.commissionRate ?? null,
      original_url: offer.originalUrl || '',
      affiliate_url: offer.affiliateUrl,
      image_url: offer.imageUrl || '',
      formatted_message: offer.formattedMessage,
      dedup_hash: offer.dedupHash,
      created_at: new Date().toISOString(),
    };
    this._memory.offers.push(rec);
    return { ...rec };
  }

  async hasRecentOfferByHash(dedupHash, withinHours = 24) {
    if (this.usePg()) {
      const res = await this.pg.query(
        `SELECT 1 FROM offers WHERE dedup_hash = $1 AND created_at >= NOW() - ($2 || ' hours')::interval LIMIT 1`,
        [dedupHash, String(withinHours)]
      );
      return res.rowCount > 0;
    }
    const cutoff = Date.now() - withinHours * 3600 * 1000;
    return this._memory.offers.some((o) => o.dedup_hash === dedupHash && Date.parse(o.created_at) >= cutoff);
  }

  async listOffers({ sourceType = null, limit = 50 } = {}) {
    if (this.usePg()) {
      const params = [];
      let where = '';
      if (sourceType) {
        params.push(sourceType);
        where = 'WHERE source_type = $1';
      }
      params.push(Math.min(200, Number(limit) || 50));
      const res = await this.pg.query(
        `SELECT * FROM offers ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
        params
      );
      return res.rows;
    }
    return this._memory.offers
      .filter((o) => !sourceType || o.source_type === sourceType)
      .slice(-limit)
      .reverse();
  }

  async recordConversion(conv) {
    if (this.usePg()) {
      const res = await this.pg.query(
        `INSERT INTO conversions_history (
           origin_url, resolved_url, affiliate_url, sub_ids_json, item_id, shop_id,
           product_title, price_text, commission_rate, image_url, requested_via, requester_ref
         ) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING *`,
        [
          conv.originUrl,
          conv.resolvedUrl || '',
          conv.affiliateUrl,
          JSON.stringify(conv.subIds || []),
          conv.itemId || '',
          conv.shopId || '',
          conv.productTitle || '',
          conv.priceText || '',
          conv.commissionRate ?? null,
          conv.imageUrl || '',
          conv.requestedVia || 'panel',
          conv.requesterRef || '',
        ]
      );
      return res.rows[0];
    }
    const rec = {
      id: this._memory.seq.conversion++,
      origin_url: conv.originUrl,
      resolved_url: conv.resolvedUrl || '',
      affiliate_url: conv.affiliateUrl,
      sub_ids_json: conv.subIds || [],
      item_id: conv.itemId || '',
      shop_id: conv.shopId || '',
      product_title: conv.productTitle || '',
      price_text: conv.priceText || '',
      commission_rate: conv.commissionRate ?? null,
      image_url: conv.imageUrl || '',
      requested_via: conv.requestedVia || 'panel',
      requester_ref: conv.requesterRef || '',
      created_at: new Date().toISOString(),
    };
    this._memory.conversions.push(rec);
    return { ...rec };
  }

  async listConversions(limit = 30) {
    if (this.usePg()) {
      const res = await this.pg.query('SELECT * FROM conversions_history ORDER BY created_at DESC LIMIT $1', [limit]);
      return res.rows;
    }
    return this._memory.conversions.slice(-limit).reverse();
  }

  // ---------------- FILA DE MENSAGENS E PUBLICAÇÕES ----------------
  async getOfferTitlesForDestination(offerId, destinationJid, jobId, { since = null } = {}) {
    if (this.usePg()) {
      const current = await this.pg.query('SELECT title, product_id FROM offers WHERE id = $1', [offerId]);
      const history = await this.pg.query(
        `SELECT DISTINCT o.title, o.product_id FROM queue_jobs q JOIN offers o ON o.id = q.offer_id
         WHERE q.destination_jid = $1 AND q.id <> $2
           AND q.status IN ('sent', 'delivered', 'awaiting_receipt', 'processing')
           AND ($3::timestamptz IS NULL OR q.status IN ('awaiting_receipt', 'processing') OR q.updated_at >= $3)`,
        [destinationJid, jobId, since]
      );
      return { title: current.rows[0]?.title || '', previous: history.rows.map(row => row.title), sameProduct: Boolean(current.rows[0]?.product_id && history.rows.some(row => row.product_id === current.rows[0].product_id)) };
    }
    const currentOffer = this._memory.offers.find(offer => offer.id === offerId);
    const title = currentOffer?.title || '';
    const previousOffers = this._memory.queueJobs
      .filter(job => job.id !== jobId && job.destination_jid === destinationJid &&
        ['sent', 'delivered', 'awaiting_receipt', 'processing'].includes(job.status) &&
        (!since || ['awaiting_receipt', 'processing'].includes(job.status) || Date.parse(job.updated_at) >= Date.parse(since)))
      .map(job => this._memory.offers.find(offer => offer.id === job.offer_id))
      .filter(Boolean);
    return { title, previous: previousOffers.map(offer => offer.title).filter(Boolean), sameProduct: Boolean(currentOffer?.product_id && previousOffers.some(offer => offer.product_id === currentOffer.product_id)) };
  }

  async enqueueJob({ idempotencyKey, offerId = null, destinationJid, payload, maxAttempts = 3, nextAttemptAt = null, nowMs = Date.now() }) {
    const scheduledMs = normalizeTimestampMs(nextAttemptAt, nowMs);
    if (this.usePg()) {
      const res = await this.pg.query(
        `INSERT INTO queue_jobs (idempotency_key, offer_id, destination_jid, payload_json, status, max_attempts, next_attempt_at)
         VALUES ($1, $2, $3, $4::jsonb, 'pending', $5, $6::timestamptz)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING *`,
        [idempotencyKey, offerId, destinationJid, JSON.stringify(payload), maxAttempts, toIso(scheduledMs)]
      );
      if (res.rowCount > 0) return { inserted: true, job: res.rows[0] };
      const existing = await this.pg.query(
        'SELECT * FROM queue_jobs WHERE idempotency_key = $1 LIMIT 1',
        [idempotencyKey]
      );
      return { inserted: false, job: existing.rows[0] || null };
    }
    const existing = this._memory.queueJobs.find((j) => j.idempotency_key === idempotencyKey);
    if (existing) {
      return { inserted: false, job: { ...existing } };
    }
    const now = toIso(nowMs);
    const job = {
      id: this._memory.seq.job++,
      idempotency_key: idempotencyKey,
      offer_id: offerId,
      destination_jid: destinationJid,
      payload_json: structuredClone(payload),
      status: 'pending',
      attempts: 0,
      max_attempts: maxAttempts,
      next_attempt_at: toIso(scheduledMs),
      last_error: '',
      whatsapp_message_id: null,
      submitted_at: null,
      created_at: now,
      updated_at: now,
      sent_at: null,
    };
    this._memory.queueJobs.push(job);
    return { inserted: true, job: { ...job } };
  }

  // Importação em lote: só agenda, nunca dispara. Cada item novo entra com
  // next_attempt_at espaçado de intervalMs a partir do primeiro horário
  // livre da trava global. Duplicado (mesma chave) não consome horário.
  async enqueueJobsSpaced(items = [], { intervalMs, nowMs = Date.now(), earliestAtMs = null } = {}) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new Error('Intervalo global de envio inválido para importação espaçada.');
    }
    if (this.usePg()) {
      return this.pg.withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [GLOBAL_SEND_LOCK_KEY]);
        const state = await client.query(
          `SELECT
             (SELECT MAX(submitted_at) FROM queue_jobs) AS last_submitted_at,
             (SELECT COUNT(*)::int FROM queue_jobs
               WHERE status IN ('pending', 'failed') AND next_attempt_at <= $1::timestamptz) AS ready_count,
             (SELECT MAX(next_attempt_at) FROM queue_jobs
               WHERE status IN ('pending', 'failed') AND next_attempt_at > $1::timestamptz) AS latest_future_at`,
          [toIso(nowMs)]
        );
        const row = state.rows[0] || {};
        let slotMs = computeFirstImportSlotMs({
          nowMs,
          earliestAtMs,
          lastSubmittedMs: row.last_submitted_at ? Date.parse(row.last_submitted_at) : null,
          readyCount: Number(row.ready_count) || 0,
          latestFutureMs: row.latest_future_at ? Date.parse(row.latest_future_at) : null,
          intervalMs,
        });
        const results = [];
        for (const item of items) {
          const res = await client.query(
            `INSERT INTO queue_jobs (idempotency_key, offer_id, destination_jid, payload_json, status, max_attempts, next_attempt_at)
             VALUES ($1, $2, $3, $4::jsonb, 'pending', $5, $6::timestamptz)
             ON CONFLICT (idempotency_key) DO NOTHING
             RETURNING *`,
            [item.idempotencyKey, item.offerId ?? null, item.destinationJid,
             JSON.stringify(item.payload), item.maxAttempts ?? 3, toIso(slotMs)]
          );
          if (res.rowCount > 0) {
            results.push({ inserted: true, job: res.rows[0], scheduledAt: toIso(slotMs) });
            slotMs += intervalMs;
          } else {
            const existing = await client.query(
              'SELECT * FROM queue_jobs WHERE idempotency_key = $1 LIMIT 1',
              [item.idempotencyKey]
            );
            const job = existing.rows[0] || null;
            results.push({ inserted: false, job, scheduledAt: job ? toIso(Date.parse(job.next_attempt_at)) : null });
          }
        }
        return summarizeSpacedResults(results, intervalMs);
      });
    }
    // Memória: seção síncrona (sem await) para a reserva ser atômica no processo.
    const lastSubmittedMs = this._memory.queueJobs
      .reduce((max, j) => (j.submitted_at ? Math.max(max, Date.parse(j.submitted_at)) : max), 0) || null;
    const pending = this._memory.queueJobs.filter((j) => j.status === 'pending' || j.status === 'failed');
    const readyCount = pending.filter((j) => Date.parse(j.next_attempt_at) <= nowMs).length;
    const latestFutureMs = pending
      .map((j) => Date.parse(j.next_attempt_at))
      .filter((ms) => ms > nowMs)
      .reduce((max, ms) => Math.max(max, ms), 0) || null;
    let slotMs = computeFirstImportSlotMs({
      nowMs, earliestAtMs, lastSubmittedMs, readyCount, latestFutureMs, intervalMs,
    });
    const results = [];
    for (const item of items) {
      const existing = this._memory.queueJobs.find((j) => j.idempotency_key === item.idempotencyKey);
      if (existing) {
        results.push({ inserted: false, job: { ...existing }, scheduledAt: existing.next_attempt_at });
        continue;
      }
      const now = toIso(nowMs);
      const job = {
        id: this._memory.seq.job++,
        idempotency_key: item.idempotencyKey,
        offer_id: item.offerId ?? null,
        destination_jid: item.destinationJid,
        payload_json: structuredClone(item.payload),
        status: 'pending',
        attempts: 0,
        max_attempts: item.maxAttempts ?? 3,
        next_attempt_at: toIso(slotMs),
        last_error: '',
        whatsapp_message_id: null,
        submitted_at: null,
        created_at: now,
        updated_at: now,
        sent_at: null,
      };
      this._memory.queueJobs.push(job);
      results.push({ inserted: true, job: { ...job }, scheduledAt: toIso(slotMs) });
      slotMs += intervalMs;
    }
    return summarizeSpacedResults(results, intervalMs);
  }

  // Reinício sem duplicar: 'processing' com ID de mensagem reservado pode já
  // ter saído, então vira 'awaiting_receipt' (incerto, sem reenvio). Só volta
  // para 'pending' quem nunca reservou ID, ou seja, nunca foi submetido.
  // Retorna quantos voltaram para a fila.
  async recoverStaleProcessingJobs(nowMs = Date.now()) {
    if (this.usePg()) {
      await this.pg.query(
        `UPDATE queue_jobs
         SET status = 'awaiting_receipt',
             submitted_at = COALESCE(submitted_at, updated_at),
             updated_at = $1::timestamptz
         WHERE status = 'processing' AND whatsapp_message_id IS NOT NULL`,
        [toIso(nowMs)]
      );
      const res = await this.pg.query(
        `UPDATE queue_jobs SET status = 'pending', updated_at = $1::timestamptz
         WHERE status = 'processing' AND whatsapp_message_id IS NULL RETURNING id`,
        [toIso(nowMs)]
      );
      return res.rowCount;
    }
    let count = 0;
    for (const j of this._memory.queueJobs) {
      if (j.status !== 'processing') continue;
      if (j.whatsapp_message_id) {
        j.status = 'awaiting_receipt';
        j.submitted_at = j.submitted_at || j.updated_at;
        j.updated_at = toIso(nowMs);
      } else {
        j.status = 'pending';
        j.updated_at = toIso(nowMs);
        count++;
      }
    }
    return count;
  }

  async listReadyJobsByDestination(limit = 50, nowMs = Date.now()) {
    if (this.usePg()) {
      const res = await this.pg.query(
        `SELECT * FROM queue_jobs
         WHERE status IN ('pending', 'failed') AND next_attempt_at <= $2::timestamptz
         ORDER BY created_at ASC, id ASC
         LIMIT $1`,
        [limit, toIso(nowMs)]
      );
      return res.rows;
    }
    return this._memory.queueJobs
      .filter((j) => (j.status === 'pending' || j.status === 'failed') && Date.parse(j.next_attempt_at) <= nowMs)
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)
      .slice(0, limit)
      .map((j) => ({ ...j }));
  }

  // Próximo horário agendado da fila: o processador dorme até lá em vez de
  // consultar o banco a cada poucos segundos (Neon precisa suspender).
  async nextQueueAttemptAt() {
    if (this.usePg()) {
      const res = await this.pg.query(
        `SELECT MIN(next_attempt_at) AS next_at FROM queue_jobs
         WHERE status IN ('pending', 'failed')`
      );
      return res.rows[0]?.next_at || null;
    }
    const pending = this._memory.queueJobs
      .filter((j) => j.status === 'pending' || j.status === 'failed')
      .map((j) => Date.parse(j.next_attempt_at))
      .filter(Number.isFinite);
    return pending.length ? new Date(Math.min(...pending)).toISOString() : null;
  }

  // Trava global de envio: reivindica o job somente se nenhum outro envio foi
  // submetido dentro do intervalo (qualquer origem, qualquer destino) e
  // nenhum outro job está em processamento. Se a trava estiver fechada,
  // agenda o job para o próximo horário permitido e não consome tentativa.
  async claimJobForSend(jobId, { intervalMs = 0, nowMs = Date.now() } = {}) {
    if (this.usePg()) {
      return this.pg.withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [GLOBAL_SEND_LOCK_KEY]);
        const found = await client.query('SELECT * FROM queue_jobs WHERE id = $1 FOR UPDATE', [jobId]);
        const job = found.rows[0];
        if (!job || !['pending', 'failed'].includes(job.status)) {
          return { claimed: null, reason: 'not_claimable' };
        }
        if (Date.parse(job.next_attempt_at) > nowMs) {
          return { claimed: null, reason: 'not_ready', nextAttemptAt: toIso(Date.parse(job.next_attempt_at)) };
        }
        const gate = await client.query(
          `SELECT
             (SELECT MAX(submitted_at) FROM queue_jobs WHERE id <> $1) AS last_submitted_at,
             (SELECT MAX(updated_at) FROM queue_jobs WHERE id <> $1 AND status = 'processing') AS processing_since`,
          [jobId]
        );
        const row = gate.rows[0] || {};
        const lastSubmittedMs = row.last_submitted_at ? Date.parse(row.last_submitted_at) : null;
        const processingSinceMs = row.processing_since ? Date.parse(row.processing_since) : null;
        const gateUntilMs = Math.max(
          lastSubmittedMs ? lastSubmittedMs + intervalMs : 0,
          processingSinceMs ? nowMs + 30000 : 0
        );
        if (gateUntilMs > nowMs) {
          await client.query(
            'UPDATE queue_jobs SET next_attempt_at = $2::timestamptz, updated_at = $3::timestamptz WHERE id = $1',
            [jobId, toIso(gateUntilMs), toIso(nowMs)]
          );
          return { claimed: null, reason: 'global_interval', nextAttemptAt: toIso(gateUntilMs) };
        }
        const claimed = await client.query(
          `UPDATE queue_jobs SET status = 'processing', attempts = attempts + 1, updated_at = $2::timestamptz
           WHERE id = $1 RETURNING *`,
          [jobId, toIso(nowMs)]
        );
        return { claimed: claimed.rows[0] || null };
      });
    }
    // Memória: sem await entre conferir a trava e reivindicar (atômico no processo).
    const job = this._memory.queueJobs.find((j) => j.id === jobId);
    if (!job || !['pending', 'failed'].includes(job.status)) {
      return { claimed: null, reason: 'not_claimable' };
    }
    if (Date.parse(job.next_attempt_at) > nowMs) {
      return { claimed: null, reason: 'not_ready', nextAttemptAt: job.next_attempt_at };
    }
    const lastSubmittedMs = this._memory.queueJobs
      .filter((j) => j.id !== jobId && j.submitted_at)
      .reduce((max, j) => Math.max(max, Date.parse(j.submitted_at)), 0) || null;
    const otherProcessing = this._memory.queueJobs.some((j) => j.id !== jobId && j.status === 'processing');
    const gateUntilMs = Math.max(
      lastSubmittedMs ? lastSubmittedMs + intervalMs : 0,
      otherProcessing ? nowMs + 30000 : 0
    );
    if (gateUntilMs > nowMs) {
      job.next_attempt_at = toIso(gateUntilMs);
      job.updated_at = toIso(nowMs);
      return { claimed: null, reason: 'global_interval', nextAttemptAt: job.next_attempt_at };
    }
    job.status = 'processing';
    job.attempts += 1;
    job.updated_at = toIso(nowMs);
    return { claimed: { ...job } };
  }

  async markJobProcessing(jobId) {
    if (this.usePg()) {
      const res = await this.pg.query(
        `UPDATE queue_jobs SET status = 'processing', attempts = attempts + 1, updated_at = NOW()
         WHERE id = $1 AND status IN ('pending', 'failed')
         RETURNING *`,
        [jobId]
      );
      return res.rows[0] || null;
    }
    const job = this._memory.queueJobs.find((j) => j.id === jobId && (j.status === 'pending' || j.status === 'failed'));
    if (!job) return null;
    job.status = 'processing';
    job.attempts += 1;
    job.updated_at = new Date().toISOString();
    return { ...job };
  }

  // Reserva o ID da mensagem e carimba submitted_at ANTES de submeter ao
  // WhatsApp, conferindo a trava global de novo no ato da reserva (fecha a
  // janela entre reivindicar e enviar). Se outro envio saiu dentro do
  // intervalo, o job volta para 'pending' agendado, sem consumir tentativa.
  // Depois da reserva, o job nunca é reenviado: sem recibo ele fica
  // 'awaiting_receipt' (incerto), inclusive após reinício.
  async reserveWhatsAppMessage(jobId, messageId, { intervalMs = 0, nowMs = Date.now() } = {}) {
    if (this.usePg()) {
      return this.pg.withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [GLOBAL_SEND_LOCK_KEY]);
        const found = await client.query('SELECT * FROM queue_jobs WHERE id = $1 FOR UPDATE', [jobId]);
        const job = found.rows[0];
        if (!job || job.status !== 'processing') return false;
        const gate = await client.query(
          'SELECT MAX(submitted_at) AS last_submitted_at FROM queue_jobs WHERE id <> $1',
          [jobId]
        );
        const lastSubmittedMs = gate.rows[0]?.last_submitted_at
          ? Date.parse(gate.rows[0].last_submitted_at)
          : null;
        if (lastSubmittedMs && lastSubmittedMs + intervalMs > nowMs) {
          await client.query(
            `UPDATE queue_jobs
             SET status = 'pending', attempts = GREATEST(attempts - 1, 0),
                 next_attempt_at = $2::timestamptz, updated_at = $3::timestamptz
             WHERE id = $1`,
            [jobId, toIso(lastSubmittedMs + intervalMs), toIso(nowMs)]
          );
          return false;
        }
        await client.query(
          `UPDATE queue_jobs
           SET status = 'awaiting_receipt', whatsapp_message_id = $2,
               submitted_at = $3::timestamptz, updated_at = $3::timestamptz
           WHERE id = $1`,
          [jobId, messageId, toIso(nowMs)]
        );
        return true;
      });
    }
    const job = this._memory.queueJobs.find(j => j.id === jobId && j.status === 'processing');
    if (!job) return false;
    const lastSubmittedMs = this._memory.queueJobs
      .filter((j) => j.id !== jobId && j.submitted_at)
      .reduce((max, j) => Math.max(max, Date.parse(j.submitted_at)), 0) || null;
    if (lastSubmittedMs && lastSubmittedMs + intervalMs > nowMs) {
      job.status = 'pending';
      job.attempts = Math.max(job.attempts - 1, 0);
      job.next_attempt_at = toIso(lastSubmittedMs + intervalMs);
      job.updated_at = toIso(nowMs);
      return false;
    }
    Object.assign(job, {
      status: 'awaiting_receipt',
      whatsapp_message_id: messageId,
      submitted_at: toIso(nowMs),
      updated_at: toIso(nowMs),
    });
    return true;
  }

  // Recibo só confirma/recusa um job 'awaiting_receipt' com o ID exato.
  // Não altera submitted_at: recibo tardio não empurra o próximo envio,
  // e recibo repetido é ignorado (sem duplicar histórico).
  async recordWhatsAppReceipt(jid, messageId, rejection = '', nowMs = Date.now()) {
    const status = rejection ? 'dead_letter' : 'delivered';
    const publication = rejection ? 'failed' : 'sent';
    if (this.usePg()) {
      const result = await this.pg.query(
        `WITH changed AS (
           UPDATE queue_jobs SET status=$3::varchar, updated_at=$6::timestamptz, last_error=$4::text,
             sent_at=CASE WHEN $3::varchar='delivered' THEN $6::timestamptz ELSE NULL END
           WHERE destination_jid=$1 AND whatsapp_message_id=$2 AND status='awaiting_receipt'
           RETURNING id, offer_id, destination_jid, whatsapp_message_id
         ) INSERT INTO publications_history(job_id,offer_id,destination_jid,whatsapp_msg_id,status,error_message)
           SELECT id,offer_id,destination_jid,whatsapp_message_id,$5,$4::text FROM changed`,
        [jid, messageId, status, rejection, publication, toIso(nowMs)]);
      return result.rowCount === 1;
    }
    const job = this._memory.queueJobs.find(j => j.destination_jid === jid &&
      j.whatsapp_message_id === messageId && j.status === 'awaiting_receipt');
    if (!job) return false;
    const now = toIso(nowMs);
    Object.assign(job, { status, last_error: rejection, updated_at: now, sent_at: rejection ? null : now });
    this._memory.publications.push({ id: this._memory.seq.pub++, job_id: job.id, offer_id: job.offer_id,
      destination_jid: jid, whatsapp_msg_id: messageId, status: publication, error_message: rejection, published_at: now });
    return true;
  }

  async markJobSent(jobId, whatsappMsgId = '', nowMs = Date.now()) {
    if (this.usePg()) {
      return this.pg.withTransaction(async (client) => {
        const res = await client.query(
          `UPDATE queue_jobs
           SET status = 'sent', sent_at = $3::timestamptz, updated_at = $3::timestamptz, last_error = '',
               submitted_at = COALESCE(submitted_at, $3::timestamptz),
               whatsapp_message_id = COALESCE(NULLIF($2, ''), whatsapp_message_id)
           WHERE id = $1 AND status IN ('pending', 'processing', 'failed') RETURNING *`,
          [jobId, whatsappMsgId || '', toIso(nowMs)]
        );
        const job = res.rows[0];
        if (job) {
          await client.query(
            `INSERT INTO publications_history (job_id, offer_id, destination_jid, status, whatsapp_msg_id)
             VALUES ($1, $2, $3, 'sent', $4)`,
            [job.id, job.offer_id, job.destination_jid, whatsappMsgId || '']
          );
        }
        return job;
      });
    }
    const job = this._memory.queueJobs.find((j) => j.id === jobId);
    if (!job || !['pending', 'processing', 'failed'].includes(job.status)) return null;
    const now = toIso(nowMs);
    job.status = 'sent';
    job.sent_at = now;
    job.updated_at = now;
    job.submitted_at = job.submitted_at || now;
    if (whatsappMsgId) job.whatsapp_message_id = whatsappMsgId;
    job.last_error = '';
    this._memory.publications.push({
      id: this._memory.seq.pub++,
      job_id: job.id,
      offer_id: job.offer_id,
      destination_jid: job.destination_jid,
      status: 'sent',
      whatsapp_msg_id: whatsappMsgId || '',
      error_message: '',
      published_at: now,
    });
    return { ...job };
  }

  async markJobFailed(jobId, { errorMessage, permanent = false, retryDelayMs = 15000, nowMs = Date.now() }) {
    if (this.usePg()) {
      return this.pg.withTransaction(async (client) => {
        const cur = await client.query('SELECT * FROM queue_jobs WHERE id = $1 FOR UPDATE', [jobId]);
        const job = cur.rows[0];
        // Job já submetido (awaiting_receipt/delivered/sent) nunca volta para
        // a fila por erro tardio: resultado incerto não é reenviado.
        if (!job || !['pending', 'processing', 'failed'].includes(job.status)) return null;
        const exhausted = permanent || job.attempts >= job.max_attempts;
        const nextStatus = exhausted ? 'dead_letter' : 'failed';
        const nextAt = toIso(nowMs + retryDelayMs);
        const upd = await client.query(
          `UPDATE queue_jobs SET status = $2, next_attempt_at = $3, last_error = $4, updated_at = $5::timestamptz
           WHERE id = $1 RETURNING *`,
          [jobId, nextStatus, nextAt, String(errorMessage || '').slice(0, 500), toIso(nowMs)]
        );
        await client.query(
          `INSERT INTO publications_history (job_id, offer_id, destination_jid, status, error_message)
           VALUES ($1, $2, $3, 'failed', $4)`,
          [job.id, job.offer_id, job.destination_jid, String(errorMessage || '').slice(0, 500)]
        );
        return upd.rows[0];
      });
    }
    const job = this._memory.queueJobs.find((j) => j.id === jobId);
    if (!job || !['pending', 'processing', 'failed'].includes(job.status)) return null;
    const now = toIso(nowMs);
    const exhausted = permanent || job.attempts >= job.max_attempts;
    job.status = exhausted ? 'dead_letter' : 'failed';
    job.next_attempt_at = toIso(nowMs + retryDelayMs);
    job.last_error = String(errorMessage || '').slice(0, 500);
    job.updated_at = now;
    this._memory.publications.push({
      id: this._memory.seq.pub++,
      job_id: job.id,
      offer_id: job.offer_id,
      destination_jid: job.destination_jid,
      status: 'failed',
      whatsapp_msg_id: '',
      error_message: job.last_error,
      published_at: now,
    });
    return { ...job };
  }

  async getQueueStats() {
    if (this.usePg()) {
      const res = await this.pg.query(
        `SELECT status, COUNT(*)::int AS total FROM queue_jobs GROUP BY status`
      );
      const counts = { pending: 0, processing: 0, sent: 0, failed: 0, dead_letter: 0, awaiting_receipt: 0, delivered: 0 };
      for (const r of res.rows) counts[r.status] = r.total;
      return counts;
    }
    const counts = { pending: 0, processing: 0, sent: 0, failed: 0, dead_letter: 0, awaiting_receipt: 0, delivered: 0 };
    for (const j of this._memory.queueJobs) {
      counts[j.status] = (counts[j.status] || 0) + 1;
    }
    return counts;
  }

  async listPublications(limit = 50) {
    if (this.usePg()) {
      const res = await this.pg.query('SELECT * FROM publications_history ORDER BY published_at DESC LIMIT $1', [limit]);
      return res.rows;
    }
    return this._memory.publications.slice(-limit).reverse();
  }

  // ---------------- AUDITORIA ----------------
  async addAuditLog({ actor = 'admin', action, resource = '', details = {}, ipAddress = '' }) {
    if (this.usePg()) {
      await this.pg.query(
        `INSERT INTO audit_logs (actor, action, resource, details_json, ip_address)
         VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [actor, action, resource, JSON.stringify(details || {}), ipAddress || '']
      );
      return;
    }
    this._memory.auditLogs.push({
      id: this._memory.seq.audit++,
      actor,
      action,
      resource,
      details_json: details || {},
      ip_address: ipAddress || '',
      created_at: new Date().toISOString(),
    });
  }

  async listAuditLogs(limit = 50) {
    if (this.usePg()) {
      const res = await this.pg.query('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT $1', [limit]);
      return res.rows;
    }
    return this._memory.auditLogs.slice(-limit).reverse();
  }

  // ---------------- ESTADO PERSISTENTE BAILEYS (CRIPTOGRAFADO) ----------------
  async getBaileysAuthEntry(sessionId, keyType, keyId) {
    if (this.usePg()) {
      const res = await this.pg.query(
        `SELECT payload_encrypted, version FROM baileys_auth_state
         WHERE session_id = $1 AND key_type = $2 AND key_id = $3 LIMIT 1`,
        [sessionId, keyType, keyId]
      );
      return res.rows[0] || null;
    }
    const k = `${sessionId}|${keyType}|${keyId}`;
    return this._memory.baileysAuth.get(k) || null;
  }

  async saveBaileysAuthEntries(sessionId, entries = []) {
    if (!entries.length) return;
    if (this.usePg()) {
      await this.pg.withTransaction(async (client) => {
        for (const item of entries) {
          if (item.payloadEncrypted === null) {
            await client.query(
              `DELETE FROM baileys_auth_state WHERE session_id = $1 AND key_type = $2 AND key_id = $3`,
              [sessionId, item.keyType, item.keyId]
            );
          } else {
            await client.query(
              `INSERT INTO baileys_auth_state (session_id, key_type, key_id, payload_encrypted, version, updated_at)
               VALUES ($1, $2, $3, $4, 1, NOW())
               ON CONFLICT (session_id, key_type, key_id) DO UPDATE SET
                 payload_encrypted = EXCLUDED.payload_encrypted,
                 version = baileys_auth_state.version + 1,
                 updated_at = NOW()`,
              [sessionId, item.keyType, item.keyId, item.payloadEncrypted]
            );
          }
        }
      });
      return;
    }
    const now = new Date().toISOString();
    for (const item of entries) {
      const k = `${sessionId}|${item.keyType}|${item.keyId}`;
      if (item.payloadEncrypted === null) {
        this._memory.baileysAuth.delete(k);
      } else {
        const cur = this._memory.baileysAuth.get(k);
        this._memory.baileysAuth.set(k, {
          session_id: sessionId,
          key_type: item.keyType,
          key_id: item.keyId,
          payload_encrypted: item.payloadEncrypted,
          version: cur ? cur.version + 1 : 1,
          updated_at: now,
        });
      }
    }
  }

  async clearBaileysAuthSession(sessionId) {
    if (this.usePg()) {
      await this.pg.query('DELETE FROM baileys_auth_state WHERE session_id = $1', [sessionId]);
      return;
    }
    const prefix = `${sessionId}|`;
    for (const k of [...this._memory.baileysAuth.keys()]) {
      if (k.startsWith(prefix)) this._memory.baileysAuth.delete(k);
    }
  }
}

module.exports = { Repository };
