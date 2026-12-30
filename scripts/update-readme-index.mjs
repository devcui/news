#!/usr/bin/env node
/**
 * 扫描 reports/YYYY-MM/YYYY_MM_DD.md，按日期倒序生成 README 顶部的日报索引。
 *
 * - 只替换 <!-- REPORTS_INDEX_START --> 与 <!-- REPORTS_INDEX_END --> 之间的内容；
 * - README 中没有标记时，把索引插入到第一个一级标题（# 标题）之后；
 * - 内容没有变化时不写文件；需要写入时先写同目录临时文件再原子替换；
 * - 所有日期按文件名与月份目录双向核对，无效文件与目录直接忽略。
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPORTS_INDEX_START = '<!-- REPORTS_INDEX_START -->';
export const REPORTS_INDEX_END = '<!-- REPORTS_INDEX_END -->';
export const INDEX_HEADING = '## 日报索引';
export const EMPTY_INDEX_TEXT = '暂无日报';

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_README_PATH = path.join(SCRIPT_ROOT, 'README.md');
export const DEFAULT_REPORTS_ROOT = path.join(SCRIPT_ROOT, 'reports');

const MONTH_DIR_PATTERN = /^(\d{4})-(\d{2})$/;
const REPORT_FILE_PATTERN = /^(\d{4})_(\d{2})_(\d{2})\.md$/;
const H1_PATTERN = /^#(?!#)[ \t]+\S/;

const USAGE = `用法：node scripts/update-readme-index.mjs [选项]

扫描 reports/YYYY-MM/YYYY_MM_DD.md，按日期倒序生成日报索引，并更新 README.md。
README 中已有索引标记时只替换标记之间的内容；没有标记时插入到第一个一级标题之后。

选项：
  --readme <路径>        指定 README 文件（默认：仓库根目录 README.md；也可用环境变量 README_PATH）
  --reports-root <路径>  指定 reports 根目录（默认：仓库根目录 reports；也可用环境变量 REPORTS_ROOT）
  -h, --help             显示本帮助
`;

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

function countOccurrences(text, needle) {
  let count = 0;
  let offset = 0;
  while (true) {
    const found = text.indexOf(needle, offset);
    if (found === -1) return count;
    count += 1;
    offset = found + needle.length;
  }
}

function normalizeReportEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const seenDates = new Set();
  const normalized = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const { date, yearMonth, fileName, relativePath } = entry;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const [year, month, day] = date.split('-');
    if (!isValidCalendarDate(Number(year), Number(month), Number(day))) continue;
    if (yearMonth !== `${year}-${month}`) continue;
    const expectedFileName = `${year}_${month}_${day}.md`;
    if (fileName !== expectedFileName) continue;
    const expectedRelativePath = `reports/${year}-${month}/${expectedFileName}`;
    if (relativePath !== expectedRelativePath) continue;
    if (seenDates.has(date)) continue;
    seenDates.add(date);
    normalized.push({ date, yearMonth, fileName, relativePath });
  }
  normalized.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return normalized;
}

/**
 * 扫描 reports/YYYY-MM/YYYY_MM_DD.md 并返回按日期倒序排列的报告条目。
 * reports 目录不存在时视为还没有日报，返回空数组；目录不可读或其他文件系统错误会抛出中文错误。
 */
export async function collectReportEntries({ reportsRoot = DEFAULT_REPORTS_ROOT } = {}) {
  const root = path.resolve(reportsRoot);
  let monthEntries;
  try {
    monthEntries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw new Error(`读取 reports 目录失败：${root}（${error?.message || error}）`);
  }

  const entries = [];
  const seenDates = new Set();
  for (const monthEntry of monthEntries) {
    if (!monthEntry.isDirectory()) continue;
    const monthMatch = MONTH_DIR_PATTERN.exec(monthEntry.name);
    if (!monthMatch) continue;
    const [, year, month] = monthMatch;
    if (!isValidCalendarDate(Number(year), Number(month), 1)) continue;

    const monthDir = path.join(root, monthEntry.name);
    let fileEntries;
    try {
      fileEntries = await fs.readdir(monthDir, { withFileTypes: true });
    } catch (error) {
      throw new Error(`读取日报月份目录失败：${monthDir}（${error?.message || error}）`);
    }

    for (const fileEntry of fileEntries) {
      if (!fileEntry.isFile()) continue;
      const match = REPORT_FILE_PATTERN.exec(fileEntry.name);
      if (!match) continue;
      const [, fileYear, fileMonth, fileDay] = match;
      if (fileYear !== year || fileMonth !== month) continue;
      if (!isValidCalendarDate(Number(fileYear), Number(fileMonth), Number(fileDay))) continue;
      const date = `${fileYear}-${fileMonth}-${fileDay}`;
      if (seenDates.has(date)) continue;
      seenDates.add(date);
      entries.push({
        date,
        yearMonth: `${fileYear}-${fileMonth}`,
        fileName: fileEntry.name,
        relativePath: `reports/${fileYear}-${fileMonth}/${fileEntry.name}`,
      });
    }
  }

  entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return entries;
}

