import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildGithubBundle,
  buildOpml,
  enrichFrontierContent,
  extractArticleContent,
  extractReadableExcerpt,
  normalizeCclankItem,
  runCollect,
  selectFrontierCandidates,
  selectPaperCandidates,
} from '../scripts/collect.mjs';
import { createDeduper, itemHashes } from '../scripts/dedupe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_DATE = '2026-12-30';
const NOW = new Date('2026-12-30T10:00:00.000Z');
const LONG_SUMMARY =
  'This item reports on artificial intelligence model releases, benchmark results and enterprise deployment details for teams building with large language models. '.repeat(
    3,
  );

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function articleHtml(label) {
  const paragraph = `${label} is a detailed article about artificial intelligence systems, evaluation benchmarks and real-world deployment written for an engineering audience. `;
  return `<html><head><title>${label}</title><meta name="description" content="Meta fallback for ${label}"></head><body><article><h1>${label}</h1><p>${paragraph.repeat(3)}</p><p>${paragraph.repeat(2)}</p></article></body></html>`;
}

function seenMapFor(items) {
  const seen = {};
  for (const item of items) {
    for (const hash of itemHashes(item)) seen[hash] = { reportDate: '2026-12-29' };
  }
  return seen;
}

async function makeTempRoot(t, config) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'news-collect-test-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  if (config) {
    await fs.mkdir(path.join(root, 'config'), { recursive: true });
    await fs.writeFile(path.join(root, 'config', 'sources.json'), JSON.stringify(config, null, 2));
  }
  return root;
}

