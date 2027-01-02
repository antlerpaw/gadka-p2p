export function clearLocalHistory({ core, storage, storageKey, confirm }) {
  if (!confirm('Delete all local message history from this browser? This cannot be undone.')) return 'cancelled';
  try {
    storage.removeItem(storageKey);
  } catch {
    return 'storage-error';
  }
  core.clearHistory();
  return 'cleared';
}

// Date inputs describe inclusive calendar days in the browser's local timezone.
export function exportHistoryByDate(core, from, to) {
  function boundary(value, nextDay = false) {
    if (!value) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) throw new RangeError('Invalid date');
    const [, year, month, day] = match.map(Number);
    const date = new Date(0);
    date.setFullYear(year, month - 1, day);
    date.setHours(0, 0, 0, 0);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) throw new RangeError('Invalid date');
    if (nextDay) date.setDate(date.getDate() + 1);
    return date.getTime();
  }
  const start = boundary(from), end = boundary(to, true);
  if (start !== null && end !== null && start >= end) throw new RangeError('Invalid date range');
  const messages = core.listHistory().filter(item => (start === null || item.ts >= start) && (end === null || item.ts < end));
  return JSON.stringify({ format: 'gadka-p2p-history', version: 2, messages });
}
