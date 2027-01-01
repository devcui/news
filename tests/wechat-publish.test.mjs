import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_MAX_HTML_CHARS,
  DEFAULT_WECHAT_PROXY_URL,
  MAX_ARTICLES_PER_DRAFT,
  MAX_CONTENT_CHARS,
  batchArticles,
  buildDraftPayload,
  buildWechatArticles,
  buildWechatArticlesWithRenderer,
  deleteWechatDrafts,
  forwardWechatRequest,
  publishWechatDrafts,
  publishWechatArticles,
  redactSensitive,
  runCli,
} from '../scripts/wechat-publish.mjs';

const APP_ID = 'wx-mock-appid-123456';
const APP_SECRET = 'mock-appsecret-xyz987';
const TOKEN = 'mock-access-token-ABC123456789';
const REPORT_URL =
  'https://github.com/devcui/news/blob/main/reports/2026-12/2026_12_31.md';
const COVER_BYTES = Buffer.from('mock-jpeg-cover-bytes-for-tests');

let tempDir;
let coverPath;

before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wechat-publish-test-'));
  coverPath = path.join(tempDir, 'cover.jpg');
  await fs.writeFile(coverPath, COVER_BYTES);
});

after(async () => {
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
});

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeArticle(markdown = '# AI 每日简报｜2026-12-31\n\n今日测试正文。', options = {}) {
  return buildWechatArticles(markdown, {
    date: '2026-12-31',
    reportUrl: REPORT_URL,
    ...options,
  })[0];
}

function visibleText(html) {
  return String(html)
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function assertArticleLimits(articles, { expectedAuthor = '小崔' } = {}) {
  assert.ok(articles.length > 0);
  for (const article of articles) {
    assert.ok(article.content.length < MAX_CONTENT_CHARS, '正文必须严格少于 2 万字符');
    assert.ok(article.content.length < DEFAULT_MAX_HTML_CHARS, '默认拆分上限为 18000 字符');
    assert.ok(Array.from(article.title).length <= 32, '标题不超过 32 字');
    assert.ok(article.title.length <= 32, '标题 UTF-16 长度不超过 32');
    assert.ok(Array.from(article.digest).length <= 120, '摘要不超过 120 字');
    assert.ok(article.digest.length <= 120, '摘要 UTF-16 长度不超过 120');
    if (expectedAuthor !== null) assert.equal(article.author, expectedAuthor);
    assert.equal(article.content_source_url, REPORT_URL);
    assert.ok(article.title.trim().length > 0);
    assert.ok(article.digest.trim().length > 0);
    assert.ok(article.content.startsWith('<section '));
    assert.ok(article.content.endsWith('</section>'));
  }
}

function createWechatFetch({
  statuses = [0],
  custom = null,
  expectedProxyUrl = DEFAULT_WECHAT_PROXY_URL,
} = {}) {
  const calls = [];
  let draftCount = 0;
  let deleteCount = 0;
  let submitCount = 0;
  let pollCount = 0;
  let currentPublishId = null;

  const fetchImpl = async (url, init = {}) => {
    let target;
    let call;
    if (expectedProxyUrl !== null) {
      assert.equal(init.method, 'POST', '经代理的请求应以 POST 发送给 Worker');
      assert.match(String(init.headers?.['Content-Type'] ?? ''), /^application\/json/i);
      const proxyBody = JSON.parse(init.body);
      assert.equal(String(url), expectedProxyUrl, '默认应走已部署的微信代理，而不是直连微信 API');
      target = new URL(proxyBody.url);
      call = {
        url: String(url),
        proxyUrl: String(url),
        targetUrl: proxyBody.url,
        proxyBody,
        init,
        path: target.pathname,
        query: Object.fromEntries(target.searchParams),
        method: proxyBody.method,
        data: proxyBody.data,
        fileData: proxyBody.fileData,
        fileName: proxyBody.fileName,
        mimeType: proxyBody.mimeType,
      };
    } else {
      target = new URL(String(url));
      let method = init.method;
      let data;
      let fileData;
      let fileName;
      let mimeType;
      let media = null;
      if (typeof FormData !== 'undefined' && init.body instanceof FormData) {
        method = 'UPLOAD';
        media = init.body.get('media');
        assert.ok(media, '直连 UPLOAD 必须包含 multipart 字段 media');
        fileData = Buffer.from(await media.arrayBuffer()).toString('base64');
        fileName = media.name;
        mimeType = media.type;
      } else if (typeof init.body === 'string') {
        data = JSON.parse(init.body);
      }
      call = {
        url: String(url),
        proxyUrl: null,
        targetUrl: String(url),
        proxyBody: null,
        init,
        path: target.pathname,
        query: Object.fromEntries(target.searchParams),
        method,
        data,
        fileData,
        fileName,
        mimeType,
        media,
      };
    }
    const parsed = target;
    calls.push(call);

    if (custom) {
      const customResponse = await custom({ call, parsed, init, calls });
      if (customResponse !== undefined) return customResponse;
    }

    switch (parsed.pathname) {
      case '/cgi-bin/stable_token':
        return jsonResponse({ access_token: TOKEN, expires_in: 7200 });
      case '/cgi-bin/material/add_material':
        return jsonResponse({
          media_id: 'cover-media-id',
          url: 'http://mmbiz.qpic.cn/mock-cover',
        });
      case '/cgi-bin/draft/add': {
        draftCount += 1;
        return jsonResponse({ media_id: `draft-media-${draftCount}` });
      }
      case '/cgi-bin/draft/delete': {
        deleteCount += 1;
        return jsonResponse({ errcode: 0, errmsg: 'ok' });
      }
      case '/cgi-bin/freepublish/submit': {
        submitCount += 1;
        currentPublishId = `publish-${submitCount}`;
        return jsonResponse({ errcode: 0, errmsg: 'ok', publish_id: currentPublishId });
      }
      case '/cgi-bin/freepublish/get': {
        pollCount += 1;
        const status = statuses[Math.min(pollCount - 1, statuses.length - 1)];
        if (status === 0) {
          return jsonResponse({
            errcode: 0,
            errmsg: 'ok',
            publish_id: currentPublishId,
            publish_status: 0,
            article_id: `article-${submitCount}`,
            article_detail: {
              count: 1,
              item: [
                {
                  idx: 1,
                  article_url: `https://mp.weixin.qq.com/s/mock-${submitCount}`,
                },
              ],
            },
          });
        }
        if (status === 1) {
          return jsonResponse({
            errcode: 0,
            errmsg: 'ok',
            publish_id: currentPublishId,
            publish_status: 1,
          });
        }
        return jsonResponse({
          errcode: 0,
          errmsg: 'ok',
          publish_id: currentPublishId,
          publish_status: status,
          fail_idx: [0],
        });
      }
      default:
        throw new Error(`Unexpected mock URL path: ${parsed.pathname}`);
    }
  };

  return {
    fetchImpl,
    calls,
    get counts() {
      return { draftCount, deleteCount, submitCount, pollCount };
    },
  };
}

function makeStream() {
  return {
    chunks: [],
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    },
    text() {
      return this.chunks.join('');
    },
  };
}

