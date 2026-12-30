import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  cleanReadmeExcerpt,
  isAiRelated,
  normalizeCclankItem,
  normalizeRssItem,
  resolveAiExemptSources,
  resolveLatentspaceRows,
  selectFrontierCandidates,
} from '../scripts/collect.mjs';

const NOW = new Date('2026-12-31T02:00:00.000Z');
const FEEDS = [
  { id: 'mit-tech-review-ai', name: 'MIT Technology Review AI', url: 'https://www.technologyreview.com/topic/artificial-intelligence/feed', lang: 'en', filter: 'none', lookbackDays: 14 },
  { id: 'openai-news', name: 'OpenAI News', url: 'https://openai.com/news/rss.xml', lang: 'en', filter: 'none', lookbackDays: 14 },
  { id: 'simon-willison', name: "Simon Willison's Weblog", url: 'https://simonwillison.net/atom/everything/', lang: 'en', filter: 'ai', lookbackDays: 14 },
  { id: 'qbitai', name: '量子位', url: 'https://www.qbitai.com/feed', lang: 'zh', filter: 'none', lookbackDays: 14 },
  { id: 'ainow', name: 'AINOW', url: 'https://ainow.ai/feed/', lang: 'ja', filter: 'none', lookbackDays: 14 },
  { id: 'geeknews', name: 'GeekNews', url: 'https://news.hada.io/rss/news', lang: 'ko', filter: 'ai', lookbackDays: 14 },
];
const ALLOWLIST_FEEDS = [
  ...FEEDS.map((feed) => (feed.id === 'openai-news' ? { ...feed, aiExempt: true } : feed)),
  { id: 'import-ai', name: 'Import AI', url: 'https://importai.substack.com/feed', lang: 'en', filter: 'none', lookbackDays: 14, aiExempt: true },
  { id: 'hf-blog', name: 'Hugging Face Blog', url: 'https://huggingface.co/blog/feed.xml', lang: 'en', filter: 'none', lookbackDays: 14, aiExempt: true },
];

function emptyStats() {
  return { rss: 0, cclank: 0, frontier: 0 };
}

test('normalizeRssItem drops non-AI English items, ignores URL keywords, and keeps strong AI summary hits', () => {
  const stats = emptyStats();
  const border = normalizeRssItem(
    {
      source: 'MIT Technology Review AI',
      title: 'What the border deaths investigation revealed',
      url: 'https://www.technologyreview.com/2026/12/30/border-deaths-ai/',
      summary: 'A year-long inquiry into migrant deaths along the border found systemic failures in rescue coordination and government planning.',
      time: '2026-12-30T10:00:00.000Z',
    },
    FEEDS,
    { now: NOW, reportDate: '2026-12-31', stats },
  );
  assert.equal(border, null);
  assert.equal(stats.rss, 1);

  const social = normalizeRssItem(
    {
      source: "Simon Willison's Weblog",
      title: 'The quiet crisis in rural hospitals',
      url: 'https://example.com/ai/social-story',
      summary: 'Staffing shortages and clinic closures are reshaping care across the region.',
      time: '2026-12-30T10:00:00.000Z',
    },
    FEEDS,
    { now: NOW, reportDate: '2026-12-31', stats },
  );
  assert.equal(social, null);
  assert.equal(stats.rss, 2);

  // A strong AI signal in the summary is enough (title or summary may match).
  const summaryOnly = normalizeRssItem(
    {
      source: 'MIT Technology Review AI',
      title: 'Release notes for version 2',
      url: 'https://www.technologyreview.com/2026/12/30/release-notes/',
      summary: 'This update adds support for AI agents and multimodal reasoning in production.',
      time: '2026-12-30T10:00:00.000Z',
    },
    FEEDS,
    { now: NOW, reportDate: '2026-12-31', stats },
  );
  assert.equal(summaryOnly?.sourceId, 'mit-tech-review-ai');
  assert.equal(stats.rss, 2);

  // Weak buzzwords plus an "ai" URL path must not admit a generic story.
  const weakSummary = normalizeRssItem(
    {
      source: 'MIT Technology Review AI',
      title: 'Release notes for version 2',
      url: 'https://www.technologyreview.com/2026/12/30/ai-release-notes/',
      summary: 'Adds agent workflows and reasoning features for busy product teams.',
      time: '2026-12-30T10:00:00.000Z',
    },
    FEEDS,
    { now: NOW, reportDate: '2026-12-31', stats },
  );
  assert.equal(weakSummary, null);
  assert.equal(stats.rss, 3);
});

