import { classifyConversionError, validateArticleUrl } from './conversion-error.ts';
function assert(value: unknown): asserts value { if (!value) throw new Error('assertion failed'); }
Deno.test('bad URLs fail before any network access', () => {
  for (const url of [
    'not a url',
    'file:///tmp/article',
    'ftp://example.org/a',
    'http://127.0.0.1/secret',
    'http://localhost./admin',
    'http://169.254.169.254/latest/meta-data',
    'http://10.0.0.1/internal',
    'http://172.16.0.1/internal',
    'http://192.168.1.1/internal',
    'http://100.64.0.1/internal',
    'http://[::1]/a',
    'http://[fd00::1]/a',
    'http://[::ffff:127.0.0.1]/a',
    'https://user:pass@example.org/a',
  ]) {
    let failure;
    try { validateArticleUrl(url); } catch (error) { failure = classifyConversionError(error); }
    assert(failure?.status === 400 && failure.code === 'INVALID_URL');
  }
  validateArticleUrl('https://example.org/a');
  validateArticleUrl('https://fda.gov/news/article');
  validateArticleUrl('https://[2001:db8:ffff::1]/a');
  validateArticleUrl('https://[::ffff:8.8.8.8]/a');
});
Deno.test('quality rejection is not an upstream authentication failure', () => {
  const error = new Error('Extracted content failed quality check (score 0)'); error.name = 'ContentQualityError';
  assert(classifyConversionError(error).status === 422);
  assert(classifyConversionError(new Error('Response exceeds size limit (5242880 bytes)')).status === 413);
  assert(classifyConversionError(new Error('All strategies failed. HTTP 403')).status === 502);
  assert(classifyConversionError(new Error('All strategies failed. Attempts: direct: Response exceeds size limit')).status === 502);
  assert(classifyConversionError(new Error('Unexpected parser failure')).status === 500);
});