async function withReportDir(markdown, callback) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wechat-cli-test-'));
  try {
    const reportDir = path.join(dir, 'reports', '2026-12');
    await fs.mkdir(reportDir, { recursive: true });
    await fs.writeFile(path.join(reportDir, '2026_12_31.md'), markdown, 'utf8');
    return await callback(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('Markdown 渲染与转义：内联样式、列表、表格、引用、代码块、XSS/SVG 不生效，V 记录详情归入同一条目', () => {
  const markdown = [
    '# AI 每日简报｜2026-12-31',
    '',
    '## 今日要点',
    '',
    '**粗体重点**与*斜体*、~~删除线~~、`inline <code>`，以及 [官方链接](https://example.com/a?x=1&y=2)。',
    '',
    '> 数据说明：**仅供测试** <b>raw</b>',
    '> 第二行',
    '',
    '### 清单',
    '',
    '1. 第一条 **重点**',
    '2. 第二条 [来源](https://example.com/two)',
    '   - 子项 A',
    '   - 子项 B',
    '',
    '- 普通项目一',
    '- 普通项目二',
    '',
    '| 列一 | 列二 |',
    '| :--- | ---: |',
    '| 甲 | 乙 |',
    '| 丙 | 丁 |',
    '',
    '```js',
    'const x = 1 < 2 && 3 > 2;',
    '```',
    '',
    '![不应生成的图片](https://example.com/pic.png)',
    '',
    "<script>alert('xss')</script>",
    '<img src="https://example.com/a.png" onerror="evil()">',
    '',
    '[恶意链接](javascript:alert(1))',
    '[相对链接](./docs/a.md)',
    '',
    '## 漏洞情报',
    'V1. [CVE-2026-0001 测试漏洞](https://nvd.nist.gov/vuln/detail/CVE-2026-0001)',
    '- 是什么：测试组件存在**远程代码执行**漏洞。',
    '- 影响谁：测试部署。',
    '- 严重度：高',
    '- 在野利用：未知',
    '- 修复：升级到 1.2.3',
    '',
    'V2. [CVE-2026-0002 第二漏洞](https://nvd.nist.gov/vuln/detail/CVE-2026-0002)',
    '- 是什么：第二测试。',
  ].join('\n');

  const articles = buildWechatArticles(markdown, {
    date: '2026-12-31',
    reportUrl: REPORT_URL,
  });
  assertArticleLimits(articles);
  const html = articles.map((article) => article.content).join('\n');

  // Rendered Markdown structures with inline styles.
  for (const fragment of [
    '<h1 style=',
    '<h2 style=',
    '<h3 style=',
    '<strong style=',
    '<em style=',
    '<del style=',
    '<a href="https://example.com/a?x=1&amp;y=2" style=',
    '<blockquote style=',
    '<table style=',
    '<th style=',
    '<td style=',
    '<pre style=',
    '<code style=',
    '<ul style=',
    '<ol style=',
    '<li style=',
    'text-align:right;',
    'border-left:3px solid',
  ]) {
    assert.ok(html.includes(fragment), `缺少渲染片段：${fragment}`);
  }
  assert.ok(html.includes('inline &lt;code&gt;'));
  assert.ok(html.includes('const x = 1 &lt; 2 &amp;&amp; 3 &gt; 2;'));

  // Raw HTML is escaped and images are never generated as <img>.
  assert.ok(!/<img\b/i.test(html), '不应生成或透传 <img> 标签');
  assert.ok(!/<script\b/i.test(html), '原始 script 不能成为标签');
  assert.ok(!/<[^>]+\bonerror\s*=/i.test(html), '任何 HTML 标签都不能带 onerror 属性');
  assert.ok(html.includes('onerror=&quot;evil()&quot;'), '原始 onerror 文本应被转义保留，而不是执行');
  assert.ok(html.includes('&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=&quot;https://example.com/a.png&quot;'));
  assert.ok(html.includes('&lt;b&gt;raw&lt;/b&gt;'));
  assert.ok(!html.includes('<b>raw</b>'));
  assert.ok(html.includes('不应生成的图片'));
  assert.ok(!html.includes('href="https://example.com/pic.png"') || /<a href="https:\/\/example\.com\/pic\.png"/.test(html));

  // Unsafe links lose their scheme; relative links remain visible as plain text.
  assert.ok(!html.includes('javascript:'));
  assert.ok(!html.includes('href="./docs/a.md"'));
  assert.ok(html.includes('恶意链接'));
  assert.ok(html.includes('相对链接'));
  assert.ok(html.includes('（./docs/a.md）'));

  // Vulnerability record V1 and its field bullets stay in the same ordered item.
  const v1 = html.indexOf('V1.');
  const cve1 = html.indexOf('CVE-2026-0001');
  const detail1 = html.indexOf('是什么：测试组件');
  const fix1 = html.indexOf('修复：升级到 1.2.3');
  const v2 = html.indexOf('V2.');
  const detail2 = html.indexOf('是什么：第二测试');
  assert.ok(v1 !== -1 && cve1 !== -1 && detail1 !== -1 && fix1 !== -1 && v2 !== -1 && detail2 !== -1);
  assert.ok(v1 < cve1 && cve1 < detail1 && detail1 < fix1 && fix1 < v2 && v2 < detail2);
  assert.equal((html.match(/V1\./g) ?? []).length, 1, 'V1 不能重复');
  assert.equal((html.match(/V2\./g) ?? []).length, 1, 'V2 不能重复');
  const v1NestedList = html.lastIndexOf('<ul style=', detail1);
  assert.ok(v1NestedList > cve1 && v1NestedList < detail1, 'V1 详情应渲染为条目内部的嵌套列表');
  assert.match(
    html.slice(v1NestedList, detail1),
    /^<ul style="[^"]*"><li style="[^"]*">$/,
    '嵌套列表应紧邻“是什么”详情',
  );
  assert.equal(articles[0].author, '小崔');
});

test('多篇拆分不丢内容、保持顺序，且每篇严格少于 20000 字符', () => {
  const count = 8;
  const markers = [];
  const lines = ['# AI 每日简报｜2026-12-31', '', '## 今日要点', ''];
  for (let i = 1; i <= count; i += 1) {
    const start = `MARK_START_${String(i).padStart(2, '0')}`;
    const end = `MARK_END_${String(i).padStart(2, '0')}`;
    markers.push(start, end);
    lines.push(`${start}${'内容'.repeat(1400)}${end}`, '');
  }
  const articles = buildWechatArticles(lines.join('\n'), {
    date: '2026-12-31',
    reportUrl: REPORT_URL,
  });

  assert.ok(articles.length >= 2, '超长日报应拆成多篇');
  assertArticleLimits(articles);
  const text = articles.map((article) => visibleText(article.content)).join('');
  let cursor = -1;
  for (const marker of markers) {
    const position = text.indexOf(marker, cursor + 1);
    assert.ok(position > cursor, `丢失或乱序：${marker}`);
    cursor = position;
  }
  assert.equal(new Set(articles.map((article) => article.title)).size, articles.length);
  for (let i = 0; i < articles.length; i += 1) {
    assert.ok(articles[i].title.endsWith(`（${i + 1}/${articles.length}）`));
    assert.ok(articles[i].digest.startsWith(`AI 每日简报 2026-12-31（${i + 1}/${articles.length}）：`));
  }
});

test('自定义 maxHtmlChars 时所有文章都严格小于该上限', () => {
  const markers = [];
  const lines = ['# 小上限测试', ''];
  for (const name of ['ALPHA', 'BETA', 'GAMMA', 'DELTA', 'EPSILON']) {
    markers.push(`${name}_START`, `${name}_END`);
    lines.push(`${name}_START${'段'.repeat(420)}${name}_END`, '');
  }
  const articles = buildWechatArticles(lines.join('\n'), {
    date: '2026-12-31',
    reportUrl: REPORT_URL,
    maxHtmlChars: 800,
  });
  assert.ok(articles.length >= 2);
  for (const article of articles) {
    assert.ok(article.content.length < 800, `实际 ${article.content.length}`);
    assert.ok(Array.from(article.title).length <= 32);
    assert.ok(Array.from(article.digest).length <= 120);
  }
  const text = articles.map((article) => visibleText(article.content)).join('');
  let cursor = -1;
  for (const marker of markers) {
    const position = text.indexOf(marker, cursor + 1);
    assert.ok(position > cursor, `丢失或乱序：${marker}`);
    cursor = position;
  }
});

test('超长单段、超长列表条目和超长表格列可拆分且内容完整', () => {
  const paragraphStart = 'HUGE_PARAGRAPH_START';
  const paragraphEnd = 'HUGE_PARAGRAPH_END';
  const listStart = 'HUGE_LIST_START';
  const listEnd = 'HUGE_LIST_END';
  const detailStart = 'HUGE_DETAIL_START';
  const detailEnd = 'HUGE_DETAIL_END';
  const markdown = [
    '# 超长内容拆分',
    '',
    `**${paragraphStart}**${'长'.repeat(25000)}**${paragraphEnd}**`,
    '',
    `1. **${listStart}**${'列'.repeat(23000)}**${listEnd}**`,
    `   - **${detailStart}**${'详'.repeat(5000)}**${detailEnd}**`,
    '',
    '- 短列表项',
  ].join('\n');
  const articles = buildWechatArticles(markdown, {
    date: '2026-12-31',
    reportUrl: REPORT_URL,
  });
  assert.ok(articles.length >= 3);
  assertArticleLimits(articles);
  const text = articles.map((article) => visibleText(article.content)).join('');
  const markers = [paragraphStart, paragraphEnd, listStart, listEnd, detailStart, detailEnd];
  let cursor = -1;
  for (const marker of markers) {
    const position = text.indexOf(marker, cursor + 1);
    assert.ok(position > cursor, `丢失或乱序：${marker}`);
    cursor = position;
  }
  assert.ok(text.includes('短列表项'));

  // A table whose two cells are individually too large to share a table chunk.
  const tableMarkdown = [
    '# 超大表格',
    '',
    '| 字段 | 说明 |',
    '| --- | --- |',
    `| A列 | A开头${'格'.repeat(9000)}A结尾 |`,
    `| B列 | B开头${'格'.repeat(9000)}B结尾 |`,
  ].join('\n');
  const tableArticles = buildWechatArticles(tableMarkdown, {
    date: '2026-12-31',
    reportUrl: REPORT_URL,
  });
  assert.ok(tableArticles.length >= 2);
  assertArticleLimits(tableArticles);
  const tableText = tableArticles.map((article) => visibleText(article.content)).join('');
  for (const marker of ['A开头', 'A结尾', 'B开头', 'B结尾']) {
    assert.ok(tableText.includes(marker), `表格内容丢失：${marker}`);
  }
  assert.ok(!tableText.includes('<td'), '表格应退化为可拆分段落');
  assert.equal((tableText.match(/格{9000}/g) ?? []).length, 2, '两个超长单元格都必须完整保留');
});

test('标题、摘要、作者与默认 GitHub 报告链接满足限制', () => {
  const defaults = buildWechatArticles('# AI 每日简报｜2026-12-31\n\n默认参数正文。', {
    date: '2026-12-31',
  });
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0].title, 'AI 每日简报｜2026-12-31');
  assert.equal(defaults[0].author, '小崔');
  assert.equal(
    defaults[0].content_source_url,
    'https://github.com/devcui/news/blob/main/reports/2026-12/2026_12_31.md',
  );
  assert.ok(defaults[0].digest.startsWith('AI 每日简报 2026-12-31：'));
  assert.ok(Array.from(defaults[0].digest).length <= 120);

  const many = [];
  for (let i = 1; i <= 6; i += 1) {
    many.push(`第${i}条新闻：${'摘要文字'.repeat(1500)}${i}`);
  }
  const articles = buildWechatArticles(`# AI 日报\n\n${many.join('\n\n')}`, {
    date: '2026-12-31',
    reportUrl: REPORT_URL,
    author: `小崔${'长'.repeat(25)}`,
  });
  assert.ok(articles.length >= 2);
  for (const article of articles) {
    assert.ok(Array.from(article.author).length <= 16);
    assert.ok(article.author.startsWith('小崔'));
    assert.ok(Array.from(article.title).length <= 32);
    assert.ok(Array.from(article.digest).length <= 120);
    assert.ok(article.digest.length <= 120);
    assert.ok(article.title.startsWith('AI 每日简报｜2026-12-31'));
  }
  assertArticleLimits(articles, { expectedAuthor: null });
});