test('normalizeRssItem keeps AI titles, CJK AI titles, and non-keyword items from exempt AI sources', () => {
  const stats = emptyStats();
  const ai = normalizeRssItem(
    {
      source: 'OpenAI News',
      title: 'OpenAI releases a new reasoning model',
      url: 'https://openai.com/news/reasoning-model',
      summary: 'The model improves benchmark performance on coding and math tasks.',
      time: '2026-12-30T10:00:00.000Z',
    },
    ALLOWLIST_FEEDS,
    { now: NOW, reportDate: '2026-12-31', stats },
  );
  assert.equal(ai?.sourceId, 'openai-news');

  const importAi = normalizeRssItem(
    {
      source: 'Import AI',
      title: 'Issue 400: What comes after the lab?',
      url: 'https://importai.substack.com/p/issue-400',
      summary: 'A weekly interview about research culture and product teams.',
      time: '2026-12-30T10:00:00.000Z',
    },
    ALLOWLIST_FEEDS,
    { now: NOW, reportDate: '2026-12-31', stats },
  );
  assert.equal(importAi?.sourceId, 'import-ai');

  const hf = normalizeRssItem(
    {
      source: 'Hugging Face Blog',
      title: 'A note from the team',
      url: 'https://huggingface.co/blog/team-note',
      summary: 'Community update.',
      time: '2026-12-30T10:00:00.000Z',
    },
    ALLOWLIST_FEEDS,
    { now: NOW, reportDate: '2026-12-31', stats },
  );
  assert.equal(hf?.sourceId, 'hf-blog');

  // A strong AI summary hit is enough for a non-exempt source too.
  const summaryAi = normalizeRssItem(
    {
      source: 'MIT Technology Review AI',
      title: 'Release notes for version 2',
      url: 'https://www.technologyreview.com/2026/12/30/release-notes/',
      summary: 'Adds AI agents and multimodal reasoning.',
      time: '2026-12-30T10:00:00.000Z',
    },
    ALLOWLIST_FEEDS,
    { now: NOW, reportDate: '2026-12-31', stats },
  );
  assert.equal(summaryAi?.sourceId, 'mit-tech-review-ai');

  // An allowlisted source must not make a non-exempt source lenient.
  const ordinary = normalizeRssItem(
    {
      source: 'MIT Technology Review AI',
      title: 'Release notes for version 2',
      url: 'https://www.technologyreview.com/2026/12/30/release-notes/',
      summary: 'Adds agent workflows and reasoning features for busy product teams.',
      time: '2026-12-30T10:00:00.000Z',
    },
    ALLOWLIST_FEEDS,
    { now: NOW, reportDate: '2026-12-31', stats },
  );
  assert.equal(ordinary, null);
  assert.equal(stats.rss, 1);

  const cjk = [
    { source: '量子位', title: '大模型开源迎来新进展', url: 'https://www.qbitai.com/2026/12/open-model.html', feedId: 'qbitai' },
    { source: '量子位', title: '国产 AI 芯片发布新一代架构', url: 'https://www.qbitai.com/2026/12/ai-chip.html', feedId: 'qbitai' },
    { source: 'AINOW', title: '生成AIの最新動向を解説', url: 'https://ainow.ai/2026/12/generative-ai/', feedId: 'ainow' },
    { source: 'AINOW', title: '日本語の人工知能ニュース', url: 'https://ainow.ai/2026/12/ai-news/', feedId: 'ainow' },
    { source: 'GeekNews', title: '오픈소스 모델 공개', url: 'https://news.hada.io/topic?id=1', feedId: 'geeknews' },
    { source: 'GeekNews', title: '한국어 인공지능 뉴스', url: 'https://news.hada.io/topic?id=2', feedId: 'geeknews' },
  ];
  for (const item of cjk) {
    const normalized = normalizeRssItem(
      { ...item, summary: '', time: '2026-12-30T10:00:00.000Z' },
      FEEDS,
      { now: NOW, reportDate: '2026-12-31', stats },
    );
    assert.ok(normalized, `CJK AI title must be kept: ${item.title}`);
    assert.equal(normalized.sourceId, item.feedId);
  }
  assert.equal(stats.rss, 1);
});

