import test from 'node:test';
import assert from 'node:assert/strict';

import {
  enrichHackerNewsSummaries,
  extractReadableExcerpt,
  isFetchableArticleUrl,
  parseFeed,
} from '../scripts/collect.mjs';

const P1 =
  'The research team released a detailed report describing how the new model was trained and evaluated across many benchmarks.';
const P2 =
  'A second long paragraph adds more detail about the methodology and the measured results from the study.';

test('parseFeed picks the longest non-empty RSS summary field', () => {
  const longBody = 'A'.repeat(950);
  const xml = `<?xml version="1.0"?>
  <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
    <channel>
      <title>Example feed</title>
      <item>
        <title>Encoded wins</title>
        <link>https://example.com/encoded</link>
        <description>Short teaser only.</description>
        <content:encoded><![CDATA[<p>${longBody}</p>]]></content:encoded>
        <pubDate>Mon, 29 Dec 2026 08:00:00 GMT</pubDate>
      </item>
      <item>
        <title>Description wins</title>
        <link>https://example.com/description</link>
        <description>${'B'.repeat(120)}</description>
        <content:encoded><![CDATA[<p>tiny</p>]]></content:encoded>
      </item>
    </channel>
  </rss>`;

  const items = parseFeed(xml);
  assert.equal(items.length, 2);

  assert.equal(items[0].title, 'Encoded wins');
  assert.equal(items[0].url, 'https://example.com/encoded');
  assert.equal(items[0].summary.length, 800);
  assert.ok(items[0].summary.startsWith('A'.repeat(100)));
  assert.ok(items[0].summary.endsWith('\u2026'));
  assert.ok(!items[0].summary.includes('Short teaser'));

  assert.equal(items[1].summary.length, 120);
  assert.ok(items[1].summary.startsWith('B'.repeat(100)));
  assert.ok(!items[1].summary.endsWith('\u2026'));
});

test('parseFeed supports Atom content and summary fallbacks', () => {
  const content = 'C'.repeat(220);
  const xml = `<?xml version="1.0"?>
  <feed xmlns="http://www.w3.org/2005/Atom">
    <entry>
      <title>Content wins</title>
      <link rel="alternate" href="https://example.com/atom-content"/>
      <summary>Small summary.</summary>
      <content type="html">&lt;p&gt;${content}&lt;/p&gt;</content>
      <updated>2026-12-29T00:00:00Z</updated>
    </entry>
    <entry>
      <title>Summary wins</title>
      <link href="https://example.com/atom-summary"/>
      <summary>${'S'.repeat(140)}</summary>
      <updated>2026-12-29T00:00:00Z</updated>
    </entry>
  </feed>`;

  const items = parseFeed(xml);
  assert.equal(items.length, 2);
  assert.equal(items[0].summary.length, 220);
  assert.ok(items[0].summary.startsWith(content));
  assert.equal(items[1].summary.length, 140);
  assert.ok(items[1].summary.startsWith('S'.repeat(100)));
});