test('buildWechatArticles 拒绝非法日期、报告链接、空报告与超限选项', () => {
  assert.throws(() => buildWechatArticles('', { date: '2026-12-31' }), /报告为空/);
  assert.throws(() => buildWechatArticles('   \n\n', { date: '2026-12-31' }), /报告为空/);
  assert.throws(() => buildWechatArticles('# 标题\n\n正文', { date: '2026-02-30' }), /date/);
  assert.throws(
    () => buildWechatArticles('# 标题\n\n正文', { date: '2026-12-31', reportUrl: 'not-a-url' }),
    /reportUrl/,
  );
  assert.throws(
    () =>
      buildWechatArticles('# 标题\n\n正文', {
        date: '2026-12-31',
        reportUrl: 'javascript:alert(1)',
      }),
    /http|content_source_url|reportUrl/i,
  );
  assert.throws(
    () =>
      buildWechatArticles('# 标题\n\n正文', {
        date: '2026-12-31',
        reportUrl: REPORT_URL,
        maxHtmlChars: 20000,
      }),
    /maxHtmlChars/,
  );
  assert.throws(
    () =>
      buildWechatArticles('# 标题\n\n正文', {
        date: '2026-12-31',
        reportUrl: REPORT_URL,
        maxHtmlChars: 100,
      }),
    /maxHtmlChars/,
  );
  assert.throws(() => buildWechatArticles(null, { date: '2026-12-31' }), /字符串/);
});

test('batchArticles 每批最多 8 篇；buildDraftPayload 字段完整且满足限制', () => {
  const items = Array.from({ length: 17 }, (_, index) => ({ index }));
  assert.deepEqual(batchArticles(items).map((batch) => batch.length), [8, 8, 1]);
  assert.deepEqual(batchArticles(items, 3).map((batch) => batch.length), [3, 3, 3, 3, 3, 2]);
  assert.deepEqual(batchArticles([], 8), []);
  assert.equal(MAX_ARTICLES_PER_DRAFT, 8);
  assert.throws(() => batchArticles(items, 0), /1–8/);
  assert.throws(() => batchArticles(items, 9), /1–8/);
  assert.throws(() => batchArticles('not-array'), /数组/);

  const article = makeArticle();
  const payload = buildDraftPayload([article], { thumbMediaId: 'thumb-media-id' });
  assert.equal(payload.articles.length, 1);
  const sent = payload.articles[0];
  assert.deepEqual(sent, {
    article_type: 'news',
    title: article.title,
    author: article.author,
    digest: article.digest,
    content: article.content,
    content_source_url: REPORT_URL,
    thumb_media_id: 'thumb-media-id',
  });
  assert.equal('album_id' in sent, false);
  assert.equal('need_open_comment' in sent, false);
  assert.equal('original' in sent, false);
  assert.ok(!('reward' in sent));

  assert.throws(() => buildDraftPayload([article]), /thumbMediaId/);
  assert.throws(() => buildDraftPayload([article], { thumbMediaId: '  ' }), /thumbMediaId/);
  assert.throws(() => buildDraftPayload([], { thumbMediaId: 'thumb' }), /非空数组/);
  assert.throws(
    () =>
      buildDraftPayload(
        Array.from({ length: 9 }, () => article),
        { thumbMediaId: 'thumb' },
      ),
    /最多 8 篇/,
  );
  assert.throws(
    () => buildDraftPayload([{ ...article, title: '题'.repeat(33) }], { thumbMediaId: 'thumb' }),
    /title/,
  );
  assert.throws(
    () => buildDraftPayload([{ ...article, digest: '摘'.repeat(121) }], { thumbMediaId: 'thumb' }),
    /digest/,
  );
  assert.throws(
    () => buildDraftPayload([{ ...article, author: '作'.repeat(17) }], { thumbMediaId: 'thumb' }),
    /author/,
  );
  assert.throws(
    () =>
      buildDraftPayload([{ ...article, content: '内'.repeat(20000) }], {
        thumbMediaId: 'thumb',
      }),
    /必须少于 20000/,
  );
  assert.throws(
    () =>
      buildDraftPayload([{ ...article, content_source_url: 'ftp://example.com/report.md' }], {
        thumbMediaId: 'thumb',
      }),
    /content_source_url/,
  );
});

