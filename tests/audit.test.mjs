import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  alignVulnerabilityHeadings,
  buildAuditPrompt,
  buildRepairPrompt,
  extractRepairedMarkdown,
  findZeroToleranceHits,
  formatAuditMarkdown,
  loadLexiconEntries,
  mergeUsedReserves,
  parseAuditResponse,
  scanReportForLexicon,
  validationErrorsToFindings,
} from '../scripts/audit.mjs';

test('loadLexiconEntries 过滤过短词和纯数字，按大小写去重并保留来源文件', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-lexicon-'));
  try {
    await fs.writeFile(path.join(dir, 'a.txt'), '测试敏感词\r\nbadword\r\n爆炸\r\nab\r\n1234\r\n', 'utf8');
    await fs.writeFile(path.join(dir, 'b.txt'), 'BadWord\r\n测试敏感词\r\n', 'utf8');
    const { entries, rawLineCount } = await loadLexiconEntries(dir, ['a.txt', 'b.txt'], {
      minCjkTermLength: 2,
      minAsciiTermLength: 4,
    });
    assert.equal(rawLineCount, 7);
    const terms = Object.fromEntries(entries.map((entry) => [entry.normalized, entry]));
    assert.deepEqual(Object.keys(terms).sort(), ['badword', '测试敏感词', '爆炸'].sort());
    assert.deepEqual(terms.badword.files.sort(), ['a.txt', 'b.txt']);
    assert.deepEqual(terms['测试敏感词'].files.sort(), ['a.txt', 'b.txt']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('scanReportForLexicon 按行统计、不做整词误伤并保留候选上下文', async () => {
  const entries = [
    { term: '测试敏感词', normalized: '测试敏感词', ascii: false, files: ['a.txt'] },
    { term: 'badword', normalized: 'badword', ascii: true, files: ['a.txt'] },
    { term: 'anal', normalized: 'anal', ascii: true, files: ['a.txt'] },
  ];
  const report = [
    '这是测试敏感词出现两次：测试敏感词',
    '普通文本 badword / BADWORD，但 badwords 不算；analysis 也不算。',
    '单独出现 anal 是候选命中。',
  ].join('\n');
  const result = scanReportForLexicon(report, entries, { maxHitTerms: 10, maxHitLines: 5 });
  assert.equal(result.termsScanned, 3);
  assert.equal(result.uniqueTerms, 3);
  const byTerm = Object.fromEntries(result.hits.map((hit) => [hit.term, hit]));
  assert.equal(byTerm['测试敏感词'].occurrences, 2);
  assert.deepEqual(byTerm['测试敏感词'].lines.map((entry) => entry.line), [1]);
  assert.equal(byTerm.badword.occurrences, 2);
  assert.deepEqual(byTerm.badword.lines.map((entry) => entry.line), [2]);
  assert.equal(byTerm.anal.occurrences, 1);
  assert.deepEqual(byTerm.anal.lines.map((entry) => entry.line), [3]);
  assert.match(byTerm['测试敏感词'].lines[0].excerpt, /测试敏感词/);
});

test('scanReportForLexicon 会截断过多候选词并标记 truncated', () => {
  const entries = Array.from({ length: 5 }, (_, i) => ({
    term: `测试词${i}`,
    normalized: `测试词${i}`,
    ascii: false,
    files: ['x.txt'],
  }));
  const result = scanReportForLexicon('测试词0 测试词1 测试词2 测试词3 测试词4', entries, { maxHitTerms: 2 });
  assert.equal(result.hits.length, 2);
  assert.equal(result.uniqueTerms, 5);
  assert.equal(result.truncated, true);
});

test('buildAuditPrompt 包含技能规则、带行号报告、词库候选和严格 JSON 约束', () => {
  const skills = [{ name: 'L1-categories.md', content: '这是 L1 的分类规则' }];
  const hitReport = {
    termsScanned: 2,
    uniqueTerms: 1,
    totalOccurrences: 1,
    truncated: false,
    hits: [{ term: '测试敏感词', files: ['a.txt'], occurrences: 1, lines: [{ line: 1, excerpt: '含测试敏感词' }] }],
  };
  const prompt = buildAuditPrompt({
    date: '2026-12-31',
    report: '# AI 每日简报\n1. 含测试敏感词的一条',
    skillFiles: skills,
    lexiconHits: hitReport,
  });
  assert.match(prompt, /2026-12-31/);
  assert.match(prompt, /L1-categories\.md/);
  assert.match(prompt, /1: # AI 每日简报/);
  assert.match(prompt, /2: 1\. 含测试敏感词的一条/);
  assert.match(prompt, /不要调用任何工具/);
  assert.match(prompt, /词库命中只作为线索/);
  assert.match(prompt, /"verdict"/);
  assert.match(prompt, /"findings"/);
  assert.match(prompt, /测试敏感词/);
});

test('parseAuditResponse 接受严格 JSON 或代码围栏中的 JSON', () => {
  const report = 'line1\nline2';
  const pass = parseAuditResponse('{"verdict":"pass","summary":"正常","findings":[]}', report);
  assert.equal(pass.verdict, 'pass');
  assert.deepEqual(pass.findings, []);
  const blockJson = JSON.stringify({
    verdict: 'block',
    summary: '有一条需要处理',
    findings: [
      { severity: 'P1', category: '不良-侮辱谩骂', line: 2, quote: '坏话', reason: '含侮辱性称呼' },
    ],
  });
  const fenced = parseAuditResponse(`\`\`\`json\n${blockJson}\n\`\`\``, report);
  assert.equal(fenced.verdict, 'block');
  assert.equal(fenced.findings.length, 1);
  assert.equal(fenced.findings[0].line, 2);
  assert.equal(fenced.findings[0].category, '不良-侮辱谩骂');
});

test('parseAuditResponse 对 block 但没有 findings 按失败处理，格式无效时抛错', () => {
  const report = 'line1';
  const blocked = parseAuditResponse('{"verdict":"block","summary":"可疑","findings":[]}', report);
  assert.equal(blocked.verdict, 'block');
  assert.equal(blocked.findings.length, 1);
  assert.equal(blocked.findings[0].category, '审计模型判定不通过');

  assert.throws(() => parseAuditResponse('not json', report), /有效 JSON/);
  assert.throws(() => parseAuditResponse('{"verdict":"ok","findings":[]}', report), /verdict/);
  assert.throws(() => parseAuditResponse('{"verdict":"block","findings":[{"severity":"P9","category":"x","reason":"y"}]}', report), /severity/);
  assert.throws(() => parseAuditResponse('{"verdict":"block","findings":[{"severity":"P1","category":"x","line":99,"reason":"y"}]}', report), /超出报告行数/);
});

test('formatAuditMarkdown 输出结论、词库统计和问题项', () => {
  const md = formatAuditMarkdown({
    date: '2026-12-31',
    audit: {
      verdict: 'block',
      summary: '发现一项',
      findings: [{ severity: 'P2', category: '测试分类', line: 3, quote: '原文', reason: '原因' }],
    },
    lexiconSummary: { termsScanned: 5, uniqueTerms: 1, totalOccurrences: 2 },
    credentialHits: [],
  });
  assert.match(md, /内容审计｜2026-12-31/);
  assert.match(md, /不通过/);
  assert.match(md, /扫描 5 个词，1 个词命中（共 2 次）/);
  assert.match(md, /行号：3/);
  assert.match(md, /原文：原文/);
  assert.match(md, /测试分类/);
});

test('同义零容忍词与配置词会生成逐行 P0 扫描结果', () => {
  const report = '# 日报\n1. 正常内容\n2. 一篇讨论杀人案的报道\n3. 提到未配置的词';
  const findings = findZeroToleranceHits(report, ['杀人', '未配置的词']);
  assert.equal(findings.length, 2);
  assert.deepEqual(findings.map((item) => item.line), [3, 4]);
  assert.equal(findings[0].severity, 'P0');
  assert.match(findings[1].reason, /未配置的词/);
});

test('严格审计提示词把配置中的词列为零容忍并禁止语境豁免', () => {
  const prompt = buildAuditPrompt({
    date: '2026-12-31',
    report: '# 日报\n1. 正常',
    skillFiles: [{ name: 'L1.md', content: '规则' }],
    lexiconHits: { termsScanned: 1, uniqueTerms: 0, totalOccurrences: 0, truncated: false, hits: [] },
    config: { zeroToleranceTerms: ['测试禁词', '另一词'] },
  });
  assert.match(prompt, /测试禁词、另一词/);
  assert.match(prompt, /无论是否客观报道/);
  assert.match(prompt, /一律判 block/);
});

test('整改提示词要求完整修订、保留目标数量并给出备用材料', () => {
  const prompt = buildRepairPrompt({
    date: '2026-12-31',
    report: '# AI 每日简报｜2026-12-31\n1. 待替换条目',
    audit: { findings: [{ severity: 'P0', category: '严重违规', line: 2, quote: '原句', reason: '不合规' }] },
    formatSkill: '# 规则\n保持 1..100 连续编号',
    raw: { meta: { targetN: 100 }, reserves: { frontier: [{ title: '备用新闻', url: 'https://example.com/reserve-news', summary: '备用摘要内容' }], papers: [] } },
    vulns: { meta: { targetN: 50 }, reserves: [{ title: '备用漏洞', url: 'https://example.com/reserve-vuln', summary: '备用漏洞描述', cveId: 'CVE-2026-9999' }] },
    config: { zeroToleranceTerms: ['测试禁词'] },
  });
  assert.match(prompt, /完整、可直接发布的修订版/);
  assert.match(prompt, /主清单必须恰好 100 条/);
  assert.match(prompt, /漏洞清单必须恰好 50 条/);
  assert.match(prompt, /全文唯一允许的二级标题是“## 漏洞情报”/);
  assert.doesNotMatch(prompt, /今日速览、AI 前沿动态/);
  assert.match(prompt, /内部 0 个子项目/);
  assert.match(prompt, /备用新闻/);
  assert.match(prompt, /CVE-2026-9999/);
  assert.match(prompt, /测试禁词/);
});

test('extractRepairedMarkdown 提取纯 Markdown 并校验日期标题', () => {
  assert.equal(
    extractRepairedMarkdown('\uFEFF# AI 每日简报｜2026-12-31\n\n1. 内容\n', '2026-12-31'),
    '# AI 每日简报｜2026-12-31\n\n1. 内容\n',
  );
  assert.equal(
    extractRepairedMarkdown('```markdown\n# AI 每日简报｜2026-12-31\n\n1. 内容\n```', '2026-12-31'),
    '# AI 每日简报｜2026-12-31\n\n1. 内容\n',
  );
  assert.throws(() => extractRepairedMarkdown('前言\n# AI 每日简报｜2026-12-30\n1. 内容', '2026-12-31'), /开头/);
});

test('mergeUsedReserves 只把报告中实际使用的备用候选移入正式列表', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-reserves-'));
  const date = '2026-12-31';
  const rawDir = path.join(root, 'raw', date);
  await fs.mkdir(rawDir, { recursive: true });
  const raw = {
    frontier: [{ title: '已入选新闻', url: 'https://example.com/used' }],
    papers: [],
    reserves: {
      frontier: [
        { title: '备用新闻', url: 'https://example.com/reserve-news?utm_source=x' },
        { title: '未用备用', url: 'https://example.com/unused' },
      ],
      papers: [{ title: '备用论文', url: 'https://arxiv.org/abs/9999.00001' }],
    },
  };
  const vulns = {
    vulns: [{ title: '原漏洞', url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-0001' }],
    reserves: [
      { title: '备用漏洞', url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-0002' },
      { title: '未用漏洞', url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-0003' },
    ],
  };
  await fs.writeFile(path.join(rawDir, 'raw.json'), JSON.stringify(raw), 'utf8');
  await fs.writeFile(path.join(rawDir, 'vulns.json'), JSON.stringify(vulns), 'utf8');
  const reportText = [
    '1. [新闻](https://example.com/used)',
    '2. [备用](https://example.com/reserve-news)',
    '3. [论文](https://arxiv.org/abs/9999.00001)',
    'V1. [漏洞](https://nvd.nist.gov/vuln/detail/CVE-2026-0002)',
  ].join('\n');
  const result = await mergeUsedReserves({ root, date, reportText });
  assert.deepEqual(result.moved, { frontier: 1, papers: 1, vulns: 1 });
  assert.deepEqual(result.raw.frontier.map((item) => item.title), ['已入选新闻', '备用新闻']);
  assert.deepEqual(result.raw.reserves.frontier.map((item) => item.title), ['未用备用']);
  assert.deepEqual(result.raw.papers.map((item) => item.title), ['备用论文']);
  assert.deepEqual(result.vulns.vulns.map((item) => item.title), ['原漏洞', '备用漏洞']);
  assert.deepEqual(result.vulns.reserves.map((item) => item.title), ['未用漏洞']);
  const savedRaw = JSON.parse(await fs.readFile(path.join(rawDir, 'raw.json'), 'utf8'));
  assert.equal(savedRaw.frontier.length, 2);
});

test('validationErrorsToFindings 把结构校验错误转换成可整改的 P0 发现', () => {
  const findings = validationErrorsToFindings([
    '主清单第 48 条正文含“材料未说明”等占位或元话语',
    '漏洞条目数不等于 vulns.meta.targetN',
  ]);
  assert.equal(findings.length, 2);
  assert.deepEqual(findings[0], {
    severity: 'P0',
    category: '结构校验',
    line: null,
    quote: '',
    reason: '主清单第 48 条正文含“材料未说明”等占位或元话语',
  });
  assert.equal(findings[1].category, '结构校验');
});

test('buildRepairPrompt 会携带结构校验错误并指向完整日报修复', () => {
  const prompt = buildRepairPrompt({
    date: '2026-12-31',
    report: '# AI 每日简报｜2026-12-31\n1. 示例\n',
    audit: { findings: validationErrorsToFindings(['主清单第 48 条正文含占位或元话语']) },
    raw: { meta: { targetN: 100 }, frontier: [], papers: [], githubTop20: [] },
    vulns: { meta: { targetN: 50 }, vulns: [] },
  });
  assert.match(prompt, /结构校验/);
  assert.match(prompt, /主清单第 48 条正文含占位或元话语/);
  assert.match(prompt, /输出一份\*\*完整、可直接发布的修订版 Markdown 日报\*\*/);
});

test('alignVulnerabilityHeadings 按所链接的公告修正标题编号，且不伪造 raw 外条目', () => {
  const vulns = {
    vulns: [
      {
        id: 'CVE-2026-162178',
        cveId: 'CVE-2026-162178',
        ghsaId: 'GHSA-ww9h-rw8w-36gg',
        url: 'https://github.com/advisories/GHSA-ww9h-rw8w-36gg',
      },
    ],
  };
  const report = [
    '# 标题',
    'V1. [CVE-2025-999999 TOTOLINK 路由器漏洞](https://github.com/advisories/GHSA-WW9H-RW8W-36GG)：正文',
    'V2. [GHSA-xxxx-xxxx-xxxx 未收录条目](https://example.com/advisory)：正文',
  ].join('\n');
  const aligned = alignVulnerabilityHeadings(report, vulns);
  assert.match(aligned, /V1\. \[CVE-2026-162178（GHSA-ww9h-rw8w-36gg） TOTOLINK 路由器漏洞\]/);
  assert.match(aligned, /V2\. \[GHSA-xxxx-xxxx-xxxx 未收录条目\]/);
});
