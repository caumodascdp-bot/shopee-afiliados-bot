// ==============================================================================
// Persistência Criptografada de Sessão Baileys no Neon PostgreSQL
// Garante durabilidade no Render (disco efêmero), criptografia AES-256-GCM em
// repouso, atualização atômica sequenciada por mutex e isolamento total do TITAN
// ==============================================================================

const logger = require('../../utils/logger');

function getBaileysAuthHelpers() {
  const b = require('@whiskeysockets/baileys');
  return {
    initAuthCreds: b.initAuthCreds,
    BufferJSON: b.BufferJSON,
    proto: b.proto,
  };
}

// Pendências agrupadas por sessão: nova instância no mesmo processo
// descarrega o que a anterior ainda não gravou antes de ler o banco.
const pendingFlushBySession = new Map();

async function usePostgresAuthState({
  repository,
  cryptoHelper,
  encryptionKey,
  sessionId = 'shopee_principal',
  isProduction = false,
  baileysHelpers = null,
} = {}) {
  if (!repository) throw new Error('Repository obrigatório para persistência Baileys.');
  if (!cryptoHelper) throw new Error('CryptoHelper obrigatório para persistência Baileys.');
  if (isProduction && (!encryptionKey || String(encryptionKey).trim().length < 16)) {
    throw new Error('SESSION_ENCRYPTION_KEY obrigatória em produção para proteger a sessão Baileys.');
  }

  const { initAuthCreds, BufferJSON, proto } = baileysHelpers || getBaileysAuthHelpers();

  // Gravações agrupadas: o Baileys pede salvar sessão toda hora; juntar
  // 45s de mudanças numa gravação só deixa o Neon dormir entre envios.
  // Pareamento novo (primeira vez autenticado) grava na hora.
  const pendingEntries = new Map();
  let flushTimer = null;
  let wasAuthenticated = false;

  // Mutex simples para serializar gravações concorrentes de chaves do Baileys
  let writeMutex = Promise.resolve();
  const enqueueWrite = (fn) => {
    const next = writeMutex.then(fn, fn);
    writeMutex = next.catch(() => {});
    return next;
  };

  function encodeEntry(obj, keyType, keyId) {
    const serializedWithBuffers = JSON.stringify(obj, BufferJSON.replacer);
    const aad = `baileys:${sessionId}:${keyType}:${keyId}`;
    return cryptoHelper.encryptJson({ v: serializedWithBuffers }, encryptionKey, aad, { isProduction });
  }

  function decodeEntry(encryptedPayload, keyType, keyId) {
    const aad = `baileys:${sessionId}:${keyType}:${keyId}`;
    const decrypted = cryptoHelper.decryptJson(encryptedPayload, encryptionKey, aad, { isProduction });
    if (!decrypted || typeof decrypted.v !== 'string') {
      throw new Error('Conteúdo de sessão Baileys inválido após descriptografia.');
    }
    return JSON.parse(decrypted.v, BufferJSON.reviver);
  }

  async function readData(keyType, keyId) {
    const row = await repository.getBaileysAuthEntry(sessionId, keyType, keyId);
    if (!row || !row.payload_encrypted) return null;
    try {
      return decodeEntry(row.payload_encrypted, keyType, keyId);
    } catch (err) {
      logger.error(`[BAILEYS-AUTH] Falha ao ler/descriptografar ${keyType}:${keyId} — ${err.message}`);
      throw new Error(`Sessão WhatsApp corrompida ou SESSION_ENCRYPTION_KEY incompatível (${keyType}:${keyId}).`);
    }
  }

  const previousFlush = pendingFlushBySession.get(sessionId);
  if (previousFlush) await previousFlush().catch(() => {});

  let creds = await readData('creds', 'main');
  if (!creds) {
    creds = initAuthCreds();
    await enqueueWrite(() =>
      repository.saveBaileysAuthEntries(sessionId, [
        {
          keyType: 'creds',
          keyId: 'main',
          payloadEncrypted: encodeEntry(creds, 'creds', 'main'),
        },
      ])
    );
  }

  wasAuthenticated = Boolean(creds?.me?.id || creds?.registered);

  async function flushPending() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!pendingEntries.size) return;
    const batch = [...pendingEntries.values()];
    pendingEntries.clear();
    await enqueueWrite(() => repository.saveBaileysAuthEntries(sessionId, batch));
  }

  function queueEntries(entries, { immediate = false } = {}) {
    for (const e of entries) pendingEntries.set(`${e.keyType}:${e.keyId}`, e);
    if (immediate) return flushPending();
    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flushPending().catch((err) =>
          logger.error('[BAILEYS-AUTH] Falha ao gravar sessão agrupada:', err.message));
      }, 45 * 1000);
      if (typeof flushTimer.unref === 'function') flushTimer.unref();
    }
    return Promise.resolve();
  }

  const state = {
    creds,
    keys: {
      get: async (type, ids) => {
        const data = {};
        await Promise.all(
          (ids || []).map(async (id) => {
            let value = await readData(type, id);
            if (type === 'app-state-sync-key' && value && proto?.Message?.AppStateSyncKeyData) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          })
        );
        return data;
      },
      set: async (data) => {
        const batch = [];
        for (const category of Object.keys(data || {})) {
          const categoryMap = data[category] || {};
          for (const id of Object.keys(categoryMap)) {
            const value = categoryMap[id];
            if (value) {
              batch.push({
                keyType: category,
                keyId: id,
                payloadEncrypted: encodeEntry(value, category, id),
              });
            } else {
              batch.push({
                keyType: category,
                keyId: id,
                payloadEncrypted: null,
              });
            }
          }
        }
        if (batch.length > 0) {
          await queueEntries(batch);
        }
      },
    },
  };

  async function saveCreds() {
    const authenticated = Boolean(state.creds?.me?.id || state.creds?.registered);
    const immediate = authenticated && !wasAuthenticated;
    if (authenticated) wasAuthenticated = true;
    await queueEntries(
      [{
        keyType: 'creds',
        keyId: 'main',
        payloadEncrypted: encodeEntry(state.creds, 'creds', 'main'),
      }],
      { immediate }
    );
  }

  async function clearState() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    pendingEntries.clear();
    wasAuthenticated = false;
    await enqueueWrite(() => repository.clearBaileysAuthSession(sessionId));
  }

  function hasAuthenticatedCreds() {
    return Boolean(state.creds?.me?.id || state.creds?.registered);
  }

  pendingFlushBySession.set(sessionId, flushPending);

  return {
    state,
    saveCreds,
    clearState,
    hasAuthenticatedCreds,
    flushPending,
  };
}

module.exports = { usePostgresAuthState };