test('发布流程：stable_token → 上传封面 → 草稿 → 提交 → 轮询成功，日志不泄露密钥和 token', async () => {
  const articles = buildWechatArticles(
    '# AI 每日简报｜2026-12-31\n\n## 今日要点\n\n- 第一条测试新闻\n- 第二条测试新闻',
    { date: '2026-12-31', reportUrl: REPORT_URL },
  );
  assert.equal(articles.length, 1);
  const mock = createWechatFetch({ statuses: [1, 0] });
  const logs = [];
  const sleeps = [];

  const result = await publishWechatArticles({
    articles,
    appId: APP_ID,
    appSecret: APP_SECRET,
    coverPath,
    fetchImpl: mock.fetchImpl,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    pollAttempts: 5,
    pollIntervalMs: 17,
    log: (line) => logs.push(String(line)),
  });

  assert.equal(result.articleCount, 1);
  assert.equal(result.batchCount, 1);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].publishId, 'publish-1');
  assert.equal(result.results[0].articleId, 'article-1');
  assert.equal(result.results[0].draftMediaId, 'draft-media-1');
  assert.equal(result.results[0].articleCount, 1);
  assert.deepEqual(result.results[0].articleUrls, ['https://mp.weixin.qq.com/s/mock-1']);
  assert.deepEqual(sleeps, [17]);

  assert.deepEqual(
    mock.calls.map((call) => call.path),
    [
      '/cgi-bin/stable_token',
      '/cgi-bin/material/add_material',
      '/cgi-bin/draft/add',
      '/cgi-bin/freepublish/submit',
      '/cgi-bin/freepublish/get',
      '/cgi-bin/freepublish/get',
    ],
  );
  const [tokenCall, materialCall, draftCall, submitCall, getCall1, getCall2] = mock.calls;

  assert.equal(tokenCall.method, 'POST');
  assert.equal(tokenCall.proxyUrl, DEFAULT_WECHAT_PROXY_URL);
  assert.equal(tokenCall.targetUrl, 'https://api.weixin.qq.com/cgi-bin/stable_token');
  assert.equal(tokenCall.query.access_token, undefined);
  assert.deepEqual(tokenCall.proxyBody, {
    url: 'https://api.weixin.qq.com/cgi-bin/stable_token',
    method: 'POST',
    data: {
      grant_type: 'client_credential',
      appid: APP_ID,
      secret: APP_SECRET,
    },
  });
  assert.deepEqual(tokenCall.data, {
    grant_type: 'client_credential',
    appid: APP_ID,
    secret: APP_SECRET,
  });

  for (const call of mock.calls.slice(1)) {
    assert.equal(call.query.access_token, TOKEN);
    assert.equal(call.proxyUrl, DEFAULT_WECHAT_PROXY_URL);
    assert.equal(call.targetUrl.startsWith('https://api.weixin.qq.com/cgi-bin/'), true);
  }
  assert.equal(materialCall.method, 'UPLOAD');
  assert.deepEqual(Object.keys(materialCall.proxyBody).sort(), ['fileData', 'fileName', 'method', 'mimeType', 'url']);
  assert.equal(materialCall.query.type, 'image');
  assert.equal(materialCall.fileName, 'cover.jpg');
  assert.equal(materialCall.mimeType, 'image/jpeg');
  assert.deepEqual(Buffer.from(materialCall.fileData, 'base64'), COVER_BYTES);

  const draftBody = draftCall.data;
  assert.deepEqual(Object.keys(draftBody), ['articles']);
  assert.equal(draftBody.articles.length, 1);
  const sent = draftBody.articles[0];
  assert.equal(sent.article_type, 'news');
  assert.equal(sent.title, articles[0].title);
  assert.equal(sent.author, '小崔');
  assert.equal(sent.digest, articles[0].digest);
  assert.equal(sent.content, articles[0].content);
  assert.equal(sent.content_source_url, REPORT_URL);
  assert.equal(sent.thumb_media_id, 'cover-media-id');
  for (const forbidden of ['album_id', 'need_open_comment', 'only_fans_can_comment', 'original', 'reward']) {
    assert.equal(forbidden in sent, false, `draft 请求不应出现 ${forbidden}`);
  }
  assert.equal(draftCall.method, 'POST');
  assert.equal(submitCall.method, 'POST');
  assert.deepEqual(submitCall.data, { media_id: 'draft-media-1' });
  assert.equal(getCall1.method, 'POST');
  assert.deepEqual(getCall1.data, { publish_id: 'publish-1' });
  assert.deepEqual(getCall2.data, { publish_id: 'publish-1' });

  const logText = logs.join('\n');
  assert.ok(logText.length > 0);
  for (const secret of [TOKEN, APP_SECRET, APP_ID]) {
    assert.ok(!logText.includes(secret), '日志中出现了敏感值');
  }
  assert.ok(!/access_token=/i.test(logText), '日志中出现了带 token 的 URL');
  assert.ok(logs.some((line) => line.includes('微信代理转发模式') && line.includes('默认已部署 Worker')));
  assert.ok(logs.some((line) => line.includes('发布处理中')));
  assert.ok(logs.some((line) => line.includes('发布成功')));
});

test('超过 8 篇时自动拆成多个草稿与多个 publish_id，并全部轮询完成', async () => {
  const lines = ['# AI 每日简报｜2026-12-31', ''];
  for (let i = 1; i <= 9; i += 1) {
    lines.push(`第${i}部分：${'内容'.repeat(6000)}结束${i}`, '');
  }
  const articles = buildWechatArticles(lines.join('\n'), {
    date: '2026-12-31',
    reportUrl: REPORT_URL,
  });
  assert.equal(articles.length, 9, '测试样例应恰好拆成 9 篇');
  assertArticleLimits(articles);

  const mock = createWechatFetch({ statuses: [0] });
  const logs = [];
  const result = await publishWechatArticles({
    articles,
    appId: APP_ID,
    appSecret: APP_SECRET,
    coverPath,
    fetchImpl: mock.fetchImpl,
    sleepImpl: async () => {
      throw new Error('publish_status=0 时不应 sleep');
    },
    pollAttempts: 2,
    pollIntervalMs: 0,
    log: (line) => logs.push(String(line)),
  });

  assert.equal(result.articleCount, 9);
  assert.equal(result.batchCount, 2);
  assert.deepEqual(result.results.map((item) => item.articleCount), [8, 1]);
  assert.deepEqual(result.results.map((item) => item.draftMediaId), ['draft-media-1', 'draft-media-2']);
  assert.deepEqual(result.results.map((item) => item.publishId), ['publish-1', 'publish-2']);
  assert.deepEqual(result.results.map((item) => item.articleUrls), [
    ['https://mp.weixin.qq.com/s/mock-1'],
    ['https://mp.weixin.qq.com/s/mock-2'],
  ]);

  assert.deepEqual(mock.counts, { draftCount: 2, deleteCount: 0, submitCount: 2, pollCount: 2 });
  const draftCalls = mock.calls.filter((call) => call.path === '/cgi-bin/draft/add');
  assert.deepEqual(
    draftCalls.map((call) => call.data.articles.length),
    [8, 1],
  );
  for (const call of draftCalls) {
    const payload = call.data;
    assert.equal(call.proxyUrl, DEFAULT_WECHAT_PROXY_URL);
    assert.equal(payload.articles.every((article) => article.thumb_media_id === 'cover-media-id'), true);
  }
  const submitCalls = mock.calls.filter((call) => call.path === '/cgi-bin/freepublish/submit');
  assert.deepEqual(
    submitCalls.map((call) => call.data),
    [{ media_id: 'draft-media-1' }, { media_id: 'draft-media-2' }],
  );
  const pollCalls = mock.calls.filter((call) => call.path === '/cgi-bin/freepublish/get');
  assert.deepEqual(
    pollCalls.map((call) => call.data),
    [{ publish_id: 'publish-1' }, { publish_id: 'publish-2' }],
  );
  const logText = logs.join('\n');
  assert.ok(!logText.includes(TOKEN) && !logText.includes(APP_SECRET) && !logText.includes(APP_ID));
});

test('发布终态失败状态 2–6 给出状态含义与 fail_idx，且不泄露密钥', async () => {
  const article = makeArticle();
  const cases = [
    [2, /原创声明/],
    [3, /常规失败/],
    [4, /平台审核/],
    [5, /被删除/],
    [6, /系统封禁/],
  ];
  for (const [status, keyword] of cases) {
    const mock = createWechatFetch({ statuses: [1, status] });
    const logs = [];
    await assert.rejects(
      () =>
        publishWechatArticles({
          articles: [article],
          appId: APP_ID,
          appSecret: APP_SECRET,
          coverPath,
          fetchImpl: mock.fetchImpl,
          sleepImpl: async () => {},
          pollAttempts: 4,
          pollIntervalMs: 0,
          log: (line) => logs.push(String(line)),
        }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(`publish_status=${status}`));
        assert.match(error.message, keyword);
        assert.match(error.message, /fail_idx|失败文章编号/);
        assert.match(error.message, /publish_id=publish-1/);
        assert.ok(!error.message.includes(TOKEN));
        assert.ok(!error.message.includes(APP_SECRET));
        assert.ok(!error.message.includes(APP_ID));
        return true;
      },
    );
    assert.equal(mock.counts.pollCount, 2);
    assert.ok(!logs.join('\n').includes(TOKEN));
  }
});