function findArg(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

async function runMainScenario(t) {
  const config = JSON.parse(await fs.readFile(path.join(ROOT, 'config', 'sources.json'), 'utf8'));
  const root = await makeTempRoot(t);
  const firstFeed = config.feeds[0];
  const seenFeedTitle = `${firstFeed.name} AI release 0`;
  const seenFeedUrl = `https://example.com/feed/${firstFeed.id}/0`;
  const seenPaper = { url: 'https://arxiv.org/abs/2412.10005', title: 'Paper 5 on AI Reasoning' };
  const seenTrending = { url: 'https://github.com/org/ai-trend-0', title: 'org/ai-trend-0' };
  const seenSearch = { url: 'https://github.com/seen-org/seen-search', title: 'seen-org/seen-search' };
  const seen = seenMapFor([
    { url: seenFeedUrl, title: seenFeedTitle },
    seenPaper,
    seenTrending,
    seenSearch,
  ]);

  const calls = [];
  const fetchCalls = [];
  const hnItems = [];
  for (let i = 0; i < 10; i += 1) {
    hnItems.push({
      source: 'Hacker News',
      title: `HN AI story ${i}`,
      url: i === 1 ? 'https://x.com/user/status/1' : i === 2 ? 'https://example.com/articles/broken' : `https://example.com/articles/hn-${i}`,
      hn_url: `https://news.ycombinator.com/item?id=${1000 + i}`,
      heat: `${120 - i} points`,
      time: '2026-12-30T08:00:00.000Z',
    });
  }
  hnItems.push({ source: 'Hacker News', title: 'Smart fill non keyword', url: 'https://example.com/smart-fill', hn_url: 'https://news.ycombinator.com/item?id=9999', smart_fill: true, time: '2026-12-30T08:00:00.000Z' });

  const cclankFixtures = {
    hackernews: hnItems,
    devto: Array.from({ length: 5 }, (_, i) => ({ source: 'Dev.to', title: `Dev.to AI engineering ${i}`, url: `https://dev.to/ai/entry-${i}`, summary: LONG_SUMMARY, heat: 20 - i, time: '2026-12-30T07:00:00.000Z', tags: ['ai'] })),
    lobsters: Array.from({ length: 3 }, (_, i) => ({ source: 'Lobsters', title: `Lobsters AI discussion ${i}`, url: `https://lobste.rs/ai/entry-${i}`, summary: LONG_SUMMARY, heat: 10 - i, time: '2026-12-30T07:00:00.000Z' })),
    ai_newsletters: Array.from({ length: 3 }, (_, i) => ({ source: 'AI Newsletters', title: `AI newsletter issue ${i}`, url: `https://example.com/newsletter/ai-${i}`, summary: LONG_SUMMARY, time: '2026-12-30T06:00:00.000Z' })),
    aihot: Array.from({ length: 6 }, (_, i) => ({ source: 'AIHot', title: `AIHot 中文 AI 快讯 ${i}`, url: `https://aihot.example.com/zh/${i}`, summary: `${LONG_SUMMARY} 中文人工智能资讯补充内容。`, heat: 9 - i, time: '2026-12-30T07:30:00.000Z' })),
    import_ai: Array.from({ length: 3 }, (_, i) => ({ source: 'Import AI', title: `Import AI issue ${i}`, url: `https://example.com/import-ai/${i}`, summary: LONG_SUMMARY, time: '2026-12-30T05:00:00.000Z' })),
    latentspace_ainews: Array.from({ length: 3 }, (_, i) => ({ source: 'Latent Space', title: `Latent Space AI news ${i}`, url: `https://example.com/latent-space/${i}`, summary: LONG_SUMMARY, time: '2026-12-30T05:30:00.000Z' })),
  };

  const rssOutput = [];
  for (const feed of config.feeds) {
    for (let i = 0; i < 2; i += 1) {
      rssOutput.push({
        source: feed.name,
        title: `${feed.name} AI release ${i}`,
        url: `https://example.com/feed/${feed.id}/${i}`,
        summary: LONG_SUMMARY,
        time: '2026-12-30T06:30:00.000Z',
      });
    }
  }

  const paperRows = [];
  for (let i = 0; i < 46; i += 1) {
    const id = `2412.${String(10000 + i)}`;
    paperRows.push({
      id,
      title: `Paper ${i} on AI Reasoning`,
      authors: [{ name: `Author ${i}` }],
      abstract: `Abstract for paper ${i}: ${'we study reasoning, evaluation and efficient inference for language models. '.repeat(8)}`,
      url: `https://arxiv.org/abs/${id}`,
      pdf: `https://arxiv.org/pdf/${id}`,
      date: '2026-12-29',
      score: 100 - i,
      category: 'cs.AI',
      source: i % 2 === 0 ? 'hf-trending' : 'hf-daily',
      hf_upvotes: i < 10 ? 50 - i : null,
    });
  }
  paperRows.push({
    id: '2412.10000',
    title: 'Paper 0 on AI Reasoning',
    abstract: 'duplicate via HF URL with fewer upvotes',
    url: 'https://huggingface.co/papers/2412.10000',
    pdf: '',
    authors: [],
    date: '2026-12-29',
    score: 10,
    source: 'hf-daily',
    hf_upvotes: 5,
  });
  paperRows.push({
    id: '2412.10005',
    title: 'Paper 5 on AI Reasoning',
    abstract: 'seen paper with huge upvotes should stay hidden',
    url: 'https://arxiv.org/abs/2412.10005',
    pdf: '',
    authors: [],
    date: '2026-12-29',
    score: 999,
    source: 'hf-trending',
    hf_upvotes: 999,
  });

  const trendingRows = [];
  for (let i = 0; i < 10; i += 1) {
    trendingRows.push({
      repo: `org/ai-trend-${i}`,
      owner: 'org',
      name: `ai-trend-${i}`,
      url: `https://github.com/org/ai-trend-${i}`,
      description: `AI trending project ${i}`,
      language: i % 2 === 0 ? 'Python' : null,
      stars_total: 1000 + i,
      forks_total: 50,
      stars_period: 100 - i,
      period: 'daily',
      score: 10,
      matched_keywords: ['AI'],
      relevant: true,
      rank: i + 1,
    });
  }
  trendingRows.push({ repo: 'bad/non-ai-tool', url: 'https://github.com/bad/non-ai-tool', description: 'A browser extension unrelated to machine intelligence', relevant: false, stars_total: 9999, stars_period: 999 });
  trendingRows.push({ repo: 'org/ai-no-keywords', url: 'https://github.com/org/ai-no-keywords', description: 'AI agent toolkit', language: 'TypeScript', stars_total: 2000, stars_period: 80, relevant: true, matched_keywords: [], rank: 11 });

  const searchRepos = [];
  for (let i = 0; i < 12; i += 1) {
    searchRepos.push({
      full_name: `search-org/unseen-ai-${i}`,
      html_url: `https://github.com/search-org/unseen-ai-${i}`,
      description: `Unseen AI project ${i}`,
      stargazers_count: 500 + i,
      language: 'Rust',
      topics: ['ai', 'llm'],
      pushed_at: '2026-12-29T12:00:00Z',
      default_branch: 'main',
    });
  }
  searchRepos.push(
    { full_name: 'org/ai-trend-1', html_url: 'https://github.com/org/ai-trend-1', description: 'duplicate trending', stargazers_count: 9, topics: ['ai'] },
    { full_name: 'org/ai-no-keywords', html_url: 'https://github.com/org/ai-no-keywords', description: 'duplicate trending 2', stargazers_count: 9, topics: ['ai'] },
    { full_name: 'seen-org/seen-search', html_url: 'https://github.com/seen-org/seen-search', description: 'seen search repo', stargazers_count: 9, topics: ['ai'] },
  );

  const runCommand = async (spec) => {
    calls.push(spec);
    assert.equal(spec.command, 'fake-python');
    const script = spec.args[0];
    if (script.endsWith('fetch_news.py')) {
      const source = findArg(spec.args, '--source');
      return { ok: true, code: 0, stdout: JSON.stringify(cclankFixtures[source] || []) };
    }
    if (script.endsWith('fetch_user_feeds.py')) {
      const opmlPath = findArg(spec.args, '--opml');
      const opmlText = await fs.readFile(opmlPath, 'utf8');
      assert.ok(opmlText.includes('xmlUrl='));
      assert.ok(opmlText.includes(firstFeed.url.replace(/&/g, '&amp;')));
      return { ok: true, code: 0, stdout: JSON.stringify(rssOutput) };
    }
    if (script.endsWith('fetch_and_score.py')) {
      assert.equal(spec.env.DAILYPAPER_CONFIG, path.join(root, 'config', 'dailypaper.json'));
      assert.equal(spec.env.DAILYPAPER_TEMP_DIR, path.join(root, 'raw', REPORT_DATE, 'tmp'));
      const outPath = findArg(spec.args, '--output');
      await fs.writeFile(outPath, JSON.stringify(paperRows), 'utf8');
      return { ok: true, code: 0, stdout: '' };
    }
    if (script.endsWith('fetch_trending.py')) {
      return { ok: true, code: 0, stdout: JSON.stringify(trendingRows) };
    }
    throw new Error(`unexpected command: ${spec.args.join(' ')}`);
  };

  const fetchImpl = async (url, init = {}) => {
    const textUrl = String(url);
    fetchCalls.push({ url: textUrl, headers: init.headers || {} });
    if (textUrl === 'https://api.github.com/search/repositories?q=topic%3Aai%20pushed%3A%3E%3D2026-12-24&sort=stars&order=desc&per_page=50&page=1') {
      assert.equal(init.headers.Authorization, 'Bearer test-token');
      return jsonResponse({ total_count: 15, items: searchRepos });
    }
    if (textUrl.startsWith('https://raw.githubusercontent.com/')) {
      if (textUrl.includes('org/ai-trend-2/')) throw new Error('README unavailable');
      const match = textUrl.match(/^https:\/\/raw\.githubusercontent\.com\/(.+)\/HEAD\/(.+)$/);
      const fullName = match ? match[1] : '';
      const fileName = match ? match[2] : '';
      if (fullName === 'org/ai-no-keywords' && fileName === 'README.md') {
        return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      if (fullName === 'org/ai-trend-9') {
        const longReadme = `# ${fullName}\n\n![badge](https://img.example/badge.svg)\n\n${`This README for ${fullName} explains the AI system architecture and usage in detail. `.repeat(70)}\n\nEND-OF-LONG-README`;
        return new Response(longReadme, {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      return new Response(`# ${fullName}\n\n![badge](https://img.example/badge.svg)\n\nThis README for ${fullName} explains the AI system architecture and usage in detail.\n`, {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    if (textUrl.startsWith('https://x.com/')) throw new Error('social URL must not be fetched');
    if (textUrl.includes('/broken')) return htmlResponse('Server error', 500);
    if (textUrl.startsWith('https://example.com/articles/')) return htmlResponse(articleHtml(textUrl.split('/').pop()));
    throw new Error(`unexpected fetch: ${textUrl}`);
  };

  const report = await runCollect({
    root,
    date: REPORT_DATE,
    now: NOW,
    config,
    env: { REPORT_DATE, PYTHON_COMMAND: 'fake-python', GITHUB_TOKEN: 'test-token' },
    fetchImpl,
    runCommand,
    seenState: { seen },
    logger: { warn: () => {} },
  });
  return { report, root, calls, fetchCalls, config, firstFeed, seen, hnItems, paperRows, trendingRows };
}

test('runCollect orchestrates real config with fake skills: 100 total, 40 papers, 20 GitHub items', async (t) => {
  const { report, root, calls, fetchCalls, config, firstFeed, seen, hnItems } = await runMainScenario(t);

  // raw.json / raw.md are written and identical to the returned report.
  const rawJsonPath = path.join(root, 'raw', REPORT_DATE, 'raw.json');
  const rawMdPath = path.join(root, 'raw', REPORT_DATE, 'raw.md');
  const onDisk = JSON.parse(await fs.readFile(rawJsonPath, 'utf8'));
  assert.deepEqual(onDisk, report);
  assert.match(await fs.readFile(rawMdPath, 'utf8'), /AI 日报原始素材 2026-12-30/);

  assert.equal(report.schemaVersion, 2);
  assert.equal(report.meta.reportDate, REPORT_DATE);
  assert.equal(report.meta.targetN, 100);
  assert.deepEqual(report.meta.target, { total: 100, papers: 40, minPapers: 30 });
  assert.deepEqual(report.meta.counts, { frontier: 59, githubTop20: 1, githubItems: 20, papers: 40, total: 100 });
  assert.equal(report.meta.aiFiltered.total, 0);
  assert.equal(report.meta.shortfall, null);
  assert.equal(report.frontier.length, 59);
  assert.equal(report.papers.length, 40);
  assert.equal(report.githubTop20.length, 1);

  // Source statuses cover all cclank sources plus RSS, papers and GitHub.
  const ids = report.meta.sources.map((source) => source.id);
  for (const spec of config.cclankSources) assert.ok(ids.includes(spec.id), `missing source ${spec.id}`);
  assert.ok(ids.includes('main-feeds'));
  assert.ok(ids.includes('papers'));
  assert.ok(ids.includes('github'));
  assert.ok(report.meta.sources.every((source) => source.status === 'ok'), JSON.stringify(report.meta.sources));
  assert.equal(report.meta.dedupe.seenCount, Object.keys(seen).length);

  // Subprocess invocations: cclank uses --no-save, HN passes AI keywords, RSS OPML 3/160.
  const newsCalls = calls.filter((call) => call.args[0].endsWith('fetch_news.py'));
  assert.equal(newsCalls.length, config.cclankSources.length);
  const hnCall = newsCalls.find((call) => findArg(call.args, '--source') === 'hackernews');
  assert.ok(hnCall.args.includes('--no-save'));
  assert.ok(findArg(hnCall.args, '--keyword').includes('Claude'));
  assert.ok(findArg(hnCall.args, '--keyword').split(',').length >= 10);
  const rssCall = calls.find((call) => call.args[0].endsWith('fetch_user_feeds.py'));
  assert.equal(findArg(rssCall.args, '--per-feed'), '3');
  assert.equal(findArg(rssCall.args, '--limit'), '160');
  const papersCall = calls.find((call) => call.args[0].endsWith('fetch_and_score.py'));
  assert.equal(findArg(papersCall.args, '--date'), REPORT_DATE);
  assert.equal(findArg(papersCall.args, '--days'), '3');
  assert.equal(findArg(papersCall.args, '--ranker'), 'keyword');
  assert.ok(calls.some((call) => call.args[0].endsWith('fetch_trending.py') && findArg(call.args, '--since') === 'daily'));

  // Every frontier candidate is complete, unseen, non-empty, balanced and capped.
  const feedLangs = new Set(config.feeds.map((feed) => feed.lang));
  const frontierLangs = new Set(report.frontier.map((item) => item.lang));
  for (const lang of feedLangs) assert.ok(frontierLangs.has(lang), `missing language ${lang}`);
  for (const lang of ['en', 'zh', 'ja', 'ko']) {
    const count = report.frontier.filter((item) => item.lang === lang).length;
    if (feedLangs.has(lang) || config.cclankSources.some((source) => source.lang === lang)) {
      assert.ok(count >= 4, `language floor for ${lang}: ${count}`);
    }
  }
  for (const item of report.frontier) {
    assert.ok(item.id && item.sourceId && item.sourceName && item.title && item.url && item.summary);
    assert.ok(['full', 'summary_only'].includes(item.contentStatus));
    assert.ok(item.summary.length > 20, `thin summary: ${item.title}`);
  }
  assert.ok(!report.frontier.some((item) => item.url === `https://example.com/feed/${firstFeed.id}/0`), 'seen feed item must be hidden');
  const bySource = new Map();
  for (const item of report.frontier) bySource.set(item.sourceId, (bySource.get(item.sourceId) || 0) + 1);
  assert.ok((bySource.get('hackernews') || 0) <= 10);
  assert.ok((bySource.get('hackernews') || 0) >= 1);
  for (const feed of config.feeds) assert.ok((bySource.get(feed.id) || 0) <= 4, `feed cap ${feed.id}`);
  for (const source of config.cclankSources) {
    if (source.id === 'hackernews') continue;
    const cap = ['devto', 'ai_newsletters'].includes(source.id) ? 12 : 4;
    assert.ok((bySource.get(source.id) || 0) <= cap, `source cap ${source.id}`);
  }
  assert.ok(!report.frontier.some((item) => /smart.fill non keyword/i.test(item.title)));
  for (const item of report.frontier.filter((entry) => entry.sourceId === 'hackernews')) {
    assert.equal(item.discussionUrl.startsWith('https://news.ycombinator.com/item?id='), true);
    assert.ok(item.heat.endsWith('points'));
    assert.ok(item.contentStatus === 'full' || item.contentStatus === 'summary_only');
  }
  assert.ok(report.frontier.some((item) => item.sourceId === 'hackernews' && item.contentStatus === 'full'));
  assert.ok(!fetchCalls.some((call) => call.url.startsWith('https://x.com/')));
  assert.ok(fetchCalls.some((call) => call.url === 'https://example.com/articles/hn-0'));

  // hn smart-fill item was not selected even though fixture included it; HN cap holds (10 kept from 10 normal).
  assert.equal(hnItems.filter((item) => !item.smart_fill).length, 10);

  // Papers: priority by upvotes/score, seen + duplicate removed, only final 40 output.
  assert.equal(report.papers.length, 40);
  assert.ok(!report.papers.some((paper) => paper.url.includes('2412.10005')), 'seen paper hidden');
  assert.equal(report.papers.filter((paper) => paper.title === 'Paper 0 on AI Reasoning').length, 1);
  assert.ok(report.papers.find((paper) => paper.title === 'Paper 0 on AI Reasoning').upvotes === 50);
  assert.deepEqual(report.papers.slice(0, 9).map((paper) => paper.upvotes), [50, 49, 48, 47, 46, 44, 43, 42, 41]);
  assert.equal(report.papers[9].upvotes, 0);
  assert.equal(report.papers[9].title, 'Paper 10 on AI Reasoning');
  for (const paper of report.papers) {
    assert.ok(paper.id && paper.sourceId && paper.sourceName === 'arXiv' || /Hugging Face/.test(paper.sourceName));
    assert.ok(paper.title && paper.url && paper.summary && paper.abstract && paper.authors);
    assert.equal(paper.contentStatus, 'abstract');
    assert.equal(typeof paper.score, 'number');
    assert.equal(typeof paper.upvotes, 'number');
  }

  // GitHub bundle: Trending first, unseen Search fills to 20, README summaries.
  const bundle = report.githubTop20[0];
  assert.equal(bundle.type, 'github-top20');
  assert.equal(bundle.id, 'github-ai-top20');
  assert.equal(bundle.title, 'GitHub 当日 AI 项目 Top 20');
  assert.equal(bundle.url, 'https://github.com/trending');
  assert.equal(bundle.items.length, 20);
  assert.deepEqual(bundle.items.map((item) => item.rank), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal(bundle.items.filter((item) => item.basis === 'trending-daily').length, 10);
  assert.equal(bundle.items.filter((item) => item.basis === 'search-topic-ai-7d').length, 10);
  assert.ok(bundle.items.slice(0, 10).every((item) => item.basis === 'trending-daily'));
  assert.ok(!bundle.items.some((item) => item.fullName === 'org/ai-trend-0'), 'seen trending repo hidden');
  assert.ok(!bundle.items.some((item) => item.fullName === 'seen-org/seen-search'), 'seen search repo hidden');
  assert.ok(!bundle.items.some((item) => item.fullName === 'bad/non-ai-tool'), 'irrelevant trending repo hidden');
  assert.ok(bundle.items.some((item) => item.fullName === 'org/ai-no-keywords'));
  assert.equal(new Set(bundle.items.map((item) => item.id)).size, 20);
  for (const item of bundle.items) {
    assert.ok(item.id && item.fullName && item.title === item.fullName && item.url && item.summary && item.basis);
    assert.equal(typeof item.stars, 'number');
    assert.ok(item.language === null || typeof item.language === 'string');
    if (item.fullName === 'org/ai-trend-2') {
      assert.equal(item.summary, 'AI trending project 2');
    } else if (item.fullName === 'org/ai-no-keywords') {
      assert.match(item.summary, /README for org\/ai-no-keywords/);
    } else if (item.basis === 'trending-daily') {
      assert.match(item.summary, /README for org\/ai-trend-/);
      assert.ok(!item.summary.includes('![badge]'));
      if (item.fullName === 'org/ai-trend-9') {
        assert.ok(item.summary.length >= 4000, `long README summary length: ${item.summary.length}`);
        assert.ok(item.summary.endsWith('…'));
        assert.ok(!item.summary.includes('END-OF-LONG-README'));
      }
    } else {
      assert.match(item.summary, /README for search-org\/unseen-ai-/);
    }
  }
  const searchCalls = fetchCalls.filter((call) => call.url.startsWith('https://api.github.com/search/repositories'));
  assert.equal(searchCalls.length, 1);
  assert.ok(decodeURIComponent(searchCalls[0].url).includes('topic:ai pushed:>=2026-12-24'));
  assert.equal(fetchCalls.filter((call) => call.url.includes('huggingface.co/api') || call.url.includes('export.arxiv.org')).length, 0);
});

test('extractArticleContent prefers body text, falls back to meta, and truncates', () => {
  const paragraph = 'This is a substantial article paragraph about artificial intelligence evaluation and deployment in production. ';
  const body = `<html><head><meta name="description" content="Meta description that should not win."></head><body><article><h1>Title</h1><p>${paragraph.repeat(4)}</p></article></body></html>`;
  const extracted = extractArticleContent(body, { maxChars: 300 });
  assert.ok(extracted.length <= 300);
  assert.ok(extracted.endsWith('…'));
  assert.ok(extracted.includes('substantial article paragraph'));
  assert.ok(!extracted.includes('Meta description'));

  const metaOnly = '<html><head><meta name="description" content="Only meta description describes the page."></head><body><div>tiny</div></body></html>';
  assert.equal(extractArticleContent(metaOnly), 'Only meta description describes the page.');
  assert.equal(extractArticleContent(''), '');
  assert.equal(extractArticleContent('{"json":true}'), '');
  assert.equal(extractReadableExcerpt('<html><body><p>Short.</p></body></html>'), '');
});

test('selectFrontierCandidates and selectPaperCandidates are pure and deterministic', () => {
  const items = [];
  for (let i = 0; i < 8; i += 1) {
    items.push({ sourceId: 'feed-en', sourceName: 'En', lang: 'en', title: `English AI story ${i}`, url: `https://en.example/${i}`, summary: 'AI summary '.repeat(20), heat: '10', publishedAt: NOW.toISOString() });
    items.push({ sourceId: 'feed-ja', sourceName: 'Ja', lang: 'ja', title: `日本語 AI ニュース ${i}`, url: `https://ja.example/${i}`, summary: 'AI summary '.repeat(20), heat: '5', publishedAt: NOW.toISOString() });
  }
  items.push({ sourceId: 'feed-zh', sourceName: 'Zh', lang: 'zh', title: '中文人工智能新闻', url: 'https://zh.example/0', summary: '摘要 '.repeat(40), heat: '8', publishedAt: NOW.toISOString() });
  items.push({ sourceId: 'feed-ko', sourceName: 'Ko', lang: 'ko', title: '한국어 인공지능 뉴스', url: 'https://ko.example/0', summary: '요약 '.repeat(40), heat: '7', publishedAt: NOW.toISOString() });
  const deduper = createDeduper({ seen: seenMapFor([{ url: 'https://en.example/0', title: 'English AI story 0' }]) });
  const selected = selectFrontierCandidates(items, { limit: 12, limits: { frontierPerFeed: 4, frontierPerLangFloor: 4, frontierHnCap: 10, frontierQiitaCap: 5 }, deduper, now: NOW });
  assert.equal(selected.length, 10);
  assert.ok(!selected.some((item) => item.url === 'https://en.example/0'));
  assert.equal(selected.filter((item) => item.lang === 'en').length, 4);
  assert.equal(selected.filter((item) => item.lang === 'ja').length, 4);
  assert.equal(selected.filter((item) => item.lang === 'zh').length, 1);
  assert.equal(selected.filter((item) => item.lang === 'ko').length, 1);

  const papers = selectPaperCandidates(
    [
      { title: 'Low score', url: 'https://arxiv.org/abs/2412.00100', score: 1, hf_upvotes: null, time: 1 },
      { title: 'High score', url: 'https://arxiv.org/abs/2412.00101', score: 9, hf_upvotes: null, time: 1 },
      { title: 'Upvoted', url: 'https://arxiv.org/abs/2412.00102', score: 0, hf_upvotes: 40, time: 1 },
      { title: 'Upvoted', url: 'https://huggingface.co/papers/2412.00102', score: 99, hf_upvotes: 1, time: 1 },
      { title: 'Seen paper', url: 'https://arxiv.org/abs/2412.00103', score: 100, hf_upvotes: 1000, time: 1 },
    ],
    { seen: seenMapFor([{ title: 'Seen paper', url: 'https://arxiv.org/abs/2412.00103' }]) },
  );
  assert.deepEqual(papers.map((paper) => paper.title), ['Upvoted', 'High score', 'Low score']);
  assert.equal(papers[0].hf_upvotes, 40);
  assert.equal(selectFrontierCandidates([], { limit: 5 }).length, 0);
  assert.equal(selectFrontierCandidates(items, { limit: 0 }).length, 0);
  assert.equal(buildGithubBundle([]), null);
  assert.equal(buildGithubBundle([{ fullName: 'a/b', url: 'https://github.com/a/b', stars: 1, basis: 'trending-daily' }]).items[0].rank, 1);
  const opml = buildOpml([{ id: 'a', name: 'A & B', url: 'https://example.com/feed?a=1&b=2', lang: 'en' }]);
  assert.ok(opml.includes('xmlUrl="https://example.com/feed?a=1&amp;b=2"'));
  assert.ok(opml.includes('A &amp; B'));
  assert.equal(normalizeCclankItem({ title: 'x', url: 'https://example.com/x', smart_fill: true }, 'hackernews'), null);
});

test('enrichFrontierContent marks failures summary_only, fills a factual fallback, and caps concurrency', async () => {
  let active = 0;
  let maxActive = 0;
  const items = [
    { sourceId: 'hackernews', sourceName: 'Hacker News', title: 'Good HN', url: 'https://example.com/good', summary: '', heat: '120 points', lang: 'en' },
    { sourceId: 'hackernews', sourceName: 'Hacker News', title: 'Social HN', url: 'https://x.com/user/status/1', summary: '', heat: '80 points', lang: 'en' },
    { sourceId: 'hackernews', sourceName: 'Hacker News', title: 'Broken HN', url: 'https://example.com/broken', summary: '', heat: '70 points', lang: 'en' },
    { sourceId: 'feed', sourceName: 'Feed', title: 'Long summary item', url: 'https://example.com/long', summary: LONG_SUMMARY, lang: 'en' },
    { sourceId: 'feed', sourceName: 'Feed', title: 'Short summary item', url: 'https://example.com/short', summary: 'Short RSS teaser.', lang: 'en' },
  ];
  const fetchImpl = async (url) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
    if (String(url).includes('/broken')) throw new Error('network failed');
    return htmlResponse(articleHtml('extracted'));
  };
  const result = await enrichFrontierContent(items, {
    limits: { readabilityConcurrency: 2, readabilityMinSummary: 300, readabilityMaxChars: 6000, hnExcerptMaxChars: 1200 },
    fetchImpl,
    logger: { warn: () => {} },
  });
  assert.equal(result, items);
  assert.ok(maxActive <= 2);
  assert.equal(items[0].contentStatus, 'full');
  assert.ok(items[0].summary.includes('extracted'));
  assert.equal(items[1].contentStatus, 'summary_only');
  assert.ok(items[1].summary.includes('Hacker News 热门讨论'));
  assert.equal(items[2].contentStatus, 'summary_only');
  assert.ok(items[2].summary.includes('Broken HN'));
  assert.equal(items[3].contentStatus, 'summary_only');
  assert.equal(items[3].summary, LONG_SUMMARY);
  assert.equal(items[4].contentStatus, 'full');
  assert.ok(items[4].summary.includes('extracted'));
  assert.ok(items.every((item) => item.summary.length > 0));
});

function smallConfig(overrides = {}) {
  return {
    timezone: 'Asia/Shanghai',
    limits: {
      hn: 10,
      targetTotal: 5,
      targetPapers: 2,
      minPapers: 2,
      githubTop: 0,
      frontierPerFeed: 4,
      frontierHnCap: 10,
      frontierQiitaCap: 5,
      frontierPerLangFloor: 1,
      ...(overrides.limits || {}),
    },
    cclankSources: overrides.cclankSources || [
      { id: 'hackernews', key: 'hackernews', name: 'Hacker News', lang: 'en', kind: 'forum', fetchLimit: 10, keywords: ['AI', 'LLM', 'agent'] },
      { id: 'devto', key: 'devto', name: 'Dev.to', lang: 'en', kind: 'community', fetchLimit: 5 },
      { id: 'lobsters', key: 'lobsters', name: 'Lobsters', lang: 'en', kind: 'community', fetchLimit: 5 },
      { id: 'import_ai', key: 'import_ai', name: 'Import AI', lang: 'en', kind: 'newsletter', fetchLimit: 3 },
    ],
    feeds: overrides.feeds || [
      { id: 'test-en-feed', name: 'Test EN AI Feed', url: 'https://feeds.example.com/en.xml', lang: 'en', kind: 'media', filter: 'ai', lookbackDays: 7 },
    ],
  };
}

test('failed sources degrade independently: cclank fallback, HN smart-fill filter, RSS fallback, no throw', async (t) => {
  const config = smallConfig();
  const root = await makeTempRoot(t, config);
  const calls = [];
  const runCommand = async (spec) => {
    calls.push(spec);
    const script = spec.args[0];
    if (script.endsWith('fetch_news.py')) {
      const source = findArg(spec.args, '--source');
      if (source === 'hackernews') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify([
            { title: 'HN AI open model release', url: 'https://example.com/articles/hn-good', hn_url: 'https://news.ycombinator.com/item?id=1', heat: '50 points', time: '2026-12-30T08:00:00Z' },
            { title: 'HN AI agent benchmark', url: 'https://example.com/articles/hn-good-2', hn_url: 'https://news.ycombinator.com/item?id=2', heat: '40 points', time: '2026-12-30T08:00:00Z' },
            { title: 'HN AI reasoning post', url: 'https://example.com/articles/hn-good-3', hn_url: 'https://news.ycombinator.com/item?id=3', heat: '30 points', time: '2026-12-30T08:00:00Z' },
            { title: 'Smart filled startup news', url: 'https://example.com/smart-fill', hn_url: 'https://news.ycombinator.com/item?id=4', heat: '1 points', time: '2026-12-30T08:00:00Z', smart_fill: true },
          ]),
        };
      }
      if (source === 'devto') return { ok: false, code: 1, stderr: 'devto unavailable' };
      if (source === 'lobsters') return { ok: false, code: 1, stderr: 'lobsters unavailable' };
      return { ok: false, code: 1, stderr: 'import_ai unavailable' };
    }
    if (script.endsWith('fetch_user_feeds.py')) return { ok: false, code: 1, stderr: 'opml script failed' };
    if (script.endsWith('fetch_and_score.py')) {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify([
          { id: '2412.20001', title: 'Paper 1 on AI', abstract: 'Abstract '.repeat(40), url: 'https://arxiv.org/abs/2412.20001', date: '2026-12-29', score: 5, source: 'hf-trending', hf_upvotes: 10 },
          { id: '2412.20002', title: 'Paper 2 on AI', abstract: 'Abstract '.repeat(40), url: 'https://arxiv.org/abs/2412.20002', date: '2026-12-29', score: 4, source: 'arxiv', hf_upvotes: null },
        ]),
      };
    }
    if (script.endsWith('fetch_trending.py')) return { ok: true, code: 0, stdout: '[]' };
    throw new Error('unexpected command');
  };
  const fetchImpl = async (url) => {
    const textUrl = String(url);
    if (textUrl === 'https://dev.to/api/articles?top=1&per_page=30') {
      return jsonResponse([
        { title: 'Dev.to fallback AI article 1', url: 'https://dev.to/fallback/1', description: LONG_SUMMARY, positive_reactions_count: 7, published_at: '2026-12-30T07:00:00Z', tag_list: ['ai'] },
        { title: 'Dev.to fallback AI article 2', url: 'https://dev.to/fallback/2', description: LONG_SUMMARY, positive_reactions_count: 5, published_at: '2026-12-30T07:00:00Z', tag_list: ['ai'] },
      ]);
    }
    if (textUrl === 'https://lobste.rs/hottest.json') throw new Error('lobsters fallback down');
    if (textUrl === 'https://feeds.example.com/en.xml') {
      return new Response(
        `<?xml version="1.0"?><rss version="2.0"><channel><title>Test EN AI Feed</title>
        <item><title>RSS fallback AI item 1</title><link>https://rss.example.com/1</link><description>short teaser</description><content:encoded><![CDATA[${LONG_SUMMARY}]]></content:encoded><pubDate>Wed, 30 Dec 2026 08:00:00 GMT</pubDate></item>
        <item><title>RSS fallback AI item 2</title><link>https://rss.example.com/2</link><description>${LONG_SUMMARY}</description><pubDate>Wed, 30 Dec 2026 07:00:00 GMT</pubDate></item>
        <item><title>RSS unrelated cooking</title><link>https://rss.example.com/3</link><description>cooking recipe</description><pubDate>Wed, 30 Dec 2026 07:00:00 GMT</pubDate></item>
        </channel></rss>`,
        { status: 200, headers: { 'content-type': 'application/rss+xml; charset=utf-8' } },
      );
    }
    if (textUrl.startsWith('https://example.com/articles/')) return htmlResponse(articleHtml('fallback hn'));
    throw new Error(`unexpected fetch: ${textUrl}`);
  };
  const report = await runCollect({
    root,
    date: REPORT_DATE,
    now: NOW,
    config,
    env: { REPORT_DATE, PYTHON_COMMAND: 'fake-python' },
    fetchImpl,
    runCommand,
    seenState: { seen: {} },
    logger: { warn: () => {} },
  });
  assert.equal(report.meta.targetN, 5);
  assert.equal(report.meta.shortfall, null);
  assert.equal(report.papers.length, 2);
  assert.equal(report.frontier.length, 3);
  assert.equal(report.githubTop20.length, 0);
  assert.ok(!report.frontier.some((item) => item.title.includes('Smart filled')));
  const sources = Object.fromEntries(report.meta.sources.map((source) => [source.id, source]));
  assert.equal(sources.devto.status, 'fallback');
  assert.equal(sources.devto.count, 2);
  assert.equal(sources.lobsters.status, 'error');
  assert.equal(sources.lobsters.count, 0);
  assert.equal(sources.import_ai.status, 'error');
  assert.equal(sources['main-feeds'].status, 'fallback');
  assert.equal(sources['main-feeds'].count, 2);
  assert.equal(sources.papers.status, 'ok');
  assert.equal(sources.github.status, 'error');
  assert.equal(report.meta.aiFiltered.rss, 1);
  assert.equal(report.meta.aiFiltered.total, 1);
  const rssItem = report.frontier.find((item) => item.url === 'https://rss.example.com/1');
  if (rssItem) {
    assert.equal(rssItem.sourceId, 'test-en-feed');
    assert.equal(rssItem.sourceName, 'Test EN AI Feed');
    assert.equal(rssItem.lang, 'en');
    assert.ok(rssItem.summary.startsWith('This item reports on artificial intelligence'));
    assert.ok(rssItem.summary.length > 300);
  }
  assert.ok(report.frontier.every((item) => item.summary.length > 0));
  assert.ok(report.meta.shortfall === null);
  assert.ok(report.meta.dedupe && typeof report.meta.dedupe.seenCount === 'number');
});

test('papers below 20 throw a clear error and do not publish raw.json', async (t) => {
  const config = smallConfig({
    limits: { targetTotal: 100, targetPapers: 25, minPapers: 20, githubTop: 0 },
    cclankSources: [{ id: 'hackernews', key: 'hackernews', name: 'Hacker News', lang: 'en', kind: 'forum', fetchLimit: 5, keywords: ['AI'] }],
    feeds: [],
  });
  const root = await makeTempRoot(t, config);
  const runCommand = async (spec) => {
    const script = spec.args[0];
    if (script.endsWith('fetch_and_score.py')) {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify(
          Array.from({ length: 5 }, (_, i) => ({
            id: `2412.3000${i}`,
            title: `Only paper ${i}`,
            abstract: 'Abstract summary '.repeat(20),
            url: `https://arxiv.org/abs/2412.3000${i}`,
            date: '2026-12-29',
            score: 5 - i,
            source: 'hf-daily',
            hf_upvotes: 5 - i,
          })),
        ),
      };
    }
    if (script.endsWith('fetch_news.py') || script.endsWith('fetch_trending.py')) return { ok: true, code: 0, stdout: '[]' };
    return { ok: false, code: 1, stderr: 'not used' };
  };
  const fetchImpl = async (url) => {
    const textUrl = String(url);
    if (textUrl.includes('huggingface.co/api/daily_papers')) return jsonResponse([]);
    if (textUrl.includes('export.arxiv.org')) {
      return new Response('<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>empty</title></feed>', { status: 200, headers: { 'content-type': 'application/atom+xml' } });
    }
    throw new Error(`unexpected fetch: ${textUrl}`);
  };
  await assert.rejects(
    () =>
      runCollect({
        root,
        date: REPORT_DATE,
        now: NOW,
        config,
        env: { REPORT_DATE, PYTHON_COMMAND: 'fake-python' },
        fetchImpl,
        runCommand,
        seenState: { seen: {} },
        logger: { warn: () => {} },
      }),
    /论文候选不足：至少需要 20 篇.*5 篇/,
  );
  await assert.rejects(() => fs.access(path.join(root, 'raw', REPORT_DATE, 'raw.json')));
});

test('paper fallback recovers when the script fails and reports shortfall honestly', async (t) => {
  const config = smallConfig({
    limits: { targetTotal: 3, targetPapers: 2, minPapers: 2, githubTop: 0 },
    cclankSources: [{ id: 'hackernews', key: 'hackernews', name: 'Hacker News', lang: 'en', kind: 'forum', fetchLimit: 5, keywords: ['AI'] }],
    feeds: [],
  });
  const root = await makeTempRoot(t, config);
  const fetchCalls = [];
  const runCommand = async (spec) => {
    const script = spec.args[0];
    if (script.endsWith('fetch_and_score.py')) return { ok: false, code: 1, stderr: 'dailypaper down' };
    if (script.endsWith('fetch_news.py') || script.endsWith('fetch_trending.py')) return { ok: true, code: 0, stdout: '[]' };
    return { ok: false, code: 1, stderr: 'unused' };
  };
  const fetchImpl = async (url) => {
    const textUrl = String(url);
    fetchCalls.push(textUrl);
    if (textUrl.startsWith('https://huggingface.co/api/daily_papers')) {
      return jsonResponse([
        { paper: { id: '2412.40001', title: 'HF fallback paper', ai_summary: 'HF summary '.repeat(30), authors: [{ name: 'A' }] }, upvotes: 30, publishedAt: '2026-12-29' },
      ]);
    }
    if (textUrl.startsWith('https://export.arxiv.org/api/query')) {
      return new Response(
        `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2412.40002v1</id><title>ArXiv fallback paper</title><summary>Arxiv summary ${'model '.repeat(30)}</summary><published>2026-12-29T00:00:00Z</published><author><name>B</name></author><category term="cs.AI"/></entry></feed>`,
        { status: 200, headers: { 'content-type': 'application/atom+xml' } },
      );
    }
    throw new Error(`unexpected fetch: ${textUrl}`);
  };
  const report = await runCollect({
    root,
    date: REPORT_DATE,
    now: NOW,
    config,
    env: { REPORT_DATE, PYTHON_COMMAND: 'fake-python' },
    fetchImpl,
    runCommand,
    seenState: { seen: {} },
    logger: { warn: () => {} },
  });
  assert.equal(report.papers.length, 2);
  assert.deepEqual(report.papers.map((paper) => paper.title).sort(), ['ArXiv fallback paper', 'HF fallback paper']);
  const sources = Object.fromEntries(report.meta.sources.map((source) => [source.id, source]));
  assert.equal(sources.papers.status, 'fallback');
  assert.equal(sources.papers.count, 2);
  assert.equal(report.meta.targetN, 2);
  assert.match(report.meta.shortfall, /候选容量不足：目标 3 条，实际 2 条/);
  assert.ok(fetchCalls.some((url) => url.startsWith('https://huggingface.co/api/daily_papers')));
  assert.ok(fetchCalls.some((url) => url.startsWith('https://export.arxiv.org/api/query')));
});