/**
 * 根据报告条目生成带标记的 Markdown 索引。最新月份在最前，同一月份内最新日期在最前。
 * 传入无效条目会被忽略；没有有效条目时显示“暂无日报”。
 */
export function renderReportsIndex(entries = []) {
  const reports = normalizeReportEntries(entries);
  const lines = [INDEX_HEADING, ''];
  if (reports.length === 0) {
    lines.push(EMPTY_INDEX_TEXT);
  } else {
    const groups = new Map();
    for (const report of reports) {
      if (!groups.has(report.yearMonth)) groups.set(report.yearMonth, []);
      groups.get(report.yearMonth).push(report);
    }
    for (const [yearMonth, group] of groups) {
      lines.push(`- **${yearMonth}**`);
      for (const report of group) {
        const label = report.fileName.replace(/\.md$/, '');
        lines.push(`  - [${label}](${report.relativePath})`);
      }
    }
  }
  return `${REPORTS_INDEX_START}\n${lines.join('\n')}\n${REPORTS_INDEX_END}`;
}

function applyIndexToReadme(readmeContent, indexBlock) {
  if (typeof readmeContent !== 'string') throw new Error('README 内容必须是字符串');
  const hasBom = readmeContent.startsWith('\uFEFF');
  const body = hasBom ? readmeContent.slice(1) : readmeContent;
  const usesCrlf = body.includes('\r\n');
  const normalized = body.replace(/\r\n?/g, '\n');

  const startCount = countOccurrences(normalized, REPORTS_INDEX_START);
  const endCount = countOccurrences(normalized, REPORTS_INDEX_END);
  let updated;

  if (startCount > 0 || endCount > 0) {
    if (startCount !== 1 || endCount !== 1) {
      throw new Error(
        `README 中的索引标记无效：必须恰好各有一个 ${REPORTS_INDEX_START} 和 ${REPORTS_INDEX_END}（当前开始标记 ${startCount} 个、结束标记 ${endCount} 个）。`,
      );
    }
    const startAt = normalized.indexOf(REPORTS_INDEX_START);
    const endAt = normalized.indexOf(REPORTS_INDEX_END);
    if (endAt < startAt + REPORTS_INDEX_START.length) {
      throw new Error(`README 中的索引标记无效：${REPORTS_INDEX_END} 必须位于 ${REPORTS_INDEX_START} 之后。`);
    }
    const inner = indexBlock.slice(
      REPORTS_INDEX_START.length + 1,
      indexBlock.length - REPORTS_INDEX_END.length - 1,
    );
    const prefix = normalized.slice(0, startAt + REPORTS_INDEX_START.length);
    const suffix = normalized.slice(endAt);
    updated = `${prefix}\n${inner}\n${suffix}`;
  } else {
    const lines = normalized.split('\n');
    const h1Index = lines.findIndex((line) => H1_PATTERN.test(line));
    if (h1Index === -1) {
      throw new Error(
        'README 没有一级标题（# 标题），也没有索引标记，无法确定索引插入位置。请先在 README 顶部添加一级标题，或加入 REPORTS_INDEX_START / REPORTS_INDEX_END 标记。',
      );
    }
    const before = lines.slice(0, h1Index + 1);
    const after = lines.slice(h1Index + 1);
    while (after.length > 0 && after[0].trim() === '') after.shift();
    const parts = [...before, '', indexBlock];
    if (after.length > 0) parts.push('', ...after);
    updated = parts.join('\n');
    if (!updated.endsWith('\n')) updated += '\n';
  }

  const restored = usesCrlf ? updated.replace(/\n/g, '\r\n') : updated;
  return `${hasBom ? '\uFEFF' : ''}${restored}`;
}

