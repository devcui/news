import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildAuditPrompt,
  formatAuditMarkdown,
  loadLexiconEntries,
  parseAuditResponse,
  scanReportForLexicon,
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
