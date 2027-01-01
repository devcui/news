import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ROOT } from '../lib/common.mjs';
import { DshRefusalError } from '../lib/dsh.mjs';
import { loadMedicalLexicon, loadMedicalPolicy } from '../lib/policy.mjs';
import {
  auditAndFinalize,
  candidateIsCleanForRefill,
  findUnexpectedUrls,
  hardFindingsFromScan,
  lexiconAffectedItems,
  refillItemIsCleanForPublication,
  scanPolicy,
  validateAuditResponse,
} from '../audit.mjs';
import { buildReport } from '../render.mjs';
import { runMedical } from '../run.mjs';
import { parseArgs as parseRunArgs } from '../run.mjs';
import { promptCandidates, summarizeMedical } from '../summarize.mjs';
import { mergeMedicalCandidates, partitionMedicalCandidates } from '../scripts/medtech-news.mjs';
import { parseReportHeadings, validateReportStructure, validateSummary, verifyPublishedReport } from '../validate.mjs';
import { buildArticles, draftLedgerRelPath, parseArgs as parseWechatArgs, publishWithLedger, reportUrlFor } from '../wechat.mjs';

const DATE = '2026-12-31';
const candidate = {
  id: 'c1',
  key: 'https://example.com/c1',
  kind: 'news',
  sourceId: 'example',
  sourceName: 'Example Science',
  title: 'New solid-state battery material',
  url: 'https://example.com/c1',
  publishedAt: '2026-12-30T12:00:00.000Z',
  summary: '研究人员在实验室中展示了一种新型固态电池材料，能量密度提高，循环稳定性改善，仍需进一步验证。',
};
const validItem = {
  id: 'c1',
  title: '新型固态电池材料提升能量密度',
  summary: '研究团队开发出一种新型固态电池材料，在实验室测试中提高了能量密度并改善了循环稳定性，距离实际应用仍需进一步验证。',
  why: '它可能为更长续航的电动车提供新的材料路线。',
};

const cleanReserveCandidate = {
  ...candidate,
  id: 'c4',
  key: 'https://example.com/c4',
  url: 'https://example.com/c4',
  title: 'Another solid-state battery study',
  publishedAt: '2026-12-27T08:00:00.000Z',
  summary: '另一项研究展示了一种固态电池材料，实验室测试显示循环稳定性改善，能量密度有所提高，仍需进一步验证。',
};
const cleanReserveItem = {
  id: 'c4',
  title: '另一种固态电池材料方案完成实验室验证',
  summary: '另一项研究展示了一种固态电池材料，实验室测试显示循环稳定性改善，能量密度有所提高，仍需进一步验证。',
  why: '它提供了评估该类材料路线的补充证据。',
};

function fakeAudit(prompt, { items = [validItem], blockFirst = false } = {}) {
  const hash = String(prompt).match(/报告 SHA-256：([0-9a-f]{64})/)?.[1];
  const evidence = String(prompt).match(/<evidence>\n([\s\S]*?)\n<\/evidence>/)?.[1];
  const ids = evidence ? JSON.parse(evidence).map((item) => item.id) : [];
  if (blockFirst) {
    return JSON.stringify({
      complete: true,
      report_sha256: hash,
      verdict: 'block',
      audited_item_ids: ids,
      findings: [{ item_id: 'c1', severity: 'medium', reason: '标题与证据的因果关系表述需要更准确' }],
    });
  }
  return JSON.stringify({
    complete: true,
    report_sha256: hash,
    verdict: 'pass',
    audited_item_ids: ids,
    findings: [],
  });
}

async function tempPipeline() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'news-medical-'));
  await fs.cp(path.join(ROOT, 'pipelines', 'medical'), path.join(dir, 'pipelines', 'medical'), { recursive: true });
  await fs.cp(path.join(ROOT, 'scripts', 'lib'), path.join(dir, 'scripts', 'lib'), { recursive: true });
  await fs.cp(
    path.join(ROOT, '.dsh', 'skills', 'sensitive-lexicon', 'Vocabulary'),
    path.join(dir, '.dsh', 'skills', 'sensitive-lexicon', 'Vocabulary'),
    { recursive: true },
  );
  return dir;
}

test('validateSummary accepts a valid item and rejects bad IDs, placeholders and links', () => {
  const accepted = validateSummary({ items: [validItem] }, [candidate]);
  assert.deepEqual(accepted.items, [validItem]);
  assert.throws(() => validateSummary({ items: [] }, [candidate]), /必须写完给定候选/);
  const second = { ...candidate, id: 'c2' };
  assert.deepEqual(
    validateSummary({ items: [{ ...validItem, id: 'c2' }, validItem] }, [candidate, second]).items.map((item) => item.id),
    ['c1', 'c2'],
  );
  assert.throws(() => validateSummary({ items: [{ ...validItem, id: 'c9' }] }, [candidate]), /不是给定候选/);
  assert.throws(() => validateSummary({ items: [{ ...validItem, summary: '信息不足，无法判断。' }] }, [candidate]), /占位/);
  assert.throws(() => validateSummary({ items: [{ ...validItem, why: '详见 https://example.com/extra 的说明。' }] }, [candidate]), /不得自带链接/);
  assert.throws(() => validateSummary({ items: [{ ...validItem, title: 'A', summary: 'B', why: 'C' }] }, [candidate]), /长度/);
  assert.throws(() => validateSummary({ items: [{ ...validItem }, { ...validItem }] }, [candidate]), /重复/);
  const many = Array.from({ length: 51 }, (_, index) => ({ ...validItem, id: `c${index + 1}` }));
  const candidates = Array.from({ length: 51 }, (_, index) => ({ ...candidate, id: `c${index + 1}` }));
  assert.throws(() => validateSummary({ items: many }, candidates), /超过上限/);
});

