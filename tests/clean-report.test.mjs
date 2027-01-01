import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cleanReportFile, runCli, validateCleanedReportStructure } from '../scripts/clean-report.mjs';

const ENTRY = {
  term: 'BANNEDTOKEN',
  normalized: 'bannedtoken',
  ascii: true,
  files: ['测试词库.txt'],
};

function makeReport() {
  return [
    '# AI 每日简报｜2026-12-31',
    '',
    '1. [正常条目一](https://example.com/1)',
    '   正常正文。',
    '',
    '2. [命中条目 BANNEDTOKEN](https://example.com/2)',
    '   正文包含 BANNEDTOKEN 一词。',
    '',
    '3. [正常条目三](https://example.com/3)',
    '   正常正文。',
    '',
    '> 数据说明：2026-12-31；主清单共 3 条。',
    '',
    '## 漏洞情报',
    '',
    'V1. [正常漏洞](https://nvd.nist.gov/vuln/detail/CVE-2026-0001)',
    '- 是什么：漏洞描述包含 BANNEDTOKEN。',
    '',
    'V2. [正常漏洞二](https://nvd.nist.gov/vuln/detail/CVE-2026-0002)',
    '- 是什么：正常描述。',
    '',
    '> 数据说明：2026-12-31；本日漏洞情报 2 条。',
    '',
  ].join('\n');
}

