#!/usr/bin/env node
/**
 * Remove every lexical-vocabulary hit from an existing AI daily report before
 * a resend or repository cleanup. The report structure is rebuilt by
 * filterReportUntilClean: hit entries are deleted and numbering/notes are
 * regenerated repeatedly until the rebuilt report has zero hits (renumbering
 * can itself create a numeric hit). The result is scanned again and only
 * written when zero hits remain. Matched words are never printed.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { filterReportUntilClean } from './audit.mjs';
import { LEXICON_REL_DIR, loadLexiconEntries, scanReportForLexicon } from './lib/sensitive-lexicon.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const USAGE = `用法：node scripts/clean-report.mjs --report <reports/YYYY-MM/YYYY_MM_DD.md> [--date YYYY-MM-DD] [--check]
       node scripts/clean-report.mjs --date YYYY-MM-DD [--check]

选项：
  --report <path>   要清理的 Markdown 日报路径
  --date <date>     日报日期；省略时从 --report 文件名推断
  --check           只检查并返回状态码，不写文件；有命中时返回 1
  -h, --help        显示帮助
`;

function isValidDateString(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime())
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

function inferDateFromReportPath(reportPath) {
  const match = /^(\d{4})_(\d{2})_(\d{2})\.md$/i.exec(path.basename(reportPath));
  if (!match) return '';
  const candidate = `${match[1]}-${match[2]}-${match[3]}`;
  return isValidDateString(candidate) ? candidate : '';
}

function hitFiles(scan) {
  return [...new Set(scan.allHits.flatMap((hit) => hit.files))].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isConsecutiveFromOne(numbers) {
  return numbers.every((value, index) => value === index + 1);
}

/**
 * Structural checks for a cleaned report. Unlike validate.mjs, this does not
 * need raw materials: it verifies the invariants produced by the filter
 * (title, the vulnerability heading, contiguous numbering and rewritten data
 * notes). Full raw/count validation still runs in the daily build pipeline.
 */