test('normalizeRssItem drops non-AI Japanese and Korean items (CJK sources are not blindly kept)', () => {
  const stats = emptyStats();
  const ja = normalizeRssItem(
    {
      source: 'AINOW',
      title: '地域の医療体制が直面する課題',
      url: 'https://ainow.ai/2026/12/healthcare/',
      summary: '人口減少が進む地域で医師不足と診療所の閉鎖が続いている。',
      time: '2026-12-30T10:00:00.000Z',
    },
    FEEDS,
    { now: NOW, reportDate: '2026-12-31', stats },
  );
  const ko = normalizeRssItem(
    {
      source: 'GeekNews',
      title: '지역 병원 인력 부족 심화',
      url: 'https://news.hada.io/topic?id=3',
      summary: '농촌 지역의 의료 인력 부족과 병원 폐업이 이어지고 있다.',
      time: '2026-12-30T10:00:00.000Z',
    },
    FEEDS,
    { now: NOW, reportDate: '2026-12-31', stats },
  );
  assert.equal(ja, null);
  assert.equal(ko, null);
  assert.equal(stats.rss, 2);
});

test('normalizeCclankItem uses title-or-summary AI filtering, counts rejects, and exempts allowlisted pure-AI sources', () => {
  const stats = emptyStats();
  const nonAi = normalizeCclankItem(
    {
      title: 'Logistics startup raises Series B',
      url: 'https://example.com/business/logistics',
      summary: 'The freight company will expand its warehouse network across three states.',
      tags: ['ai', 'agents'],
      time: '2026-12-30T10:00:00.000Z',
    },
    { key: 'devto', id: 'devto', name: 'Dev.to', lang: 'en', kind: 'forum' },
    { now: NOW, stats },
  );
  assert.equal(nonAi, null);
  assert.equal(stats.cclank, 1);

  // Summary-only strong AI terms are sufficient for an ordinary cclank source.
  const summaryOnly = normalizeCclankItem(
    {
      title: 'Platform maintenance this weekend',
      url: 'https://example.com/platform/maintenance',
      summary: 'The release improves LLM inference orchestration and prompt workflows.',
      time: '2026-12-30T10:00:00.000Z',
    },
    { key: 'devto', id: 'devto', name: 'Dev.to', lang: 'en', kind: 'forum' },
    { now: NOW, stats },
  );
  assert.equal(summaryOnly?.sourceId, 'devto');
  assert.equal(stats.cclank, 1);

  // Generic summaries and URL keywords still cannot admit non-AI stories.
  const weakSummary = normalizeCclankItem(
    {
      title: 'Platform maintenance this weekend',
      url: 'https://example.com/ai/platform/maintenance',
      summary: 'Routine database migration and dashboard updates for operations teams.',
      time: '2026-12-30T10:00:00.000Z',
    },
    { key: 'devto', id: 'devto', name: 'Dev.to', lang: 'en', kind: 'forum' },
    { now: NOW, stats },
  );
  assert.equal(weakSummary, null);
  assert.equal(stats.cclank, 2);

  const ai = normalizeCclankItem(
    {
      title: 'Running local LLMs on a laptop',
      url: 'https://example.com/ai/local-llm',
      summary: 'Benchmarking quantized models and inference speed.',
      time: '2026-12-30T10:00:00.000Z',
    },
    { key: 'hackernews', id: 'hackernews', name: 'Hacker News', lang: 'en', kind: 'forum' },
    { now: NOW, stats },
  );
  assert.equal(ai?.sourceId, 'hackernews');
  assert.equal(ai?.title, 'Running local LLMs on a laptop');

  const exemptSpec = { key: 'import_ai', id: 'import_ai', name: 'Import AI', lang: 'en', kind: 'newsletter', aiExempt: true };
  const exemptNoKeyword = normalizeCclankItem(
    {
      title: 'Issue 400: What comes after the lab?',
      url: 'https://importai.substack.com/p/issue-400',
      summary: 'A weekly interview about research culture and product teams.',
      time: '2026-12-30T10:00:00.000Z',
    },
    exemptSpec,
    { now: NOW, stats },
  );
  assert.equal(exemptNoKeyword?.sourceId, 'import_ai');

  // A HN smart-fill row is still rejected before content checks.
  assert.equal(
    normalizeCclankItem(
      { title: 'Smart filled startup story', url: 'https://example.com/startup', smart_fill: true },
      'hackernews',
      { now: NOW, stats },
    ),
    null,
  );
  assert.equal(stats.cclank, 2);
});