test('轮询持续处理中超时报错并提醒不要直接重复提交', async () => {
  const article = makeArticle();
  const mock = createWechatFetch({ statuses: [1] });
  const sleeps = [];
  const logs = [];
  await assert.rejects(
    () =>
      publishWechatArticles({
        articles: [article],
        appId: APP_ID,
        appSecret: APP_SECRET,
        coverPath,
        fetchImpl: mock.fetchImpl,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
        },
        pollAttempts: 3,
        pollIntervalMs: 5,
        log: (line) => logs.push(String(line)),
      }),
    (error) => {
      assert.match(error.message, /等待发布结果超时/);
      assert.match(error.message, /publish_status=1/);
      assert.match(error.message, /不要直接重复运行|不要直接重复/);
      assert.ok(!error.message.includes(TOKEN));
      assert.ok(!error.message.includes(APP_SECRET));
      return true;
    },
  );
  assert.equal(mock.counts.pollCount, 3);
  assert.deepEqual(sleeps, [5, 5]);
  assert.ok(!logs.join('\n').includes(TOKEN));
});

test('40164 与 48001 错误包含可操作说明，并脱敏 errmsg 中的 token/Secret/AppID', async () => {
  const article = makeArticle();

  const ipBlocked = createWechatFetch({
    custom: ({ call }) => {
      if (call.path !== '/cgi-bin/stable_token') return undefined;
      return jsonResponse({
        errcode: 40164,
        errmsg: 'invalid ip 203.0.113.9, not in whitelist',
      });
    },
  });
  await assert.rejects(
    () =>
      publishWechatArticles({
        articles: [article],
        appId: APP_ID,
        appSecret: APP_SECRET,
        coverPath,
        fetchImpl: ipBlocked.fetchImpl,
        pollAttempts: 1,
        pollIntervalMs: 0,
      }),
    (error) => {
      assert.match(error.message, /40164/);
      assert.match(error.message, /IP 白名单/);
      assert.match(error.message, /Worker/);
      assert.match(error.message, /出口 IP/);
      assert.match(error.message, /40164|IP 白名单/);
      assert.ok(!error.message.includes(APP_SECRET));
      assert.ok(!error.message.includes(APP_ID));
      assert.ok(!error.message.includes(TOKEN));
      return true;
    },
  );
  assert.equal(ipBlocked.calls.length, 1);

  const unauthorized = createWechatFetch({
    custom: ({ call }) => {
      if (call.path !== '/cgi-bin/draft/add') return undefined;
      return jsonResponse({
        errcode: 48001,
        errmsg: `api unauthorized token=${TOKEN} secret=${APP_SECRET} appid=${APP_ID}`,
      });
    },
  });
  await assert.rejects(
    () =>
      publishWechatArticles({
        articles: [article],
        appId: APP_ID,
        appSecret: APP_SECRET,
        coverPath,
        fetchImpl: unauthorized.fetchImpl,
        pollAttempts: 1,
        pollIntervalMs: 0,
      }),
    (error) => {
      assert.match(error.message, /48001/);
      assert.match(error.message, /接口未授权/);
      assert.match(error.message, /开发者中心/);
      assert.ok(!error.message.includes(APP_SECRET));
      assert.ok(!error.message.includes(APP_ID));
      assert.ok(!error.message.includes(TOKEN));
      return true;
    },
  );
  assert.equal(unauthorized.calls.length, 3);
});

test('redactSensitive 处理已知密钥、token URL、JSON、Bearer 与 GitHub token', () => {
  const output = redactSensitive(
    [
      `https://api.weixin.qq.com/cgi-bin/draft/add?access_token=${TOKEN}&type=image`,
      `secret=${APP_SECRET}`,
      `"access_token":"${TOKEN}"`,
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
      'github_pat_abcdefghijklmnopqrstuvwxyz0123456789',
    ].join(' '),
    [TOKEN, APP_SECRET, APP_ID],
  );
  for (const secret of [TOKEN, APP_SECRET, APP_ID, 'abcdefghijklmnopqrstuvwxyz']) {
    assert.ok(!output.includes(secret), '敏感值未被脱敏');
  }
  assert.ok(!output.includes('github_pat_abcdefghijklmnopqrstuvwxyz0123456789'));
  assert.ok(output.includes('[REDACTED]'));
  assert.equal(redactSensitive('正常文本', [TOKEN]), '正常文本');
});

test('forwardWechatRequest 默认经 Worker 发送 GET/POST/UPLOAD，代理请求体符合协议', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    assert.equal(String(url), DEFAULT_WECHAT_PROXY_URL);
    assert.equal(init.method, 'POST');
    assert.match(String(init.headers?.['Content-Type'] ?? ''), /^application\/json/i);
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    const target = new URL(body.url);
    switch (target.pathname) {
      case '/cgi-bin/getcallbackip':
        return jsonResponse({ errcode: 0, errmsg: 'ok', ip_list: ['203.0.113.10'] });
      case '/cgi-bin/stable_token':
        return jsonResponse({ access_token: TOKEN, expires_in: 7200 });
      case '/cgi-bin/material/add_material':
        return jsonResponse({ media_id: 'cover-media-id', url: 'http://mmbiz.qpic.cn/mock-cover' });
      default:
        throw new Error(`Unexpected proxied target: ${target.pathname}`);
    }
  };

  const getResult = await forwardWechatRequest({
    step: '查询接口 IP',
    url: `https://api.weixin.qq.com/cgi-bin/getcallbackip?access_token=${encodeURIComponent(TOKEN)}`,
    method: 'GET',
    fetchImpl,
    secrets: [TOKEN],
  });
  assert.deepEqual(getResult.ip_list, ['203.0.113.10']);

  const postResult = await forwardWechatRequest({
    step: '获取稳定版 access_token',
    url: 'https://api.weixin.qq.com/cgi-bin/stable_token',
    data: { grant_type: 'client_credential', appid: APP_ID, secret: APP_SECRET },
    fetchImpl,
    secrets: [APP_SECRET, APP_ID],
  });
  assert.equal(postResult.access_token, TOKEN);

  const uploadResult = await forwardWechatRequest({
    step: '上传封面',
    url: `https://api.weixin.qq.com/cgi-bin/material/add_material?access_token=${encodeURIComponent(TOKEN)}&type=image`,
    method: 'UPLOAD',
    upload: { buffer: COVER_BYTES, fileName: 'cover.jpg', mimeType: 'image/jpeg' },
    fetchImpl,
    secrets: [TOKEN],
  });
  assert.equal(uploadResult.media_id, 'cover-media-id');

  assert.equal(calls.length, 3);
  assert.equal(new URL(calls[0].url).search, '', 'Worker 地址本身不应携带 query/token');
  assert.deepEqual(Object.keys(calls[0].body).sort(), ['method', 'url']);
  assert.equal(calls[0].body.method, 'GET');
  assert.ok(calls[0].body.url.includes(`access_token=${encodeURIComponent(TOKEN)}`));

  assert.deepEqual(Object.keys(calls[1].body).sort(), ['data', 'method', 'url']);
  assert.equal(calls[1].body.method, 'POST');
  assert.equal(calls[1].body.url, 'https://api.weixin.qq.com/cgi-bin/stable_token');
  assert.deepEqual(calls[1].body.data, {
    grant_type: 'client_credential',
    appid: APP_ID,
    secret: APP_SECRET,
  });

  assert.deepEqual(Object.keys(calls[2].body).sort(), ['fileData', 'fileName', 'method', 'mimeType', 'url']);
  assert.equal(calls[2].body.method, 'UPLOAD');
  assert.equal(calls[2].body.fileName, 'cover.jpg');
  assert.equal(calls[2].body.mimeType, 'image/jpeg');
  assert.deepEqual(Buffer.from(calls[2].body.fileData, 'base64'), COVER_BYTES);
  assert.equal(
    calls[2].body.url,
    `https://api.weixin.qq.com/cgi-bin/material/add_material?access_token=${encodeURIComponent(TOKEN)}&type=image`,
  );
});