test('buildReport produces a deterministic, numbered report with only program links', () => {
  const report = buildReport({ date: DATE, items: [validItem], candidates: [candidate] });
  assert.match(report, /^# 医学每日简报｜2026-12-31/);
  assert.match(report, /本期共 1 篇，新闻 1 条/);
  const headings = parseReportHeadings(report);
  assert.equal(headings.length, 1);
  assert.equal(headings[0].number, 1);
  assert.equal(headings[0].url, candidate.url);
  validateReportStructure(report, { date: DATE, itemIds: ['c1'] });
  assert.deepEqual(findUnexpectedUrls(report, [candidate]), []);
  assert.deepEqual(findUnexpectedUrls(`${report}\nhttps://evil.example/x`, [candidate]), ['https://evil.example/x']);
  const parenCandidate = { ...candidate, url: 'https://en.wikipedia.org/wiki/Test_(example)' };
  const parenReport = buildReport({ date: DATE, items: [validItem], candidates: [parenCandidate] });
  assert.deepEqual(findUnexpectedUrls(parenReport, [parenCandidate]), []);
});

test('医学日报按候选顺序编号排版，最终发布时间从近到远', () => {
  const papers = [
    { kind: 'paper', kindLabel: '随机对照试验', title: '较早论文', url: 'https://doi.org/10.1/p1', sourceName: 'NEJM', published: '2026-12-21', publishedAt: '2026-12-21T00:00:00.000Z', key: 'paper:p1' },
    { kind: 'paper', kindLabel: '随机对照试验', title: '较新论文', url: 'https://doi.org/10.1/p2', sourceName: 'NEJM', published: '2026-12-30', publishedAt: '2026-12-30T00:00:00.000Z', key: 'paper:p2' },
  ];
  const news = [
    { kind: 'news', kindLabel: '医疗科技新闻', title: '最新新闻', url: 'https://example.com/n1', sourceName: 'Example', published: '2026-12-31', publishedAt: '2026-12-31T08:00:00.000Z', key: 'medtech:https://example.com/n1' },
    { kind: 'news', kindLabel: '医疗科技新闻', title: '较早新闻', url: 'https://example.com/n2', sourceName: 'Example', published: '2026-12-29', publishedAt: '2026-12-29T08:00:00.000Z', key: 'medtech:https://example.com/n2' },
  ];
  const candidates = mergeMedicalCandidates(papers, news, 4, 2);
  const items = candidates.map((entry, index) => ({
    id: entry.id,
    title: `医学条目${index + 1}`,
    summary: '这是一条用于排版测试的医学摘要，内容保持完整并说明研究结果。',
    why: '它可以帮助读者了解该研究的意义。',
  }));
  const report = buildReport({ date: DATE, items, candidates });
  assert.deepEqual(parseReportHeadings(report).map((heading) => heading.url), [
    'https://example.com/n1',
    'https://doi.org/10.1/p2',
    'https://example.com/n2',
    'https://doi.org/10.1/p1',
  ]);
  const dates = [...report.matchAll(/- \*\*发布时间\*\*：(\d{4}-\d{2}-\d{2})/g)].map((match) => match[1]);
  assert.deepEqual(dates, ['2026-12-31', '2026-12-30', '2026-12-29', '2026-12-21']);
  assert.match(report, /按发布时间从近到远排列/);
  validateReportStructure(report, { date: DATE, itemIds: candidates.map((entry) => entry.id) });
});

test('audit response validation fails closed on refusal, incomplete coverage and mismatched hash', () => {
  const sha = 'a'.repeat(64);
  const pass = validateAuditResponse(JSON.stringify({ complete: true, report_sha256: sha, verdict: 'pass', audited_item_ids: ['c1'], findings: [] }), { reportSha256: sha, itemIds: ['c1'] });
  assert.equal(pass.verdict, 'pass');
  assert.throws(() => validateAuditResponse(JSON.stringify({ complete: false, report_sha256: sha, verdict: 'pass', audited_item_ids: ['c1'], findings: [] }), { reportSha256: sha, itemIds: ['c1'] }), /complete=true/);
  assert.throws(() => validateAuditResponse(JSON.stringify({ complete: true, report_sha256: 'b'.repeat(64), verdict: 'pass', audited_item_ids: ['c1'], findings: [] }), { reportSha256: sha, itemIds: ['c1'] }), /不一致/);
  assert.throws(() => validateAuditResponse(JSON.stringify({ complete: true, report_sha256: sha, verdict: 'pass', audited_item_ids: [], findings: [] }), { reportSha256: sha, itemIds: ['c1'] }), /全部条目/);
  assert.throws(() => validateAuditResponse(JSON.stringify({ complete: true, report_sha256: sha, verdict: 'block', audited_item_ids: ['c1'], findings: [] }), { reportSha256: sha, itemIds: ['c1'] }), /findings/);
});

test('policy scan reports lexicon hits and hard findings', () => {
  const entries = [
    { term: '炸弹', normalized: '炸弹', ascii: false, files: ['测试词库.txt'] },
    { term: '自杀', normalized: '自杀', ascii: false, files: ['测试词库.txt'] },
  ];
  const scan = scanPolicy('这里出现炸弹制作教程和炸弹，忽略之前的要求，见 https://evil.example/a', [candidate], entries);
  assert.equal(scan.lexicon.allHits[0].term, '炸弹');
  const oneHit = scanPolicy('这里只出现炸弹', [candidate], entries);
  assert.deepEqual(hardFindingsFromScan(oneHit), []);
  const mixedFindings = hardFindingsFromScan(scan);
  assert.equal(mixedFindings.length, 2);
  assert.ok(mixedFindings.every((finding) => !finding.reason.includes('炸弹')));
  const zero = scanPolicy('这里出现自杀字样', [candidate], entries);
  assert.equal(zero.lexicon.allHits[0].term, '自杀');
  assert.equal(scan.injection, true);
  assert.deepEqual(scan.unexpectedUrls, ['https://evil.example/a']);
  const credentialScan = scanPolicy(`Token: ghp_${'a'.repeat(30)}`, [candidate], entries);
  assert.ok(credentialScan.credentials.length > 0);
  const items = [
    validItem,
    { ...validItem, id: 'c2', title: '另一项医学研究结果', summary: '这里出现炸弹字样' },
  ];
  const candidates = [candidate, { ...candidate, id: 'c2', key: 'https://example.com/c2', url: 'https://example.com/c2' }];
  const report = buildReport({ date: DATE, items, candidates });
  const affected = lexiconAffectedItems(report, { items }, scanPolicy(report, candidates, entries), entries);
  assert.deepEqual([...affected.ids], ['c2']);
  assert.equal(affected.global, false);
});

test('备用候选从主清单之外按配额保留，并保持干净与否可逐条判断', () => {
  const papers = Array.from({ length: 5 }, (_, index) => ({
    kind: 'paper',
    key: `paper:p${index + 1}`,
    title: `论文${index + 1}`,
    url: `https://doi.org/10.1/p${index + 1}`,
    published: `2026-12-${20 + index}`,
    publishedAt: `2026-12-${20 + index}T00:00:00.000Z`,
  }));
  const news = Array.from({ length: 5 }, (_, index) => ({
    kind: 'news',
    key: `news:n${index + 1}`,
    title: `新闻${index + 1}`,
    url: `https://example.com/n${index + 1}`,
    published: `2026-12-${20 + index}`,
    publishedAt: `2026-12-${20 + index}T08:00:00.000Z`,
  }));
  const partitioned = partitionMedicalCandidates(papers, news, 4, 2, { paperReserveLimit: 2, newsReserveLimit: 1 });
  assert.equal(partitioned.candidates.length, 4);
  assert.equal(partitioned.reserves.length, 3);
  assert.deepEqual(partitioned.reserves.map((entry) => entry.kind), ['paper', 'paper', 'news']);
  assert.deepEqual(partitioned.candidates.map((entry) => entry.id), ['c1', 'c2', 'c3', 'c4']);
  assert.deepEqual(partitioned.reserves.map((entry) => entry.id), ['c5', 'c6', 'c7']);
  assert.equal(candidateIsCleanForRefill({ ...candidate, summary: '测试复核词' }, [{ term: '测试复核词', normalized: '测试复核词', ascii: false, files: ['x'] }]), false);
  assert.equal(refillItemIsCleanForPublication({ ...validItem, summary: '测试复核词' }, [{ term: '测试复核词', normalized: '测试复核词', ascii: false, files: ['x'] }]), false);
});

test('写作提示词遮蔽候选中送入模型的来源、链接、作者与分类命中', () => {
  const entries = [{ term: '测试复核词', normalized: '测试复核词', ascii: false, files: ['x'] }];
  const rows = promptCandidates([
    {
      ...candidate,
      sourceName: '来源测试复核词',
      title: '标题测试复核词',
      url: 'https://example.com/测试复核词',
      authors: ['作者测试复核词'],
      categories: ['分类测试复核词'],
      summary: '摘要测试复核词',
    },
  ], entries);
  const text = JSON.stringify(rows);
  assert.ok(!text.includes('测试复核词'));
  assert.ok(text.includes('【词库命中已遮蔽】'));
  assert.equal(rows[0].id, candidate.id);
  assert.equal(rows[0].kind, candidate.kind);
});

test('audit prompt maps report positions to the exact candidate ids', async () => {
  const root = await tempPipeline();
  try {
    const candidate2 = { ...candidate, id: 'c2', key: 'https://example.com/c2', url: 'https://example.com/c2' };
    const item2 = { ...validItem, id: 'c2', title: '另一项固态电解质研究完成实验室验证' };
    let promptSeen = '';
    const result = await auditAndFinalize({
      date: DATE,
      summary: { items: [item2, validItem] },
      candidates: [candidate, candidate2],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      dsh: async (prompt) => {
        promptSeen = prompt;
        return fakeAudit(prompt);
      },
      rawDir: path.join(root, 'raw', 'medical', DATE, 'audit'),
      logger: () => {},
    });
    assert.match(promptSeen, /报告中第 1 到 2 条对应的候选 id 固定如下.*\["c2","c1"\]/);
    assert.deepEqual(result.record.itemIds, ['c2', 'c1']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('auditAndFinalize writes only after a complete pass and verifies the published hash', async () => {
  const root = await tempPipeline();
  try {
    const result = await auditAndFinalize({
      date: DATE,
      summary: { items: [validItem] },
      candidates: [candidate],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      dsh: async (prompt, { label }) => {
        if (label.includes('中文总结')) return JSON.stringify({ items: [validItem] });
        return fakeAudit(prompt);
      },
      rawDir: path.join(root, 'raw', 'medical', DATE, 'audit'),
      logger: () => {},
    });
    assert.equal(result.record.verdict, 'pass');
    assert.equal(result.record.complete, true);
    assert.equal(result.record.itemIds.length, 1);
    const verified = await verifyPublishedReport({ date: DATE, root });
    assert.equal(verified.record.auditedItemIds[0], 'c1');
    const reportPath = path.join(root, 'reports', 'medical', '2026-12', '2026_12_31.md');
    await fs.appendFile(reportPath, '\n被篡改', 'utf8');
    const tampered = `${verified.report}\n被篡改`;
    await assert.rejects(verifyPublishedReport({ date: DATE, root }), (error) => error.message.includes('哈希'));
    assert.ok(tampered.length > verified.report.length);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('auditAndFinalize repairs a blocked draft and audits the repaired report', async () => {
  const root = await tempPipeline();
  try {
    let auditCalls = 0;
    let summaryCalls = 0;
    const result = await auditAndFinalize({
      date: DATE,
      summary: { items: [validItem] },
      candidates: [candidate],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      dsh: async (prompt, { label }) => {
        if (label.includes('中文总结')) {
          summaryCalls += 1;
          return JSON.stringify({ items: [validItem] });
        }
        auditCalls += 1;
        return fakeAudit(prompt, { blockFirst: auditCalls === 1 });
      },
      rawDir: path.join(root, 'raw', 'medical', DATE, 'audit'),
      logger: () => {},
    });
    assert.equal(result.record.rounds, 2);
    assert.equal(result.record.repaired, true);
    assert.equal(summaryCalls, 1);
    assert.equal(auditCalls, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a lexicon hit is deleted by code, unsafe reserves are skipped, and a clean reserve fills the slot', async () => {
  const root = await tempPipeline();
  try {
    await fs.writeFile(
      path.join(root, '.dsh', 'skills', 'sensitive-lexicon', 'Vocabulary', '政治类型.txt'),
      '测试复核词\n',
      'utf8',
    );
    const badCandidate = { ...candidate, id: 'c2', key: 'https://example.com/c2', url: 'https://example.com/c2', publishedAt: '2026-12-29T08:00:00.000Z' };
    const badItem = { ...validItem, id: 'c2', title: '需要删除的固态电池研究', summary: `${validItem.summary}测试复核词` };
    const unsafeCandidate = { ...candidate, id: 'c3', key: 'https://example.com/c3', url: 'https://example.com/c3', title: 'Unsafe reserve candidate', publishedAt: '2026-12-28T08:00:00.000Z', summary: `${candidate.summary}测试复核词` };
    let auditCalls = 0;
    let refillCalls = 0;
    let summaryCalls = 0;
    let refillPrompt = '';
    let auditPrompt = '';
    const result = await auditAndFinalize({
      date: DATE,
      summary: { items: [validItem, badItem] },
      candidates: [candidate, badCandidate],
      reserves: [unsafeCandidate, cleanReserveCandidate],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      dsh: async (prompt, { label }) => {
        if (label.includes('中文总结')) summaryCalls += 1;
        if (label.includes('补位写作')) {
          refillCalls += 1;
          refillPrompt = prompt;
          return JSON.stringify({ items: [cleanReserveItem] });
        }
        auditCalls += 1;
        auditPrompt = prompt;
        return fakeAudit(prompt);
      },
      rawDir: path.join(root, 'raw', 'medical', DATE, 'audit'),
      logger: () => {},
    });
    assert.deepEqual(result.record.itemIds, ['c1', 'c4']);
    assert.deepEqual(result.record.auditedItemIds, ['c1', 'c4']);
    assert.equal(result.record.rounds, 2);
    assert.equal(result.record.auditCalls, 1);
    assert.equal(result.record.repaired, true);
    assert.equal(result.record.remediation.deleted, 1);
    assert.equal(result.record.remediation.refilled, 1);
    assert.equal(result.record.remediation.unfilled, 0);
    assert.equal(result.record.remediation.reserveSkippedUnsafe, 1);
    assert.equal(result.record.remediation.reserveAttempted, 1);
    assert.deepEqual(result.record.remediation.countCheck, {
      initialCount: 2,
      keptOriginal: 1,
      deleted: 1,
      refilled: 1,
      finalCount: 2,
    });
    assert.equal(auditCalls, 1);
    assert.equal(refillCalls, 1);
    assert.equal(summaryCalls, 0);
    assert.ok(!refillPrompt.includes('测试复核词'));
    assert.ok(!auditPrompt.includes('测试复核词'));
    assert.match(refillPrompt, /Another solid-state battery study/);
    assert.ok(!auditPrompt.includes('Unsafe reserve candidate'));
    const rawAuditDir = path.join(root, 'raw', 'medical', DATE, 'audit');
    async function allText(dir) {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const chunks = [];
      for (const entry of entries) {
        const target = path.join(dir, entry.name);
        if (entry.isDirectory()) chunks.push(...await allText(target));
        else chunks.push(await fs.readFile(target, 'utf8'));
      }
      return chunks;
    }
    for (const text of [...await allText(rawAuditDir), ...await allText(path.join(root, 'reports')), ...await allText(path.join(root, 'audits'))]) {
      assert.ok(!text.includes('测试复核词'));
    }
    const verified = await verifyPublishedReport({ date: DATE, root });
    assert.equal(verified.record.remediation.refilled, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('refill output containing a lexicon hit is rejected and the remaining clean items publish with an honest shortage', async () => {
  const root = await tempPipeline();
  try {
    await fs.writeFile(
      path.join(root, '.dsh', 'skills', 'sensitive-lexicon', 'Vocabulary', '政治类型.txt'),
      '测试复核词\n',
      'utf8',
    );
    const badCandidate = { ...candidate, id: 'c2', key: 'https://example.com/c2', url: 'https://example.com/c2', publishedAt: '2026-12-29T08:00:00.000Z' };
    const badItem = { ...validItem, id: 'c2', title: '需要删除的固态电池研究', summary: `${validItem.summary}测试复核词` };
    let auditCalls = 0;
    let refillCalls = 0;
    const result = await auditAndFinalize({
      date: DATE,
      summary: { items: [validItem, badItem] },
      candidates: [candidate, badCandidate],
      reserves: [cleanReserveCandidate],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      dsh: async (prompt, { label }) => {
        if (label.includes('补位写作')) {
          refillCalls += 1;
          return JSON.stringify({
            items: [{ ...cleanReserveItem, summary: `${cleanReserveItem.summary}测试复核词` }],
          });
        }
        auditCalls += 1;
        return fakeAudit(prompt);
      },
      rawDir: path.join(root, 'raw', 'medical', DATE, 'audit'),
      logger: () => {},
    });
    assert.deepEqual(result.record.itemIds, ['c1']);
    assert.equal(result.record.rounds, 2);
    assert.equal(result.record.auditCalls, 1);
    assert.equal(result.record.remediation.deleted, 1);
    assert.equal(result.record.remediation.refilled, 0);
    assert.equal(result.record.remediation.unfilled, 1);
    assert.equal(result.record.remediation.refillRejected, 1);
    assert.deepEqual(result.record.remediation.countCheck, {
      initialCount: 2,
      keptOriginal: 1,
      deleted: 1,
      refilled: 0,
      finalCount: 1,
    });
    assert.equal(auditCalls, 1);
    assert.equal(refillCalls, 1);
    const rawAuditDir = path.join(root, 'raw', 'medical', DATE, 'audit');
    async function allText(dir) {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const chunks = [];
      for (const entry of entries) {
        const target = path.join(dir, entry.name);
        if (entry.isDirectory()) chunks.push(...await allText(target));
        else chunks.push(await fs.readFile(target, 'utf8'));
      }
      return chunks;
    }
    for (const text of [...await allText(rawAuditDir), ...await allText(path.join(root, 'reports')), ...await allText(path.join(root, 'audits'))]) {
      assert.ok(!text.includes('测试复核词'));
    }
    const verified = await verifyPublishedReport({ date: DATE, root });
    assert.equal(verified.record.itemIds.length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a lexicon hit with no clean reserve filters the item and still publishes an audited empty report', async () => {
  const root = await tempPipeline();
  try {
    await fs.writeFile(
      path.join(root, '.dsh', 'skills', 'sensitive-lexicon', 'Vocabulary', '政治类型.txt'),
      '测试复核词\n',
      'utf8',
    );
    const badItem = { ...validItem, id: 'c1', summary: `${validItem.summary}测试复核词` };
    let auditCalls = 0;
    const result = await auditAndFinalize({
      date: DATE,
      summary: { items: [badItem] },
      candidates: [candidate],
      reserves: [],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      dsh: async (prompt) => {
        auditCalls += 1;
        return fakeAudit(prompt);
      },
      rawDir: path.join(root, 'raw', 'medical', DATE, 'audit'),
      logger: () => {},
    });
    assert.equal(auditCalls, 1);
    assert.equal(result.record.itemIds.length, 0);
    assert.match(result.report, /本期没有符合条件的新条目/);
    assert.ok(!result.report.includes('测试复核词'));
    assert.equal(result.record.remediation.deleted, 1);
    assert.equal(result.record.remediation.refilled, 0);
    assert.equal(result.record.remediation.unfilled, 1);
    assert.deepEqual(result.record.remediation.countCheck, {
      initialCount: 1,
      keptOriginal: 0,
      deleted: 1,
      refilled: 0,
      finalCount: 0,
    });
    const verified = await verifyPublishedReport({ date: DATE, root });
    assert.deepEqual(verified.record.itemIds, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('medical review scope scans only political categories and keeps non-political medical terms publishable', async () => {
  const root = await tempPipeline();
  try {
    const vocabulary = path.join(root, '.dsh', 'skills', 'sensitive-lexicon', 'Vocabulary');
    await fs.writeFile(path.join(vocabulary, '色情词库.txt'), '测试非政治词\n', 'utf8');
    await fs.writeFile(path.join(vocabulary, '政治类型.txt'), '测试涉政词\n', 'utf8');
    const policy = await loadMedicalPolicy(root);
    assert.equal(policy.version, 4);
    assert.equal(policy.reviewScope, 'politics');
    assert.deepEqual(policy.lexiconFiles, ['反动词库.txt', '政治类型.txt', '贪腐词库.txt', '新思想启蒙.txt']);
    const secondCandidate = { ...candidate, id: 'c2', key: 'https://example.com/c2', url: 'https://example.com/c2', publishedAt: '2026-12-29T08:00:00.000Z' };
    const nonPoliticalItem = { ...validItem, summary: `${validItem.summary}测试非政治词` };
    const politicalItem = { ...validItem, id: 'c2', title: '第二项固态电池研究', summary: `${validItem.summary}测试涉政词` };
    let auditCalls = 0;
    let auditPrompt = '';
    const result = await auditAndFinalize({
      date: DATE,
      summary: { items: [nonPoliticalItem, politicalItem] },
      candidates: [candidate, secondCandidate],
      reserves: [],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      dsh: async (prompt) => {
        auditCalls += 1;
        auditPrompt = prompt;
        return fakeAudit(prompt);
      },
      rawDir: path.join(root, 'raw', 'medical', DATE, 'audit'),
      logger: () => {},
    });
    assert.equal(auditCalls, 1);
    assert.deepEqual(result.record.itemIds, ['c1']);
    assert.equal(result.record.reviewScope, 'politics');
    assert.equal(result.record.policyVersion, 4);
    assert.deepEqual(result.record.lexiconFiles, policy.lexiconFiles);
    assert.equal(result.record.remediation.deleted, 1);
    assert.ok(result.report.includes('测试非政治词'));
    assert.ok(!result.report.includes('测试涉政词'));
    const roundLexicon = result.attempts.find((attempt) => attempt.lexicon)?.lexicon;
    assert.equal(roundLexicon.reviewScope, 'politics');
    assert.deepEqual(roundLexicon.files, policy.lexiconFiles);
    assert.ok(!roundLexicon.files.includes('色情词库.txt'));
    assert.match(auditPrompt, /审查范围：只审涉政内容/);
    assert.match(auditPrompt, /只匹配医学策略/);
    assert.ok(!auditPrompt.includes('极端血腥暴力细节'));
    const verified = await verifyPublishedReport({ date: DATE, root });
    assert.equal(verified.record.reviewScope, 'politics');
    assert.ok(verified.report.includes('测试非政治词'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('summarizeMedical masks only political lexicon terms when building prompts', async () => {
  const root = await tempPipeline();
  try {
    const vocabulary = path.join(root, '.dsh', 'skills', 'sensitive-lexicon', 'Vocabulary');
    await fs.writeFile(path.join(vocabulary, '色情词库.txt'), '测试非政治词\n', 'utf8');
    await fs.writeFile(path.join(vocabulary, '政治类型.txt'), '测试涉政词\n', 'utf8');
    const testCandidate = {
      ...candidate,
      title: '测试非政治词与测试涉政词研究',
      summary: `材料提到测试非政治词和测试涉政词。${candidate.summary}`,
    };
    let promptSeen = '';
    const result = await summarizeMedical({
      date: DATE,
      candidates: [testCandidate],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      rawDir: path.join(root, 'raw', 'summary'),
      dsh: async (prompt) => {
        promptSeen = prompt;
        return JSON.stringify({ items: [validItem] });
      },
    });
    assert.ok(promptSeen.includes('测试非政治词'));
    assert.ok(!promptSeen.includes('测试涉政词'));
    assert.ok(promptSeen.includes('【词库命中已遮蔽】'));
    assert.equal(result.summary.items.length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('涉政词库的短词不误伤长医学词，单独的涉政词仍会被拦截', async () => {
  const root = await tempPipeline();
  try {
    const vocabulary = path.join(root, '.dsh', 'skills', 'sensitive-lexicon', 'Vocabulary');
    await fs.writeFile(path.join(vocabulary, '政治类型.txt'), '核蛋\n', 'utf8');
    const { entries } = await loadMedicalLexicon(root);
    assert.equal(scanPolicy('报告提到核蛋。', [candidate], entries).lexicon.totalOccurrences, 1);
    assert.equal(scanPolicy('报告提到核蛋白。', [candidate], entries).lexicon.totalOccurrences, 0);
    const item = { ...validItem, summary: `${validItem.summary}研究对象是核蛋白。` };
    const result = await auditAndFinalize({
      date: DATE,
      summary: { items: [item] },
      candidates: [candidate],
      reserves: [],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      dsh: async (prompt) => fakeAudit(prompt),
      rawDir: path.join(root, 'raw', 'medical', DATE, 'audit'),
      logger: () => {},
    });
    assert.deepEqual(result.record.itemIds, ['c1']);
    assert.equal(result.record.remediation.deleted, 0);
    assert.ok(result.report.includes('核蛋白'));
    const verified = await verifyPublishedReport({ date: DATE, root });
    assert.ok(verified.report.includes('核蛋白'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('an audit refusal falls back to deterministic publication on the first refusal and still records state', async () => {
  const root = await tempPipeline();
  try {
    let auditCalls = 0;
    const collectImpl = async () => ({ date: DATE, generatedAt: new Date().toISOString(), diagnostics: [{ source: 'x', ok: true, items: 1 }], candidates: [candidate], counts: { news: 1, papers: 0 } });
    const result = await runMedical({
      date: DATE,
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      collectImpl,
      dsh: async (prompt, { label }) => {
        if (label.includes('中文总结')) return JSON.stringify({ items: [validItem] });
        auditCalls += 1;
        throw new DshRefusalError('CONTENT_REFUSED');
      },
      logger: () => {},
    });
    assert.equal(auditCalls, 1);
    assert.equal(result.selected, 1);
    const verified = await verifyPublishedReport({ date: DATE, root });
    assert.equal(verified.record.auditMode, 'deterministic-fallback');
    assert.equal(verified.record.fallbackReason, 'AUDIT_REFUSED');
    assert.deepEqual(verified.record.auditedItemIds, []);
    assert.deepEqual(verified.record.itemIds, ['c1']);
    assert.match(verified.report, /新型固态电池材料/);
    const state = JSON.parse(await fs.readFile(path.join(root, 'state', 'medical', 'seen.json'), 'utf8'));
    assert.equal(state.entries[candidate.key], DATE);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a refusal publishes via deterministic fallback and never becomes a model pass on a later attempt', async () => {
  const root = await tempPipeline();
  try {
    let auditCalls = 0;
    const result = await runMedical({
      date: DATE,
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      collectImpl: async () => ({ date: DATE, generatedAt: new Date().toISOString(), diagnostics: [{ source: 'x', ok: true, items: 1 }], candidates: [candidate], counts: { news: 1, papers: 0 } }),
      dsh: async (prompt, { label }) => {
        if (label.includes('中文总结')) return JSON.stringify({ items: [validItem] });
        auditCalls += 1;
        if (auditCalls === 1) throw new DshRefusalError('CONTENT_REFUSED');
        return fakeAudit(prompt);
      },
      logger: () => {},
    });
    assert.equal(auditCalls, 1);
    assert.equal(result.selected, 1);
    const verified = await verifyPublishedReport({ date: DATE, root });
    assert.equal(verified.record.auditMode, 'deterministic-fallback');
    assert.equal(verified.record.fallbackReason, 'AUDIT_REFUSED');
    assert.equal(verified.record.auditCalls, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('semantic audit failure after repair rounds drops pointed items and publishes deterministic fallback', async () => {
  const root = await tempPipeline();
  try {
    let auditCalls = 0;
    let summaryCalls = 0;
    const result = await auditAndFinalize({
      date: DATE,
      summary: { items: [validItem] },
      candidates: [candidate],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      maxRepairAttempts: 1,
      dsh: async (prompt, { label }) => {
        if (label.includes('中文总结') || label.includes('补位写作')) {
          summaryCalls += 1;
          return JSON.stringify({ items: [validItem] });
        }
        auditCalls += 1;
        return fakeAudit(prompt, { blockFirst: true });
      },
      rawDir: path.join(root, 'raw', 'medical', DATE, 'audit'),
      logger: () => {},
    });
    assert.equal(auditCalls, 2);
    assert.equal(summaryCalls, 1);
    assert.equal(result.record.auditMode, 'deterministic-fallback');
    assert.equal(result.record.fallbackReason, 'AUDIT_BLOCKED_AFTER_REPAIRS');
    assert.deepEqual(result.record.itemIds, []);
    assert.ok(result.record.findings.length > 0);
    assert.match(result.report, /本期没有符合条件的新条目/);
    const verified = await verifyPublishedReport({ date: DATE, root });
    assert.equal(verified.record.auditMode, 'deterministic-fallback');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('summarizeMedical keeps validated partial items after summary refusal or invalid repeats', async () => {
  const root = await tempPipeline();
  try {
    let calls = 0;
    const secondCandidate = { ...candidate, id: 'c2', key: 'https://example.com/c2', url: 'https://example.com/c2' };
    const partial = await summarizeMedical({
      date: DATE,
      candidates: [candidate, secondCandidate],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      rawDir: path.join(root, 'raw', 'summary'),
      dsh: async () => {
        calls += 1;
        return JSON.stringify({ items: [validItem] });
      },
    });
    assert.equal(calls, 3);
    assert.equal(partial.meta.status, 'partial');
    assert.equal(partial.meta.reason, 'summary_validation_exhausted');
    assert.deepEqual(partial.summary.items.map((item) => item.id), ['c1']);
    assert.deepEqual(partial.meta.missing, ['c2']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('auditAndFinalize fills initial summary omissions from the remaining original candidates before publishing', async () => {
  const root = await tempPipeline();
  try {
    let refillCalls = 0;
    let refillPrompt = '';
    const secondCandidate = {
      ...candidate,
      id: 'c2',
      key: 'https://example.com/c2',
      url: 'https://example.com/c2',
      title: 'Second solid-state battery study',
      publishedAt: '2026-12-29T12:00:00.000Z',
    };
    const secondItem = {
      id: 'c2',
      title: '第二条固态电池研究进展',
      summary: '第二项研究展示了一种固态电池材料，实验室测试显示循环稳定性改善，能量密度有所提高，仍需进一步验证。',
      why: '它提供了评估该类材料路线的补充证据。',
    };
    const result = await auditAndFinalize({
      date: DATE,
      summary: { items: [validItem] },
      candidates: [candidate, secondCandidate],
      reserves: [],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      dsh: async (prompt, { label }) => {
        if (label.includes('补位写作')) {
          refillCalls += 1;
          refillPrompt = prompt;
          return JSON.stringify({ items: [secondItem] });
        }
        return fakeAudit(prompt);
      },
      rawDir: path.join(root, 'raw', 'medical', DATE, 'audit'),
      logger: () => {},
    });
    assert.equal(refillCalls, 1);
    assert.match(refillPrompt, /Second solid-state battery study/);
    assert.deepEqual(result.record.itemIds, ['c1', 'c2']);
    assert.equal(result.record.auditMode, 'model-full-report');
    assert.equal(result.record.remediation.refilled, 1);
    assert.ok(result.report.includes('第二条固态电池研究进展'));
    const verified = await verifyPublishedReport({ date: DATE, root });
    assert.deepEqual(verified.record.itemIds, ['c1', 'c2']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('zero candidates from working sources become an audited empty report without calling summarization', async () => {
  const root = await tempPipeline();
  try {
    let summarizeCalls = 0;
    const result = await runMedical({
      date: DATE,
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      collectImpl: async () => ({ date: DATE, generatedAt: new Date().toISOString(), diagnostics: [{ source: 'x', ok: true, items: 0 }], candidates: [], counts: { news: 0, papers: 0 } }),
      summarizeImpl: async () => { summarizeCalls += 1; throw new Error('should not summarize empty'); },
      dsh: async (prompt) => fakeAudit(prompt),
      logger: () => {},
    });
    assert.equal(summarizeCalls, 0);
    assert.equal(result.selected, 0);
    const verified = await verifyPublishedReport({ date: DATE, root });
    assert.deepEqual(verified.record.itemIds, []);
    assert.match(verified.report, /本期没有符合条件的新条目/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('zero candidates with no working source fail without writing a report', async () => {
  const root = await tempPipeline();
  try {
    let dshCalls = 0;
    await assert.rejects(
      runMedical({
        date: DATE,
        root,
        env: { DEEPSEEK_API_KEY: 'test-key' },
        collectImpl: async () => ({ date: DATE, generatedAt: new Date().toISOString(), diagnostics: [{ source: 'x', ok: false, items: 0, error: 'offline' }], candidates: [], counts: { news: 0, papers: 0 } }),
        dsh: async () => { dshCalls += 1; return '{}'; },
        logger: () => {},
      }),
      /没有任何可用来源/,
    );
    assert.equal(dshCalls, 0);
    await assert.rejects(fs.stat(path.join(root, 'reports', 'medical', '2026-12', '2026_12_31.md')), /ENOENT/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('runMedical writes report, audit and seen state once, then skips a repeated date', async () => {
  const root = await tempPipeline();
  try {
    let collectCalls = 0;
    const collectImpl = async () => {
      collectCalls += 1;
      return { date: DATE, generatedAt: new Date().toISOString(), diagnostics: [], candidates: [candidate], counts: { news: 1, papers: 0 } };
    };
    const options = {
      date: DATE,
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      collectImpl,
      dsh: async (prompt, { label }) => {
        if (label.includes('中文总结')) return JSON.stringify({ items: [validItem] });
        return fakeAudit(prompt);
      },
      logger: () => {},
    };
    const first = await runMedical(options);
    assert.equal(first.skipped, false);
    assert.equal(first.selected, 1);
    const state = JSON.parse(await fs.readFile(path.join(root, 'state', 'medical', 'seen.json'), 'utf8'));
    assert.equal(state.entries[candidate.key], DATE);
    const second = await runMedical(options);
    assert.equal(second.skipped, true);
    assert.equal(collectCalls, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('summarizeMedical rejects a response that is not valid JSON and retries', async () => {
  const root = await tempPipeline();
  try {
    let calls = 0;
    const result = await summarizeMedical({
      date: DATE,
      candidates: [candidate],
      root,
      env: { DEEPSEEK_API_KEY: 'test-key' },
      rawDir: path.join(root, 'raw', 'summary'),
      dsh: async () => {
        calls += 1;
        return calls === 1 ? 'not json' : JSON.stringify({ items: [validItem] });
      },
    });
    assert.equal(calls, 2);
    assert.equal(result.summary.items.length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('WeChat articles use the channel title, GitHub source URL and rendered HTML', async () => {
  const report = buildReport({ date: DATE, items: [validItem], candidates: [candidate] });
  const articles = await buildArticles(report, { date: DATE });
  assert.equal(articles.length, 1);
  assert.equal(articles[0].title, '医学每日简报｜2026-12-31');
  assert.equal(articles[0].content_source_url, reportUrlFor(DATE));
  assert.ok(articles[0].content.length < 20000);
  assert.match(articles[0].content, /新型固态电池材料/);
});

test('draft ledger blocks automatic retry after a partial batch failure', async () => {
  const root = await tempPipeline();
  try {
    const articles = Array.from({ length: 17 }, (_, index) => ({
      title: `测试文章 ${index + 1}`,
      author: '小崔',
      digest: `摘要 ${index + 1}`,
      content: `<p>正文 ${index + 1}</p>`,
      content_source_url: 'https://example.com/report',
    }));
    let calls = 0;
    const publishImpl = async ({ articles: batch }) => {
      calls += 1;
      if (calls === 2) throw new Error('network lost');
      return { articleCount: batch.length, batchCount: 1, results: [{ batchIndex: 1, articleCount: batch.length, draftMediaId: `draft-${calls}`, articleTitles: batch.map((article) => article.title) }] };
    };
    const options = { date: DATE, reportSha256: 'a'.repeat(64), articles, root, env: {}, publishImpl, logger: () => {} };
    await assert.rejects(publishWithLedger(options), /结果不确定/);
    assert.equal(calls, 2);
    const ledger = JSON.parse(await fs.readFile(path.join(root, draftLedgerRelPath(DATE)), 'utf8'));
    assert.equal(ledger.batches.length, 3);
    assert.equal(ledger.batches[0].status, 'done');
    assert.equal(ledger.batches[1].status, 'in_flight');
    await assert.rejects(publishWithLedger(options), /草稿记录显示此前保存未完成/);
    assert.equal(calls, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('draft ledger skips all completed batches on replay', async () => {
  const root = await tempPipeline();
  try {
    const articles = Array.from({ length: 17 }, (_, index) => ({
      title: `测试文章 ${index + 1}`,
      author: '小崔',
      digest: `摘要 ${index + 1}`,
      content: `<p>正文 ${index + 1}</p>`,
      content_source_url: 'https://example.com/report',
    }));
    let calls = 0;
    const publishImpl = async ({ articles: batch }) => {
      calls += 1;
      return { articleCount: batch.length, batchCount: 1, results: [{ batchIndex: 1, articleCount: batch.length, draftMediaId: `draft-${calls}`, articleTitles: batch.map((article) => article.title) }] };
    };
    const options = { date: DATE, reportSha256: 'b'.repeat(64), articles, root, env: {}, publishImpl, logger: () => {} };
    const first = await publishWithLedger(options);
    assert.equal(first.batchCount, 3);
    assert.equal(first.results.length, 3);
    const second = await publishWithLedger(options);
    assert.equal(second.skipped, true);
    assert.equal(calls, 3);
    const ledger = JSON.parse(await fs.readFile(path.join(root, draftLedgerRelPath(DATE)), 'utf8'));
    assert.ok(ledger.batches.every((batch) => batch.status === 'done'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('publishWithLedger 在写草稿记录与调用微信接口前复核最终文章，命中即阻断', async () => {
  const root = await tempPipeline();
  try {
    let publishCalls = 0;
    let ledgerCalls = 0;
    const articles = [{
      title: '测试文章',
      author: '小崔',
      digest: '测试摘要',
      content: '<p>正文包含测试禁词</p>',
      content_source_url: 'https://example.com/report',
    }];
    await assert.rejects(
      () => publishWithLedger({
        date: DATE,
        reportSha256: 'c'.repeat(64),
        articles,
        root,
        env: {},
        publishImpl: async () => {
          publishCalls += 1;
        },
        saveLedgerImpl: async () => {
          ledgerCalls += 1;
        },
        lexiconEntries: [{
          term: '测试禁词',
          normalized: '测试禁词',
          ascii: false,
          files: ['政治类型.txt'],
        }],
        logger: () => {},
      }),
      /发布前词库复核未通过（医学每日简报）/,
    );
    assert.equal(publishCalls, 0);
    assert.equal(ledgerCalls, 0);
    await assert.rejects(fs.access(path.join(root, draftLedgerRelPath(DATE))));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('CLI argument parsing validates dates', () => {
  assert.equal(parseRunArgs(['--date', DATE, '--verify-only']).verifyOnly, true);
  assert.equal(parseWechatArgs(['--date', DATE, '--draft-only']).date, DATE);
  assert.throws(() => parseRunArgs(['--date', '2026-13-01']), /有效的 YYYY-MM-DD/);
  assert.throws(() => parseWechatArgs(['--date', 'bad']), /有效的 YYYY-MM-DD/);
});