test('selectFrontierCandidates enforces title-or-summary AI relevance plus configured source exemption', () => {
  const stats = emptyStats();
  const items = [
    {
      sourceId: 'mit-tech-review-ai',
      sourceName: 'MIT Technology Review AI',
      lang: 'en',
      title: 'Border deaths investigation: what we learned',
      url: 'https://example.com/border',
      summary: 'A social affairs investigation into migrant deaths and rescue failures.',
      heat: '10',
      time: NOW.getTime(),
    },
    {
      sourceId: 'mit-tech-review-ai',
      sourceName: 'MIT Technology Review AI',
      lang: 'en',
      title: 'Release notes for version 2',
      url: 'https://example.com/notes',
      summary: 'Adds AI reasoning and agent support.',
      heat: '9',
      time: NOW.getTime(),
    },
    {
      sourceId: 'aws-ml',
      sourceName: 'AWS Machine Learning Blog',
      lang: 'en',
      title: 'AWS Quick User Group – Bengaluru',
      url: 'https://example.com/aws-ug',
      summary: 'Join us for a community meetup with cloud architects and developers.',
      heat: '8',
      time: NOW.getTime(),
    },
    {
      sourceId: 'openai-news',
      sourceName: 'OpenAI News',
      lang: 'en',
      title: 'OpenAI ships a new model',
      url: 'https://example.com/openai',
      summary: 'The release adds tool use for developers.',
      heat: '10',
      time: NOW.getTime(),
    },
    {
      sourceId: 'import-ai',
      sourceName: 'Import AI',
      lang: 'en',
      title: 'Issue 400: What comes after the lab?',
      url: 'https://example.com/import-ai',
      summary: 'A weekly interview about research culture and product teams.',
      heat: '7',
      time: NOW.getTime(),
    },
    { sourceId: 'qbitai', sourceName: '量子位', lang: 'zh', title: '大模型开源新进展', url: 'https://example.com/zh', summary: '', heat: '8', time: NOW.getTime() },
    { sourceId: 'ainow', sourceName: 'AINOW', lang: 'ja', title: '生成AIの最新動向', url: 'https://example.com/ja', summary: '', heat: '7', time: NOW.getTime() },
    { sourceId: 'geeknews', sourceName: 'GeekNews', lang: 'ko', title: '오픈소스 모델 공개', url: 'https://example.com/ko', summary: '', heat: '6', time: NOW.getTime() },
  ];
  const selected = selectFrontierCandidates(items, {
    limit: 10,
    limits: { frontierPerFeed: 4, frontierPerLangFloor: 4, frontierHnCap: 10, frontierQiitaCap: 5 },
    deduper: { inspect: () => ({ status: 'new' }), accept: () => ({ accepted: true }) },
    now: NOW,
    stats,
    aiExemptSources: new Set(['import-ai']),
  });
  assert.equal(stats.frontier, 2);
  assert.equal(selected.length, 6);
  for (const url of ['https://example.com/border', 'https://example.com/aws-ug']) {
    assert.ok(!selected.some((item) => item.url === url), `should be filtered: ${url}`);
  }
  assert.ok(selected.some((item) => item.title === 'Release notes for version 2'), 'summary AI hit should be kept');
  assert.ok(selected.some((item) => item.title === 'OpenAI ships a new model'));
  assert.ok(selected.some((item) => item.title === 'Issue 400: What comes after the lab?'));
  for (const title of ['大模型开源新进展', '生成AIの最新動向', '오픈소스 모델 공개']) {
    assert.ok(selected.some((item) => item.title === title), `missing ${title}`);
  }
});

