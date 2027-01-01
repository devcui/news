import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectMedtechNews, mergeMedicalCandidates, parseNewsFeed } from '../scripts/medtech-news.mjs';

const rss = (items) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Health Tech</title>${items.map((item) => `<item><title><![CDATA[${item.title}]]></title><link>${item.link}</link><description><![CDATA[${item.description || ''}]]></description><pubDate>${item.date}</pubDate></item>`).join('')}</channel></rss>`;
const paper = { id: 'c1', kind: 'paper', kindLabel: '随机对照试验', title: 'A Trial', url: 'https://doi.org/10.1/a', summary: 'A trial.', sourceName: 'NEJM', venue: 'NEJM', published: '2026-12-30', publishedAt: '2026-12-30T00:00:00.000Z', key: 'paper:1', journal: 'NEJM' };

test('医疗科技 RSS 解析保留 AI、器械、药物新闻，过滤生活方式与非窗口内容', () => {
  const xml = rss([
    { title: 'AI tool improves MRI diagnosis', link: 'https://example.com/a?utm_source=x', description: 'A &amp; B study.', date: 'Tue, 30 Dec 2026 08:00:00 GMT' },
    { title: 'A new wearable sensor for heart monitoring', link: 'https://example.com/b', date: 'Tue, 29 Dec 2026 08:00:00 GMT' },
    { title: 'A recipe for a healthy breakfast', link: 'https://example.com/c', date: 'Tue, 30 Dec 2026 08:00:00 GMT' },
    { title: 'Old AI medical device trial', link: 'https://example.com/d', date: 'Tue, 01 Dec 2026 08:00:00 GMT' },
  ]);
  const items = parseNewsFeed(xml, { sourceId: 'health', sourceName: 'Health Tech', reportDate: '2026-12-31', maxAgeDays: 7, priority: 7 });
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, 'news');
  assert.equal(items[0].kindLabel, '医疗科技新闻');
  assert.equal(items[0].url, 'https://example.com/a');
  assert.equal(items[0].summary, 'A & B study.');
  assert.equal(items[1].title, 'A new wearable sensor for heart monitoring');
  assert.ok(items.every((item) => !item.journal && item.key.startsWith('medtech:')));
});

test('医疗科技候选只补论文剩余名额，同一日期论文在前，保持 c1..cN 连续且去重', () => {
  const news = [
    { kind: 'news', title: 'AI imaging device', url: 'https://example.com/a', key: 'medtech:https://example.com/a', published: '2026-12-30' },
    { kind: 'news', title: 'AI imaging device', url: 'https://example.com/b', key: 'medtech:https://example.com/b', published: '2026-12-30' },
    { kind: 'news', title: 'Wearable sensor trial', url: 'https://example.com/c', key: 'medtech:https://example.com/c', published: '2026-12-30' },
    { kind: 'news', title: 'Digital health therapy', url: 'https://example.com/d', key: 'medtech:https://example.com/d', published: '2026-12-30' },
  ];
  const merged = mergeMedicalCandidates([paper], news, 3);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].kind, 'paper');
  assert.deepEqual(merged.map((item) => item.id), ['c1', 'c2', 'c3']);
  assert.deepEqual(merged.slice(1).map((item) => item.url), ['https://example.com/a', 'https://example.com/c']);
  const allNews = mergeMedicalCandidates([], news, 4);
  assert.ok(allNews.every((item) => item.kind === 'news'));
});

test('医学配额保证论文占多数：40 篇论文 + 最多 10 条医疗科技新闻，新闻不足由论文补齐，同日论文在前', () => {
  const papers = Array.from({ length: 50 }, (_, index) => ({
    ...paper,
    key: `paper:${index + 1}`,
    url: `https://doi.org/10.1/${index + 1}`,
    title: `Medical trial ${index + 1}`,
  }));
  const news = Array.from({ length: 12 }, (_, index) => ({
    kind: 'news',
    kindLabel: '医疗科技新闻',
    title: `Medical AI device story ${index + 1}`,
    url: `https://example.com/news-${index + 1}`,
    key: `medtech:https://example.com/news-${index + 1}`,
    published: '2026-12-30',
  }));
  const full = mergeMedicalCandidates(papers, news, 50, 40);
  assert.equal(full.length, 50);
  assert.equal(full.filter((item) => item.kind === 'paper').length, 40);
  assert.equal(full.filter((item) => item.kind === 'news').length, 10);
  assert.deepEqual(full.map((item) => item.id), Array.from({ length: 50 }, (_, index) => `c${index + 1}`));
  assert.ok(full.slice(0, 40).every((item) => item.kind === 'paper'));
  assert.ok(full.slice(40).every((item) => item.kind === 'news'));
  const fewerNews = mergeMedicalCandidates(papers, news.slice(0, 3), 50, 40);
  assert.equal(fewerNews.filter((item) => item.kind === 'paper').length, 47);
  assert.equal(fewerNews.filter((item) => item.kind === 'news').length, 3);
});

