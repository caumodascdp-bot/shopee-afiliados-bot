// Prova isolada da trava global: 1 envio total a cada 15 minutos.
// Relógio falso + timestamps exatos; nenhum envio real, nenhum lote de 500.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Repository } = require('../src/database/repository');
const { MessageDispatcher, stableIdempotencyKey, GLOBAL_SEND_INTERVAL_MS } = require('../src/services/queue/dispatcher');
const { buildConfig } = require('../src/config');

const MIN15 = 15 * 60 * 1000;
const T0 = Date.parse('2026-12-14T12:00:00.000Z');
const GROUP_A = '111111111@g.us';
const GROUP_B = '222222222@g.us';

function harness({ failSend = false, prepareDelay = false } = {}) {
  const repository = new Repository();
  let nowMs = T0;
  const submissions = [];
  let seq = 0;
  const whatsapp = {
    status: 'CONNECTED',
    async sendTyping() {},
    async prepareMessage(jid, image) {
      if (prepareDelay) await new Promise((resolve) => setImmediate(resolve));
      const messageId = `MSG_${++seq}`;
      return {
        messageId,
        async send(text) {
          submissions.push({ jid, text, image: image || null, messageId, atMs: nowMs });
          if (failSend) throw new Error('timeout incerto');
        },
      };
    },
  };
  const dispatcher = new MessageDispatcher({ repository, whatsapp, now: () => nowMs });
  return {
    repository,
    dispatcher,
    submissions,
    setNow(ms) { nowMs = ms; },
    now: () => nowMs,
  };
}

test('configuração de produção tem piso de 15 minutos na trava global', () => {
  assert.equal(GLOBAL_SEND_INTERVAL_MS, MIN15);
  assert.equal(buildConfig({}).globalSendIntervalMs, MIN15);
  assert.equal(buildConfig({ GLOBAL_SEND_INTERVAL_MINUTES: '1' }).globalSendIntervalMs, MIN15);
  assert.equal(buildConfig({ GLOBAL_SEND_INTERVAL_MINUTES: '30' }).globalSendIntervalMs, 30 * 60 * 1000);
});

test('importação agenda 10 itens espaçados de 15 em 15 minutos e repetir insere 0', async () => {
  const h = harness();
  const items = Array.from({ length: 10 }, (_, i) => ({
    shopId: '900',
    itemId: String(1000 + i),
    destinationJid: GROUP_A,
    text: `Oferta ${i} https://example.org/${i}`,
  }));
  const first = await h.dispatcher.importBatch(items);
  assert.equal(first.insertedCount, 10);
  assert.equal(first.duplicateCount, 0);
  assert.deepEqual(
    first.results.map((r) => r.scheduledAt),
    items.map((_, i) => new Date(T0 + i * MIN15).toISOString())
  );
  assert.equal(h.submissions.length, 0, 'importação só agenda, nunca dispara');

  const again = await h.dispatcher.importBatch(items);
  assert.equal(again.insertedCount, 0);
  assert.equal(again.duplicateCount, 10);
  assert.deepEqual(
    again.results.map((r) => r.scheduledAt),
    items.map((_, i) => new Date(T0 + i * MIN15).toISOString()),
    'repetir o lote não muda os horários nem duplica'
  );

  const extra = await h.dispatcher.importBatch([
    { shopId: '900', itemId: '2000', destinationJid: GROUP_A, text: 'Oferta extra' },
    { shopId: '900', itemId: '2000', destinationJid: GROUP_A, text: 'Oferta extra repetida no lote' },
    { shopId: '900', itemId: '2001', destinationJid: GROUP_B, text: 'Oferta extra 2' },
  ]);
  assert.equal(extra.insertedCount, 2);
  assert.equal(extra.duplicateCount, 1);
  assert.equal(extra.results[0].scheduledAt, new Date(T0 + 10 * MIN15).toISOString());
  assert.equal(extra.results[2].scheduledAt, new Date(T0 + 11 * MIN15).toISOString(),
    'duplicado dentro do lote não consome horário');
});

test('importação respeita envio recente e fila já pronta ao calcular o primeiro horário', async () => {
  const h = harness();
  await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'primeiro', origin: 'mirror', shopId: '1', itemId: '1' });
  await h.dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(h.submissions.length, 1);
  assert.equal(h.submissions[0].atMs, T0);

  h.setNow(T0 + 5 * 60 * 1000);
  const summary = await h.dispatcher.importBatch([
    { shopId: '1', itemId: '2', destinationJid: GROUP_B, text: 'importado 1' },
    { shopId: '1', itemId: '3', destinationJid: GROUP_B, text: 'importado 2' },
  ]);
  assert.deepEqual(summary.results.map((r) => r.scheduledAt), [
    new Date(T0 + MIN15).toISOString(),
    new Date(T0 + 2 * MIN15).toISOString(),
  ]);
});

