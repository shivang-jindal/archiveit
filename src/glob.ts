/**
 * Minimal glob support for --exclude: `*`, `**` and `?`.
 *
 * A pattern containing `/` is matched against the whole entry path; a pattern
 * without `/` is matched against every path segment, so `*.log` also excludes
 * `deep/nested/error.log`.
 */
export function globToRegExp(pattern: string): RegExp {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/') {
          i++;
          source += '(?:[^/]+/)*';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (ch === '?') {
      source += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      source += `\\${ch}`;
    } else {
      source += ch;
    }
  }
  return new RegExp(`^${source}$`, 'u');
}

export interface Excluder {
  /** True when the archive entry name should be skipped. */
  (entryName: string): boolean;
}

export function createExcluder(patterns: readonly string[]): Excluder {
  const matchers = patterns.map((pattern) => ({
    regex: globToRegExp(pattern),
    perSegment: !pattern.includes('/'),
  }));
  return (entryName: string) => {
    if (matchers.length === 0) return false;
    const segments = entryName.split('/');
    return matchers.some(({ regex, perSegment }) =>
      perSegment ? segments.some((segment) => regex.test(segment)) : regex.test(entryName),
    );
  };
}
