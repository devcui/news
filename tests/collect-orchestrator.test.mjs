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
  selectWeightedReportCandidates,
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
  for (let i = 0; i < 110; i += 1) {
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

test('runCollect orchestrates real config with fake skills: 100 total from weighted competition, 20 GitHub items', async (t) => {
  const { report, root, calls, fetchCalls, config, firstFeed, seen, hnItems } = await runMainScenario(t);

  // raw.json / raw.md are written and identical to the returned report.
  const rawJsonPath = path.join(root, 'raw', REPORT_DATE, 'raw.json');
  const rawMdPath = path.join(root, 'raw', REPORT_DATE, 'raw.md');
  const onDisk = JSON.parse(await fs.readFile(rawJsonPath, 'utf8'));
  assert.deepEqual(onDisk, report);
  assert.ok(Object.hasOwn(onDisk, 'reserves'), 'raw.json exposes top-level reserves');
  assert.match(await fs.readFile(rawMdPath, 'utf8'), /AI 日报原始素材 2026-12-30/);

  assert.equal(report.schemaVersion, 2);
  assert.equal(report.meta.reportDate, REPORT_DATE);
  assert.equal(report.meta.targetN, 100);
  assert.deepEqual(report.meta.target, { total: 100 });
  const selection = report.meta.selection;
  assert.equal(selection.method, 'weighted-global-sort');
  assert.equal(selection.targetTotal, 100);
  assert.equal(selection.competitiveSlots, 99);
  assert.equal(selection.pool.papers, 99);
  assert.equal(selection.pool.frontier, 102);
  assert.equal(selection.selected.total, 100);
  assert.equal(selection.selected.githubTop20, 1);
  assert.equal(selection.selected.githubItems, 20);
  assert.equal(selection.selected.frontier + selection.selected.papers + 1, 100);
  assert.ok(selection.selected.frontier > 0, 'frontier candidates should win some slots');
  assert.ok(selection.selected.papers > 0, 'papers should win some slots');
  // GitHub bundle holds the mandatory slot outside the competitive ranking;
  // rank 99 is the lowest selected frontier/paper candidate (99 + 1 = 100).
  assert.equal(selection.cutoff.rank, 99);
  assert.equal(selection.ranking.length, 201);
  assert.equal(typeof selection.weights.formula, 'string');
  assert.equal(selection.weights.typeWeights.frontier, 1);
  assert.equal(selection.weights.typeWeights.paper, 1);
  assert.ok(selection.firstUnselected, 'pool larger than selection should expose the first unselected candidate');
  assert.deepEqual(selection.reserves.limits, { frontier: 30, papers: 30 });
  assert.equal(selection.reserves.counts.frontier, report.reserves.frontier.length);
  assert.equal(selection.reserves.counts.papers, report.reserves.papers.length);
  assert.equal(selection.reserves.counts.total, report.reserves.frontier.length + report.reserves.papers.length);
  assert.deepEqual(report.meta.reserveCounts, {
    frontier: report.reserves.frontier.length,
    papers: report.reserves.papers.length,
  });
  assert.ok(Array.isArray(onDisk.reserves.frontier) && Array.isArray(onDisk.reserves.papers));
  const unselectedRanking = selection.ranking.filter((entry) => !entry.selected);
  assert.deepEqual(
    report.reserves.frontier.map((item) => item.id),
    unselectedRanking.filter((entry) => entry.type === 'frontier').slice(0, 30).map((entry) => entry.id),
    'frontier reserves keep global score order and respect the default cap',
  );
  assert.deepEqual(
    report.reserves.papers.map((item) => item.id),
    unselectedRanking.filter((entry) => entry.type === 'paper').slice(0, 30).map((entry) => entry.id),
    'paper reserves keep global score order and respect the default cap',
  );
  const selectedReserveIds = new Set([...report.frontier, ...report.papers].map((item) => item.id));
  const reserveKeys = [...report.reserves.frontier, ...report.reserves.papers].map((item) => `${item.sourceId}:${item.id}`);
  assert.equal(new Set(reserveKeys).size, reserveKeys.length, 'reserves have no duplicates');
  assert.ok(
    [...report.reserves.frontier, ...report.reserves.papers].every((item) => !selectedReserveIds.has(item.id)),
    'reserves never overlap selected entries',
  );
  assert.deepEqual(report.meta.counts, {
    frontier: selection.selected.frontier,
    githubTop20: 1,
    githubItems: 20,
    papers: selection.selected.papers,
    total: 100,
  });
  assert.equal(report.meta.aiFiltered.total, 0);
  assert.equal(report.meta.shortfall, null);
  assert.equal(report.frontier.length, selection.selected.frontier);
  assert.equal(report.papers.length, selection.selected.papers);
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

  // No hard per-source/per-language quotas: selection is a global score sort,
  // while items remain complete, unseen and non-empty.
  const frontierLangs = new Set(report.frontier.map((item) => item.lang));
  assert.ok(frontierLangs.size >= 2, `expected multi-language frontier, got ${[...frontierLangs].join(',')}`);
  assert.ok(new Set(report.frontier.map((item) => item.sourceId)).size >= 3);
  for (const item of report.frontier) {
    assert.ok(item.id && item.sourceId && item.sourceName && item.title && item.url && item.summary);
    assert.ok(['full', 'summary_only'].includes(item.contentStatus));
    assert.ok(item.summary.length > 20, `thin summary: ${item.title}`);
  }
  assert.ok(!report.frontier.some((item) => item.url === `https://example.com/feed/${firstFeed.id}/0`), 'seen feed item must be hidden');
  const rankedIndex = new Map(selection.ranking.map((entry, index) => [`${entry.type}:${entry.id}`, { ...entry, index }]));
  const selectedScores = selection.ranking.filter((entry) => entry.selected).map((entry) => entry.score);
  assert.deepEqual(selectedScores, [...selectedScores].sort((a, b) => b - a), 'selected entries come from the top of the global ranking');
  assert.ok(rankedIndex.size === 201);
  assert.ok(!report.frontier.some((item) => /smart.fill non keyword/i.test(item.title)));
  for (const item of report.frontier.filter((entry) => entry.sourceId === 'hackernews')) {
    assert.equal(item.discussionUrl.startsWith('https://news.ycombinator.com/item?id='), true);
    assert.ok(item.heat.endsWith('points'));
    assert.ok(item.contentStatus === 'full' || item.contentStatus === 'summary_only');
  }
  assert.ok(report.frontier.some((item) => item.sourceId === 'hackernews' && item.contentStatus === 'full'));
  assert.ok(!fetchCalls.some((call) => call.url.startsWith('https://x.com/')));
  assert.ok(fetchCalls.some((call) => call.url === 'https://example.com/articles/hn-0'));

  // hn smart-fill item was not selected even though fixture included it.
  assert.equal(hnItems.filter((item) => !item.smart_fill).length, 10);

  // Papers compete globally by weighted score; seen + duplicate removed, only selected output.
  assert.ok(!report.papers.some((paper) => paper.url.includes('2412.10005')), 'seen paper hidden');
  assert.equal(report.papers.filter((paper) => paper.title === 'Paper 0 on AI Reasoning').length, 1);
  assert.ok(report.papers.find((paper) => paper.title === 'Paper 0 on AI Reasoning').upvotes === 50);
  const selectedPaperAudit = selection.ranking.filter((entry) => entry.type === 'paper' && entry.selected);
  assert.equal(selectedPaperAudit.length, report.papers.length);
  assert.deepEqual(
    new Set(selectedPaperAudit.map((entry) => entry.title)),
    new Set(report.papers.map((paper) => paper.title)),
  );
  const unselectedPaperAudit = selection.ranking.filter((entry) => entry.type === 'paper' && !entry.selected);
  assert.ok(unselectedPaperAudit.length > 0, 'unselected papers stay out of the report');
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
  // The paper pool already reaches paperPoolTarget from the primary output; no HF/arXiv fallback fetch is needed.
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
  let acceptCalls = 0;
  deduper.accept = () => {
    acceptCalls += 1;
    return { accepted: true };
  };
  const selected = selectFrontierCandidates(items, { limit: 12, deduper, now: NOW });
  assert.equal(selected.length, 12);
  assert.ok(!selected.some((item) => item.url === 'https://en.example/0'));
  assert.equal(acceptCalls, 0, 'building a candidate pool must not accept / mark items seen');
  assert.deepEqual(
    selected.map((item) => item.url),
    selectFrontierCandidates(items, { limit: 12, deduper, now: NOW }).map((item) => item.url),
  );
  assert.ok(new Set(selected.map((item) => item.lang)).size >= 2, 'no language quota: weight decides the mix');
  assert.ok(new Set(selected.map((item) => item.url)).size === selected.length);
  assert.ok(!selected.some((item) => item.title.includes('Border deaths')));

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
      paperPoolTarget: 2,
      githubTop: 0,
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
  assert.deepEqual(report.meta.target, { total: 5 });
  assert.equal(report.meta.selection.pool.papers, 2);
  assert.equal(report.meta.selection.selected.total, 5);
  assert.equal(report.frontier.length + report.papers.length, 5);
  assert.equal(report.meta.selection.pool.frontier, 7);
  assert.ok(report.papers.length <= 2, 'papers compete for slots instead of holding a quota');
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

test('fewer papers than pool target never throw: publish actual count, honest shortfall, raw.json written', async (t) => {
  const config = smallConfig({
    limits: { targetTotal: 100, paperPoolTarget: 5, githubTop: 0 },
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
    throw new Error(`unexpected fetch: ${url}`);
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
  assert.equal(report.papers.length, 5);
  assert.equal(report.frontier.length, 0);
  assert.equal(report.githubTop20.length, 0);
  assert.deepEqual(report.meta.target, { total: 100 });
  assert.equal(report.meta.selection.pool.papers, 5);
  assert.equal(report.meta.selection.selected.papers, 5);
  assert.match(report.meta.shortfall, /候选容量不足：目标 100 条，实际 5 条/);
  const raw = JSON.parse(await fs.readFile(path.join(root, 'raw', REPORT_DATE, 'raw.json'), 'utf8'));
  assert.equal(raw.meta.targetN, 5);
  assert.equal(raw.papers.length, 5);
  assert.deepEqual(raw.reserves, { frontier: [], papers: [] });
  assert.deepEqual(report.meta.reserveCounts, { frontier: 0, papers: 0 });
  const sources = Object.fromEntries(report.meta.sources.map((source) => [source.id, source]));
  assert.equal(sources.papers.status, 'ok');
  assert.equal(sources.papers.count, 5);
});

test('zero papers never throw: selection publishes available frontier items and leaves GitHub absent', async (t) => {
  const config = smallConfig({
    limits: { targetTotal: 3, paperPoolTarget: 2, githubTop: 0 },
    cclankSources: [{ id: 'hackernews', key: 'hackernews', name: 'Hacker News', lang: 'en', kind: 'forum', fetchLimit: 5, keywords: ['AI'] }],
    feeds: [],
  });
  const root = await makeTempRoot(t, config);
  const runCommand = async (spec) => {
    const script = spec.args[0];
    if (script.endsWith('fetch_and_score.py')) return { ok: false, code: 1, stderr: 'dailypaper down' };
    if (script.endsWith('fetch_news.py')) {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify(
          Array.from({ length: 3 }, (_, i) => ({
            title: `HN AI frontier story ${i}`,
            url: `https://example.com/articles/zero-paper-hn-${i}`,
            hn_url: `https://news.ycombinator.com/item?id=${3000 + i}`,
            heat: `${80 - i} points`,
            time: '2026-12-30T08:00:00Z',
          })),
        ),
      };
    }
    if (script.endsWith('fetch_trending.py')) return { ok: true, code: 0, stdout: '[]' };
    return { ok: false, code: 1, stderr: 'not used' };
  };
  const fetchImpl = async (url) => {
    const textUrl = String(url);
    if (textUrl.includes('huggingface.co/api/daily_papers')) return jsonResponse([]);
    if (textUrl.includes('export.arxiv.org')) {
      return new Response('<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>empty</title></feed>', {
        status: 200,
        headers: { 'content-type': 'application/atom+xml' },
      });
    }
    if (textUrl.startsWith('https://example.com/articles/')) return htmlResponse(articleHtml('zero-paper hn'));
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
  assert.equal(report.meta.targetN, 3);
  assert.equal(report.papers.length, 0);
  assert.equal(report.frontier.length, 3);
  assert.equal(report.githubTop20.length, 0);
  assert.equal(report.meta.shortfall, null);
  assert.deepEqual(report.meta.target, { total: 3 });
  assert.equal(report.meta.selection.pool.papers, 0);
  assert.equal(report.meta.selection.selected.papers, 0);
  const sources = Object.fromEntries(report.meta.sources.map((source) => [source.id, source]));
  assert.equal(sources.papers.status, 'error');
  assert.equal(sources.papers.count, 0);
  assert.match(sources.papers.error, /dailypaper down/);
  assert.match(sources.papers.error, /论文候选池不足 2 篇/);
  const raw = JSON.parse(await fs.readFile(path.join(root, 'raw', REPORT_DATE, 'raw.json'), 'utf8'));
  assert.equal(raw.papers.length, 0);
  assert.equal(raw.frontier.length, 3);
});

test('paper fallback recovers when the script fails and reports shortfall honestly', async (t) => {
  const config = smallConfig({
    limits: { targetTotal: 3, paperPoolTarget: 2, githubTop: 0 },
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

function weightedFrontierFixture(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `weighted-frontier-${i}`,
    sourceId: 'feed',
    sourceName: 'Feed',
    kind: 'rss',
    lang: 'en',
    title: `AI model release ${i}: benchmark and deployment report`,
    url: `https://news.example/weighted/frontier-${i}`,
    summary: 'Artificial intelligence model release with benchmark results and deployment details for engineering teams. '.repeat(6),
    heat: '20 points',
    publishedAt: NOW.toISOString(),
  }));
}

function weightedPaperFixture(count) {
  return Array.from({ length: count }, (_, i) => {
    const id = `2412.${String(90000 + i)}`;
    const abstract = 'Detailed abstract on AI model design, training and evaluation. '.repeat(20);
    return {
      id,
      title: `Weighted AI paper ${i}`,
      url: `https://arxiv.org/abs/${id}`,
      source: 'hf-trending',
      sourceId: 'hf-trending',
      lang: 'en',
      abstract,
      summary: abstract,
      publishedAt: NOW.toISOString(),
      score: 15,
      hf_upvotes: 0,
    };
  });
}

function weightedGithubBundleFixture(count = 20) {
  return buildGithubBundle(
    Array.from({ length: count }, (_, i) => ({
      fullName: `org/weighted-ai-${i}`,
      url: `https://github.com/org/weighted-ai-${i}`,
      stars: 5000 - i,
      starsToday: 100 - i,
      language: 'Python',
      basis: 'trending-daily',
      summary: 'Open-source AI infrastructure project with model tooling and evaluation benchmarks.',
    })),
  );
}

test('weighted selection changes paper vs frontier counts when type or signal weights change', () => {
  const frontier = weightedFrontierFixture(8);
  const papers = weightedPaperFixture(8);
  const bundle = weightedGithubBundleFixture(20);
  const run = (weights, targetTotal = 10) => {
    const deduper = createDeduper({ seen: {} });
    const result = selectWeightedReportCandidates({
      frontier,
      papers,
      githubTop20: [bundle],
      targetTotal,
      now: NOW,
      deduper,
      weights,
      weightsSource: 'test',
    });
    return { result, deduper };
  };

  // 9 competitive slots + 1 mandatory GitHub bundle.
  const defaultRun = run(undefined);
  assert.equal(defaultRun.result.selection.selected.githubTop20, 1);
  assert.equal(defaultRun.result.selection.selected.total, 10);
  assert.equal(defaultRun.result.selection.selected.papers, 8);
  assert.equal(defaultRun.result.selection.selected.frontier, 1);

  // Raising the frontier content-type weight flips the balance to frontier news.
  const frontierHeavy = run({ typeWeights: { frontier: 3.5, paper: 1 } });
  assert.equal(frontierHeavy.result.selection.selected.frontier, 8);
  assert.equal(frontierHeavy.result.selection.selected.papers, 1);
  assert.equal(frontierHeavy.result.selection.selected.total, 10);
  assert.equal(frontierHeavy.result.selection.selected.githubTop20, 1);
  assert.ok(frontierHeavy.result.selection.selected.frontier > defaultRun.result.selection.selected.frontier);
  assert.ok(frontierHeavy.result.selection.selected.papers < defaultRun.result.selection.selected.papers);

  // Raising the paper content-type weight flips it back to papers.
  const paperHeavy = run({ typeWeights: { frontier: 1, paper: 3.5 } });
  assert.equal(paperHeavy.result.selection.selected.papers, 8);
  assert.equal(paperHeavy.result.selection.selected.frontier, 1);
  assert.ok(paperHeavy.result.selection.selected.papers > frontierHeavy.result.selection.selected.papers);
  assert.ok(paperHeavy.result.selection.selected.frontier < frontierHeavy.result.selection.selected.frontier);

  // Keeping type weights equal but shifting paper signal weights toward HF
  // upvotes (these fixtures have none) also changes the selected mix.
  const paperSignalShift = run({
    signals: {
      paper: { quality: 0.05, hfUpvotes: 0.65, freshness: 0.10, summary: 0.10, sourceType: 0.10 },
    },
  });
  assert.equal(paperSignalShift.result.selection.selected.frontier, 8);
  assert.equal(paperSignalShift.result.selection.selected.papers, 1);
  assert.ok(paperSignalShift.result.selection.selected.papers < defaultRun.result.selection.selected.papers);

  // Only the 9 selected frontier/paper candidates are marked in this run;
  // unselected candidates stay available for the next collection.
  const selectedRanking = defaultRun.result.selection.ranking;
  assert.equal(selectedRanking.length, 16);
  assert.equal(selectedRanking.filter((entry) => entry.selected).length, 9);
  assert.deepEqual(
    selectedRanking.slice(0, 9).map((entry) => entry.selected),
    Array(9).fill(true),
  );
  for (let i = 1; i < selectedRanking.length; i += 1) {
    assert.ok(selectedRanking[i - 1].score >= selectedRanking[i].score);
  }
  assert.equal(defaultRun.deduper.inspect(defaultRun.result.papers[0]).status, 'same-run');

  // With one fewer slot, one paper is left out; only the selected papers are
  // marked as seen in this run.
  const paperCutRun = run(undefined, 8);
  assert.equal(paperCutRun.result.selection.selected.total, 8);
  assert.equal(paperCutRun.result.selection.selected.papers, 7);
  assert.equal(paperCutRun.result.selection.selected.frontier, 0);
  const paperCutSelectedTitles = new Set(paperCutRun.result.papers.map((paper) => paper.title));
  const unselectedPaper = papers.find((paper) => !paperCutSelectedTitles.has(paper.title));
  assert.ok(unselectedPaper);
  assert.equal(paperCutRun.deduper.inspect(unselectedPaper).status, 'new');
  assert.equal(paperCutRun.deduper.inspect(paperCutRun.result.papers[0]).status, 'same-run');
});

test('weighted selection caps at 100, keeps one mandatory GitHub bundle, and fills all slots without GitHub', () => {
  const frontier = weightedFrontierFixture(70);
  const papers = weightedPaperFixture(70);
  const bundle = weightedGithubBundleFixture(20);

  const withGithub = selectWeightedReportCandidates({
    frontier,
    papers,
    githubTop20: [bundle],
    targetTotal: 150,
    now: NOW,
    weights: undefined,
    deduper: createDeduper({ seen: {} }),
  });
  assert.equal(withGithub.targetTotal, 100);
  assert.equal(withGithub.selection.targetTotal, 100);
  assert.equal(withGithub.selection.selected.total, 100);
  assert.equal(withGithub.selection.selected.githubTop20, 1);
  assert.equal(withGithub.githubTop20.length, 1);
  assert.equal(withGithub.githubTop20[0].items.length, 20);
  assert.equal(withGithub.selection.selected.frontier + withGithub.selection.selected.papers, 99);
  assert.equal(withGithub.frontier.length + withGithub.papers.length, 99);
  assert.equal(withGithub.selection.cutoff.rank, 99);
  assert.ok(withGithub.selection.firstUnselected);
  assert.equal(withGithub.selection.ranking.length, 140);
  assert.equal(withGithub.selection.ranking.filter((entry) => entry.selected).length, 99);
  assert.deepEqual(
    withGithub.selection.ranking.slice(0, 99).map((entry) => entry.selected),
    Array(99).fill(true),
  );

  const withoutGithub = selectWeightedReportCandidates({
    frontier,
    papers,
    githubTop20: [],
    targetTotal: 100,
    now: NOW,
    weights: undefined,
    deduper: createDeduper({ seen: {} }),
  });
  assert.equal(withoutGithub.selection.githubAvailable, false);
  assert.equal(withoutGithub.selection.selected.githubTop20, 0);
  assert.equal(withoutGithub.githubTop20.length, 0);
  assert.equal(withoutGithub.selection.selected.total, 100);
  assert.equal(withoutGithub.selection.selected.frontier + withoutGithub.selection.selected.papers, 100);
  assert.equal(withoutGithub.frontier.length + withoutGithub.papers.length, 100);
  assert.equal(withoutGithub.selection.cutoff.rank, 100);
  assert.ok(withoutGithub.selection.firstUnselected);

  // A GitHub bundle is mandatory even when there are few other candidates:
  // it occupies the single bundle slot and does not get expanded into 20 rows.
  const sparse = selectWeightedReportCandidates({
    frontier: weightedFrontierFixture(2),
    papers: [],
    githubTop20: [bundle],
    targetTotal: 5,
    now: NOW,
    weights: undefined,
    deduper: createDeduper({ seen: {} }),
  });
  assert.equal(sparse.selection.selected.total, 3);
  assert.equal(sparse.selection.selected.githubTop20, 1);
  assert.equal(sparse.selection.selected.frontier, 2);
  assert.equal(sparse.selection.selected.papers, 0);
  assert.equal(sparse.selection.firstUnselected, null);
  assert.equal(sparse.selection.cutoff.rank, 2);
});

test('weighted selection keeps ordered, non-overlapping reserves with configurable caps', () => {
  const frontier = weightedFrontierFixture(12);
  const papers = weightedPaperFixture(12);
  const bundle = weightedGithubBundleFixture(20);
  const run = (options = {}) =>
    selectWeightedReportCandidates({
      frontier,
      papers,
      githubTop20: [bundle],
      targetTotal: 10,
      now: NOW,
      weights: undefined,
      deduper: createDeduper({ seen: {} }),
      ...options,
    });

  const result = run();
  assert.equal(result.selection.selected.total, 10);
  assert.equal(result.selection.selected.githubTop20, 1);
  assert.equal(result.selection.selected.papers, 9);
  assert.equal(result.selection.selected.frontier, 0);

  const unselected = result.selection.ranking.filter((entry) => !entry.selected);
  const expectedFrontier = unselected.filter((entry) => entry.type === 'frontier').map((entry) => entry.id);
  const expectedPapers = unselected.filter((entry) => entry.type === 'paper').map((entry) => entry.id);
  assert.equal(expectedFrontier.length, 12);
  assert.equal(expectedPapers.length, 3);
  assert.deepEqual(result.reserves.frontier.map((item) => item.id), expectedFrontier);
  assert.deepEqual(result.reserves.papers.map((item) => item.id), expectedPapers);
  assert.deepEqual(result.selection.reserves, {
    limits: { frontier: 30, papers: 30 },
    counts: { frontier: 12, papers: 3, total: 15 },
  });
  const selectedIds = new Set([...result.frontier, ...result.papers].map((item) => item.id));
  assert.ok(result.reserves.frontier.every((item) => !selectedIds.has(item.id)));
  assert.ok(result.reserves.papers.every((item) => !selectedIds.has(item.id)));
  assert.equal(new Set(result.reserves.frontier.map((item) => item.id)).size, result.reserves.frontier.length);
  assert.equal(new Set(result.reserves.papers.map((item) => item.id)).size, result.reserves.papers.length);

  const capped = run({ reserveFrontier: 4, reservePapers: 2 });
  assert.deepEqual(capped.reserves.frontier.map((item) => item.id), expectedFrontier.slice(0, 4));
  assert.deepEqual(capped.reserves.papers.map((item) => item.id), expectedPapers.slice(0, 2));
  assert.deepEqual(capped.selection.reserves.limits, { frontier: 4, papers: 2 });
  assert.deepEqual(capped.selection.reserves.counts, { frontier: 4, papers: 2, total: 6 });

  const nested = run({ reserveLimits: { frontier: 1, papers: 1 } });
  assert.deepEqual(nested.reserves.frontier.map((item) => item.id), expectedFrontier.slice(0, 1));
  assert.deepEqual(nested.reserves.papers.map((item) => item.id), expectedPapers.slice(0, 1));

  const zero = run({ reserveLimits: { frontier: 0, papers: 0 } });
  assert.deepEqual(zero.reserves, { frontier: [], papers: [] });
  assert.deepEqual(zero.selection.reserves.counts, { frontier: 0, papers: 0, total: 0 });
});

test('reserves only draw from eligible candidates: non-AI and seen entries never enter reserves', () => {
  const frontier = weightedFrontierFixture(12);
  frontier[0].title = 'Border death investigation raises questions about policy';
  frontier[0].summary = 'A social news report about a border death investigation and public policy.';
  const seenItem = frontier[1];
  const seen = seenMapFor([seenItem]);
  const result = selectWeightedReportCandidates({
    frontier,
    papers: weightedPaperFixture(12),
    githubTop20: [weightedGithubBundleFixture(20)],
    targetTotal: 10,
    now: NOW,
    weights: undefined,
    deduper: createDeduper({ seen }),
  });

  assert.equal(result.selection.pool.frontier, 10, 'non-AI and already-seen frontier candidates are absent from the pool');
  assert.equal(result.selection.selected.papers, 9);
  assert.equal(result.reserves.frontier.length, 10);
  const reserveIds = new Set(result.reserves.frontier.map((item) => item.id));
  assert.ok(!reserveIds.has(frontier[0].id), 'non-AI candidate cannot be a reserve');
  assert.ok(!reserveIds.has(seenItem.id), 'seen candidate cannot be a reserve');
  assert.equal(new Set([...reserveIds]).size, result.reserves.frontier.length);
});
