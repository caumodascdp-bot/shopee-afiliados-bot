// ==============================================================================
// Fila de Mensagens com Trava Global de Envio
// Regra do Senhor: 1 envio total a cada 15 minutos, qualquer origem
// (caçador, espelho, importação, conversor privado, manual) e qualquer
// destino. Não existe exceção por prefixo de chave nem por grupo.
//   - A trava é conferida no banco ao reivindicar e de novo ao reservar o ID
//     da mensagem (submitted_at), então vale entre instâncias e sem Redis.
//   - Toda submissão reserva o ID antes de enviar e fica 'awaiting_receipt';
//     sem recibo o job é incerto e NUNCA é reenviado, nem após reinício.
//   - Importação em lote só agenda: next_attempt_at espaçado de 15 em 15 min.
//   - Idempotência estável por produto+destino (shop/item), sem relógio.
// ==============================================================================

const crypto = require('crypto');
const logger = require('../../utils/logger');
const { sleep, randomDelay } = require('../../utils/delay');
const { validateShopeeImageUrl } = require('../../utils/url_validator');

const GLOBAL_SEND_INTERVAL_MS = 15 * 60 * 1000;

function similarProductTitles(first, second) {
  const tokens = title => new Set(String(title || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().match(/[a-z0-9]+/g)?.filter(word => word.length > 2) || []);
  const left = tokens(first);
  const right = tokens(second);
  if (left.size < 3 || right.size < 3) return false;
  const common = [...left].filter(word => right.has(word)).length;
  return common / Math.max(left.size, right.size) >= 0.75;
}

function isPermanentSendError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('jid') ||
    msg.includes('fonte de imagem inválida') ||
    msg.includes('não permitido') ||
    msg.includes('not-authorized') ||
    msg.includes('forbidden') ||
    msg.includes('vazio')
  );
}

// Chave estável produto+destino: repetir a mesma importação/conversão não
// duplica, mesmo com ID de oferta novo. Sem Date.now() em nenhuma chave.
function stableIdempotencyKey({ idempotencyKey = null, shopId = null, itemId = null, offerId = null, destinationJid, text = '' } = {}) {
  let key;
  if (idempotencyKey) {
    key = String(idempotencyKey);
  } else if (shopId && itemId) {
    key = `produto:${shopId}:${itemId}:${destinationJid}`;
  } else if (offerId) {
    key = `oferta:${offerId}:${destinationJid}`;
  } else {
    const hash = crypto.createHash('sha256')
      .update(`${destinationJid}|${text}`)
      .digest('hex')
      .slice(0, 48);
    key = `manual:${hash}:${destinationJid}`;
  }
  // idempotency_key é VARCHAR(128): chave longa vira hash estável.
  if (key.length > 120) {
    const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 48);
    key = `produto:sha256:${hash}`;
  }
  return key;
}

class MessageDispatcher {
  constructor({
    repository,
    redis,
    whatsapp,
    config = {},
    now = null,
  } = {}) {
    this.repository = repository;
    this.redis = redis;
    this.whatsapp = whatsapp;
    // Padrão 15 min. Valor menor só se passado explicitamente (testes
    // isolados); a configuração de produção tem piso de 15 min.
    this.globalSendIntervalMs = config.globalSendIntervalMs === undefined
      ? GLOBAL_SEND_INTERVAL_MS
      : Math.max(0, Number(config.globalSendIntervalMs) || 0);
    this.typingMinMs = Number(config.typingDelayMinMs) || 2000;
    this.typingMaxMs = Number(config.typingDelayMaxMs) || 5000;
    this.checkIntervalMs = Number(config.queueCheckIntervalMs) || 5000;
    this.maxAttempts = Number(config.maxAttempts) || 3;
    this._now = typeof now === 'function' ? now : () => Date.now();

    this._running = false;
    this._loopPromise = null;
    this._globalBusy = false;
    this._wakeSleep = null;
  }

  async init() {
    const recovered = await this.repository.recoverStaleProcessingJobs(this._now());
    if (recovered > 0) {
      logger.warn(`[FILA] ${recovered} tarefa(s) nunca submetida(s) recuperada(s) após reinicialização.`);
    }
    return recovered;
  }

