export const HISTORY_FILE_MAX_BYTES = 2_000_000;

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

// CRC-32 over the UTF-8 JSON payload detects accidental corruption, not tampering.
function stateChecksum(payload) {
  let crc = 0xffffffff;
  for (const byte of new TextEncoder().encode(JSON.stringify(payload))) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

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
    if (!data || typeof data !== 'object' || Array.isArray(data) || !['message', 'system'].includes(kind)) return null;
    const nick = cleanString(data.nick, config.maxNickLength);
    const text = cleanString(data.text, config.maxTextLength);
    if (!nick || nick !== data.nick || !text || text !== data.text ||
      !Number.isFinite(data.ts) || Math.abs(data.ts) > 8.64e15) return null;
    const message = { nick, text, ts: data.ts };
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

  // State exports do not carry a shared logical clock. Resolve concurrent records
  // with a total ordering so every replica picks the same value in either order.
  function compareCanonical(left, right) {
    const a = JSON.stringify(left);
    const b = JSON.stringify(right);
    return a < b ? -1 : a > b ? 1 : 0;
  }

  function choosePeer(left, right) {
    if (left.lastSeen !== right.lastSeen) return left.lastSeen > right.lastSeen ? left : right;
    return compareCanonical(left, right) >= 0 ? left : right;
  }

  function chooseOutbox(left, right) {
    if (left.queuedAt !== right.queuedAt) return left.queuedAt > right.queuedAt ? left : right;
    if (left.attempts !== right.attempts) return left.attempts > right.attempts ? left : right;
    if (left.nextAttemptAt !== right.nextAttemptAt) return left.nextAttemptAt > right.nextAttemptAt ? left : right;
    return compareCanonical({ id: left.id, message: left.message, queuedAt: left.queuedAt, attempts: left.attempts, nextAttemptAt: left.nextAttemptAt },
      { id: right.id, message: right.message, queuedAt: right.queuedAt, attempts: right.attempts, nextAttemptAt: right.nextAttemptAt }) >= 0 ? left : right;
  }

  function addHistory(data, kind = 'message') {
    const message = validateMessage(data);
    const entry = message && normalizeHistoryEntry(message, kind);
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
    if (typeof serialized !== 'string' || new TextEncoder().encode(serialized).length > HISTORY_FILE_MAX_BYTES) return { ok: false, reason: 'invalid' };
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

  function exportState() {
    const payload = {
      format: 'gadka-p2p-state', version: 2, exportedAt: config.now(),
      history: JSON.parse(exportHistory()).messages,
      peers: listPeers().map(({ id, nick, lastSeen }) => ({ id, nick, lastSeen })),
      outbox: listOutbox().map(({ id, message, queuedAt, attempts, nextAttemptAt }) => ({ id, message, queuedAt, attempts, nextAttemptAt })),
    };
    return JSON.stringify({ ...payload, checksum: stateChecksum(payload) });
  }

  function importState(serialized, { replace = false } = {}) {
    const fail = reason => ({ ok: false, reason, report: `Import odrzucony: ${reason}. Stan nie został zmieniony.` });
    if (typeof serialized !== 'string' || serialized.length > 2_000_000) return fail('nieprawidłowy plik lub przekroczony limit 2 MB');
    let parsed;
    try { parsed = JSON.parse(serialized); } catch { return fail('nieprawidłowy JSON'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.format !== 'gadka-p2p-state' ||
      ![1, 2].includes(parsed.version) || !Number.isFinite(parsed.exportedAt) || !Array.isArray(parsed.history) ||
      !Array.isArray(parsed.peers) || !Array.isArray(parsed.outbox) || parsed.history.length > 10_000 ||
      parsed.peers.length > 1_000 || parsed.outbox.length > 1_000) return fail('niezgodny schemat lub limit elementów');
    if (parsed.version === 2) {
      const { checksum, ...payload } = parsed;
      try {
        if (typeof checksum !== 'string' || !/^[0-9a-f]{8}$/.test(checksum) || checksum !== stateChecksum(payload)) {
          return fail('nieprawidłowa suma kontrolna');
        }
      } catch { return fail('nieprawidłowa suma kontrolna'); }
    } else if (Object.hasOwn(parsed, 'checksum')) {
      return fail('niezgodny schemat');
    }

    const importNow = config.now();
    const incomingHistory = [];
    for (const raw of parsed.history) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !['message', 'system'].includes(raw.kind)) return fail('nieprawidłowy wpis historii');
      const entry = normalizeHistoryEntry(raw, raw.kind);
      if (!entry || (raw.id !== undefined && raw.id !== historyId(entry, entry.kind))) return fail('nieprawidłowy wpis historii');
      incomingHistory.push(entry);
    }
    const incomingPeers = new Map();
    for (const raw of parsed.peers) {
      const id = cleanPeerId(raw?.id, config.maxPeerIdLength);
      const nick = cleanString(raw?.nick, config.maxNickLength);
      if (!id || !nick || !Number.isFinite(raw?.lastSeen) || raw.lastSeen > importNow + config.futureToleranceMs || raw.lastSeen < importNow - config.maxAgeMs) return fail('nieprawidłowy peer');
      incomingPeers.set(id, { id, nick, lastSeen: raw.lastSeen });
    }
    const incomingOutbox = new Map();
    for (const raw of parsed.outbox) {
      const id = cleanPeerId(raw?.id, config.maxPeerIdLength);
      const message = validateMessage(raw?.message);
      if (!id || !message || !Number.isFinite(raw?.queuedAt) || !Number.isInteger(raw?.attempts) || raw.attempts < 0 ||
        !Number.isFinite(raw?.nextAttemptAt) || raw.queuedAt > importNow + config.futureToleranceMs ||
        importNow - raw.queuedAt >= config.outboxMaxAgeMs) return fail('nieprawidłowy lub wygasły wpis kolejki');
      incomingOutbox.set(id, { id, message, queuedAt: raw.queuedAt, attempts: raw.attempts, nextAttemptAt: raw.nextAttemptAt, send: () => false });
    }
    const nextHistory = uniqueHistory(replace ? incomingHistory : [...history, ...incomingHistory]).slice(-config.historyMaxSize);
    const conflicts = { peers: 0, outbox: 0 };
    const nextPeers = replace ? new Map(incomingPeers) : new Map(peers);
    const nextOutbox = replace ? new Map(incomingOutbox) : new Map(outbox);
    if (!replace) {
      for (const [id, peer] of incomingPeers) {
        const local = nextPeers.get(id);
        if (!local) nextPeers.set(id, peer);
        else { conflicts.peers++; nextPeers.set(id, choosePeer(local, peer)); }
      }
      for (const [id, item] of incomingOutbox) {
        const local = nextOutbox.get(id);
        if (!local) nextOutbox.set(id, item);
        else { conflicts.outbox++; nextOutbox.set(id, chooseOutbox(local, item)); }
      }
    }
    if (nextPeers.size > 1_000 || nextOutbox.size > config.outboxMaxSize) return fail('limit po scaleniu przekroczony');
    history.splice(0, history.length, ...nextHistory);
    peers.clear(); for (const [id, peer] of nextPeers) peers.set(id, peer);
    outbox.clear(); for (const [id, item] of nextOutbox) outbox.set(id, item);
    const report = `Import zakończony: historia ${incomingHistory.length}, peery ${incomingPeers.size}, kolejka ${incomingOutbox.size}; razem po imporcie ${history.length}, ${peers.size}, ${outbox.size}.`;
    return { ok: true, imported: { history: incomingHistory.length, peers: incomingPeers.size, outbox: incomingOutbox.size }, conflicts, size: { history: history.length, peers: peers.size, outbox: outbox.size }, report: `${report} Konflikty rozstrzygnięte: peery ${conflicts.peers}, kolejka ${conflicts.outbox}.` };
  }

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

  function setOutboxSender(messageId, send) {
    const item = outbox.get(messageId);
    if (!item || typeof send !== 'function') return false;
    item.send = send;
    item.nextAttemptAt = Math.min(item.nextAttemptAt, config.now());
    return true;
  }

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

  function diagnoseState(now = config.now()) {
    const peerList = [...peers.values()];
    const queue = [...outbox.values()];
    const entries = [...history];
    const stalePeers = peerList.filter(peer => now - peer.lastSeen >= config.presenceTimeoutMs);
    const expiredQueue = queue.filter(item => now - item.queuedAt >= config.outboxMaxAgeMs);
    const dueQueue = queue.filter(item => item.nextAttemptAt <= now && now - item.queuedAt < config.outboxMaxAgeMs);
    const report = {
      checkedAt: now,
      history: {
        entries: entries.length,
        oldestAt: entries.length ? entries[0].ts : null,
        newestAt: entries.length ? entries[entries.length - 1].ts : null,
      },
      peers: { total: peerList.length, stale: stalePeers.map(({ id, nick, lastSeen }) => ({ id, nick, lastSeen })) },
      outbox: { total: queue.length, due: dueQueue.map(({ id, attempts, nextAttemptAt }) => ({ id, attempts, nextAttemptAt })), expired: expiredQueue.map(({ id, queuedAt }) => ({ id, queuedAt })) },
    };
    report.summary = `Diagnostyka: historia ${report.history.entries}, peery ${report.peers.total} (nieaktualne ${stalePeers.length}), kolejka ${queue.length} (gotowe ${dueQueue.length}, wygasłe ${expiredQueue.length}).`;
    return report;
  }

  return {
    acceptMessage, updatePresence, expirePresence, removePeer, listPeers,
    enqueueMessage, flushOutbox, listOutbox, removeOutboxMessage, setOutboxSender,
    addHistory, listHistory, exportHistory, importHistory, loadHistory, mergeHistory, clearHistory,
    exportState, importState,
    diagnoseState,
  };
}
