import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EMPTY_INDEX_TEXT,
  INDEX_HEADING,
  REPORTS_INDEX_END,
  REPORTS_INDEX_START,
  collectReportEntries,
  renderReportsIndex,
  updateReadmeIndex,
} from '../scripts/update-readme-index.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = path.join(PROJECT_ROOT, 'scripts', 'update-readme-index.mjs');

async function makeWorkspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'news-readme-index-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

async function writeFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = path.join(root, relativePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, 'utf8');
  }
}

function reportEntry(date) {
  const [year, month, day] = date.split('-');
  const fileName = `${year}_${month}_${day}.md`;
  return {
    date,
    yearMonth: `${year}-${month}`,
    fileName,
    relativePath: `reports/${year}-${month}/${fileName}`,
  };
}

test('collectReportEntries 按日期倒序收集多月日报，并忽略无效文件名和目录', async (t) => {
  const root = await makeWorkspace(t);
  await writeFiles(root, {
    'reports/2026-12/2026_12_31.md': '# 日报\n',
    'reports/2026-12/2026_12_30.md': '# 日报\n',
    'reports/2026-12/notes.md': '# 不是日报\n',
    'reports/2026-12/2026_12_32.md': '# 不存在的日期\n',
    'reports/2026-12/2026_11_30.md': '# 文件名月份与目录不一致\n',
    'reports/2026-12/2026_12_1.md': '# 日期没有补零\n',
    'reports/2026-12/2026_12_30.md.bak': '# 备份文件\n',
    'reports/2026-12/2026_12_29.md/ignored.txt': '# 同名目录不是报告\n',
    'reports/2026-12/nested/2026_12_28.md': '# 嵌套目录不在扫描范围内\n',
    'reports/2026-13/2026_13_01.md': '# 非法月份目录\n',
    'reports/2026-02/2026_02_29.md': '# 非闰年没有 2 月 29 日\n',
    'reports/2024-02/2024_02_29.md': '# 闰年 2 月 29 日\n',
    'reports/2026-11/2026_11_30.md': '# 日报\n',
    'reports/2026-10/2026_10_01.md': '# 日报\n',
    'reports/other/2026_12_01.md': '# 目录名不是 YYYY-MM\n',
  });

  const entries = await collectReportEntries({ reportsRoot: path.join(root, 'reports') });

  assert.deepEqual(entries, [
    reportEntry('2026-12-31'),
    reportEntry('2026-12-30'),
    reportEntry('2026-11-30'),
    reportEntry('2026-10-01'),
    reportEntry('2024-02-29'),
  ]);
});

test('renderReportsIndex 空列表显示暂无日报，多月按最新在前分组', () => {
  const empty = renderReportsIndex([]);
  assert.equal(empty, `${REPORTS_INDEX_START}\n${INDEX_HEADING}\n\n${EMPTY_INDEX_TEXT}\n${REPORTS_INDEX_END}`);

  const block = renderReportsIndex([
    reportEntry('2026-11-30'),
    reportEntry('2026-12-31'),
    reportEntry('2026-12-30'),
    reportEntry('2026-12-31'),
    { date: '无效日期', yearMonth: '2026-12', fileName: '坏.md', relativePath: 'reports/坏.md' },
  ]);
  const expected = [
    REPORTS_INDEX_START,
    INDEX_HEADING,
    '',
    '- **2026-12**',
    '  - [2026_12_31](reports/2026-12/2026_12_31.md)',
    '  - [2026_12_30](reports/2026-12/2026_12_30.md)',
    '- **2026-11**',
    '  - [2026_11_30](reports/2026-11/2026_11_30.md)',
    REPORTS_INDEX_END,
  ].join('\n');
  assert.equal(block, expected);
});