test('forwardWechatRequest 对代理错误、非 JSON、非法地址和缺少代理给出可操作提示', async () => {
  const target = 'https://api.weixin.qq.com/cgi-bin/stable_token';
  let fetchCalls = 0;

  const errorFetch = async () => {
    fetchCalls += 1;
    return jsonResponse({ error: `worker upstream failed token=${TOKEN} secret=${APP_SECRET}` }, 502);
  };
  await assert.rejects(
    () =>
      forwardWechatRequest({
        url: target,
        data: { appid: APP_ID },
        fetchImpl: errorFetch,
        secrets: [TOKEN, APP_SECRET, APP_ID],
      }),
    (error) => {
      assert.match(error.message, /微信代理返回错误/);
      assert.match(error.message, /HTTP 502/);
      assert.match(error.message, /worker upstream failed/);
      assert.match(error.message, /不会自动回退直连/);
      assert.equal(error.transient, true);
      for (const secret of [TOKEN, APP_SECRET, APP_ID]) assert.ok(!error.message.includes(secret));
      return true;
    },
  );
  assert.equal(fetchCalls, 1);

  const blockedFetch = async () =>
    jsonResponse({ error: 'Blocked: target URL is not an allowed WeChat API endpoint' }, 200);
  await assert.rejects(
    () => forwardWechatRequest({ url: target, data: {}, fetchImpl: blockedFetch }),
    (error) => {
      assert.match(error.message, /微信代理返回错误/);
      assert.match(error.message, /Blocked: target URL/);
      assert.equal(error.transient, false);
      return true;
    },
  );

  const htmlFetch = async () => new Response('<html>bad gateway secret-body</html>', { status: 502 });
  await assert.rejects(
    () => forwardWechatRequest({ url: target, data: {}, fetchImpl: htmlFetch }),
    (error) => {
      assert.match(error.message, /微信代理返回了非 JSON 响应/);
      assert.match(error.message, /HTTP 502/);
      assert.match(error.message, /响应内容已隐藏/);
      assert.ok(!error.message.includes('secret-body'));
      return true;
    },
  );

  let shouldNotFetch = 0;
  const noFetch = async () => {
    shouldNotFetch += 1;
    throw new Error('校验失败时不应发起 fetch');
  };
  await assert.rejects(
    () => forwardWechatRequest({ url: target, data: {}, proxyUrl: '', fetchImpl: noFetch }),
    /缺少微信代理地址/,
  );
  await assert.rejects(
    () => forwardWechatRequest({ url: target, data: {}, proxyUrl: 'not-a-url', fetchImpl: noFetch }),
    /WECHAT_PROXY_URL 不是合法的 URL/,
  );
  await assert.rejects(
    () => forwardWechatRequest({ url: target, data: {}, proxyUrl: 'http://worker.example', fetchImpl: noFetch }),
    /必须使用 https:\/\//,
  );
  await assert.rejects(
    () =>
      forwardWechatRequest({
        url: target,
        data: {},
        proxyUrl: 'https://user:pass@worker.example',
        fetchImpl: noFetch,
      }),
    /不应包含用户名或密码/,
  );
  await assert.rejects(
    () =>
      forwardWechatRequest({
        url: target,
        data: {},
        proxyUrl: 'https://worker.example/?token=abc',
        fetchImpl: noFetch,
      }),
    /查询参数或片段/,
  );
  await assert.rejects(
    () =>
      forwardWechatRequest({
        url: 'https://api.weixin.qq.com.evil.example/cgi-bin/stable_token',
        data: {},
        proxyUrl: 'https://worker.example',
        fetchImpl: noFetch,
      }),
    /只允许请求 https:\/\/api\.weixin\.qq\.com\//,
  );
  assert.equal(shouldNotFetch, 0, '非法配置必须在调用 fetch 前失败');
});

test('forwardWechatRequest 在 direct:true 时显式直连，UPLOAD 使用 multipart', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    calls.push({ target, init });
    if (target.pathname === '/cgi-bin/stable_token') {
      return jsonResponse({ access_token: TOKEN, expires_in: 7200 });
    }
    if (target.pathname === '/cgi-bin/material/add_material') {
      return jsonResponse({ media_id: 'direct-cover-media-id' });
    }
    throw new Error(`Unexpected direct target: ${target.pathname}`);
  };

  const tokenResult = await forwardWechatRequest({
    url: 'https://api.weixin.qq.com/cgi-bin/stable_token',
    data: { grant_type: 'client_credential', appid: APP_ID, secret: APP_SECRET },
    direct: true,
    proxyUrl: 'this-invalid-proxy-is-ignored-in-direct-mode',
    fetchImpl,
    secrets: [APP_SECRET, APP_ID],
  });
  assert.equal(tokenResult.access_token, TOKEN);

  const uploadResult = await forwardWechatRequest({
    url: `https://api.weixin.qq.com/cgi-bin/material/add_material?access_token=${encodeURIComponent(TOKEN)}&type=image`,
    method: 'UPLOAD',
    upload: { buffer: COVER_BYTES, fileName: 'cover.jpg', mimeType: 'image/jpeg' },
    direct: true,
    proxyUrl: 'this-invalid-proxy-is-ignored-in-direct-mode',
    fetchImpl,
    secrets: [TOKEN],
  });
  assert.equal(uploadResult.media_id, 'direct-cover-media-id');

  assert.equal(calls.length, 2);
  assert.equal(calls[0].target.origin, 'https://api.weixin.qq.com');
  assert.equal(calls[0].init.method, 'POST');
  assert.match(String(calls[0].init.headers?.['Content-Type'] ?? ''), /^application\/json/i);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    grant_type: 'client_credential',
    appid: APP_ID,
    secret: APP_SECRET,
  });

  assert.equal(calls[1].target.origin, 'https://api.weixin.qq.com');
  assert.equal(calls[1].init.method, 'POST');
  assert.ok(calls[1].init.body instanceof FormData);
  const media = calls[1].init.body.get('media');
  assert.ok(media);
  assert.equal(media.name, 'cover.jpg');
  assert.equal(media.type, 'image/jpeg');
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), COVER_BYTES);
});

