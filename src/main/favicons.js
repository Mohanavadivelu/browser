'use strict';

const { isAllowedUrl } = require('./security/navigation');

const MAX_ICON_BYTES = 256 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;

function looksLikeSafeSvg(bytes) {
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  const stripped = text.replace(/^(?:<\?xml[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*)*/i, '');
  if (!/^<svg(?=[\s/>])/i.test(stripped)) return false;
  if (/<!(?:doctype|entity)/i.test(text)) return false;
  if (/<(?:script|foreignobject)\b/i.test(text)) return false;
  if (/\bon[a-z]+\s*=/i.test(text)) return false;
  if (/javascript\s*:/i.test(text)) return false;
  return true;
}

// The image type, from the file's first bytes rather than what the server says (servers often
// send icons as application/octet-stream). SVG has no binary signature, so it needs both the
// server's type and a safe <svg> root.
function imageType(bytes, declaredType) {
  const starts = (...values) => values.every((value, i) => bytes[i] === value);
  if (starts(0x89, 0x50, 0x4E, 0x47)) return 'image/png';
  if (starts(0x00, 0x00, 0x01, 0x00)) return 'image/x-icon';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (starts(0xFF, 0xD8, 0xFF)) return 'image/jpeg';
  if (bytes.length > 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (declaredType === 'image/svg+xml' && looksLikeSafeSvg(bytes)) return 'image/svg+xml';
  return '';
}

// Reads at most `maxBytes` of the body; null if it is larger.
async function readLimited(response, maxBytes) {
  if (Number(response.headers.get('content-length')) > maxBytes) return null;
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    return buf.length <= maxBytes ? buf : null;
  }
  const reader = response.body.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      reader.cancel().catch(() => {});
      return null;
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function isRedirect(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

// Fetches a page's icon through the tab's own session, so a private tab's request stays in its
// private session, and returns it as a data: URL. The browser's toolbar then shows icons without
// any network access of its own. Returns '' for anything that is not a small image.
async function fetchFavicon(session, url, { maxBytes = MAX_ICON_BYTES, timeoutMs = TIMEOUT_MS, signal, pageUrl = '', shouldFetch = null } = {}) {
  if (!isAllowedUrl(url) || signal?.aborted) return '';
  if (shouldFetch && !shouldFetch(url)) return '';
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const pageOrigin = pageUrl ? originOf(pageUrl) : '';
  try {
    let current = url;
    let response = null;
    for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
      const credentials = pageOrigin && originOf(current) !== pageOrigin ? 'omit' : 'same-origin';
      response = await session.fetch(current, { signal: controller.signal, redirect: 'manual', credentials });
      if (!isRedirect(response.status)) break;
      const location = response.headers?.get('location');
      response.body?.cancel?.().catch(() => {});
      if (!location || hops === MAX_REDIRECTS) return '';
      let next;
      try {
        next = new URL(location, current).href;
      } catch {
        return '';
      }
      if (!isAllowedUrl(next)) return '';
      // Never downgrade an https: icon request to plaintext http:.
      if (new URL(current).protocol === 'https:' && new URL(next).protocol === 'http:') return '';
      if (shouldFetch && !shouldFetch(next)) return '';
      current = next;
    }
    if (!response || !response.ok) return '';
    const bytes = await readLimited(response, maxBytes);
    if (!bytes || bytes.length === 0) return '';
    const declared = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const type = imageType(bytes, declared);
    return type ? `data:${type};base64,${bytes.toString('base64')}` : '';
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

module.exports = { fetchFavicon, imageType, MAX_ICON_BYTES };