  // Acorda o loop que dorme até o próximo envio (novo job enfileirado).
  wake() {
    if (this._wakeSleep) this._wakeSleep();
  }

  async enqueue({ offerId = null, destinationJid, text, imageUrl = '', imageBase64 = '', idempotencyKey = null, shopId = null, itemId = null, origin = '', scheduledAt = null }) {
    const key = stableIdempotencyKey({ idempotencyKey, shopId, itemId, offerId, destinationJid, text });
    const job = await this.repository.enqueueJob({
      idempotencyKey: key,
      offerId,
      destinationJid,
      payload: {
        text,
        imageUrl: imageUrl || '',
        imageBase64: imageBase64 || '',
        origin: origin || '',
      },
      maxAttempts: this.maxAttempts,
      nextAttemptAt: scheduledAt,
      nowMs: this._now(),
    });
    this.wake();
    return job;
  }

  // Importação em lote: agenda cada item novo espaçado pelo intervalo global
  // a partir do primeiro horário livre. Não envia nada e repetir o mesmo
  // lote insere 0 duplicados (chave estável produto+destino).
  async importBatch(items = [], { startAt = null } = {}) {
    const prepared = items.map((item) => {
      if (!item?.destinationJid || !String(item.text || '').trim()) {
        throw new Error('Item de importação sem destino ou texto.');
      }
      return {
        idempotencyKey: stableIdempotencyKey({
          idempotencyKey: item.idempotencyKey || null,
          shopId: item.shopId || null,
          itemId: item.itemId || null,
          offerId: item.offerId || null,
          destinationJid: item.destinationJid,
          text: item.text,
        }),
        offerId: item.offerId || null,
        destinationJid: item.destinationJid,
        payload: {
          text: item.text,
          imageUrl: item.imageUrl || '',
          imageBase64: item.imageBase64 || '',
          origin: item.origin || 'import',
        },
        maxAttempts: this.maxAttempts,
      };
    });
    const earliestAtMs = startAt ? Date.parse(startAt) : null;
    const summary = await this.repository.enqueueJobsSpaced(prepared, {
      intervalMs: this.globalSendIntervalMs,
      nowMs: this._now(),
      earliestAtMs: Number.isFinite(earliestAtMs) ? earliestAtMs : null,
    });
    logger.info(
      `[FILA] Importação agendada: ${summary.insertedCount} novo(s), ${summary.duplicateCount} duplicado(s), ` +
      `de ${summary.firstScheduledAt || '-'} até ${summary.lastScheduledAt || '-'} ` +
      `(1 a cada ${Math.round(summary.intervalMs / 60000)} min).`
    );
    this.wake();
    return summary;
  }

