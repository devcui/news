import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMainPrompt, buildVulnPrompt } from '../scripts/summarize.mjs';

const raw = {
  meta: { targetN: 3 },
  frontier: [
    {
      title: '测试新闻标题',
      url: 'https://example.com/news',
      sourceName: '测试来源',
      lang: 'zh',
      summary: '这是测试摘要。',
      publishedAt: '2026-12-30T01:00:00Z',
    },
  ],
  papers: [
    {
      title: 'Test Paper',
      url: 'https://arxiv.org/abs/2612.00001',
      abstract: 'An abstract.',
      authors: ['Alice', 'Bob'],
      hf_upvotes: 12,
    },
  ],
  githubTop20: [
    {
      title: 'GitHub 当日 AI 项目 Top 1',
      url: 'https://github.com/trending',
      items: [
        {
          rank: 1,
          fullName: 'acme/tool',
          title: 'acme/tool',
          url: 'https://github.com/acme/tool',
          stars: 100,
          language: 'Python',
          basis: '今日趋势',
          summary: 'A test tool.',
        },
      ],
    },
  ],
};

const vulns = {
  meta: { targetN: 1 },
  vulns: [
    {
      cveId: 'CVE-2026-0001',
      title: 'Test Vulnerability',
      advisoryUrl: 'https://nvd.nist.gov/vuln/detail/CVE-2026-0001',
      summary: 'A test vulnerability summary.',
      severity: { level: 'HIGH', score: 8.1 },
      knownExploited: true,
    },
  ],
};

const adapterSkill = '---\nname: ai-news-daily\ndescription: test\n---\n# 规则\n只输出中文。';
const sepiaSkill = '---\nname: sepia\ndescription: test\n---\n# 风格\n用短句。';

test('主清单提示包含规则、候选、GitHub 聚合与目标条数', () => {
  const prompt = buildMainPrompt({ date: '2026-12-30', raw, adapterSkill, sepiaSkill });
  assert.match(prompt, /1\.\.3/);
  assert.match(prompt, /测试新闻标题/);
  assert.match(prompt, /Test Paper/);
  assert.match(prompt, /acme\/tool/);
  assert.match(prompt, /GitHub 聚合条目 1 条/);
  assert.match(prompt, /只输出中文/);
  assert.match(prompt, /用短句/);
  assert.doesNotMatch(prompt, /name: ai-news-daily/);
});

test('主清单提示在缺少 sepia 时不追加其规则', () => {
  const prompt = buildMainPrompt({ date: '2026-12-30', raw, adapterSkill, sepiaSkill: '' });
  assert.doesNotMatch(prompt, /用短句/);
});

test('主清单目标条数超过100会拒绝生成', () => {
  const tooMany = { ...raw, meta: { targetN: 101 } };
  assert.throws(() => buildMainPrompt({ date: '2026-12-30', raw: tooMany, adapterSkill, sepiaSkill: '' }), /超过100/);
});

test('漏洞提示包含 V 编号范围、标签和规则', () => {
  const prompt = buildVulnPrompt({ date: '2026-12-30', vulns, adapterSkill, sepiaSkill });
  assert.match(prompt, /V1\.\.V1/);
  assert.match(prompt, /CVE-2026-0001/);
  assert.match(prompt, /漏洞情报/);
  assert.match(prompt, /只输出中文/);
});

test('没有漏洞材料时生成 0 条说明，不编造 V 条目', () => {
  const prompt = buildVulnPrompt({ date: '2026-12-30', vulns: { meta: { targetN: 0 }, vulns: [] }, adapterSkill, sepiaSkill: '' });
  assert.match(prompt, /0 条/);
  assert.match(prompt, /## 漏洞情报/);
  assert.doesNotMatch(prompt, /V1\./);
});

test('漏洞目标条数超过50会拒绝生成', () => {
  assert.throws(() => buildVulnPrompt({ date: '2026-12-30', vulns: { meta: { targetN: 51 }, vulns: [] }, adapterSkill, sepiaSkill: '' }), /超过50/);
});