test('CLI dry-run 不调用 fetch，只写 .tmp/wechat-dry-run 并输出篇数/标题/字数', async () => {
  const markdown = '# AI 每日简报｜2026-12-31\n\n## 今日要点\n\n- **测试新闻一**：[来源](https://example.com/one)\n- 测试新闻二\n';
  await withReportDir(markdown, async (cwd) => {
    const stdout = makeStream();
    const stderr = makeStream();
    let fetchCalls = 0;
    const exitCode = await runCli(['--dry-run'], {
      cwd,
      env: { REPORT_DATE: '2026-12-31' },
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error('dry-run 不应调用 fetch');
      },
      stdout,
      stderr,
    });
    assert.equal(exitCode, 0, stderr.text());
    assert.equal(fetchCalls, 0);
    assert.equal(stderr.text(), '');
    const out = stdout.text();
    assert.match(out, /共拆分为 1 篇/);
    assert.match(out, /1 个草稿批次/);
    assert.match(out, /AI 每日简报｜2026-12-31/);
    assert.match(out, /HTML 字符数：\d+/);
    assert.match(out, /未调用任何微信接口/);

    const outputDir = path.join(cwd, '.tmp', 'wechat-dry-run');
    const entries = (await fs.readdir(outputDir)).sort();
    assert.deepEqual(entries, ['article-01.html', 'manifest.json']);
    const html = await fs.readFile(path.join(outputDir, 'article-01.html'), 'utf8');
    assert.ok(html.startsWith('<section '));
    assert.ok(html.length < 20000);
    assert.ok(html.includes('测试新闻一'));
    const manifest = JSON.parse(await fs.readFile(path.join(outputDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.articleCount, 1);
    assert.equal(manifest.batchCount, 1);
    assert.equal(manifest.author, '小崔');
    assert.equal(manifest.maxHtmlChars, 18000);
    assert.equal(
      manifest.reportUrl,
      'https://github.com/devcui/news/blob/main/reports/2026-12/2026_12_31.md',
    );
    assert.equal(manifest.articles[0].htmlChars, html.length);
    assert.equal(manifest.articles[0].author, '小崔');
  });
});

test('第三方排版器拆篇后保留顶层序号并让脚注随篇输出', async () => {
  const lines = ['# AI 每日简报｜2026-12-31', ''];
  for (let index = 1; index <= 6; index += 1) {
    lines.push(
      `${index}. [第${index}条测试标题](https://example.com/item-${index})`,
      `   这是第${index}条的正文内容，包含足够多的中文字符来测试分篇和链接脚注。`.repeat(4),
      '',
    );
  }
  const articles = await buildWechatArticlesWithRenderer(lines.join('\n'), {
    date: '2026-12-31',
    reportUrl: REPORT_URL,
    maxHtmlChars: 1600,
  });
  assert.ok(articles.length > 1, '长报告应拆成多篇');
  for (const article of articles) {
    assert.ok(article.content.startsWith('<section '));
    assert.ok(article.content.length < 1600);
    assert.ok(article.content.includes('example.com/item-'));
    assert.ok(article.content.includes('第') && article.content.includes('条测试标题'));
    assert.ok(article.content.includes('注')); // 脚注区随每篇输出
  }
  const allText = articles
    .map((article) => visibleText(article.content))
    .join('\n')
    .replace(/\s+/g, ' ');
  for (let index = 1; index <= 6; index += 1) {
    assert.match(allText, new RegExp(`(?:^|\\s)${index}\\.\\s*第${index}条测试标题`));
  }
});

test('publishWechatDrafts 只调用创建草稿所需的三个接口，绝不调用 freepublish', async () => {
  const article = makeArticle();
  const mock = createWechatFetch({ statuses: [0] });
  const logs = [];
  const result = await publishWechatDrafts({
    articles: [article],
    appId: APP_ID,
    appSecret: APP_SECRET,
    coverPath,
    fetchImpl: mock.fetchImpl,
    log: (line) => logs.push(String(line)),
  });
  assert.equal(result.articleCount, 1);
  assert.equal(result.batchCount, 1);
  assert.equal(result.results[0].draftMediaId, 'draft-media-1');
  assert.deepEqual(result.results[0].articleTitles, [article.title]);
  assert.deepEqual(
    mock.calls.map((call) => call.path),
    ['/cgi-bin/stable_token', '/cgi-bin/material/add_material', '/cgi-bin/draft/add'],
  );
  assert.ok(logs.every((line) => !/freepublish|发布任务已提交/.test(line)));
  for (const secret of [TOKEN, APP_SECRET, APP_ID]) {
    assert.ok(!logs.join('\n').includes(secret));
  }
});

test('CLI 默认只保存到公众号草稿箱，不提交发布', async () => {
  const markdown = '# AI 每日简报｜2026-12-31\n\n## 今日要点\n\n- 默认草稿模式测试新闻\n';
  await withReportDir(markdown, async (cwd) => {
    const stdout = makeStream();
    const stderr = makeStream();
    const mock = createWechatFetch({ statuses: [0] });
    const exitCode = await runCli(
      ['--cover', coverPath],
      {
        cwd,
        env: {
          REPORT_DATE: '2026-12-31',
          WECHAT_APP_ID: APP_ID,
          WECHAT_APP_SECRET: APP_SECRET,
        },
        fetchImpl: mock.fetchImpl,
        stdout,
        stderr,
      },
    );
    assert.equal(exitCode, 0, stderr.text());
    assert.equal(stderr.text(), '');
    assert.match(stdout.text(), /草稿已保存到公众号草稿箱/);
    assert.match(stdout.text(), /未自动发布/);
    assert.match(stdout.text(), /draft-media-1/);
    assert.deepEqual(
      mock.calls.map((call) => call.path),
      ['/cgi-bin/stable_token', '/cgi-bin/material/add_material', '/cgi-bin/draft/add'],
    );
    assert.ok(!mock.calls.some((call) => /freepublish/.test(call.path)));
    for (const secret of [TOKEN, APP_SECRET, APP_ID]) {
      assert.ok(!stdout.text().includes(secret));
      assert.ok(!stderr.text().includes(secret));
    }
  });
});

test('CLI 真实模式缺少 Secrets 时明确失败、不输出任何值、不调用 fetch', async () => {
  const markdown = '# AI 每日简报｜2026-12-31\n\n测试正文。\n';
  await withReportDir(markdown, async (cwd) => {
    const stdout = makeStream();
    const stderr = makeStream();
    let fetchCalls = 0;
    const exitCode = await runCli([], {
      cwd,
      env: { REPORT_DATE: '2026-12-31' },
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error('缺少 Secrets 时不应调用 fetch');
      },
      stdout,
      stderr,
    });
    assert.equal(exitCode, 1);
    assert.equal(fetchCalls, 0);
    assert.equal(stdout.text(), '');
    assert.match(stderr.text(), /缺少环境变量/);
    assert.match(stderr.text(), /WECHAT_APP_ID/);
    assert.match(stderr.text(), /WECHAT_APP_SECRET/);
    await assert.rejects(fs.access(path.join(cwd, '.tmp')), /ENOENT/);
  });
});

test('CLI 真实模式使用 mock fetch 发布成功，且不写 dry-run 目录、不泄露 Secret/token', async () => {
  const markdown = '# AI 每日简报｜2026-12-31\n\n## 今日要点\n\n- CLI 真实模式测试新闻\n';
  await withReportDir(markdown, async (cwd) => {
    const stdout = makeStream();
    const stderr = makeStream();
    const mock = createWechatFetch({ statuses: [0] });
    const exitCode = await runCli(
      ['--publish', '--poll-attempts', '2', '--poll-interval-ms', '0', '--cover', coverPath],
      {
        cwd,
        env: {
          REPORT_DATE: '2026-12-31',
          WECHAT_APP_ID: APP_ID,
          WECHAT_APP_SECRET: APP_SECRET,
        },
        fetchImpl: mock.fetchImpl,
        sleepImpl: async () => {},
        stdout,
        stderr,
      },
    );
    assert.equal(exitCode, 0, stderr.text());
    assert.equal(stderr.text(), '');
    const out = stdout.text();
    assert.match(out, /发布完成：共 1 篇/);
    assert.match(out, /publish_id=publish-1/);
    assert.match(out, /https:\/\/mp\.weixin\.qq\.com\/s\/mock-1/);
    for (const secret of [TOKEN, APP_SECRET, APP_ID]) {
      assert.ok(!out.includes(secret), 'stdout 泄露敏感值');
      assert.ok(!stderr.text().includes(secret), 'stderr 泄露敏感值');
    }
    assert.ok(!/access_token=/i.test(out));
    assert.match(out, /微信代理转发模式/);
    assert.equal(mock.calls.length, 5);
    assert.equal(mock.calls[0].proxyUrl, DEFAULT_WECHAT_PROXY_URL);
    await assert.rejects(fs.access(path.join(cwd, '.tmp')), /ENOENT/);
  });
});

test('publishWechatArticles 在 direct:true 时显式直连，完整流程仍可完成', async () => {
  const article = makeArticle();
  const mock = createWechatFetch({ statuses: [0], expectedProxyUrl: null });
  const logs = [];
  const result = await publishWechatArticles({
    articles: [article],
    appId: APP_ID,
    appSecret: APP_SECRET,
    coverPath,
    direct: true,
    proxyUrl: 'https://unused-proxy.example/wechat',
    fetchImpl: mock.fetchImpl,
    sleepImpl: async () => {
      throw new Error('publish_status=0 时不应 sleep');
    },
    pollAttempts: 2,
    pollIntervalMs: 0,
    log: (line) => logs.push(String(line)),
  });

  assert.equal(result.batchCount, 1);
  assert.deepEqual(result.results[0].articleUrls, ['https://mp.weixin.qq.com/s/mock-1']);
  assert.equal(mock.calls.length, 5);
  assert.equal(mock.calls.every((call) => call.proxyUrl === null), true);
  assert.equal(mock.calls.every((call) => call.targetUrl.startsWith('https://api.weixin.qq.com/')), true);
  const materialCall = mock.calls.find((call) => call.path === '/cgi-bin/material/add_material');
  assert.equal(materialCall.method, 'UPLOAD');
  assert.equal(materialCall.fileName, 'cover.jpg');
  assert.equal(materialCall.mimeType, 'image/jpeg');
  assert.deepEqual(Buffer.from(materialCall.fileData, 'base64'), COVER_BYTES);
  const logText = logs.join('\n');
  assert.match(logText, /直连微信 API 模式/);
  for (const secret of [TOKEN, APP_SECRET, APP_ID]) assert.ok(!logText.includes(secret));
  assert.ok(!/access_token=/i.test(logText));
});