  async processSingleJob(job, { skipDelay = false } = {}) {
    // Trava local: um único envio em andamento no processo inteiro.
    // skipDelay só pula a pausa de digitação; nunca pula a trava global.
    if (this._globalBusy) {
      return { skipped: true, reason: 'global_busy' };
    }
    this._globalBusy = true;
    const dest = job.destination_jid;
    const destLockKey = `lock:queue_dest:${dest}`;
    const lockToken = `${process.pid}-${Date.now()}-${job.id}`;
    let claimed = null;
    let reserved = false;
    try {
      if (this.redis) {
        const acquired = await this.redis.setIfAbsent(destLockKey, lockToken, 90);
        if (!acquired) {
          return { skipped: true, reason: 'redis_dest_locked' };
        }
      }

      // Trava global no banco: qualquer origem, qualquer destino.
      const claim = await this.repository.claimJobForSend(job.id, {
        intervalMs: this.globalSendIntervalMs,
        nowMs: this._now(),
      });
      if (!claim.claimed) {
        return { skipped: true, reason: claim.reason || 'global_interval', nextAttemptAt: claim.nextAttemptAt || null };
      }
      claimed = claim.claimed;
      const payload = claimed.payload_json || {};
      const origin = payload.origin || '';

      if (claimed.offer_id && (origin === 'hunter' || origin === 'import' || claimed.idempotency_key?.startsWith('hunter:'))) {
        const isReuse = claimed.idempotency_key?.startsWith('hunter:reuso:');
        const since = isReuse ? new Date(this._now() - 7 * 24 * 60 * 60 * 1000).toISOString() : null;
        const titles = await this.repository.getOfferTitlesForDestination(claimed.offer_id, dest, claimed.id, { since });
        if ((isReuse && titles.sameProduct) || (titles.title && titles.previous.some(title => similarProductTitles(titles.title, title)))) {
          await this.repository.markJobFailed(claimed.id, {
            errorMessage: 'Produto semelhante já enviado ou aguardando confirmação neste grupo.',
            permanent: true,
            nowMs: this._now(),
          });
          return { skipped: true, reason: 'similar_product' };
        }
      }

      const text = String(payload.text || '').trim();
      const blockedTerms = await this.repository.getSetting('blocked_product_terms', []);
      if (blockedTerms.some(term => term && text.toLowerCase().includes(String(term).toLowerCase()))) {
        await this.repository.markJobFailed(claimed.id, {
          errorMessage: 'Produto bloqueado pela proprietária.',
          permanent: true,
          nowMs: this._now(),
        });
        return { skipped: true, reason: 'blocked_product' };
      }

      if (!text) {
        await this.repository.markJobFailed(claimed.id, {
          errorMessage: 'Texto da oferta vazio.',
          permanent: true,
          nowMs: this._now(),
        });
        return { sent: false, permanent: true };
      }

      if (!skipDelay && this.typingMaxMs > 0) {
        const typingMs = await randomDelay(this.typingMinMs, this.typingMaxMs);
        await this.whatsapp.sendTyping(dest, Math.min(typingMs, 3000));
      }

      // Imagem inválida é descartada antes da submissão (vai só texto);
      // nunca há segundo envio de reserva depois de submeter.
      const image = payload.imageBase64
        ? Buffer.from(payload.imageBase64, 'base64')
        : validateShopeeImageUrl(payload.imageUrl || '');

      const prepare = typeof this.whatsapp?.prepareMessage === 'function'
        ? this.whatsapp.prepareMessage.bind(this.whatsapp)
        : (dest.endsWith('@g.us') && typeof this.whatsapp?.prepareGroupText === 'function'
          ? this.whatsapp.prepareGroupText.bind(this.whatsapp)
          : null);
      if (!prepare) {
        await this.repository.markJobFailed(claimed.id, {
          errorMessage: 'WhatsApp sem reserva de mensagem; envio bloqueado para não duplicar.',
          permanent: true,
          nowMs: this._now(),
        });
        return { sent: false, permanent: true };
      }

      // Falha ao preparar é pré-submissão: nada saiu, pode tentar de novo.
      const submission = await prepare(dest, image);
      reserved = await this.repository.reserveWhatsAppMessage(claimed.id, submission.messageId, {
        intervalMs: this.globalSendIntervalMs,
        nowMs: this._now(),
      });
      if (!reserved) {
        // Trava global fechou entre reivindicar e reservar (outra instância
        // enviou): o repositório já reagendou o job sem consumir tentativa.
        return { skipped: true, reason: 'global_interval' };
      }
      try {
        await submission.send(text);
      } catch (err) {
        // Resultado incerto: pode ter saído. Fica aguardando recibo e
        // nunca é reenviado automaticamente.
        logger.warn(`[FILA] Resultado incerto no envio #${claimed.id}: ${err.message}`);
      }
      logger.info(`[FILA] Envio submetido para ${dest} (job #${claimed.id}, origem ${origin || 'manual'}); próximo só após o intervalo global.`);
      return { submitted: true, messageId: submission.messageId };
    } catch (err) {
      if (reserved) {
        logger.warn(`[FILA] Erro após reserva no job #${job.id}; mantido aguardando recibo, sem reenvio: ${err.message}`);
        return { submitted: true, uncertain: true };
      }
      if (!claimed) {
        // Falha antes de reivindicar (ex.: banco/Redis): não mexe no job.
        logger.error(`[FILA] Erro antes de reivindicar o job #${job.id}: ${err.message}`);
        return { sent: false, error: err.message, permanent: false };
      }
      const permanent = isPermanentSendError(err);
      const attempt = claimed.attempts || (job.attempts || 0) + 1;
      const backoffMs = Math.pow(attempt, 2) * 10000;
      await this.repository.markJobFailed(job.id, {
        errorMessage: err.message,
        permanent,
        retryDelayMs: backoffMs,
        nowMs: this._now(),
      });
      logger.error(`[FILA] Falha pré-submissão no job #${job.id} (${permanent ? 'permanente' : 'temporário'}): ${err.message}`);
      return { sent: false, error: err.message, permanent };
    } finally {
      this._globalBusy = false;
      if (this.redis) {
        await this.redis.deleteIfEquals(destLockKey, lockToken).catch(() => {});
      }
    }
  }

