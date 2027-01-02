// Keep offsets in the original UTF-16 string so highlighting preserves its spelling.
function foldedWithOffsets(value) {
  let folded = '';
  const offsets = [];
  let position = 0;
  for (const char of value) {
    const start = position;
    position += char.length;
    const part = char.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l');
    if (!part && offsets.length) offsets[offsets.length - 1].end = position;
    for (let i = 0; i < part.length; i++) offsets.push({ start, end: position });
    folded += part;
  }
  return { folded, offsets };
}

export function searchRanges(value, query) {
  const needle = foldedWithOffsets(query.trim()).folded;
  if (!needle) return [];
  const { folded, offsets } = foldedWithOffsets(value);
  const ranges = [];
  let position = 0;
  while ((position = folded.indexOf(needle, position)) !== -1) {
    const start = offsets[position].start;
    const end = offsets[position + needle.length - 1].end;
    const previous = ranges[ranges.length - 1];
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
    position += needle.length;
  }
  return ranges;
}

export function matchesHistory(item, query) {
  if (!foldedWithOffsets(query.trim()).folded) return true;
  return searchRanges(item.nick, query).length > 0 || searchRanges(item.text, query).length > 0;
}
