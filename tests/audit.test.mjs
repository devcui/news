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
  filterReportAfterLexiconHits,
  filterReportUntilClean,
  formatAuditMarkdown,
  lexiconHitsToFindings,
  loadLexiconEntries,
  maskLexiconHits,
  mergeUsedReserves,
  parseAuditResponse,
  salvageReportForPublication,
  scanReportForLexicon,
  textHitsLexicon,
  validationErrorsToFindings,
} from '../scripts/audit.mjs';

test('loadLexiconEntries 不筛掉任何非空词条，自动读取全部词库文件并按大小写去重', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-lexicon-'));
  try {
    await fs.writeFile(path.join(dir, 'a.txt'), '测试敏感词\r\nbadword\r\n爆炸\r\nab\r\n1234\r\nx\r\n', 'utf8');
    await fs.writeFile(path.join(dir, 'b.txt'), 'BadWord\r\n测试敏感词\r\n', 'utf8');
    await fs.writeFile(path.join(dir, 'README.md'), '不应被当作词库读取', 'utf8');
    const { entries, rawLineCount, files } = await loadLexiconEntries(dir);
    assert.equal(rawLineCount, 8);
    assert.deepEqual(files, ['a.txt', 'b.txt']);
    const terms = Object.fromEntries(entries.map((entry) => [entry.normalized, entry]));
    assert.deepEqual(Object.keys(terms).sort(), ['1234', 'ab', 'badword', 'x', '测试敏感词', '爆炸'].sort());
    assert.deepEqual(terms.badword.files.sort(), ['a.txt', 'b.txt']);
    assert.deepEqual(terms['测试敏感词'].files.sort(), ['a.txt', 'b.txt']);
    assert.deepEqual(terms.x.files, ['a.txt']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('scanReportForLexicon 按行统计、不做整词误伤并保留命中行上下文', async () => {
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

test('中文词边界选项只跳过长词内部的短词，主日报默认扫描仍按子串命中', () => {
  const entries = [{ term: '核蛋', normalized: '核蛋', ascii: false, files: ['测试词库.txt'] }];
  assert.equal(scanReportForLexicon('核蛋白', entries).uniqueTerms, 1);
  assert.equal(scanReportForLexicon('核蛋白', entries, { chineseWordBoundary: true }).uniqueTerms, 0);
  assert.equal(scanReportForLexicon('核蛋', entries, { chineseWordBoundary: true }).uniqueTerms, 1);
  assert.equal(scanReportForLexicon('研究核蛋白', entries, { chineseWordBoundary: true }).totalOccurrences, 0);
  assert.equal(maskLexiconHits('核蛋白', entries, undefined, { chineseWordBoundary: true }), '核蛋白');
  assert.equal(maskLexiconHits('核蛋', entries, undefined, { chineseWordBoundary: true }), '【词库命中已遮蔽】');
  assert.equal(textHitsLexicon('核蛋白', entries, { chineseWordBoundary: true }), false);
  assert.equal(textHitsLexicon('核蛋', entries, { chineseWordBoundary: true }), true);
});

test('scanReportForLexicon 会截断过多命中项并标记 truncated', () => {
  const entries = Array.from({ length: 5 }, (_, i) => ({
    term: `测试词${i}`,
    normalized: `测试词${i}`,
    ascii: false,
    files: ['x.txt'],
  }));
  const result = scanReportForLexicon('测试词0 测试词1 测试词2 测试词3 测试词4', entries, { maxHitTerms: 2 });
  assert.equal(result.hits.length, 2);
  assert.equal(result.allHits.length, 5);
  assert.equal(result.uniqueTerms, 5);
  assert.equal(result.truncated, true);
});

test('lexiconHitsToFindings 把全部词库命中转成阻断项，不受提示词 200 词截断影响', () => {
  const entries = Array.from({ length: 5 }, (_, i) => ({
    term: `测试词${i}`,
    normalized: `测试词${i}`,
    ascii: false,
    files: ['x.txt'],
  }));
  const scan = scanReportForLexicon('测试词0 测试词1 测试词2 测试词3 测试词4', entries, { maxHitTerms: 2 });
  const findings = lexiconHitsToFindings(scan);
  assert.equal(findings.length, 5);
  assert.ok(findings.every((finding) => finding.severity === 'P0'));
  assert.ok(findings.every((finding) => finding.category === '严重违规-词库命中'));
  assert.ok(findings.every((finding) => finding.quote === '[已隐藏]'));
  assert.match(findings[0].reason, /命中即违规/);
  assert.match(findings[0].reason, /不得以新闻语境豁免/);
});

test('buildAuditPrompt 包含技能规则、带行号报告、词库硬性规则和严格 JSON 约束', () => {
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
  assert.match(prompt, /词库扫描由程序用代码完成/);
  assert.match(prompt, /不交给模型做语境豁免/);
  assert.match(prompt, /程序已用代码扫描同步词库的 2 个词；本轮命中 1 个/);
  assert.match(prompt, /"verdict"/);
  assert.match(prompt, /"findings"/);
  assert.match(prompt, /2: 1\. 含测试敏感词的一条/);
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
  assert.match(md, /词库扫描（命中即违规）/);
  assert.match(md, /扫描 5 个词，1 个词命中（共 2 次）/);
  assert.match(md, /行号：3/);
  assert.match(md, /原文：原文/);
  assert.match(md, /测试分类/);
});

test('formatAuditMarkdown 在过滤后发布时标明实际剩余条数', () => {
  const md = formatAuditMarkdown({
    date: '2026-12-31',
    audit: {
      verdict: 'pass',
      summary: '过滤后发布',
      findings: [],
      filtered: { mainDropped: 2, vulnDropped: 1, mainAfter: 98, vulnAfter: 49 },
    },
    lexiconSummary: { termsScanned: 100, uniqueTerms: 0, totalOccurrences: 0 },
    credentialHits: [],
  });
  assert.match(md, /已过滤主清单 2 条、漏洞 1 条/);
  assert.match(md, /按实际剩余主清单 98 条、漏洞 49 条继续发布/);
});

test('审计提示词不再携带任何自造零容忍词表，只说明词库由代码硬拦截', () => {
  const prompt = buildAuditPrompt({
    date: '2026-12-31',
    report: '# 日报\n1. 正常',
    skillFiles: [{ name: 'L1.md', content: '规则' }],
    lexiconHits: { termsScanned: 1, uniqueTerms: 0, totalOccurrences: 0, truncated: false, hits: [] },
  });
  assert.match(prompt, /词库扫描由程序用代码完成/);
  assert.match(prompt, /任一命中都会按硬性违规处理、不得进入公开报告/);
  assert.doesNotMatch(prompt, /测试禁词|另一词|零容忍词|无论是否客观报道/);
});

test('整改提示词要求完整修订、保留目标数量并给出备用材料', () => {
  const prompt = buildRepairPrompt({
    date: '2026-12-31',
    report: '# AI 每日简报｜2026-12-31\n1. 待替换条目',
    audit: { findings: [{ severity: 'P0', category: '严重违规', line: 2, quote: '原句', reason: '不合规' }] },
    formatSkill: '# 规则\n保持 1..100 连续编号',
    raw: { meta: { targetN: 100 }, reserves: { frontier: [
      { title: '备用新闻', url: 'https://example.com/reserve-news', summary: '备用摘要内容' },
      { title: '命中词库的备用新闻', url: 'https://example.com/reserve-bad', summary: '这里含测试敏感词' },
    ], papers: [] } },
    vulns: { meta: { targetN: 50 }, reserves: [{ title: '备用漏洞', url: 'https://example.com/reserve-vuln', summary: '备用漏洞描述', cveId: 'CVE-2026-9999' }] },
    lexiconEntries: [{ term: '测试敏感词', normalized: '测试敏感词', ascii: false, files: ['a.txt'] }],
  });
  assert.match(prompt, /完整、可直接发布的修订版/);
  assert.match(prompt, /主清单必须恰好 100 条/);
  assert.match(prompt, /漏洞清单必须恰好 50 条/);
  assert.match(prompt, /全文唯一允许的二级标题是“## 漏洞情报”/);
  assert.doesNotMatch(prompt, /今日速览、AI 前沿动态/);
  assert.match(prompt, /内部 0 个子项目/);
  assert.match(prompt, /备用新闻/);
  assert.match(prompt, /reserve_frontier count="1" skipped="1"/);
  assert.match(prompt, /词库命中内容在下方报告中已被替换/);
  assert.doesNotMatch(prompt, /reserve-bad/);
  assert.match(prompt, /CVE-2026-9999/);
  assert.doesNotMatch(prompt, /测试禁词/);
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

test('filterReportAfterLexiconHits 删除命中的主清单和漏洞条目，重新编号并改写数据说明', () => {
  const entries = [{ term: '测试复核词', normalized: '测试复核词', ascii: false, files: ['x.txt'] }];
  const raw = {
    meta: { targetN: 3, reportDate: '2026-12-31' },
    frontier: [
      { title: '正常条目一', url: 'https://example.com/1' },
      { title: '正常条目三', url: 'https://example.com/3' },
    ],
    papers: [],
    githubTop20: [],
  };
  const vulns = { meta: { targetN: 2 }, vulns: [{}, {}] };
  const report = [
    '# AI 每日简报｜2026-12-31',
    '',
    '1. [正常条目一](https://example.com/1)',
    '   正常正文。',
    '',
    '2. [命中条目测试复核词](https://example.com/2)',
    '   正文包含测试复核词。',
    '',
    '3. [正常条目三](https://example.com/3)',
    '   正常正文。',
    '',
    '> 数据说明：2026-12-31；主清单共 3 条。',
    '',
    '## 漏洞情报',
    '',
    'V1. [正常漏洞](https://nvd.nist.gov/vuln/detail/CVE-2026-0001)',
    '- 是什么：正常描述，测试复核词 出现在这里。',
    '',
    'V2. [正常漏洞二](https://nvd.nist.gov/vuln/detail/CVE-2026-0002)',
    '- 是什么：正常描述。',
    '',
    '> 数据说明：2026-12-31；本日漏洞情报 2 条。',
    '',
  ].join('\n');
  const result = filterReportAfterLexiconHits(report, entries, { date: '2026-12-31', raw, vulns });
  assert.equal(result.filtered.mainBefore, 3);
  assert.equal(result.filtered.mainAfter, 2);
  assert.equal(result.filtered.mainDropped, 1);
  assert.equal(result.filtered.vulnBefore, 2);
  assert.equal(result.filtered.vulnAfter, 1);
  assert.equal(result.filtered.vulnDropped, 1);
  assert.equal(result.filtered.strayLinesRemoved, 0);
  assert.equal(result.filtered.notesRewritten, true);
  assert.doesNotMatch(result.report, /测试复核词/);
  assert.match(result.report, /1\. \[正常条目一\]/);
  assert.match(result.report, /2\. \[正常条目三\]/);
  assert.doesNotMatch(result.report, /^3\. /m);
  assert.match(result.report, /^V1\. \[正常漏洞二\]/m);
  assert.doesNotMatch(result.report, /\[正常漏洞\]/);
  assert.doesNotMatch(result.report, /^V2\. /m);
  assert.match(result.report, /主清单按实际收录 2 条；词库复核后过滤 1 条，未凑数/);
  assert.match(result.report, /本日漏洞情报按实际发布 1 条；词库复核后过滤 1 条/);
  assert.equal(scanReportForLexicon(result.report, entries).uniqueTerms, 0);
});

test('filterReportAfterLexiconHits 命中 GitHub 合集子项时整条合集删除并标记', () => {
  const entries = [{ term: '测试复核词', normalized: '测试复核词', ascii: false, files: ['x.txt'] }];
  const raw = {
    meta: { targetN: 2, reportDate: '2026-12-31' },
    frontier: [{ title: '正常条目', url: 'https://example.com/1' }],
    papers: [],
    githubTop20: [{
      url: 'https://github.com/trending',
      items: [{ fullName: 'acme/bad-repo', url: 'https://github.com/acme/bad-repo' }],
    }],
  };
  const vulns = { meta: { targetN: 0 }, vulns: [] };
  const report = [
    '# AI 每日简报｜2026-12-31',
    '',
    '1. [正常条目](https://example.com/1)',
    '   正常正文。',
    '',
    '2. [GitHub 当日 AI 项目 Top 1](https://github.com/trending)',
    '   这是 GitHub 当日 AI 项目合集。',
    '   1) [acme/bad-repo](https://github.com/acme/bad-repo)：说明包含测试复核词，不适合保留。',
    '',
    '> 数据说明：2026-12-31；主清单共 2 条，含 GitHub 合集。',
    '',
    '## 漏洞情报',
    '',
    '没有合格且未读的漏洞候选。',
    '',
    '> 数据说明：2026-12-31；本日漏洞情报 0 条。',
    '',
  ].join('\n');
  const result = filterReportAfterLexiconHits(report, entries, { date: '2026-12-31', raw, vulns });
  assert.equal(result.filtered.mainDropped, 1);
  assert.equal(result.filtered.mainAfter, 1);
  assert.equal(result.filtered.githubBundleDropped, true);
  assert.doesNotMatch(result.report, /github\.com\/trending|acme\/bad-repo|测试复核词/);
  assert.match(result.report, /没有合格且未读的漏洞候选/);
  assert.match(result.report, /主清单按实际收录 1 条；词库复核后过滤 1 条/);
});

test('filterReportUntilClean 反复清除重新编号后新产生的词库命中，并把累计删除数写入说明', () => {
  const entries = [{ term: '2', normalized: '2', ascii: true, files: ['x.txt'] }];
  const raw = { meta: { targetN: 3, reportDate: '2026-12-31' }, frontier: [], papers: [], githubTop20: [] };
  const vulns = { meta: { targetN: 0 }, vulns: [] };
  const report = [
    '# AI 每日简报｜2026-12-31',
    '',
    '1. [第一条](https://example.com/1)',
    '   正文一。',
    '',
    '2. [第二条](https://example.com/2)',
    '   正文二。',
    '',
    '3. [第三条](https://example.com/3)',
    '   正文三。',
    '',
    '> 数据说明：2026-12-31；主清单共 3 条。',
    '',
    '## 漏洞情报',
    '',
    '没有合格且未读的漏洞候选。',
    '',
    '> 数据说明：2026-12-31；本日漏洞情报 0 条。',
    '',
  ].join('\n');
  const result = filterReportUntilClean(report, entries, { date: '2026-12-31', raw, vulns });
  assert.equal(result.filtered.mainBefore, 3);
  assert.equal(result.filtered.mainAfter, 1);
  assert.equal(result.filtered.mainDropped, 2);
  assert.ok(result.filtered.rounds >= 2);
  assert.equal(scanReportForLexicon(result.report, entries).uniqueTerms, 0);
  assert.match(result.report, /^1\. \[第一条\]/m);
  assert.doesNotMatch(result.report, /^2\. /m);
  assert.match(result.report, /主清单经词库复核删除未通过条目/);
  assert.doesNotMatch(result.report, /过滤 2 条/);
});

const SALVAGE_BODY = '研究团队公布开放模型评测结果，在推理与代码任务上提供了可复现的对比数据，值得关注其在真实业务中的适用边界。';

function salvageFixture() {
  const raw = {
    meta: { reportDate: '2026-12-31', targetN: 2 },
    frontier: [
      { title: '开放模型发布第 1 项进展', url: 'https://example.com/news/1' },
      { title: '开放模型发布第 2 项进展', url: 'https://example.com/news/2' },
    ],
    papers: [],
    githubTop20: [],
  };
  const vulns = { meta: { reportDate: '2026-12-31', targetN: 0 }, vulns: [] };
  const report = [
    '# AI 每日简报｜2026-12-31',
    '',
    '1. [开放模型发布第 1 项进展](https://example.com/news/1)',
    `   ${SALVAGE_BODY}`,
    '',
    '2. [开放模型发布第 2 项进展](https://example.com/news/2)',
    `   ${SALVAGE_BODY}`,
    '',
    '> 数据说明：2026-12-31；主清单共 2 条。',
    '',
    '## 漏洞情报',
    '',
    '没有合格且未读的漏洞候选。',
    '',
    '> 数据说明：2026-12-31；本日漏洞情报 0 条。',
    '',
  ].join('\n');
  return { raw, vulns, report };
}

test('salvageReportForPublication 删除词库命中条目后重建编号、说明并通过结构校验', () => {
  const entries = [{ term: '测试复核词', normalized: '测试复核词', ascii: false, files: ['x.txt'] }];
  const fixture = salvageFixture();
  const marked = fixture.report.replace('1. [开放模型发布第 1 项进展]', '1. [开放模型发布第 1 项进展 测试复核词]');
  const result = salvageReportForPublication(marked, entries, {
    date: '2026-12-31',
    raw: fixture.raw,
    vulns: fixture.vulns,
  });
  assert.equal(result.filtered.mainDropped, 1);
  assert.equal(result.filtered.mainAfter, 1);
  assert.equal(result.filtered.vulnDropped, 0);
  assert.deepEqual(result.validation.errors, [], result.validation.errors.join('\n'));
  assert.equal(scanReportForLexicon(result.report, entries).uniqueTerms, 0);
  assert.match(result.report, /^1\. \[开放模型发布第 2 项进展\]\(https:\/\/example\.com\/news\/2\)/m);
  assert.match(result.report, /主清单按实际收录 1 条；发布前复核后过滤 1 条，未凑数/);
  assert.doesNotMatch(result.report, /测试复核词|开放模型发布第 1 项进展/);
});

test('salvageReportForPublication 按审计点名行删除条目且保留非法过滤之外的有效内容', () => {
  const fixture = salvageFixture();
  const result = salvageReportForPublication(fixture.report, [], {
    date: '2026-12-31',
    raw: fixture.raw,
    vulns: fixture.vulns,
    findingLines: [6],
  });
  assert.equal(result.filtered.mainDropped, 1);
  assert.equal(result.filtered.mainAfter, 1);
  assert.deepEqual(result.validation.errors, [], result.validation.errors.join('\n'));
  assert.match(result.report, /^1\. \[开放模型发布第 1 项进展\]/m);
  assert.match(result.report, /主清单按实际收录 1 条；发布前复核后过滤 1 条/);
  assert.doesNotMatch(result.report, /开放模型发布第 2 项进展/);
});