  async processPendingBatch({ skipDelay = false } = {}) {
    if (!this.whatsapp || this.whatsapp.status !== 'CONNECTED') {
      // Sem WhatsApp não toca o banco: dorme 60s e confere de novo.
      return { processed: 0, reason: 'whatsapp_disconnected', sleepMs: 60 * 1000 };
    }
    // Um único job por rodada no serviço inteiro (não um por destino).
    const ready = await this.repository.listReadyJobsByDestination(1, this._now());
    if (!ready.length) {
      // Nada pronto: dorme até o próximo horário agendado (teto 15 min),
      // sem consultar o banco de minuto em minuto. O Neon suspende.
      const nextAt = typeof this.repository.nextQueueAttemptAt === 'function'
        ? await this.repository.nextQueueAttemptAt()
        : null;
      const nextMs = nextAt ? Date.parse(nextAt) : NaN;
      const untilMs = Number.isFinite(nextMs) ? nextMs - this._now() : 15 * 60 * 1000;
      const sleepMs = Math.min(Math.max(untilMs, this.checkIntervalMs), 15 * 60 * 1000);
      return { processed: 0, reason: 'queue_empty_until', nextAttemptAt: nextAt, sleepMs };
    }
    const res = await this.processSingleJob(ready[0], { skipDelay });
    let sleepMs = this.checkIntervalMs;
    if (res.nextAttemptAt) {
      const untilMs = Date.parse(res.nextAttemptAt) - this._now();
      if (Number.isFinite(untilMs)) {
        sleepMs = Math.min(Math.max(untilMs, this.checkIntervalMs), 15 * 60 * 1000);
      }
    } else if (res.submitted) {
      // Enviou: próximo só depois da trava global; dorme até lá.
      sleepMs = Math.max(this.globalSendIntervalMs, this.checkIntervalMs);
    }
    return { processed: res.skipped ? 0 : 1, sleepMs, ...res };
  }

  _sleepInterruptible(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this._wakeSleep = null; resolve(); }, ms);
      if (typeof timer.unref === 'function') timer.unref();
      this._wakeSleep = () => { clearTimeout(timer); this._wakeSleep = null; resolve(); };
    });
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._loopPromise = this._runLoop();
    logger.info('[FILA] Processador com trava global iniciado (1 envio por intervalo).');
  }

  async _runLoop() {
    while (this._running) {
      let sleepMs = this.checkIntervalMs;
      try {
        const res = await this.processPendingBatch({ skipDelay: false });
        if (Number.isFinite(res?.sleepMs) && res.sleepMs > 0) sleepMs = res.sleepMs;
      } catch (err) {
        logger.error('[FILA] Erro no loop da fila:', err.message);
        sleepMs = Math.max(this.checkIntervalMs, 30 * 1000);
      }
      if (!this._running) break;
      await this._sleepInterruptible(sleepMs);
    }
  }

  async stop() {
    this._running = false;
    this.wake();
    if (this._loopPromise) {
      await Promise.race([this._loopPromise, sleep(3000)]);
      this._loopPromise = null;
    }
    logger.info('[FILA] Processador encerrado com segurança.');
  }
}

module.exports = { MessageDispatcher, isPermanentSendError, similarProductTitles, stableIdempotencyKey, GLOBAL_SEND_INTERVAL_MS };
