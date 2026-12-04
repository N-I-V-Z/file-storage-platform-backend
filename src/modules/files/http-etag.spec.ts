import { matchesIfNoneMatch } from './http-etag.js';

describe('If-None-Match', () => {
  const etag = '"0123456789abcdef"';

  it('accepts weak validators and a wildcard', () => {
    expect(matchesIfNoneMatch(`"other", W/${etag}`, etag)).toBe(true);
    expect(matchesIfNoneMatch('*', etag)).toBe(true);
  });

  it('does not split an opaque validator containing a comma', () => {
    expect(matchesIfNoneMatch(`"opaque,${etag}`, etag)).toBe(false);
    expect(matchesIfNoneMatch(`"opaque,part", ${etag}`, etag)).toBe(true);
    expect(matchesIfNoneMatch('"other", malformed', etag)).toBe(false);
  });
});
