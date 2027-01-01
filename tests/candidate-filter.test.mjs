import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterGithubBundle,
  sanitizeRawForGeneration,
  sanitizeVulnsForGeneration,
} from '../scripts/lib/candidate-filter.mjs';

const TERM = '测试过滤词';
const entries = [{ term: TERM, normalized: TERM, ascii: false, files: ['x.txt'] }];

function item(name, extra = {}) {
  return {
    title: `${name} 的候选材料`,
    url: `https://example.com/${name}`,
    summary: '用于测试的候选摘要。',
    ...extra,
  };
}

test('sanitizeRawForGeneration 过滤命中条目，用干净备用补回目标条数并重排 GitHub 子项', () => {
  const raw = {
    meta: {
      reportDate: '2026-12-31',
      targetN: 4,
      counts: { total: 4 },
      selection: {
        selected: { frontier: 2, papers: 1, githubTop20: 1, githubItems: 2, total: 4 },
        reserves: { counts: { frontier: 2, papers: 1 } },
      },
    },
    frontier: [item('frontier-clean'), item('frontier-hit', { title: `含${TERM}的标题` })],
    papers: [item('paper-clean')],
    githubTop20: [
      {
        title: 'GitHub 当日 AI 项目 Top 2',
        url: 'https://github.com/trending',
        items: [
          { rank: 1, fullName: 'acme/hit', title: `acme/hit ${TERM}`, url: 'https://github.com/acme/hit', summary: '命中说明。' },
          { rank: 2, fullName: 'acme/clean', title: 'acme/clean', url: 'https://github.com/acme/clean', summary: '干净说明。' },
        ],
      },
    ],
    reserves: {
      frontier: [item('reserve-frontier-hit', { summary: TERM }), item('reserve-frontier-clean')],
      papers: [item('reserve-paper-clean')],
    },
  };
  const result = sanitizeRawForGeneration(raw, entries);
  const cleaned = result.raw;
  assert.equal(cleaned.meta.targetN, 4);
  assert.equal(cleaned.meta.lexiconFilter.filteredFrontier, 1);
  assert.equal(cleaned.meta.lexiconFilter.filteredGithubItems, 1);
  assert.equal(cleaned.meta.lexiconFilter.filteredFrontierReserves, 1);
  assert.equal(cleaned.meta.lexiconFilter.promoted, 1);
  assert.equal(cleaned.frontier.length, 2);
  assert.deepEqual(cleaned.frontier.map((entry) => entry.url), [
    'https://example.com/frontier-clean',
    'https://example.com/reserve-frontier-clean',
  ]);
  assert.equal(cleaned.papers.length, 1);
  assert.equal(cleaned.papers[0].url, 'https://example.com/paper-clean');
  assert.equal(cleaned.githubTop20[0].items.length, 1);
  assert.equal(cleaned.githubTop20[0].items[0].rank, 1);
  assert.equal(cleaned.githubTop20[0].title, 'GitHub 当日 AI 项目 Top 1');
  assert.deepEqual(cleaned.githubTop20[0].items.map((entry) => entry.url), ['https://github.com/acme/clean']);
  assert.equal(cleaned.reserves.frontier.length, 0);
  assert.equal(cleaned.reserves.papers.length, 1);
  assert.equal(cleaned.meta.counts.frontier, 2);
  assert.equal(cleaned.meta.counts.papers, 1);
  assert.equal(cleaned.meta.counts.githubItems, 1);
  assert.equal(cleaned.meta.counts.total, 4);
  assert.equal(cleaned.meta.reserveCounts.frontier, 0);
  assert.equal(cleaned.meta.reserveCounts.papers, 1);
  assert.equal(cleaned.meta.selection.selected.total, 4);
  assert.equal(cleaned.meta.selection.selected.githubItems, 1);
  assert.equal(cleaned.meta.selection.reserves.counts.papers, 1);
  assert.equal(JSON.stringify(cleaned).includes(TERM), false);
});