async function writeFileAtomic(filePath, content) {
  const directory = path.dirname(filePath);
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  let mode = 0o644;
  try {
    mode = (await fs.stat(filePath)).mode & 0o777;
  } catch {
    // 保留默认权限即可；文件不存在时 readFile 已经先给出明确错误。
  }
  try {
    await fs.writeFile(tempPath, content, { encoding: 'utf8', mode, flag: 'wx' });
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw new Error(`写入 README 失败：${filePath}（${error?.message || error}）`);
  }
}

/**
 * 根据 reports 目录更新 README 索引。只改索引标记之间的内容；没有变化时不写文件。
 * 返回 { changed, readmePath, reportsRoot, entries, count, index }。
 */
export async function updateReadmeIndex({
  readmePath = DEFAULT_README_PATH,
  reportsRoot = DEFAULT_REPORTS_ROOT,
} = {}) {
  const resolvedReadmePath = path.resolve(readmePath);
  const resolvedReportsRoot = path.resolve(reportsRoot);

  let original;
  try {
    original = await fs.readFile(resolvedReadmePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(
        `README 文件不存在：${resolvedReadmePath}。请先创建 README.md，或检查 --readme 路径是否正确。`,
      );
    }
    throw new Error(`读取 README 失败：${resolvedReadmePath}（${error?.message || error}）`);
  }

  const entries = await collectReportEntries({ reportsRoot: resolvedReportsRoot });
  const index = renderReportsIndex(entries);
  const updated = applyIndexToReadme(original, index);

  if (updated === original) {
    return {
      changed: false,
      readmePath: resolvedReadmePath,
      reportsRoot: resolvedReportsRoot,
      entries,
      count: entries.length,
      index,
    };
  }

  await writeFileAtomic(resolvedReadmePath, updated);
  return {
    changed: true,
    readmePath: resolvedReadmePath,
    reportsRoot: resolvedReportsRoot,
    entries,
    count: entries.length,
    index,
  };
}

function parseCliArgs(argv, { cwd = process.cwd(), env = process.env } = {}) {
  const options = {
    help: false,
    readmePath: env.README_PATH ? path.resolve(cwd, env.README_PATH) : DEFAULT_README_PATH,
    reportsRoot: env.REPORTS_ROOT ? path.resolve(cwd, env.REPORTS_ROOT) : DEFAULT_REPORTS_ROOT,
  };
  const takeValue = (arg, index, name) => {
    const inlinePrefix = `${name}=`;
    if (arg.startsWith(inlinePrefix)) {
      const value = arg.slice(inlinePrefix.length);
      if (!value) throw new Error(`参数 ${name} 缺少路径值。使用 --help 查看用法。`);
      return { value, nextIndex: index };
    }
    if (arg === name) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`参数 ${name} 缺少路径值。使用 --help 查看用法。`);
      }
      return { value, nextIndex: index + 1 };
    }
    return null;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      return options;
    }
    if (arg === '--readme' || arg.startsWith('--readme=')) {
      const parsed = takeValue(arg, i, '--readme');
      options.readmePath = path.resolve(cwd, parsed.value);
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--reports-root' || arg.startsWith('--reports-root=')) {
      const parsed = takeValue(arg, i, '--reports-root');
      options.reportsRoot = path.resolve(cwd, parsed.value);
      i = parsed.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`未知选项：${arg}。使用 --help 查看用法。`);
    throw new Error(`不支持位置参数：${arg}。使用 --help 查看用法。`);
  }
  return options;
}

async function main(argv = process.argv.slice(2)) {
  try {
    const options = parseCliArgs(argv);
    if (options.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const result = await updateReadmeIndex({
      readmePath: options.readmePath,
      reportsRoot: options.reportsRoot,
    });
    if (result.changed) {
      const detail = result.count > 0 ? `共 ${result.count} 篇日报` : EMPTY_INDEX_TEXT;
      console.log(`[update-readme-index] 已更新 ${result.readmePath}（${detail}）`);
    } else {
      console.log(`[update-readme-index] 无需更新 ${result.readmePath}（索引已是最新，共 ${result.count} 篇日报）`);
    }
    return 0;
  } catch (error) {
    console.error(`[update-readme-index] 失败：${error?.message || error}`);
    return 1;
  }
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().then((code) => {
    process.exitCode = code;
  });
}