test('updateReadmeIndex 在没有标记时把索引插入到 H1 之后，并保留正文', async (t) => {
  const root = await makeWorkspace(t);
  const readmePath = path.join(root, 'README.md');
  const reportsRoot = path.join(root, 'reports');
  await writeFiles(root, {
    'reports/2026-12/2026_12_31.md': '# 日报\n',
    'reports/2026-12/2026_12_30.md': '# 日报\n',
    'reports/2026-11/2026_11_30.md': '# 日报\n',
    'README.md': '# 测试日报\n\n这是索引之后的项目说明，要保持原样。\n\n## 工作方式\n\n- 第一行\n- 第二行\n',
  });

  const first = await updateReadmeIndex({ readmePath, reportsRoot });
  assert.equal(first.changed, true);
  assert.equal(first.count, 3);
  const updated = await fs.readFile(readmePath, 'utf8');

  assert.ok(updated.startsWith(`# 测试日报\n\n${REPORTS_INDEX_START}\n${INDEX_HEADING}\n\n- **2026-12**\n`));
  assert.ok(updated.indexOf('2026_12_31') < updated.indexOf('2026_12_30'));
  assert.ok(updated.indexOf('2026_12_30') < updated.indexOf('2026_11_30'));
  assert.ok(updated.indexOf(REPORTS_INDEX_END) < updated.indexOf('这是索引之后的项目说明'));

  const prefix = updated.slice(0, updated.indexOf(REPORTS_INDEX_START));
  const suffix = updated.slice(updated.indexOf(REPORTS_INDEX_END) + REPORTS_INDEX_END.length);
  assert.equal(prefix, '# 测试日报\n\n');
  assert.equal(
    suffix,
    '\n\n这是索引之后的项目说明，要保持原样。\n\n## 工作方式\n\n- 第一行\n- 第二行\n',
  );

  const second = await updateReadmeIndex({ readmePath, reportsRoot });
  assert.equal(second.changed, false);
  assert.equal(await fs.readFile(readmePath, 'utf8'), updated);
  const filesInRoot = await fs.readdir(root);
  assert.equal(filesInRoot.some((name) => name.includes('.tmp-')), false);
});

test('有标记时只替换标记之间的内容，保留标记外内容，并能随后续日报更新', async (t) => {
  const root = await makeWorkspace(t);
  const readmePath = path.join(root, 'README.md');
  const reportsRoot = path.join(root, 'reports');
  const original = [
    '# 测试日报',
    '',
    '前言保留。',
    '',
    REPORTS_INDEX_START,
    '## 日报索引',
    '',
    '- [旧内容](reports/2020-01/2020_01_01.md)',
    REPORTS_INDEX_END,
    '',
    '结尾保留：一行。',
    '',
    '<!-- OTHER_MARKER -->',
    '',
  ].join('\n');
  await writeFiles(root, {
    'reports/2026-12/2026_12_31.md': '# 日报\n',
    'reports/2026-11/2026_11_30.md': '# 日报\n',
    'README.md': original,
  });
  const prefix = original.slice(0, original.indexOf(REPORTS_INDEX_START));
  const suffix = original.slice(original.indexOf(REPORTS_INDEX_END));

  const first = await updateReadmeIndex({ readmePath, reportsRoot });
  assert.equal(first.changed, true);
  const updated = await fs.readFile(readmePath, 'utf8');
  assert.equal(updated.slice(0, updated.indexOf(REPORTS_INDEX_START)), prefix);
  assert.equal(updated.slice(updated.indexOf(REPORTS_INDEX_END)), suffix);
  assert.equal(updated.includes('旧内容'), false);
  assert.ok(updated.includes('[2026_12_31](reports/2026-12/2026_12_31.md)'));
  assert.ok(updated.indexOf('**2026-12**') < updated.indexOf('**2026-11**'));

  const repeated = await updateReadmeIndex({ readmePath, reportsRoot });
  assert.equal(repeated.changed, false);
  assert.equal(await fs.readFile(readmePath, 'utf8'), updated);

  await writeFiles(root, { 'reports/2027-01/2027_01_01.md': '# 日报\n' });
  const third = await updateReadmeIndex({ readmePath, reportsRoot });
  assert.equal(third.changed, true);
  assert.equal(third.count, 3);
  const afterNewReport = await fs.readFile(readmePath, 'utf8');
  assert.equal(afterNewReport.slice(0, afterNewReport.indexOf(REPORTS_INDEX_START)), prefix);
  assert.equal(afterNewReport.slice(afterNewReport.indexOf(REPORTS_INDEX_END)), suffix);
  assert.ok(afterNewReport.indexOf('**2027-01**') < afterNewReport.indexOf('**2026-12**'));
  assert.ok(afterNewReport.indexOf('**2026-12**') < afterNewReport.indexOf('**2026-11**'));
  assert.equal(afterNewReport.split(REPORTS_INDEX_START).length - 1, 1);
  assert.equal(afterNewReport.split(REPORTS_INDEX_END).length - 1, 1);
});

