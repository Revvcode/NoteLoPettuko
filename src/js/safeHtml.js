/**
 * Pure, DOM-free helpers for rendering untrusted strings (peer text, file
 * names, link-preview data from arbitrary websites) into HTML.
 */

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape for both text and quoted-attribute contexts. */
export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

/**
 * Returns the normalised href if `raw` is a single http(s) URL, else null.
 * Whitespace-containing strings are not links.
 */
export function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || /\s/.test(text)) return null;
  try {
    const u = new URL(text);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** YouTube video ids only ever contain these characters. */
export function safeYouTubeId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{5,64}$/.test(id) ? id : null;
}
