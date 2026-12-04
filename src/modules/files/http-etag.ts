export function matchesIfNoneMatch(
  header: string | undefined,
  etag: string,
): boolean {
  if (!header) return false;
  const value = header.trim();
  if (value === '*') return true;
  let index = 0;
  let matched = false;
  while (index < value.length) {
    while (value[index] === ' ' || value[index] === '\t') index++;
    if (value.startsWith('W/', index)) index += 2;
    if (value[index] !== '"') return false;
    const start = index++;
    while (index < value.length && value[index] !== '"') index++;
    if (index >= value.length) return false;
    const candidate = value.slice(start, ++index);
    if (candidate === etag) matched = true;
    while (value[index] === ' ' || value[index] === '\t') index++;
    if (index === value.length) break;
    if (value[index++] !== ',' || index === value.length) return false;
  }
  return matched;
}