test('sanitizeRawForGeneration 整条 GitHub 合集命中时删除合集并用备用补位', () => {
  const raw = {
    meta: { reportDate: '2026-12-31', targetN: 2 },
    frontier: [item('frontier-clean')],
    papers: [],
    githubTop20: [
      {
        title: 'GitHub 当日 AI 项目 Top 1',
        url: 'https://github.com/trending',
        items: [{ rank: 1, fullName: 'acme/hit', title: TERM, url: 'https://github.com/acme/hit', summary: '命中说明。' }],
      },
    ],
    reserves: { frontier: [item('reserve-frontier-clean')], papers: [] },
  };
  const result = sanitizeRawForGeneration(raw, entries);
  assert.equal(result.raw.meta.lexiconFilter.droppedGithubBundle, true);
  assert.equal(result.raw.meta.lexiconFilter.promoted, 1);
  assert.equal(result.raw.githubTop20.length, 0);
  assert.equal(result.raw.meta.targetN, 2);
  assert.deepEqual(result.raw.frontier.map((entry) => entry.url), [
    'https://example.com/frontier-clean',
    'https://example.com/reserve-frontier-clean',
  ]);
  assert.equal(JSON.stringify(result.raw).includes(TERM), false);
});

test('sanitizeRawForGeneration 在干净候选不足时如实降低目标并写入不足说明', () => {
  const raw = {
    meta: { reportDate: '2026-12-31', targetN: 100 },
    frontier: [item('frontier-clean')],
    papers: [item('paper-hit', { summary: TERM })],
    githubTop20: [],
    reserves: { frontier: [], papers: [item('reserve-hit', { title: TERM })] },
  };
  const result = sanitizeRawForGeneration(raw, entries);
  assert.equal(result.raw.meta.targetN, 1);
  assert.equal(result.raw.frontier.length, 1);
  assert.equal(result.raw.papers.length, 0);
  assert.match(result.raw.meta.shortfall, /词库预过滤后候选容量不足/);
  assert.match(result.raw.meta.shortfall, /目标 100 条，实际 1 条/);
  assert.equal(JSON.stringify(result.raw).includes(TERM), false);
});

test('sanitizeVulnsForGeneration 过滤漏洞及其备用，用干净备用补回目标条数', () => {
  const vulns = {
    meta: { reportDate: '2026-12-31', targetN: 2, reserveCounts: 2 },
    vulns: [
      { title: 'CVE-2026-0001 测试', advisoryUrl: 'https://nvd.nist.gov/vuln/detail/CVE-2026-0001', summary: '正常摘要。' },
      { title: `CVE-2026-0002 ${TERM}`, advisoryUrl: 'https://nvd.nist.gov/vuln/detail/CVE-2026-0002', summary: '命中摘要。' },
    ],
    reserves: [
      { title: 'CVE-2026-0003 备用命中', advisoryUrl: 'https://nvd.nist.gov/vuln/detail/CVE-2026-0003', summary: TERM },
      { title: 'CVE-2026-0004 备用正常', advisoryUrl: 'https://nvd.nist.gov/vuln/detail/CVE-2026-0004', summary: '正常备用摘要。' },
    ],
  };
  const result = sanitizeVulnsForGeneration(vulns, entries);
  assert.equal(result.raw.meta.targetN, 2);
  assert.equal(result.raw.vulns.length, 2);
  assert.deepEqual(result.raw.vulns.map((entry) => entry.advisoryUrl), [
    'https://nvd.nist.gov/vuln/detail/CVE-2026-0001',
    'https://nvd.nist.gov/vuln/detail/CVE-2026-0004',
  ]);
  assert.equal(result.raw.reserves.length, 0);
  assert.equal(result.stats.filteredVulns, 1);
  assert.equal(result.stats.filteredReserves, 1);
  assert.equal(result.stats.promoted, 1);
  assert.equal(JSON.stringify(result.raw).includes(TERM), false);
});

test('filterGithubBundle 保留干净子项并重排 rank 与标题', () => {
  const bundle = {
    title: 'GitHub 当日 AI 项目 Top 2',
    url: 'https://github.com/trending',
    items: [
      { rank: 1, fullName: 'a/one', title: 'a/one', url: 'https://github.com/a/one', summary: '正常。' },
      { rank: 2, fullName: 'a/two', title: TERM, url: 'https://github.com/a/two', summary: '命中。' },
    ],
  };
  const result = filterGithubBundle(bundle, entries);
  assert.equal(result.droppedItems, 1);
  assert.equal(result.dropped, false);
  assert.equal(result.bundle.items.length, 1);
  assert.equal(result.bundle.items[0].rank, 1);
  assert.equal(result.bundle.title, 'GitHub 当日 AI 项目 Top 1');
});