test('入选条目按发布日期从近到远排列并重新编号，论文与新闻混合且同日论文在前', () => {
  const papers = [
    { ...paper, title: 'Older trial', url: 'https://doi.org/10.1/old', key: 'paper:old', published: '2026-12-21', publishedAt: '2026-12-21T00:00:00.000Z' },
    { ...paper, title: 'Newest trial', url: 'https://doi.org/10.1/new', key: 'paper:new', published: '2026-12-30', publishedAt: '2026-12-30T00:00:00.000Z' },
    { ...paper, title: 'Middle trial', url: 'https://doi.org/10.1/mid', key: 'paper:mid', published: '2026-12-25', publishedAt: '2026-12-25T00:00:00.000Z' },
  ];
  const news = [
    { kind: 'news', kindLabel: '医疗科技新闻', title: 'Newest story', url: 'https://example.com/news-newest', key: 'medtech:https://example.com/news-newest', published: '2026-12-31', publishedAt: '2026-12-31T08:00:00.000Z' },
    { kind: 'news', kindLabel: '医疗科技新闻', title: 'Same-day story', url: 'https://example.com/news-same-day', key: 'medtech:https://example.com/news-same-day', published: '2026-12-30', publishedAt: '2026-12-30T08:00:00.000Z' },
    { kind: 'news', kindLabel: '医疗科技新闻', title: 'Older story', url: 'https://example.com/news-older', key: 'medtech:https://example.com/news-older', published: '2026-12-28', publishedAt: '2026-12-28T08:00:00.000Z' },
  ];
  const merged = mergeMedicalCandidates(papers, news, 5, 3);
  assert.equal(merged.length, 5);
  assert.equal(merged.filter((item) => item.kind === 'paper').length, 3);
  assert.equal(merged.filter((item) => item.kind === 'news').length, 2);
  assert.deepEqual(merged.map((item) => item.id), ['c1', 'c2', 'c3', 'c4', 'c5']);
  assert.deepEqual(merged.map((item) => item.published), ['2026-12-31', '2026-12-30', '2026-12-30', '2026-12-25', '2026-12-21']);
  assert.deepEqual(merged.map((item) => item.title), ['Newest story', 'Newest trial', 'Same-day story', 'Middle trial', 'Older trial']);
});

test('医疗科技新闻抓取按源容错、去重、排序并尊重剩余名额', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'medtech-news-'));
  const configPath = path.join(dir, 'sources.json');
  await fs.writeFile(configPath, JSON.stringify({
    newsMaxAgeDays: 7,
    newsSources: [
      { id: 'a', name: 'Source A', url: 'https://a.example/rss.xml', priority: 9 },
      { id: 'b', name: 'Source B', url: 'https://b.example/rss.xml', priority: 2 },
    ],
  }));
  const fetchImpl = async (url) => {
    if (url.includes('b.example')) throw new Error('offline');
    return { ok: true, text: async () => rss([
      { title: 'AI diagnostics reaches hospitals', link: 'https://example.com/a', date: 'Tue, 30 Dec 2026 08:00:00 GMT' },
      { title: 'AI diagnostics reaches hospitals', link: 'https://example.com/duplicate', date: 'Tue, 30 Dec 2026 08:00:00 GMT' },
      { title: 'New gene therapy trial results', link: 'https://example.com/d', date: 'Tue, 30 Dec 2026 08:00:00 GMT' },
    ]) };
  };
  const result = await collectMedtechNews({ date: '2026-12-31', limit: 1, configPath, fetchImpl });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].url, 'https://example.com/d');
  assert.equal(result.diagnostics.find((item) => item.source === 'b').ok, false);
  assert.equal(result.diagnostics.find((item) => item.source === 'a').items, 3);
  await fs.rm(dir, { recursive: true, force: true });
});
