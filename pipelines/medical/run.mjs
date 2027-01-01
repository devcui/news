import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  CHANNEL,
  RAW_PREFIX,
  REPORT_PREFIX,
  STATE_PREFIX,
  auditRelPath,
  isValidDateString,
  rawDirPath,
  readJsonFile,
  reportRelPath,
  todayInShanghai,
  writeJsonFile,
} from './lib/common.mjs';
import { callDsh } from './lib/dsh.mjs';
import { collectMedicalWithNews } from './scripts/medtech-news.mjs';
import { summarizeMedical } from './summarize.mjs';
import { auditAndFinalize } from './audit.mjs';
import { verifyPublishedReport } from './validate.mjs';

export function parseArgs(argv) {
  const args = { date: todayInShanghai(), verifyOnly: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--verify-only') args.verifyOnly = true;
    else if (arg === '--date') {
      args.date = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--date=')) args.date = arg.slice('--date='.length);
    else throw new Error(`不认识的参数：${arg}`);
  }
  if (!isValidDateString(args.date)) throw new Error(`--date 必须是有效的 YYYY-MM-DD：${args.date}`);
  return args;
}

export async function runMedical({
  date = todayInShanghai(),
  root,
  env = process.env,
  now = new Date(),
  fetchImpl = globalThis.fetch,
  dsh = callDsh,
  collectImpl = collectMedicalWithNews,
  summarizeImpl = summarizeMedical,
  auditImpl = auditAndFinalize,
  logger = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  if (!isValidDateString(date)) throw new Error(`日期格式非法：${date}`);
  const base = root || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const reportPath = path.join(base, reportRelPath(date));
  const auditPath = path.join(base, auditRelPath(date));
  const reportExists = await fs.stat(reportPath).then(() => true, () => false);
  const auditExists = await fs.stat(auditPath).then(() => true, () => false);
  if (reportExists || auditExists) {
    if (!(reportExists && auditExists)) throw new Error('报告或审计记录只存在其中一个，状态不一致；请人工检查，不能覆盖。');
    await verifyPublishedReport({ date, root: base });
    logger(`[${CHANNEL}] ${date} 已有通过审计的报告，跳过重复生成。`);
    return { skipped: true, reportPath: reportRelPath(date), auditPath: auditRelPath(date) };
  }

  const stateFile = path.join(base, STATE_PREFIX, 'seen.json');
  const state = await readJsonFile(stateFile, { version: 1, entries: {} });
  const seen = new Set(Object.keys(state.entries || {}));
  logger(`[${CHANNEL}] ${date} 开始采集（已看 ${seen.size} 条）。`);
  const collected = await collectImpl({ date, seen, fetchImpl, now });
  const rawDir = path.join(base, RAW_PREFIX, date);
  await writeJsonFile(path.join(rawDir, 'candidates.json'), collected);
  const candidates = collected.candidates || [];
  const reserves = Array.isArray(collected.reserves) ? collected.reserves : [];
  const diagnostics = Array.isArray(collected.diagnostics) ? collected.diagnostics : [];
  logger(`[${CHANNEL}] 候选 ${candidates.length} 条（新闻 ${collected.counts?.news ?? 0}，论文 ${collected.counts?.papers ?? 0}），备用 ${reserves.length} 条。`);
  const collectionUnavailable = diagnostics.length === 0 || diagnostics.every((item) => item?.ok === false);
  if (candidates.length === 0 && collectionUnavailable) {
    throw new Error('医学采集没有任何可用来源，无法判断当天是否有内容；本次不生成日报。');
  }

  const summarized = candidates.length === 0
    ? { summary: { items: [] } }
    : await summarizeImpl({
      date,
      candidates,
      root: base,
      env,
      dsh,
      rawDir: path.join(rawDir, 'summary'),
      logger,
    });
  logger(`[${CHANNEL}] 中文总结得到 ${summarized.summary.items.length} 条，开始词库检查与整稿审计。`);

  const audited = await auditImpl({
    date,
    summary: summarized.summary,
    candidates,
    reserves,
    root: base,
    env,
    dsh,
    rawDir: path.join(rawDir, 'audit'),
    logger,
  });
  logger(`[${CHANNEL}] 整稿审计通过，已写入 ${reportRelPath(date)} 与 ${auditRelPath(date)}。`);

  const entries = { ...(state.entries || {}) };
  const knownCandidates = new Map([...candidates, ...reserves].map((entry) => [entry.id, entry]));
  for (const item of audited.record.itemIds) {
    const candidate = knownCandidates.get(item);
    if (candidate) entries[candidate.key || candidate.url] = date;
  }
  await writeJsonFile(stateFile, { version: 1, entries });
  await writeJsonFile(path.join(rawDir, 'run-summary.json'), {
    date,
    channel: CHANNEL,
    candidates: candidates.length,
    reserves: reserves.length,
    failedSources: diagnostics.filter((item) => item?.ok === false).length,
    selected: audited.record.itemIds.length,
    remediation: audited.record.remediation || null,
    auditRounds: audited.record.rounds,
    auditCalls: audited.record.auditCalls,
    reportPath: reportRelPath(date),
    auditPath: auditRelPath(date),
    finishedAt: new Date().toISOString(),
  });
  return {
    skipped: false,
    reportPath: reportRelPath(date),
    auditPath: auditRelPath(date),
    selected: audited.record.itemIds.length,
    rounds: audited.record.rounds,
  };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.verifyOnly) {
    const { record } = await verifyPublishedReport({ date: args.date });
    process.stdout.write(`[${CHANNEL}] 报告与审计记录校验通过：${reportRelPath(args.date)}，共 ${record.itemIds.length} 条，审计 ${record.rounds} 轮。\n`);
    return;
  }
  const result = await runMedical({ date: args.date });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`[${CHANNEL}] 失败：${error.message}\n`);
    process.exitCode = 1;
  });
}
