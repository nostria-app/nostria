import { sanitizeRichHtml } from './sanitize-rich-html';

describe('rich HTML policy', () => {
  it('keeps article structure, Nostr metadata and local draft images', () => {
    const html = sanitizeRichHtml(
      '<h2 id="topic">Topic</h2><a data-pubkey="author" href="/p/user">Name</a>' +
      '<img src="blob:https://example.org/draft" alt="Draft"><strong>Bold</strong>',
    );
    expect(html).toContain('data-pubkey="author"');
    expect(html).toContain('href="/p/user"');
    expect(html).toContain('src="blob:https://example.org/draft"');
    expect(html).toContain('<strong>Bold</strong>');
  });

  it('drops frames, controls, active attributes and presentation overrides', () => {
    const html = sanitizeRichHtml(
      '<iframe></iframe><object></object><form><input></form><svg></svg>' +
      '<p style="position:fixed" onclick="" data-extra="unused">Text</p>',
    );
    expect(html).toBe('<p>Text</p>');
  });
});
