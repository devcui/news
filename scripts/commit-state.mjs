#!/usr/bin/env node
/**
 * Persist the final candidates sent to the model as seen.
 * Run this only after the daily report has succeeded.
 *
 * Reads raw/<REPORT_DATE>/raw.json and marks exactly the items in its final
 * `frontier`, `githubTop20`, and `papers` arrays. Candidates filtered out or
 * dropped by limits are never marked. Repeated runs are idempotent.
 *
 * Environment:
 *   REPORT_DATE     YYYY-MM-DD; defaults to today in config timezone (Asia/Shanghai)
 *   NEWS_STATE_FILE optional state file override; defaults to state/seen.json
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitRawReport, resolveStatePath } from './dedupe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function reportDateIn(timeZone, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const pick = (type) => parts.find((part) => part.type === type)?.value;
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

function validateReportDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`REPORT_DATE must be YYYY-MM-DD, got: ${value}`);
  }
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`REPORT_DATE is not a valid calendar date: ${value}`);
  }
  return value;
}

async function resolveReportDate(now = new Date()) {
  if (process.env.REPORT_DATE) return validateReportDate(process.env.REPORT_DATE);
  let timeZone = 'Asia/Shanghai';
  try {
    const config = JSON.parse(await fs.readFile(path.join(ROOT, 'config', 'sources.json'), 'utf8'));
    if (typeof config.timezone === 'string' && config.timezone) timeZone = config.timezone;
  } catch {
    // Keep the default timezone when the config cannot be read; raw/state errors remain explicit.
  }
  return validateReportDate(reportDateIn(timeZone, now));
}

async function main() {
  const reportDate = await resolveReportDate();
  const rawPath = path.join(ROOT, 'raw', reportDate, 'raw.json');
  const statePath = resolveStatePath({ env: process.env, root: ROOT });
  const result = await commitRawReport({ rawPath, statePath, reportDate, now: new Date() });
  console.log(
    `[commit-state] ${reportDate}: addedKeys=${result.addedCount} totalKeys=${result.totalCount} ` +
      `items=${result.itemCount} unkeyed=${result.unkeyed}${result.changed ? '' : ' unchanged'} ` +
      `counts=frontier:${result.counts.frontier},githubTop20:${result.counts.githubTop20},papers:${result.counts.papers} ` +
      `state=${statePath}`,
  );
}

main().catch((error) => {
  console.error(`[commit-state] fatal: ${error.message}`);
  process.exit(1);
});