test('isAiRelated uses strong AI signals only and does not let weak buzzwords trigger', () => {
  for (const text of [
    'A rural hospital staffing report',
    'Agent framework ships v2 with reasoning benchmark',
    'Benchmarking open source robotics toolkit',
    'New inference chip startup raises funding',
    'Prompt library for designers',
    'AWS Quick User Group – Bengaluru',
    'Dropbox transforms product launch process with AWS Quick',
    'Free Speech, Dead Dogma',
    '盟升电子复牌跌5%：四川国资接盘',
    '360携手金蝶深化战略合作，共同守护企业客户数据与资金安全',
    'NAVER D2 선제 대응 3년 차…양자내성암호',
    '[카드뉴스] 사람이 만들면 웃돈을…',
    '极飞发布新一代农业无人机，推出 RaaS 计划，农户不用买机器人也能用上机器人',
  ]) {
    assert.equal(isAiRelated(text), false, `should not match: ${text}`);
  }
  for (const text of [
    'OpenAI releases a new agent model',
    'Running local LLMs on a laptop',
    '大模型开源新进展',
    '国产 AI 芯片发布新一代架构',
    '生成AIの最新動向',
    '인공지능 뉴스',
    '신경망 없이 ImageNet에서 AlexNet을 이긴 코드',
    '蚂蚁灵波融到60亿元，机器人大脑，能成为一门独立生意吗',
  ]) {
    assert.equal(isAiRelated(text), true, `should match: ${text}`);
  }
});

test('config/sources.json allowlists only pure AI feeds and cclank sources', () => {
  const realConfig = JSON.parse(readFileSync(new URL('../config/sources.json', import.meta.url), 'utf8'));
  const exempt = resolveAiExemptSources(realConfig);
  const expected = [
    'openai-news', 'deepmind', 'hf-blog', 'import-ai', 'apple-ml', 'bair', 'alignment-forum',
    'devto-ai', 'zenn-ai', 'qiita-ai', 'ainow', 'itmedia-aiplus', 'qbitai',
    'ai_newsletters', 'import_ai', 'latentspace_ainews',
  ];
  for (const id of expected) assert.ok(exempt.has(id), `expected allowlisted source ${id}`);
  for (const id of ['aws-ml', 'msr', 'databricks-blog', 'lesswrong', 'mit-tech-review-ai', 'naver-d2', 'zdnet-kr']) {
    assert.ok(!exempt.has(id), `must not be allowlisted: ${id}`);
  }
  const sample = resolveAiExemptSources({
    feeds: [{ id: 'x', aiExempt: true }, { id: 'y' }],
    cclankSources: [{ key: 'k', id: 'k2', aiExempt: true }, { key: 'z' }],
  });
  assert.deepEqual([...sample].sort(), ['k', 'k2', 'x']);
});

test('cleanReadmeExcerpt exposes the 4200-char default and strips markdown/image noise', () => {
  const longText = `# Repo\n\n![badge](https://img.example/badge.svg)\n\n${'This README explains the AI system architecture, training pipeline and evaluation design in detail. '.repeat(140)}END-MARKER`;
  const cleaned = cleanReadmeExcerpt(longText);
  assert.equal(cleaned.length, 4200);
  assert.ok(cleaned.endsWith('…'));
  assert.ok(!cleaned.includes('![badge]'));
  assert.ok(!cleaned.includes('END-MARKER'));
  assert.equal(cleanReadmeExcerpt('A'.repeat(5000), 4000).length, 4000);
});

test('resolveLatentspaceRows maps URN post ids to public post URLs without mutating rows', async () => {
  const rows = [
    { title: 'AINews', url: 'urn:latent-space:post:post_abc', summary: 'AI news' },
    { title: 'Other', url: 'https://example.com/post' },
  ];
  let requestedUrl = '';
  const mapped = await resolveLatentspaceRows(rows, {
    fetchImpl: async (url) => {
      requestedUrl = String(url);
      return new Response(JSON.stringify({ items: [{ id: 'post_abc', slug: 'ainews-test-slug' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.match(requestedUrl, /latent\.space\/api\/search/);
  assert.equal(mapped[0].url, 'https://www.latent.space/p/ainews-test-slug/');
  assert.equal(mapped[1], rows[1]);
  assert.equal(rows[0].url, 'urn:latent-space:post:post_abc');
});

test('resolveLatentspaceRows keeps original rows when the lookup fails or is unnecessary', async () => {
  let calls = 0;
  const failed = await resolveLatentspaceRows([{ url: 'urn:latent-space:post:post_x' }], {
    fetchImpl: async () => {
      calls += 1;
      throw new Error('offline');
    },
  });
  assert.equal(failed[0].url, 'urn:latent-space:post:post_x');
  assert.equal(calls, 1);

  const plain = [{ url: 'https://example.com/a' }];
  let unused = 0;
  const same = await resolveLatentspaceRows(plain, {
    fetchImpl: async () => {
      unused += 1;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(same, plain);
  assert.equal(unused, 0);
});