test('reports 目录为空或不存在时显示暂无日报', async (t) => {
  const root = await makeWorkspace(t);
  const readmePath = path.join(root, 'README.md');
  await writeFiles(root, {
    'README.md': '# 空日报测试\n\n项目说明保留。\n',
    'reports/.keep': '',
  });
  const emptyEntries = await collectReportEntries({ reportsRoot: path.join(root, 'reports') });
  assert.deepEqual(emptyEntries, []);

  const emptyResult = await updateReadmeIndex({ readmePath, reportsRoot: path.join(root, 'reports') });
  assert.equal(emptyResult.changed, true);
  assert.equal(emptyResult.count, 0);
  const emptyReadme = await fs.readFile(readmePath, 'utf8');
  assert.ok(emptyReadme.includes(EMPTY_INDEX_TEXT));
  assert.ok(emptyReadme.indexOf(REPORTS_INDEX_START) < emptyReadme.indexOf(EMPTY_INDEX_TEXT));
  assert.ok(emptyReadme.indexOf(EMPTY_INDEX_TEXT) < emptyReadme.indexOf('项目说明保留'));

  await fs.rm(path.join(root, 'reports'), { recursive: true, force: true });
  const missingReadmePath = path.join(root, 'README_MISSING_REPORTS.md');
  await fs.writeFile(missingReadmePath, '# 无 reports 目录\n\n项目说明保留。\n', 'utf8');
  const missingEntries = await collectReportEntries({ reportsRoot: path.join(root, 'reports') });
  assert.deepEqual(missingEntries, []);
  const missingResult = await updateReadmeIndex({
    readmePath: missingReadmePath,
    reportsRoot: path.join(root, 'reports'),
  });
  assert.equal(missingResult.changed, true);
  const missingReadme = await fs.readFile(missingReadmePath, 'utf8');
  assert.ok(missingReadme.includes(EMPTY_INDEX_TEXT));
  assert.ok(missingReadme.includes('项目说明保留。'));
});

test('README 缺失或没有 H1 时给出中文错误，不改动其他文件', async (t) => {
  const root = await makeWorkspace(t);
  const reportsRoot = path.join(root, 'reports');
  await writeFiles(root, { 'reports/2026-12/2026_12_31.md': '# 日报\n' });

  const missingReadme = path.join(root, 'README.md');
  await assert.rejects(
    updateReadmeIndex({ readmePath: missingReadme, reportsRoot }),
    (error) => error instanceof Error && error.message.includes('README 文件不存在'),
  );
  await assert.rejects(fs.access(missingReadme));

  const noH1 = path.join(root, 'NO_HEADING.md');
  const noH1Content = '这里只有普通段落，没有一级标题。\n';
  await fs.writeFile(noH1, noH1Content, 'utf8');
  await assert.rejects(
    updateReadmeIndex({ readmePath: noH1, reportsRoot }),
    (error) => error instanceof Error && error.message.includes('没有一级标题'),
  );
  assert.equal(await fs.readFile(noH1, 'utf8'), noH1Content);
});

test('索引标记不完整、顺序错误或重复时给出中文错误，README 保持原样', async (t) => {
  const root = await makeWorkspace(t);
  const reportsRoot = path.join(root, 'reports');
  await writeFiles(root, { 'reports/2026-12/2026_12_31.md': '# 日报\n' });

  const cases = [
    ['只有开始标记', `# 标题\n\n${REPORTS_INDEX_START}\n旧内容\n`],
    ['只有结束标记', `# 标题\n\n旧内容\n${REPORTS_INDEX_END}\n`],
    ['结束标记在开始标记之前', `# 标题\n\n${REPORTS_INDEX_END}\n旧内容\n${REPORTS_INDEX_START}\n`],
    [
      '开始标记重复',
      `# 标题\n\n${REPORTS_INDEX_START}\n旧内容\n${REPORTS_INDEX_END}\n\n${REPORTS_INDEX_START}\n`,
    ],
  ];
  for (const [name, content] of cases) {
    const readmePath = path.join(root, `${name}.md`);
    await fs.writeFile(readmePath, content, 'utf8');
    await assert.rejects(
      updateReadmeIndex({ readmePath, reportsRoot }),
      (error) => error instanceof Error && error.message.includes('索引标记无效'),
      `应拒绝：${name}`,
    );
    assert.equal(await fs.readFile(readmePath, 'utf8'), content, `README 不应被改动：${name}`);
  }
});

