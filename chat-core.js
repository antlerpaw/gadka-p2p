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
    now: options.now ?? (() => Date.now()),
  };
  const seen = new Map();
  const rates = new Map();
  const peers = new Map();

  function acceptMessage(data, peerId) {
    const now = config.now();
    const id = cleanPeerId(peerId, config.maxPeerIdLength);
    if (!id || !data || typeof data !== 'object' || Array.isArray(data)) return null;
    const nick = cleanString(data.nick, config.maxNickLength);
    const text = cleanString(data.text, config.maxTextLength);
    const ts = data.ts;
    if (!nick || !text || typeof ts !== 'number' || !Number.isFinite(ts)) return null;
    if (ts > now + config.futureToleranceMs || ts < now - config.maxAgeMs) return null;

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
    return { nick, text, ts };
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

  return { acceptMessage, updatePresence, expirePresence, removePeer, listPeers };
}
