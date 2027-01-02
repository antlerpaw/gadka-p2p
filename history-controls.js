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