test('更新 CRLF 换行的 README 时保留换行风格和标记外内容', async (t) => {
  const root = await makeWorkspace(t);
  const readmePath = path.join(root, 'README.md');
  const reportsRoot = path.join(root, 'reports');
  await writeFiles(root, { 'reports/2026-12/2026_12_31.md': '# 日报\n' });
  const original = [
    '# 标题',
    '',
    REPORTS_INDEX_START,
    '旧索引',
    REPORTS_INDEX_END,
    '',
    '结尾保留。',
    '',
  ].join('\r\n');
  await fs.writeFile(readmePath, original, 'utf8');

  const result = await updateReadmeIndex({ readmePath, reportsRoot });
  assert.equal(result.changed, true);
  const updated = await fs.readFile(readmePath, 'utf8');
  assert.ok(updated.includes('[2026_12_31](reports/2026-12/2026_12_31.md)'));
  assert.equal(updated.includes('旧索引'), false);
  assert.equal(/(?<!\r)\n/.test(updated), false, '不应出现单独的 LF 换行');
  assert.ok(updated.endsWith(`${REPORTS_INDEX_END}\r\n\r\n结尾保留。\r\n`));

  const again = await updateReadmeIndex({ readmePath, reportsRoot });
  assert.equal(again.changed, false);
  assert.equal(await fs.readFile(readmePath, 'utf8'), updated);
});

test('CLI 支持 --readme/--reports-root 和环境变量，重复运行保持幂等', async (t) => {
  const root = await makeWorkspace(t);
  const reportsRoot = path.join(root, 'reports');
  const readmePath = path.join(root, 'README.md');
  await writeFiles(root, {
    'reports/2026-12/2026_12_31.md': '# 日报\n',
    'reports/2026-11/2026_11_30.md': '# 日报\n',
    'README.md': '# CLI 索引测试\n\n正文保留。\n',
  });

  const first = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--readme', readmePath, '--reports-root', reportsRoot],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /已更新/);
  const afterFirst = await fs.readFile(readmePath, 'utf8');
  assert.ok(afterFirst.includes('[2026_12_31](reports/2026-12/2026_12_31.md)'));
  assert.ok(afterFirst.includes('[2026_11_30](reports/2026-11/2026_11_30.md)'));
  assert.ok(afterFirst.includes('正文保留。'));

  const second = spawnSync(
    process.execPath,
    [SCRIPT_PATH, `--readme=${readmePath}`, `--reports-root=${reportsRoot}`],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /无需更新/);
  assert.equal(await fs.readFile(readmePath, 'utf8'), afterFirst);

  const envReadmePath = path.join(root, 'README_ENV.md');
  await fs.writeFile(envReadmePath, '# 环境变量测试\n\n正文保留。\n', 'utf8');
  const viaEnv = spawnSync(process.execPath, [SCRIPT_PATH], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, README_PATH: envReadmePath, REPORTS_ROOT: reportsRoot },
  });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  assert.match(viaEnv.stdout, /已更新/);
  assert.ok((await fs.readFile(envReadmePath, 'utf8')).includes('reports/2026-12/2026_12_31.md'));
});

test('CLI 的 --help 正常退出，路径错误或参数错误返回非零并输出中文错误', async (t) => {
  const root = await makeWorkspace(t);
  const reportsRoot = path.join(root, 'reports');
  await fs.mkdir(reportsRoot, { recursive: true });

  const help = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { cwd: root, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /用法：/);
  assert.match(help.stdout, /--readme/);
  assert.match(help.stdout, /--reports-root/);

  const missing = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--readme', path.join(root, '不存在.md'), '--reports-root', reportsRoot],
    { cwd: root, encoding: 'utf8' },
  );
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /失败/);
  assert.match(missing.stderr, /README 文件不存在/);

  const unknown = spawnSync(process.execPath, [SCRIPT_PATH, '--unknown-option'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /未知选项/);
});
