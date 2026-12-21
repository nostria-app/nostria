import DOMPurify from 'dompurify';

// Only document formatting and passive media belong in relay content and pasted HTML.
export function sanitizeRichHtml(html: string): string {
  if (!DOMPurify.isSupported) return '';
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'a', 'abbr', 'b', 'blockquote', 'br', 'code', 'del', 'details', 'div', 'em', 'figcaption',
      'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'mark',
      'ol', 'p', 'picture', 'pre', 's', 'small', 'span', 'strike', 'strong', 'sub', 'summary',
      'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'ul',
    ],
    ALLOWED_ATTR: [
      'align', 'alt', 'class', 'colspan', 'decoding', 'dir', 'href', 'id', 'lang', 'loading', 'rel',
      'rowspan', 'src', 'start', 'title', 'data-author', 'data-event-id', 'data-identifier',
      'data-kind', 'data-naddr', 'data-pubkey', 'data-type',
    ],
    ALLOW_DATA_ATTR: false,
    // Keep local draft image previews while restricting link protocols.
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|blob):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  });
}