test('trava global vale para toda origem e destino: 1 envio total a cada 15 minutos', async () => {
  const h = harness();
  await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'espelho', origin: 'mirror', shopId: '1', itemId: '10' });
  await h.dispatcher.enqueue({ destinationJid: GROUP_B, text: 'caçador', origin: 'hunter', shopId: '1', itemId: '11' });
  await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'manual sem chave' });
  await h.dispatcher.enqueue({ destinationJid: '5511988887777@s.whatsapp.net', text: 'conversor privado', origin: 'converter', shopId: '1', itemId: '12' });

  await h.dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(h.submissions.length, 1);
  assert.equal(h.submissions[0].atMs, T0);

  h.setNow(T0 + MIN15 - 1000);
  const blocked = await h.dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(h.submissions.length, 1, 'aos 14:59 nenhum segundo envio, nem para outro destino');
  assert.equal(blocked.processed, 0);
  assert.equal(blocked.reason, 'global_interval');
  assert.equal(blocked.nextAttemptAt, new Date(T0 + MIN15).toISOString());

  h.setNow(T0 + MIN15);
  await h.dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(h.submissions.length, 2);
  assert.equal(h.submissions[1].atMs, T0 + MIN15);
  assert.equal(h.submissions[1].jid, GROUP_B);

  h.setNow(T0 + 2 * MIN15);
  await h.dispatcher.processPendingBatch({ skipDelay: true });
  h.setNow(T0 + 3 * MIN15);
  await h.dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(h.submissions.length, 4);
  const gaps = h.submissions.slice(1).map((s, i) => s.atMs - h.submissions[i].atMs);
  assert.ok(gaps.every((gap) => gap >= MIN15), `intervalos: ${gaps.join(',')}`);
});

test('idempotência estável produto+destino, sem relógio na chave', async () => {
  const h = harness();
  assert.equal(
    stableIdempotencyKey({ shopId: '44', itemId: '55', destinationJid: GROUP_A }),
    `produto:44:55:${GROUP_A}`
  );
  const first = await h.dispatcher.enqueue({
    offerId: 1, shopId: '44', itemId: '55', destinationJid: GROUP_A, text: 'Oferta', origin: 'hunter',
  });
  const repeatNewOffer = await h.dispatcher.enqueue({
    offerId: 999, shopId: '44', itemId: '55', destinationJid: GROUP_A, text: 'Oferta de novo', origin: 'import',
  });
  assert.equal(first.inserted, true);
  assert.equal(repeatNewOffer.inserted, false, 'mesmo produto+destino não duplica mesmo com oferta nova');
  assert.equal(repeatNewOffer.job.id, first.job.id);

  const otherDestination = await h.dispatcher.enqueue({
    shopId: '44', itemId: '55', destinationJid: GROUP_B, text: 'Oferta', origin: 'hunter',
  });
  assert.equal(otherDestination.inserted, true);

  const manual1 = await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'texto manual' });
  h.setNow(T0 + 60 * 60 * 1000);
  const manual2 = await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'texto manual' });
  assert.equal(manual1.inserted, true);
  assert.equal(manual2.inserted, false, 'chave padrão não usa Date.now()');
});

test('recibo tardio não empurra o próximo envio e aguardando recibo não trava a fila', async () => {
  const h = harness();
  await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'um', shopId: '1', itemId: '21', origin: 'hunter' });
  await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'dois', shopId: '1', itemId: '22', origin: 'hunter' });
  await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'três', shopId: '1', itemId: '23', origin: 'hunter' });

  await h.dispatcher.processPendingBatch({ skipDelay: true });
  const firstJob = h.repository._memory.queueJobs[0];
  assert.equal(firstJob.status, 'awaiting_receipt');
  assert.equal(firstJob.submitted_at, new Date(T0).toISOString());

  // Sem recibo do primeiro, o segundo sai no horário da trava (sem rajada,
  // sem travar a fila para sempre esperando recibo).
  h.setNow(T0 + MIN15);
  await h.dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(h.submissions.length, 2);
  assert.equal(h.submissions[1].atMs, T0 + MIN15);

  // Recibo do primeiro chega 1 minuto depois do segundo envio.
  assert.equal(await h.repository.recordWhatsAppReceipt(GROUP_A, firstJob.whatsapp_message_id, '', T0 + MIN15 + 60000), true);
  assert.equal(firstJob.status, 'delivered');
  assert.equal(firstJob.submitted_at, new Date(T0).toISOString(), 'recibo não altera submitted_at');
  assert.equal(await h.repository.recordWhatsAppReceipt(GROUP_A, firstJob.whatsapp_message_id, '', T0 + MIN15 + 120000), false,
    'recibo repetido é ignorado');
  assert.equal((await h.repository.listPublications()).length, 1);

  h.setNow(T0 + 2 * MIN15);
  await h.dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(h.submissions.length, 3);
  assert.equal(h.submissions[2].atMs, T0 + 2 * MIN15, 'terceiro sai pela trava, não pelo recibo tardio');
});

