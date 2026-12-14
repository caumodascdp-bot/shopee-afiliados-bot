const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const { Repository } = require('../src/database/repository');

test('Postgres correlaciona recibo uma única vez, trava global e importação espaçada', {skip: !process.env.TEST_POSTGRES_URL}, async () => {
  const client = new Client({ connectionString: process.env.TEST_POSTGRES_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE SCHEMA delivery_test_' + process.pid);
    await client.query('SET LOCAL search_path TO delivery_test_' + process.pid);
    const migrate = file => client.query(fs.readFileSync(path.join(__dirname, '../src/database/migrations', file), 'utf8'));
    await migrate('001_initial_schema.sql');
    await client.query("INSERT INTO queue_jobs(idempotency_key,destination_jid,payload_json,status) VALUES ('old','g','{}','sent')");
    await migrate('002_group_delivery.sql');
    await migrate('003_global_send_gate.sql');
    // Já estamos dentro de uma transação de teste: withTransaction só executa.
    const repo = new Repository({pgClient:{
      isPostgresActive: () => true,
      query: client.query.bind(client),
      withTransaction: async (callback) => callback(client),
    }});
    const t0 = Date.parse('2026-12-14T12:00:00.000Z');
    const {job} = await repo.enqueueJob({idempotencyKey:'produto:7:8:g', destinationJid:'g', payload:{text:'offer'}, nowMs:t0});
    const claim = await repo.claimJobForSend(job.id, {intervalMs: 15 * 60 * 1000, nowMs: t0});
    assert.equal(claim.claimed.id, job.id);
    assert.equal(await repo.reserveWhatsAppMessage(job.id, 'id', {intervalMs: 15 * 60 * 1000, nowMs: t0}), true);
    assert.equal(await repo.recoverStaleProcessingJobs(t0), 0);
    assert.equal(await repo.recordWhatsAppReceipt('other','id'), false);
    assert.equal(await repo.recordWhatsAppReceipt('g','id', '', t0 + 60000), true);
    assert.equal(await repo.recordWhatsAppReceipt('g','id'), false);
    assert.equal((await repo.getQueueStats()).delivered, 1);
    assert.equal((await repo.getQueueStats()).sent, 1);
    assert.equal((await repo.listPublications()).length, 1);

    // Trava global no SQL: outro destino também espera 15 min do submitted_at.
    const next = await repo.enqueueJob({idempotencyKey:'produto:7:9:outro', destinationJid:'outro', payload:{text:'offer2'}, nowMs:t0});
    const blocked = await repo.claimJobForSend(next.job.id, {intervalMs: 15 * 60 * 1000, nowMs: t0 + 14 * 60 * 1000});
    assert.equal(blocked.claimed, null);
    assert.equal(blocked.reason, 'global_interval');
    assert.equal(blocked.nextAttemptAt, new Date(t0 + 15 * 60 * 1000).toISOString());

    // Importação espaçada no SQL, depois do job já agendado; repetir não duplica.
    const items = [1, 2, 3].map(i => ({
      idempotencyKey: `produto:7:${100 + i}:g`,
      destinationJid: 'g',
      payload: {text: `importado ${i}`},
    }));
    const summary = await repo.enqueueJobsSpaced(items, {intervalMs: 15 * 60 * 1000, nowMs: t0});
    assert.equal(summary.insertedCount, 3);
    assert.deepEqual(summary.results.map(r => r.scheduledAt), [
      new Date(t0 + 30 * 60 * 1000).toISOString(),
      new Date(t0 + 45 * 60 * 1000).toISOString(),
      new Date(t0 + 60 * 60 * 1000).toISOString(),
    ]);
    const again = await repo.enqueueJobsSpaced(items, {intervalMs: 15 * 60 * 1000, nowMs: t0});
    assert.equal(again.insertedCount, 0);
    assert.equal(again.duplicateCount, 3);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});
