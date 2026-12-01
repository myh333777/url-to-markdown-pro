// Keep bad input/content quality distinct from unavailable upstream providers.
function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  return a === 10
    || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
    || a >= 224
    || a === 0;
}

function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === 'metadata.google.internal'
  ) {
    return true;
  }
  if (isPrivateIpv4(host)) return true;
  if (host === '::' || host === '::1') return true;
  if (/^(?:(?:0*:){1,5}|::)ffff:/i.test(host)) return true;
  if (host.includes(':') && /^(?:fc|fd|fe8|fe9|fea|feb)/i.test(host.replace(/:/g, ''))) return true;
  return false;
}

export function validateArticleUrl(value: string, base?: URL): URL {
  let url: URL;
  try {
    url = base ? new URL(value, base) : new URL(value);
  } catch {
    throw new TypeError('Invalid article URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new TypeError('Invalid article URL protocol');
  }
  if (url.username || url.password) {
    throw new TypeError('Invalid article URL credentials');
  }
  if (isPrivateHostname(url.hostname)) {
    throw new TypeError('Invalid article URL host: private network addresses are not allowed');
  }
  return url;
}

export function classifyConversionError(error: unknown): { status: number; code: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (/^Invalid article URL/.test(message)) return { status: 400, code: 'INVALID_URL' };
  if (!/^All strategies failed/i.test(message) && /exceeds size limit|too large/i.test(message)) return { status: 413, code: 'CONTENT_TOO_LARGE' };
  if ((error instanceof Error && error.name === 'ContentQualityError') || /Extracted content failed quality check/.test(message)) {
    return { status: 422, code: 'CONTENT_QUALITY_FAILED' };
  }
  if (/fetch|upstream|strategies failed|timeout|timed out|HTTP\s+\d{3}|API error|aborted|Too many redirects/i.test(message)) {
    return { status: 502, code: 'UPSTREAM_FETCH_FAILED' };
  }
  return { status: 500, code: 'CONVERSION_FAILED' };
}