test('extractReadableExcerpt prefers readable article paragraphs over meta', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <meta name="description" content="Meta description must not win when body text is long enough.">
      <meta property="og:description" content="OG description loses too.">
    </head>
    <body>
      <nav><p>Navigation menu with many links that should never appear in the final excerpt text at all.</p></nav>
      <div class="cookie-consent"><p>We use cookies to improve your experience on this website and to show relevant advertising.</p></div>
      <article>
        <h1>Headline not included</h1>
        <p>Too short.</p>
        <p>   ${P1.replace('The research team', 'The   research\nteam')}   </p>
        <script>const hidden = "script text";</script>
        <p>We use cookies to personalize content, but this boilerplate paragraph should still be filtered out.</p>
        <p>Cookies help us deliver our services. By using our services, you agree to our use of cookies.</p>
        <p>${P2}</p>
      </article>
    </body>
  </html>`;

  const excerpt = extractReadableExcerpt(html);
  assert.equal(excerpt, `${P1} ${P2}`);
});

test('extractReadableExcerpt falls back to common article containers and body paragraphs', () => {
  const containerHtml = `<html><body><div class="article-body"><p>${P1}</p></div></body></html>`;
  assert.equal(extractReadableExcerpt(containerHtml), P1);

  const bodyHtml = `<html><body><div><p>${P2}</p></div></body></html>`;
  assert.equal(extractReadableExcerpt(bodyHtml), P2);
});

test('extractReadableExcerpt falls back to meta descriptions in priority order', () => {
  const shortBody = '<p>Too short.</p>';
  const htmlWithAll = `<html><head>
    <meta name="description" content="Meta description wins.">
    <meta property="og:description" content="OG loses.">
    <meta name="twitter:description" content="Twitter loses.">
  </head><body>${shortBody}</body></html>`;
  assert.equal(extractReadableExcerpt(htmlWithAll), 'Meta description wins.');

  const htmlWithOg = `<html><head>
    <meta property="og:description" content="OG description fallback.">
    <meta name="twitter:description" content="Twitter loses.">
  </head><body></body></html>`;
  assert.equal(extractReadableExcerpt(htmlWithOg), 'OG description fallback.');

  const htmlWithTwitter = `<html><head>
    <meta name="twitter:description" content="Twitter description fallback.">
  </head><body><p>Small.</p></body></html>`;
  assert.equal(extractReadableExcerpt(htmlWithTwitter), 'Twitter description fallback.');

  const htmlWithEmptyDescription = `<html><head>
    <meta name="description" content="   ">
    <meta property="og:description" content="OG used after empty description.">
  </head><body></body></html>`;
  assert.equal(extractReadableExcerpt(htmlWithEmptyDescription), 'OG used after empty description.');
});

test('extractReadableExcerpt returns empty string for empty, non-HTML, or summary-less input', () => {
  assert.equal(extractReadableExcerpt(''), '');
  assert.equal(extractReadableExcerpt('   \n\t '), '');
  assert.equal(extractReadableExcerpt('plain text without any markup'), '');
  assert.equal(extractReadableExcerpt('{"title":"JSON is not HTML"}'), '');
  assert.equal(extractReadableExcerpt(null), '');
  assert.equal(extractReadableExcerpt(undefined), '');
  assert.equal(extractReadableExcerpt({ html: '<p>object input</p>' }), '');
  assert.equal(extractReadableExcerpt('<html><body><nav><p>Only short menu items here.</p></nav></body></html>'), '');
  const tinyLimit = extractReadableExcerpt(`<html><body><article><p>${P1}</p></article></body></html>`, { maxChars: 5 });
  assert.ok(tinyLimit.length <= 5);
  assert.ok(tinyLimit.endsWith('\u2026'));
  assert.equal(
    extractReadableExcerpt('<html><head><meta name="description" content=""></head><body><p>Short.</p></body></html>'),
    '',
  );
});

test('extractReadableExcerpt truncates long text with an ellipsis', () => {
  const longParagraph = `${'insight '.repeat(300)}end`;
  const defaultExcerpt = extractReadableExcerpt(`<html><body><article><p>${longParagraph}</p></article></body></html>`);
  assert.equal(defaultExcerpt.length, 1200);
  assert.ok(defaultExcerpt.endsWith('\u2026'));
  assert.ok(defaultExcerpt.startsWith('insight insight'));

  const shortLimit = extractReadableExcerpt(
    `<html><body><article><p>${longParagraph}</p></article></body></html>`,
    { maxChars: 60 },
  );
  assert.ok(shortLimit.length <= 60);
  assert.ok(shortLimit.length > 40);
  assert.ok(shortLimit.endsWith('\u2026'));
  assert.equal(shortLimit, `${shortLimit.slice(0, -1)}\u2026`);

  const metaExcerpt = extractReadableExcerpt(
    `<html><head><meta name="description" content="${'meta '.repeat(10)}tail"></head><body></body></html>`,
    { maxChars: 25 },
  );
  assert.ok(metaExcerpt.length <= 25);
  assert.ok(metaExcerpt.endsWith('\u2026'));

  const shortExcerpt = extractReadableExcerpt(
    '<html><head><meta name="description" content="A short description."></head><body></body></html>',
  );
  assert.equal(shortExcerpt, 'A short description.');
  assert.ok(!shortExcerpt.includes('\u2026'));
});

test('isFetchableArticleUrl skips social, discussion, and non-article URLs', () => {
  assert.equal(isFetchableArticleUrl('https://example.com/blog/post'), true);
  assert.equal(isFetchableArticleUrl('http://sub.example.org/news?id=1'), true);
  assert.equal(isFetchableArticleUrl('https://www.nytimes.com/2026/12/29/technology/ai.html'), true);

  assert.equal(isFetchableArticleUrl('https://x.com/someone/status/123'), false);
  assert.equal(isFetchableArticleUrl('https://twitter.com/someone/status/123'), false);
  assert.equal(isFetchableArticleUrl('https://mobile.twitter.com/someone/status/123'), false);
  assert.equal(isFetchableArticleUrl('https://news.ycombinator.com/item?id=123'), false);
  assert.equal(isFetchableArticleUrl('https://www.youtube.com/watch?v=abc'), false);
  assert.equal(isFetchableArticleUrl('https://github.com/org/repo'), false);
  assert.equal(isFetchableArticleUrl('https://example.com/paper.pdf'), false);
  assert.equal(isFetchableArticleUrl('javascript:alert(1)'), false);
  assert.equal(isFetchableArticleUrl('not a url'), false);
  assert.equal(isFetchableArticleUrl(''), false);
  assert.equal(isFetchableArticleUrl(null), false);
});

test('enrichHackerNewsSummaries fills selected items and isolates failures', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const calls = [];
  const warnings = [];
  const articleHtml = `<html><head><title>Article</title></head><body><article><p>${P1}</p></article></body></html>`;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/broken')) {
      return new Response('Server error', { status: 500, headers: { 'content-type': 'text/plain' } });
    }
    if (String(url).includes('/json')) {
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  });

  const items = [
    {
      sourceId: 'hacker-news',
      title: 'Readable article',
      url: 'https://example.com/good',
      summary: '',
      discussionUrl: 'https://news.ycombinator.com/item?id=1',
      heat: '120 分 · 40 评论',
      points: 120,
    },
    { sourceId: 'hacker-news', title: 'Social post', url: 'https://x.com/user/status/1', summary: '' },
    { sourceId: 'hacker-news', title: 'Broken article', url: 'https://example.com/broken', summary: '' },
    { sourceId: 'hacker-news', title: 'JSON endpoint', url: 'https://example.com/json', summary: '' },
    { sourceId: 'hacker-news', title: 'Already summarized', url: 'https://example.com/existing', summary: 'Keep me' },
    { sourceId: 'hacker-news', title: 'Invalid URL', url: 'not a url', summary: '' },
  ];

  const returned = await enrichHackerNewsSummaries(items, { limit: 10 });
  assert.equal(returned, items);

  assert.equal(items[0].summary, P1);
  assert.equal(items[0].discussionUrl, 'https://news.ycombinator.com/item?id=1');
  assert.equal(items[0].heat, '120 分 · 40 评论');
  assert.equal(items[0].points, 120);
  assert.equal(items[0].title, 'Readable article');
  assert.equal(items[0].url, 'https://example.com/good');

  assert.equal(items[1].summary, '');
  assert.equal(items[2].summary, '');
  assert.equal(items[3].summary, '');
  assert.equal(items[4].summary, 'Keep me');
  assert.equal(items[5].summary, '');

  assert.ok(!calls.some((call) => call.url.includes('x.com')));
  assert.ok(!calls.some((call) => call.url.includes('/existing')));
  assert.ok(!calls.some((call) => call.url.includes('not a url')));
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.init.redirect, 'follow');
    assert.equal(call.init.headers.Accept.includes('text/html'), true);
    assert.ok(call.init.signal instanceof AbortSignal);
  }
  assert.equal(warnings.length, 2);
  assert.ok(warnings.some((line) => line.includes('HTTP 500')));
  assert.ok(warnings.some((line) => line.includes('Unsupported content type')));
});

test('enrichHackerNewsSummaries respects the limit and fetches in parallel', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  let active = 0;
  let maxActive = 0;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 25));
    active -= 1;
    return new Response(`<html><body><article><p>${P1}</p></article></body></html>`, {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };
  console.warn = () => {};
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  });

  const items = [
    { sourceId: 'hacker-news', title: 'One', url: 'https://example.com/1', summary: '' },
    { sourceId: 'hacker-news', title: 'Two', url: 'https://example.com/2', summary: '' },
    { sourceId: 'hacker-news', title: 'Three', url: 'https://example.com/3', summary: '' },
  ];
  await enrichHackerNewsSummaries(items, { limit: 2 });

  assert.equal(calls.length, 2);
  assert.equal(items[0].summary, P1);
  assert.equal(items[1].summary, P1);
  assert.equal(items[2].summary, '');
  assert.ok(maxActive >= 2);
});