async function withTempReport(content, callback) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clean-report-test-'));
  const reportPath = path.join(dir, 'reports', '2026-12', '2026_12_31.md');
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(reportPath, content, 'utf8');
  try {
    await callback({ dir, reportPath });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('cleanReportFile 检查模式遇到命中不写文件，清理模式删除命中条目并复扫为零', async () => {
  await withTempReport(makeReport(), async ({ reportPath }) => {
    const checkLogs = [];
    const check = await cleanReportFile({
      reportPath,
      date: '2026-12-31',
      check: true,
      lexiconEntries: [ENTRY],
      logger: (line) => checkLogs.push(String(line)),
    });
    assert.equal(check.checkFailed, true);
    assert.equal(check.changed, false);
    assert.equal(check.before.uniqueTerms, 1);
    assert.equal(check.before.totalOccurrences, 3);
    assert.deepEqual(check.before.files, ['测试词库.txt']);
    assert.equal(await fs.readFile(reportPath, 'utf8'), makeReport());
    assert.ok(!checkLogs.join('\n').includes('BANNEDTOKEN'));

    const cleanLogs = [];
    const cleaned = await cleanReportFile({
      reportPath,
      date: '2026-12-31',
      lexiconEntries: [ENTRY],
      logger: (line) => cleanLogs.push(String(line)),
    });
    assert.equal(cleaned.changed, true);
    assert.equal(cleaned.checkFailed, false);
    assert.equal(cleaned.before.uniqueTerms, 1);
    assert.equal(cleaned.filtered.mainDropped, 1);
    assert.equal(cleaned.filtered.vulnDropped, 1);
    assert.equal(cleaned.filtered.mainAfter, 2);
    assert.equal(cleaned.filtered.vulnAfter, 1);
    const written = await fs.readFile(reportPath, 'utf8');
    assert.ok(!written.includes('BANNEDTOKEN'));
    assert.match(written, /1\. \[正常条目一\]/);
    assert.match(written, /2\. \[正常条目三\]/);
    assert.doesNotMatch(written, /^3\. /m);
    assert.match(written, /^V1\. \[正常漏洞二\]/m);
    assert.doesNotMatch(written, /^V2\. /m);
    assert.match(written, /主清单按实际收录 2 条；词库复核后过滤 1 条/);
    assert.match(written, /本日漏洞情报按实际发布 1 条；词库复核后过滤 1 条/);
    assert.ok(!cleanLogs.join('\n').includes('BANNEDTOKEN'));
  });
});

test('cleanReportFile 对已干净报告只做复核并返回零命中', async () => {
  const cleanReport = '# AI 每日简报｜2026-12-31\n\n1. [正常条目](https://example.com/1)\n   正常正文。\n\n> 数据说明：2026-12-31；主清单共 1 条。\n\n## 漏洞情报\n\n没有合格且未读的漏洞候选。\n\n> 数据说明：2026-12-31；本日漏洞情报 0 条。\n';
  await withTempReport(cleanReport, async ({ reportPath }) => {
    const logs = [];
    const result = await cleanReportFile({
      reportPath,
      date: '2026-12-31',
      lexiconEntries: [ENTRY],
      logger: (line) => logs.push(String(line)),
    });
    assert.equal(result.changed, false);
    assert.equal(result.before.uniqueTerms, 0);
    assert.match(logs.join('\n'), /已通过词库复核：0 个命中词、0 次命中/);
    assert.equal(await fs.readFile(reportPath, 'utf8'), cleanReport);
  });
});

test('clean-report CLI 支持 --check 返回 1、--report 清理返回 0，且不打印命中词', async () => {
  await withTempReport(makeReport(), async ({ dir, reportPath }) => {
    const reportArg = path.join('reports', '2026-12', '2026_12_31.md');
    const checkOut = [];
    const checkErr = [];
    const checkCode = await runCli(['--report', reportArg, '--check'], {
      cwd: dir,
      lexiconEntries: [ENTRY],
      logger: (line) => checkOut.push(String(line)),
      errorLogger: (line) => checkErr.push(String(line)),
    });
    assert.equal(checkCode, 1);
    assert.equal(checkErr.join(''), '');
    assert.match(checkOut.join('\n'), /未通过词库复核：1 个词、3 次命中/);
    assert.ok(!checkOut.join('\n').includes('BANNEDTOKEN'));

    const cleanOut = [];
    const cleanCode = await runCli(['--report', reportArg], {
      cwd: dir,
      lexiconEntries: [ENTRY],
      logger: (line) => cleanOut.push(String(line)),
    });
    assert.equal(cleanCode, 0);
    assert.match(cleanOut.join('\n'), /已清理 reports/);
    assert.ok(!cleanOut.join('\n').includes('BANNEDTOKEN'));
    assert.ok(!(await fs.readFile(reportPath, 'utf8')).includes('BANNEDTOKEN'));

    const repeatCode = await runCli(['--date', '2026-12-31', '--check'], {
      cwd: dir,
      lexiconEntries: [ENTRY],
      logger: () => {},
    });
    assert.equal(repeatCode, 0);
  });
});

test('clean-report CLI 对缺参数或非法日期返回 1', async () => {
  const errors = [];
  const code1 = await runCli([], { logger: () => {}, errorLogger: (line) => errors.push(String(line)) });
  assert.equal(code1, 1);
  assert.match(errors.join('\n'), /必须提供 --report 或 --date/);
  const code2 = await runCli(['--date', '2026-02-30'], { logger: () => {}, errorLogger: (line) => errors.push(String(line)) });
  assert.equal(code2, 1);
  assert.match(errors.join('\n'), /有效的 YYYY-MM-DD/);
});

test('清理后结构校验：标题、漏洞标题、连续编号和数据说明缺一不可', () => {
  const report = [
    '# AI 每日简报｜2026-12-31',
    '',
    '1. [正常条目一](https://example.com/1)',
    '   正常正文。',
    '',
    '2. [正常条目三](https://example.com/3)',
    '   正常正文。',
    '',
    '> 数据说明：2026-12-31；主清单按实际收录 2 条；词库复核后过滤 1 条，未凑数。',
    '',
    '## 漏洞情报',
    '',
    'V1. [正常漏洞二](https://nvd.nist.gov/vuln/detail/CVE-2026-0002)',
    '- 是什么：正常描述。',
    '',
    '> 数据说明：2026-12-31；本日漏洞情报按实际发布 1 条；词库复核后过滤 1 条。',
    '',
  ].join('\n');
  const filtered = { mainAfter: 2, vulnAfter: 1 };
  assert.deepEqual(validateCleanedReportStructure(report, { date: '2026-12-31', filtered }).errors, []);
  assert.match(
    validateCleanedReportStructure(report.replace('2. [正常条目三]', '3. [正常条目三]'), { date: '2026-12-31', filtered }).errors.join('\n'),
    /主清单编号必须从 1 开始连续递增/,
  );
  assert.match(
    validateCleanedReportStructure(report.replace('## 漏洞情报', '## 其他'), { date: '2026-12-31', filtered }).errors.join('\n'),
    /必须恰好有一个“## 漏洞情报”/,
  );
  assert.match(
    validateCleanedReportStructure(report.replace('按实际收录 2 条', '按实际收录 9 条'), { date: '2026-12-31', filtered }).errors.join('\n'),
    /主清单数据说明缺失或条数不一致/,
  );
});