test('CLI 真实模式支持 WECHAT_PROXY_URL 覆盖，以及 WECHAT_DIRECT=1 显式直连', async () => {
  const markdown = '# AI 每日简报｜2026-12-31\n\n## 今日要点\n\n- 转发与直连 CLI 测试\n';
  const customProxy = 'https://custom-wechat-proxy.example/relay';

  await withReportDir(markdown, async (cwd) => {
    const stdout = makeStream();
    const stderr = makeStream();
    const mock = createWechatFetch({ statuses: [0], expectedProxyUrl: customProxy });
    const exitCode = await runCli(
      ['--publish', '--poll-attempts', '2', '--poll-interval-ms', '0', '--cover', coverPath],
      {
        cwd,
        env: {
          REPORT_DATE: '2026-12-31',
          WECHAT_APP_ID: APP_ID,
          WECHAT_APP_SECRET: APP_SECRET,
          WECHAT_PROXY_URL: customProxy,
        },
        fetchImpl: mock.fetchImpl,
        sleepImpl: async () => {},
        stdout,
        stderr,
      },
    );
    assert.equal(exitCode, 0, stderr.text());
    assert.equal(mock.calls.length, 5);
    assert.equal(mock.calls.every((call) => call.proxyUrl === customProxy), true);
    assert.match(stdout.text(), /微信代理转发模式/);
    for (const secret of [TOKEN, APP_SECRET, APP_ID]) {
      assert.ok(!stdout.text().includes(secret));
    }
  });

  await withReportDir(markdown, async (cwd) => {
    const stdout = makeStream();
    const stderr = makeStream();
    const mock = createWechatFetch({ statuses: [0], expectedProxyUrl: null });
    const exitCode = await runCli(
      ['--publish', '--poll-attempts', '2', '--poll-interval-ms', '0', '--cover', coverPath],
      {
        cwd,
        env: {
          REPORT_DATE: '2026-12-31',
          WECHAT_APP_ID: APP_ID,
          WECHAT_APP_SECRET: APP_SECRET,
          WECHAT_DIRECT: '1',
          WECHAT_PROXY_URL: 'not-used-in-direct-mode',
        },
        fetchImpl: mock.fetchImpl,
        sleepImpl: async () => {},
        stdout,
        stderr,
      },
    );
    assert.equal(exitCode, 0, stderr.text());
    assert.equal(mock.calls.length, 5);
    assert.equal(mock.calls.every((call) => call.proxyUrl === null), true);
    assert.match(stdout.text(), /直连微信 API 模式/);
    for (const secret of [TOKEN, APP_SECRET, APP_ID]) {
      assert.ok(!stdout.text().includes(secret));
    }
  });
});

test('CLI 非法 WECHAT_PROXY_URL 明确失败、不发起 fetch、不输出 Secret', async () => {
  const markdown = '# AI 每日简报｜2026-12-31\n\n测试正文。\n';
  await withReportDir(markdown, async (cwd) => {
    const stdout = makeStream();
    const stderr = makeStream();
    let fetchCalls = 0;
    const exitCode = await runCli(
      ['--cover', coverPath, '--poll-attempts', '1', '--poll-interval-ms', '0'],
      {
        cwd,
        env: {
          REPORT_DATE: '2026-12-31',
          WECHAT_APP_ID: APP_ID,
          WECHAT_APP_SECRET: APP_SECRET,
          WECHAT_PROXY_URL: 'http://insecure-proxy.example/relay',
        },
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error('非法代理地址时不应调用 fetch');
        },
        stdout,
        stderr,
      },
    );
    assert.equal(exitCode, 1);
    assert.equal(fetchCalls, 0);
    assert.match(stderr.text(), /必须使用 https:\/\//);
    for (const secret of [APP_SECRET, APP_ID]) {
      assert.ok(!stderr.text().includes(secret));
      assert.ok(!stdout.text().includes(secret));
    }
  });
});

test('词库门禁在任何微信接口调用前拦截命中文章，且日志与错误不泄露命中词', async () => {
  const markdown = '# AI 每日简报｜2026-12-31\n\n## 今日要点\n\n- 测试禁词出现在正文。\n';
  const article = makeArticle(markdown);
  const mock = createWechatFetch();
  const logs = [];
  const entry = { term: '测试禁词', normalized: '测试禁词', ascii: false, files: ['测试词库.txt'] };
  await assert.rejects(
    () => publishWechatDrafts({
      articles: [article],
      appId: APP_ID,
      appSecret: APP_SECRET,
      coverPath,
      lexiconEntries: [entry],
      fetchImpl: mock.fetchImpl,
      log: (line) => logs.push(String(line)),
    }),
    (error) => {
      assert.equal(error.code, 'PUBLISH_LEXICON_GATE_FAILED');
      assert.match(error.message, /发布前词库复核未通过（AI 每日简报）：发现 1 个词/);
      assert.match(error.message, /已阻止上传，未调用微信接口/);
      assert.ok(!error.message.includes('测试禁词'), '错误消息不得包含命中词');
      assert.equal(error.publishGate.uniqueTerms, 1);
      assert.deepEqual(error.publishGate.files, ['测试词库.txt']);
      return true;
    },
  );
  assert.equal(mock.calls.length, 0, '词库门禁未通过时不得调用任何微信接口');
  assert.ok(!logs.join('\n').includes('测试禁词'), '日志不得包含命中词');
  for (const secret of [TOKEN, APP_SECRET, APP_ID]) assert.ok(!logs.join('\n').includes(secret));
});

test('空词库配置会失败关闭，不调用任何微信接口', async () => {
  const article = makeArticle();
  const mock = createWechatFetch();
  await assert.rejects(
    () => publishWechatDrafts({
      articles: [article],
      appId: APP_ID,
      appSecret: APP_SECRET,
      coverPath,
      lexiconEntries: [],
      fetchImpl: mock.fetchImpl,
    }),
    /没有加载到任何词库词条，已阻止上传/,
  );
  assert.equal(mock.calls.length, 0);
});

test('deleteWechatDrafts 只调用 stable_token 与 draft/delete，逐条删除且不泄露凭据', async () => {
  const ids = ['draft-old-1', 'draft-old-2'];
  const mock = createWechatFetch();
  const logs = [];
  const result = await deleteWechatDrafts({
    mediaIds: ids,
    appId: APP_ID,
    appSecret: APP_SECRET,
    fetchImpl: mock.fetchImpl,
    log: (line) => logs.push(String(line)),
  });
  assert.equal(result.deletedCount, 2);
  assert.deepEqual(result.results.map((item) => item.mediaId), ids);
  assert.deepEqual(
    mock.calls.map((call) => call.path),
    ['/cgi-bin/stable_token', '/cgi-bin/draft/delete', '/cgi-bin/draft/delete'],
  );
  assert.deepEqual(mock.calls.slice(1).map((call) => call.data), ids.map((mediaId) => ({ media_id: mediaId })));
  assert.equal(mock.calls.some((call) => /draft\/add|freepublish/.test(call.path)), false);
  assert.equal(mock.counts.draftCount, 0);
  assert.equal(mock.counts.deleteCount, 2);
  const logText = logs.join('\n');
  for (const secret of [TOKEN, APP_SECRET, APP_ID]) assert.ok(!logText.includes(secret));
  assert.ok(!/access_token=/i.test(logText));
});

test('deleteWechatDrafts 非法 media_id 在发起 fetch 前失败，部分失败会报告进度', async () => {
  let fetchCalls = 0;
  await assert.rejects(
    () => deleteWechatDrafts({
      mediaIds: ['bad id!'],
      appId: APP_ID,
      appSecret: APP_SECRET,
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error('非法 media_id 不应调用 fetch');
      },
    }),
    /media_id 格式不合法/,
  );
  assert.equal(fetchCalls, 0);

  const mock = createWechatFetch({
    custom: ({ parsed, call }) => {
      if (parsed.pathname === '/cgi-bin/draft/delete' && call.data?.media_id === 'draft-old-2') {
        return jsonResponse({ errcode: 40007, errmsg: 'invalid media_id' });
      }
      return undefined;
    },
  });
  await assert.rejects(
    () => deleteWechatDrafts({
      mediaIds: ['draft-old-1', 'draft-old-2'],
      appId: APP_ID,
      appSecret: APP_SECRET,
      fetchImpl: mock.fetchImpl,
    }),
    (error) => {
      assert.match(error.message, /前 1\/2 个旧草稿已删除，后续删除失败/);
      assert.equal(error.partialResults?.length, 1);
      assert.equal(error.partialResults[0].mediaId, 'draft-old-1');
      return true;
    },
  );
  assert.equal(mock.calls.filter((call) => call.path === '/cgi-bin/draft/delete').length, 2);
  assert.equal(mock.counts.deleteCount, 1);
});
