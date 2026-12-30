import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMainPrompt,
  buildVulnPrompt,
  FRONTIER_SUMMARY_LIMIT,
  PAPER_SUMMARY_LIMIT,
  GITHUB_BUNDLE_SUMMARY_LIMIT,
  GITHUB_ITEM_SUMMARY_LIMIT,
  VULN_SUMMARY_LIMIT,
  repairUnknownPaperLinks,
} from '../scripts/summarize.mjs';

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

test('主清单提示要求写满程序预选的全部条数，不允许跳过或自行筛选', () => {
  const prompt = buildMainPrompt({ date: '2026-12-30', raw, adapterSkill, sepiaSkill });
  assert.match(prompt, /材料已由程序按权重全局选出，共 3 条，全部属于本次主清单必须逐条写入/);
  assert.match(prompt, /frontier 候选 1 条、论文候选 1 条、GitHub 聚合条目 1 条（内含 1 个项目）/);
  assert.match(prompt, /候选池不足 100 条，本次按实际收录 3 条/);
  assert.match(prompt, /本次必须写满全部 3 条/);
  assert.match(prompt, /输出连续编号 1\.\.3 的主条目，恰好 3 条、一条不能少/);
  assert.match(prompt, /不得自行删减、跳过、合并或改成更少条数/);
  assert.match(prompt, /测试新闻标题/);
  assert.match(prompt, /Test Paper/);
  assert.match(prompt, /acme\/tool/);
  assert.match(prompt, /GitHub 聚合条目 1 条/);
  assert.match(prompt, /每条写 2–5 句（约 100–220 个汉字）/);
  assert.match(prompt, /至少包含 2 个来自材料的具体事实细节/);
  assert.match(prompt, /并说明为什么重要\/影响谁/);
  assert.match(prompt, /材料池共有 1 篇候选，全部必须写进主清单，论文入选 R=1 篇/);
  assert.match(prompt, /不得跳过任何一篇/);
  assert.match(prompt, /讲清四点：是什么、核心设计\/技术路线或与其他项目的差异、为什么火\/值得看（热度依据）、适合谁/);
  assert.match(prompt, /约 70–140 个汉字/);
  assert.match(prompt, /主清单共 3 条；frontier 入选 1 条（候选 1 条）、论文入选 1 篇（候选 1 篇）、GitHub Top 1 计 1 条（含 1 个项目）/);
  assert.match(prompt, /本次不足 100 条只能因为候选池只有 3 条，须写“候选池共 3 条，不足 100 按实际收录 3 条，未凑数”/);
  assert.match(prompt, /主清单条数：3（必须写满全部 3 条，一条不能少；候选材料共 3 条）/);
  assert.match(prompt, /连续编号 1\.\.3 且必须写满 3 条的主清单/);
  assert.doesNotMatch(prompt, /能一句话说清就不写两句/);
  assert.doesNotMatch(prompt, /M 可以小于 targetN|可跳过信息不足的候选|部分材料信息不足，按实际收录/);
  assert.doesNotMatch(
    prompt,
    /至少保留|不得低于|占比提高到|min\(40|min\(20|本次至少|达到 40 篇|论文下限/,
  );
  assert.match(prompt, /只输出中文/);
  assert.match(prompt, /用短句/);
  assert.doesNotMatch(prompt, /name: ai-news-daily/);
});

test('摘要上限常量精确生效，长材料按新上限裁剪', () => {
  assert.equal(FRONTIER_SUMMARY_LIMIT, 3600);
  assert.equal(PAPER_SUMMARY_LIMIT, 2000);
  assert.equal(GITHUB_BUNDLE_SUMMARY_LIMIT, 1200);
  assert.equal(GITHUB_ITEM_SUMMARY_LIMIT, 2200);
  assert.equal(VULN_SUMMARY_LIMIT, 2600);

  const deepRaw = JSON.parse(JSON.stringify(raw));
  deepRaw.frontier[0].summary = 'A'.repeat(5000);
  deepRaw.papers[0].abstract = 'B'.repeat(3000);
  deepRaw.githubTop20[0].summary = 'C'.repeat(2000);
  deepRaw.githubTop20[0].items[0].summary = 'D'.repeat(4000);
  const prompt = buildMainPrompt({ date: '2026-12-30', raw: deepRaw, adapterSkill, sepiaSkill: '' });
  assert.ok(prompt.includes(`${'A'.repeat(3600)}…`), 'frontier 摘要应裁剪到 3600 字符');
  assert.ok(!prompt.includes('A'.repeat(3601)));
  assert.ok(prompt.includes(`${'B'.repeat(2000)}…`), '论文摘要应裁剪到 2000 字符');
  assert.ok(!prompt.includes('B'.repeat(2001)));
  assert.ok(prompt.includes(`${'C'.repeat(1200)}…`), 'GitHub bundle 说明应裁剪到 1200 字符');
  assert.ok(!prompt.includes('C'.repeat(1201)));
  assert.ok(prompt.includes(`${'D'.repeat(2200)}…`), 'GitHub 单项说明应裁剪到 2200 字符');
  assert.ok(!prompt.includes('D'.repeat(2201)));

  const deepVulns = JSON.parse(JSON.stringify(vulns));
  deepVulns.vulns[0].summary = 'E'.repeat(4000);
  const vulnPrompt = buildVulnPrompt({ date: '2026-12-30', vulns: deepVulns, adapterSkill, sepiaSkill: '' });
  assert.ok(vulnPrompt.includes(`${'E'.repeat(2600)}…`), '漏洞公告内容应裁剪到 2600 字符');
  assert.ok(!vulnPrompt.includes('E'.repeat(2601)));
});

test('论文不设固定篇数/配额：采集层选中的论文全部必须写，不得再筛选', () => {
  const manyPapers = JSON.parse(JSON.stringify(raw));
  manyPapers.meta.targetN = 45;
  manyPapers.frontier = [];
  manyPapers.githubTop20 = [];
  manyPapers.papers = Array.from({ length: 45 }, (_, i) => ({
    title: `Paper ${i + 1}`,
    url: `https://arxiv.org/abs/2612.${String(10000 + i)}`,
    abstract: `Abstract ${i + 1}.`,
    authors: ['Author'],
  }));
  const prompt = buildMainPrompt({ date: '2026-12-30', raw: manyPapers, adapterSkill, sepiaSkill: '' });
  assert.match(prompt, /材料池共有 45 篇候选，全部必须写进主清单，论文入选 R=45 篇/);
  assert.match(prompt, /不设固定篇数、配额或最低要求/);
  assert.match(prompt, /不得跳过任何一篇/);
  assert.match(prompt, /必须写满全部 45 条/);
  assert.doesNotMatch(prompt, /min\(40|至少保留|不得低于|至少 40 篇|40 篇/);
});

test('targetN=100 但候选只有 3 条时：写满实际 3 条，不凑 100', () => {
  const sparse = JSON.parse(JSON.stringify(raw));
  sparse.meta.targetN = 100;
  const prompt = buildMainPrompt({ date: '2026-12-30', raw: sparse, adapterSkill, sepiaSkill: '' });
  assert.match(prompt, /材料已由程序按权重全局选出，共 3 条/);
  assert.match(prompt, /主清单条数：3（必须写满全部 3 条/);
  assert.match(prompt, /候选池共 3 条，不足 100 按实际收录 3 条，未凑数/);
  assert.match(prompt, /M 必须等于你的编号条目数且必须等于 3/);
  assert.doesNotMatch(prompt, /自行凑到 100|凑满 100 条|恰好 100 条/);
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
  assert.match(prompt, /原因|成因/);
  assert.match(prompt, /讲清漏洞成因、触发机制与影响后果，不少于 2 句且至少 20 个汉字/);
  assert.match(prompt, /不要输出 CSV 或单独文件/);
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

test('论文模型名匹配且链接唯一时，修正模型写错的 arXiv 链接', () => {
  const paperRaw = {
    frontier: [],
    papers: [
      { title: 'MiniCPM-o 4.5: Towards Real-Time Full-Duplex Omni-Modal Interaction', url: 'https://arxiv.org/abs/2604.27393' },
      { title: 'MiniCPM-V 4.5: Cooking Efficient MLLMs via Architecture, Data, and Training Recipe', url: 'https://arxiv.org/abs/2509.18154' },
    ],
  };
  const report = [
    '1. [MiniCPM-o 4.5：9B 参数实现实时全双工全模态交互](https://arxiv.org/abs/2616.27393)',
    '正文。',
    '',
    '2. [MiniCPM-V 4.5：8B 多模态模型](https://arxiv.org/abs/2509.18154)',
    '正文。',
    '',
    '3. [无法对应的未知论文](https://arxiv.org/abs/2616.99999)',
    '正文。',
  ].join('\n');
  const result = repairUnknownPaperLinks(report, paperRaw);
  assert.equal(result.repairs.length, 1);
  assert.match(result.report, /MiniCPM-o 4\.5：9B 参数实现实时全双工全模态交互\]\(https:\/\/arxiv\.org\/abs\/2604\.27393\)/);
  assert.match(result.report, /MiniCPM-V 4\.5：8B 多模态模型\]\(https:\/\/arxiv\.org\/abs\/2509\.18154\)/);
  assert.match(result.report, /无法对应的未知论文\]\(https:\/\/arxiv\.org\/abs\/2616\.99999\)/);
});