test('resultado incerto e reinício nunca reenviam o mesmo job', async () => {
  const h = harness({ failSend: true });
  await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'incerto', shopId: '1', itemId: '31', origin: 'mirror' });
  const res = await h.dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(res.submitted, true);
  assert.equal(h.submissions.length, 1);
  assert.equal(h.repository._memory.queueJobs[0].status, 'awaiting_receipt');

  // Reinício: init não recoloca job incerto na fila.
  assert.equal(await h.dispatcher.init(), 0);
  h.setNow(T0 + 60 * 60 * 1000);
  await h.dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(h.submissions.length, 1, 'sem recibo, nunca repete');
  assert.equal(h.repository._memory.queueJobs[0].status, 'awaiting_receipt');
});

test('reinício: processing com ID reservado vira incerto; sem ID volta para a fila', async () => {
  const h = harness();
  const uncertain = await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'reservado', shopId: '1', itemId: '41' });
  const neverSent = await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'nunca saiu', shopId: '1', itemId: '42' });
  const uncertainJob = h.repository._memory.queueJobs.find((j) => j.id === uncertain.job.id);
  const neverSentJob = h.repository._memory.queueJobs.find((j) => j.id === neverSent.job.id);
  Object.assign(uncertainJob, {
    status: 'processing',
    whatsapp_message_id: 'MSG_RESERVADO',
    submitted_at: null,
    updated_at: new Date(T0).toISOString(),
  });
  Object.assign(neverSentJob, { status: 'processing', whatsapp_message_id: null });

  assert.equal(await h.dispatcher.init(), 1, 'só o nunca submetido volta');
  assert.equal(uncertainJob.status, 'awaiting_receipt');
  assert.equal(uncertainJob.submitted_at, new Date(T0).toISOString());
  assert.equal(neverSentJob.status, 'pending');

  h.setNow(T0 + MIN15);
  await h.dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(h.submissions.length, 1);
  assert.equal(h.submissions[0].text, 'nunca saiu');
  h.setNow(T0 + 2 * MIN15);
  await h.dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(h.submissions.length, 1, 'incerto não é reenviado depois');
});

test('dois processamentos simultâneos geram um único envio', async () => {
  const h = harness({ prepareDelay: true });
  const a = await h.dispatcher.enqueue({ destinationJid: GROUP_A, text: 'A', shopId: '1', itemId: '51' });
  const b = await h.dispatcher.enqueue({ destinationJid: GROUP_B, text: 'B', shopId: '1', itemId: '52' });
  const [ra, rb] = await Promise.all([
    h.dispatcher.processSingleJob(a.job, { skipDelay: true }),
    h.dispatcher.processSingleJob(b.job, { skipDelay: true }),
  ]);
  assert.equal(h.submissions.length, 1);
  assert.equal([ra, rb].filter((r) => r.submitted).length, 1);
  assert.equal([ra, rb].filter((r) => r.skipped).length, 1);
});

test('falha pré-submissão pode tentar de novo sem consumir a trava', async () => {
  const repository = new Repository();
  let nowMs = T0;
  let prepareCalls = 0;
  const submissions = [];
  const whatsapp = {
    status: 'CONNECTED',
    async sendTyping() {},
    async prepareMessage(jid) {
      prepareCalls++;
      if (prepareCalls === 1) throw new Error('WhatsApp desconectado.');
      return {
        messageId: 'MSG_OK',
        async send(text) { submissions.push({ jid, text, atMs: nowMs }); },
      };
    },
  };
  const dispatcher = new MessageDispatcher({ repository, whatsapp, now: () => nowMs });
  await dispatcher.enqueue({ destinationJid: GROUP_A, text: 'retry', shopId: '1', itemId: '61' });
  await dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal((await repository.getQueueStats()).failed, 1);
  assert.equal(submissions.length, 0);

  nowMs = T0 + 10000;
  repository._memory.queueJobs[0].next_attempt_at = new Date(nowMs).toISOString();
  await dispatcher.processPendingBatch({ skipDelay: true });
  assert.equal(submissions.length, 1, 'nada tinha saído, então a nova tentativa não fura a trava');
  assert.equal(repository._memory.queueJobs[0].status, 'awaiting_receipt');
});