export function validateCleanedReportStructure(reportText, { date, filtered } = {}) {
  const errors = [];
  const normalized = String(reportText ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const firstLine = lines.find((line) => line.trim()) ?? '';
  const titlePattern = new RegExp(`^#\\s+AI\\s*每日简报\\s*[｜|丨]\\s*${escapeRegExp(date)}\\s*$`);
  if (!titlePattern.test(firstLine)) {
    errors.push(`首行必须是一级标题“# AI 每日简报｜${date}”`);
  }
  const vulnHeadings = lines.filter((line) => line.trim() === '## 漏洞情报').length;
  if (vulnHeadings !== 1) {
    errors.push(`必须恰好有一个“## 漏洞情报”标题，实际为 ${vulnHeadings} 个`);
  }
  const mainNumbers = [];
  const vulnNumbers = [];
  for (const line of lines) {
    const mainMatch = /^(\d+)\.\s+\[/.exec(line);
    if (mainMatch) mainNumbers.push(Number(mainMatch[1]));
    const vulnMatch = /^V(\d+)\.\s+/.exec(line);
    if (vulnMatch) vulnNumbers.push(Number(vulnMatch[1]));
  }
  if (mainNumbers.length !== filtered.mainAfter) {
    errors.push(`主清单编号条目数 ${mainNumbers.length} 与过滤后条数 ${filtered.mainAfter} 不一致`);
  } else if (!isConsecutiveFromOne(mainNumbers)) {
    errors.push('主清单编号必须从 1 开始连续递增');
  }
  if (vulnNumbers.length !== filtered.vulnAfter) {
    errors.push(`漏洞编号条目数 ${vulnNumbers.length} 与过滤后条数 ${filtered.vulnAfter} 不一致`);
  } else if (!isConsecutiveFromOne(vulnNumbers)) {
    errors.push('漏洞编号必须从 V1 开始连续递增');
  }
  const noteLines = lines.filter((line) => line.startsWith('> 数据说明：'));
  if (noteLines.length !== 2) {
    errors.push(`数据说明必须恰好有 2 条，实际为 ${noteLines.length} 条`);
  }
  const dated = `> 数据说明：${date}；`;
  const mainNoteOk = noteLines.some((line) => (
    line.startsWith(`${dated}主清单按实际收录 ${filtered.mainAfter} 条`)
    || line === `${dated}主清单经词库复核删除未通过条目，按实际通过条目录入，未凑数。`
  ));
  const vulnNoteOk = noteLines.some((line) => (
    line.startsWith(`${dated}本日漏洞情报按实际发布 ${filtered.vulnAfter} 条`)
    || line === `${dated}本日漏洞情报经词库复核删除未通过条目，按实际通过条目录入。`
  ));
  if (!mainNoteOk) errors.push('主清单数据说明缺失或条数不一致');
  if (!vulnNoteOk) errors.push('漏洞数据说明缺失或条数不一致');
  return { errors };
}

export async function cleanReportFile({
  reportPath,
  date = '',
  check = false,
  lexiconEntries = null,
  cwd = process.cwd(),
  logger = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  if (!reportPath) throw new Error('缺少日报路径。');
  const resolvedPath = path.resolve(reportPath);
  const entries = Array.isArray(lexiconEntries)
    ? lexiconEntries
    : (await loadLexiconEntries(path.join(REPO_ROOT, LEXICON_REL_DIR))).entries;
  const before = await fs.readFile(resolvedPath, 'utf8');
  const scanBefore = scanReportForLexicon(before, entries, {
    maxHitTerms: 500,
    maxHitLines: 1,
  });
  const relative = path.relative(cwd, resolvedPath) || path.basename(resolvedPath);
  const base = {
    reportPath: resolvedPath,
    relativePath: relative,
    changed: false,
    checkFailed: false,
    before: {
      uniqueTerms: scanBefore.uniqueTerms,
      totalOccurrences: scanBefore.totalOccurrences,
      files: hitFiles(scanBefore),
    },
    filtered: null,
  };

  if (scanBefore.uniqueTerms === 0) {
    logger(`${relative} 已通过词库复核：0 个命中词、0 次命中。`);
    return base;
  }

  if (check) {
    logger(`${relative} 未通过词库复核：${scanBefore.uniqueTerms} 个词、${scanBefore.totalOccurrences} 次命中（${hitFiles(scanBefore).join('、') || '未知文件'}）；未修改文件。`);
    return { ...base, checkFailed: true };
  }

  const effectiveDate = date || inferDateFromReportPath(resolvedPath);
  const result = filterReportUntilClean(before, entries, { date: effectiveDate });
  const scanAfter = scanReportForLexicon(result.report, entries, {
    maxHitTerms: 1,
    maxHitLines: 1,
  });
  if (scanAfter.uniqueTerms > 0) {
    throw new Error(
      `清理后仍有 ${scanAfter.uniqueTerms} 个词、${scanAfter.totalOccurrences} 次命中；未写回 ${relative}。`,
    );
  }
  const f = result.filtered;
  const structure = validateCleanedReportStructure(result.report, { date: effectiveDate, filtered: f });
  if (structure.errors.length > 0) {
    throw new Error(`清理后结构校验失败，未写回 ${relative}：${structure.errors.join('；')}`);
  }
  const tempPath = `${resolvedPath}.tmp-${process.pid}`;
  await fs.writeFile(tempPath, result.report, 'utf8');
  await fs.rename(tempPath, resolvedPath);
  logger(
    `已清理 ${relative}（${scanBefore.uniqueTerms} 个词、${scanBefore.totalOccurrences} 次命中）：`
    + `主清单 ${f.mainBefore} → ${f.mainAfter} 条（删 ${f.mainDropped}），`
    + `漏洞 ${f.vulnBefore} → ${f.vulnAfter} 条（删 ${f.vulnDropped}）；`
    + `复扫 0 命中（${f.rounds} 轮过滤），结构校验通过。`,
  );
  return {
    ...base,
    changed: true,
    after: {
      uniqueTerms: 0,
      totalOccurrences: 0,
      files: [],
    },
    filtered: f,
  };
}

function parseArgs(argv) {
  const options = { report: null, date: '', check: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--check') {
      options.check = true;
    } else if (arg === '--report' || arg === '--date') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`选项 ${arg} 需要一个值。`);
      if (arg === '--report') options.report = value;
      else options.date = value;
      i += 1;
    } else if (arg.startsWith('--report=')) {
      options.report = arg.slice('--report='.length);
    } else if (arg.startsWith('--date=')) {
      options.date = arg.slice('--date='.length);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (options.date && !isValidDateString(options.date)) throw new Error('--date 必须是有效的 YYYY-MM-DD 日期。');
  if (!options.report && !options.date) throw new Error('必须提供 --report 或 --date。');
  return options;
}

export async function runCli(argv = process.argv.slice(2), runtime = {}) {
  const cwd = runtime.cwd ?? process.cwd();
  const logger = runtime.logger ?? ((line) => process.stdout.write(`${line}\n`));
  const errorLogger = runtime.errorLogger ?? ((line) => process.stderr.write(`${line}\n`));
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    errorLogger(`参数错误：${error instanceof Error ? error.message : String(error)}`);
    errorLogger(USAGE.trimEnd());
    return 1;
  }
  if (options.help) {
    logger(USAGE.trimEnd());
    return 0;
  }
  try {
    const reportPath = options.report
      ? path.resolve(cwd, options.report)
      : path.join(cwd, 'reports', options.date.slice(0, 7), `${options.date.replaceAll('-', '_')}.md`);
    const result = await cleanReportFile({
      reportPath,
      date: options.date || inferDateFromReportPath(reportPath),
      check: options.check,
      lexiconEntries: runtime.lexiconEntries ?? null,
      cwd,
      logger,
    });
    return result.checkFailed ? 1 : 0;
  } catch (error) {
    errorLogger(`✗ ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exitCode = await runCli();
  process.exitCode = exitCode;
}
