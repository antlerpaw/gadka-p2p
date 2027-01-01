const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

export function cleanString(value, maxLength) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(CONTROL_CHARS, '').trim().slice(0, maxLength).trim();
  return cleaned || null;
}

function cleanPeerId(value, maxLength) {
  if (typeof value !== 'string' || CONTROL_CHARS.test(value)) return null;
  CONTROL_CHARS.lastIndex = 0;
  return cleanString(value, maxLength);
}

export function formatTime(timestamp, locale = undefined) {
  if (!Number.isFinite(timestamp)) return '';
  return new Date(timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

export function createChatCore(options = {}) {
  const config = {
    maxNickLength: options.maxNickLength ?? 24,
    maxTextLength: options.maxTextLength ?? 2000,
    maxPeerIdLength: options.maxPeerIdLength ?? 256,
    maxAgeMs: options.maxAgeMs ?? 5 * 60_000,
    futureToleranceMs: options.futureToleranceMs ?? 30_000,
    rateWindowMs: options.rateWindowMs ?? 10_000,
    maxMessagesPerWindow: options.maxMessagesPerWindow ?? 8,
    presenceTimeoutMs: options.presenceTimeoutMs ?? 30_000,
    outboxMaxSize: options.outboxMaxSize ?? 100,
    outboxMaxAgeMs: options.outboxMaxAgeMs ?? 24 * 60 * 60_000,
    outboxBaseDelayMs: options.outboxBaseDelayMs ?? 1000,
    outboxMaxDelayMs: options.outboxMaxDelayMs ?? 60_000,
    historyMaxSize: options.historyMaxSize ?? 500,
    now: options.now ?? (() => Date.now()),
  };
  const seen = new Map();
  const rates = new Map();
  const peers = new Map();
  const outbox = new Map();
  const history = [];

  function historyId(message, kind) {
    // Stable across exports/imports so merging the same archive is idempotent.
    return `${kind}:${message.ts}:${message.nick}:${message.text}`;
  }

  function normalizeHistoryEntry(data, kind) {
    const message = validateMessage(data);
    if (!message || !['message', 'system'].includes(kind)) return null;
    return { ...message, kind, id: historyId(message, kind) };
  }

  function uniqueHistory(entries) {
    const byId = new Map();
    for (const entry of entries) {
      const normalized = normalizeHistoryEntry(entry, entry.kind);
      if (normalized) byId.set(normalized.id, normalized);
    }
    return [...byId.values()].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
  }

  function addHistory(data, kind = 'message') {
    const entry = normalizeHistoryEntry(data, kind);
    if (!entry) return null;
    if (history.some(item => item.id === entry.id)) return { ...entry };
    history.push(entry);
    history.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    if (history.length > config.historyMaxSize) history.splice(0, history.length - config.historyMaxSize);
    return { ...entry };
  }

  function listHistory({ query = '', nick = '', since = -Infinity, until = Infinity, limit = config.historyMaxSize } = {}) {
    const search = typeof query === 'string' ? query.trim().toLocaleLowerCase() : '';
    const author = typeof nick === 'string' ? nick.trim().toLocaleLowerCase() : '';
    const safeLimit = Number.isInteger(limit) && limit >= 0 ? limit : config.historyMaxSize;
    return history.filter(item => item.ts >= since && item.ts <= until &&
      (!author || item.nick.toLocaleLowerCase() === author) &&
      (!search || item.nick.toLocaleLowerCase().includes(search) || item.text.toLocaleLowerCase().includes(search)))
      .slice(-safeLimit).map(item => ({ ...item }));
  }

  function exportHistory() {
    return JSON.stringify({ format: 'gadka-p2p-history', version: 2, messages: history });
  }

  function importHistory(serialized, { replace = false } = {}) {
    if (typeof serialized !== 'string' || serialized.length > 2_000_000) return { ok: false, reason: 'invalid' };
    let parsed;
    try { parsed = JSON.parse(serialized); } catch { return { ok: false, reason: 'invalid' }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.format !== 'gadka-p2p-history' ||
      ![1, 2].includes(parsed.version) || !Array.isArray(parsed.messages) || parsed.messages.length > 10_000) {
      return { ok: false, reason: 'invalid' };
    }
    const incoming = [];
    for (const raw of parsed.messages) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !['message', 'system'].includes(raw.kind)) return { ok: false, reason: 'invalid' };
      const entry = normalizeHistoryEntry(raw, raw.kind);
      if (!entry || (raw.id !== undefined && raw.id !== historyId(entry, entry.kind))) return { ok: false, reason: 'invalid' };
      incoming.push(entry);
    }
    const next = uniqueHistory(replace ? incoming : [...history, ...incoming]);
    history.splice(0, history.length, ...next.slice(-config.historyMaxSize));
    return { ok: true, imported: incoming.length, size: history.length };
  }

  function loadHistory(serialized) { return importHistory(serialized, { replace: true }); }
  function mergeHistory(serialized) { return importHistory(serialized); }

  function clearHistory() { const count = history.length; history.length = 0; return count; }

  function pruneOutbox(now = config.now()) {
    const expired = [];
    for (const [id, item] of outbox) {
      if (now - item.queuedAt >= config.outboxMaxAgeMs) {
        outbox.delete(id);
        expired.push(id);
      }
    }
    return expired;
  }

  function enqueueMessage(messageId, data, send) {
    const id = cleanPeerId(messageId, config.maxPeerIdLength);
    if (!id || typeof send !== 'function') return { ok: false, reason: 'invalid' };
    pruneOutbox();
    if (outbox.has(id)) return { ok: false, reason: 'duplicate' };
    if (outbox.size >= config.outboxMaxSize) return { ok: false, reason: 'full' };
    // Validate against the same shape, length, and timestamp rules as inbound messages.
    const message = validateMessage(data);
    if (!message) return { ok: false, reason: 'invalid' };
    outbox.set(id, { id, message, send, queuedAt: config.now(), attempts: 0, nextAttemptAt: config.now() });
    return { ok: true, id };
  }

  function validateMessage(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const nick = cleanString(data.nick, config.maxNickLength);
    const text = cleanString(data.text, config.maxTextLength);
    const ts = data.ts;
    const now = config.now();
    if (!nick || !text || typeof ts !== 'number' || !Number.isFinite(ts)) return null;
    if (ts > now + config.futureToleranceMs || ts < now - config.maxAgeMs) return null;
    return { nick, text, ts };
  }

  async function flushOutbox(sendOverride) {
    const now = config.now();
    const expired = pruneOutbox(now);
    const results = [];
    for (const item of outbox.values()) {
      if (item.nextAttemptAt > now) continue;
      const send = sendOverride || item.send;
      try {
        const result = await send(item.message, item.id);
        if (result === false) throw new Error('send failed');
        outbox.delete(item.id);
        results.push({ id: item.id, status: 'sent' });
      } catch {
        item.attempts += 1;
        const delay = Math.min(config.outboxMaxDelayMs, config.outboxBaseDelayMs * 2 ** (item.attempts - 1));
        item.nextAttemptAt = config.now() + delay;
        results.push({ id: item.id, status: 'retry', attempts: item.attempts, nextAttemptAt: item.nextAttemptAt });
      }
    }
    return { results, expired };
  }

  function listOutbox() {
    pruneOutbox();
    return [...outbox.values()].map(({ id, message, queuedAt, attempts, nextAttemptAt }) => ({
      id, message: { ...message }, queuedAt, attempts, nextAttemptAt,
    }));
  }

  function removeOutboxMessage(messageId) { return outbox.delete(messageId); }

  function acceptMessage(data, peerId) {
    const now = config.now();
    const id = cleanPeerId(peerId, config.maxPeerIdLength);
    if (!id) return null;
    const message = validateMessage(data);
    if (!message) return null;
    const { ts } = message;

    const key = `${id}\u0000${ts}`;
    if (seen.has(key)) return null;
    const cutoff = now - config.rateWindowMs;
    const bucket = (rates.get(id) || []).filter(time => time > cutoff);
    if (bucket.length >= config.maxMessagesPerWindow) {
      rates.set(id, bucket);
      return null;
    }
    bucket.push(now);
    rates.set(id, bucket);
    seen.set(key, now);
    for (const [seenKey, seenAt] of seen) if (seenAt < now - config.maxAgeMs) seen.delete(seenKey);
    return message;
  }

  function updatePresence(data, peerId) {
    const id = cleanPeerId(peerId, config.maxPeerIdLength);
    if (!id || !data || typeof data !== 'object' || Array.isArray(data)) return null;
    const nick = cleanString(data.nick, config.maxNickLength) || 'guest';
    const peer = { id, nick, lastSeen: config.now() };
    peers.set(id, peer);
    return { ...peer };
  }

  function expirePresence(now = config.now()) {
    const expired = [];
    for (const [id, peer] of peers) {
      if (now - peer.lastSeen >= config.presenceTimeoutMs) {
        expired.push({ ...peer });
        peers.delete(id);
      }
    }
    return expired;
  }

  function removePeer(peerId) { return peers.delete(peerId); }
  function listPeers() { return [...peers.values()].map(peer => ({ ...peer })); }

  return {
    acceptMessage, updatePresence, expirePresence, removePeer, listPeers,
    enqueueMessage, flushOutbox, listOutbox, removeOutboxMessage,
    addHistory, listHistory, exportHistory, importHistory, loadHistory, mergeHistory, clearHistory,
  };
}
