#!/usr/bin/env node
/**
 * Persist the final candidates sent to the model as seen, together with the
 * final vulnerability items. Run this only after the daily report has
 * succeeded.
 *
 * Main state: reads raw/<REPORT_DATE>/raw.json and marks exactly the items in
 * its final `frontier`, `githubTop20`, and `papers` arrays. For v2 raw files,
 * `githubTop20` bundles contribute only their internal repository items; the
 * bundle's own title/url are never stored. Candidates filtered out or dropped
 * by limits are never marked.
 *
 * Vulnerability state: reads raw/<REPORT_DATE>/vulns.json and updates the
 * separate vulnerability seen state. It is dry-run first so a broken/missing
 * vulnerability input cannot leave the main state committed without its
 * companion state.
 *
 * Repeated runs are idempotent for both states.
 *
 * Environment:
 *   REPORT_DATE             YYYY-MM-DD; defaults to today in config timezone (Asia/Shanghai)
 *   NEWS_STATE_FILE         optional main state override; defaults to state/seen.json
 *   NEWS_VULN_STATE_FILE    optional vulnerability state override; defaults to state/vuln-seen.json
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitRawReport, resolveStatePath } from './dedupe.mjs';
import { commitVulnReport, resolveVulnStatePath } from './vuln-dedupe.mjs';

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

function formatMainResult(reportDate, result, statePath) {
  return (
    `[commit-state] ${reportDate}: addedKeys=${result.addedCount} totalKeys=${result.totalCount} ` +
    `items=${result.itemCount} unkeyed=${result.unkeyed}${result.changed ? '' : ' unchanged'} ` +
    `counts=frontier:${result.counts.frontier},githubTop20:${result.counts.githubTop20},papers:${result.counts.papers} ` +
    `state=${statePath}`
  );
}

function formatVulnResult(reportDate, result, statePath) {
  return (
    `[commit-state] vulns ${reportDate}: addedKeys=${result.addedCount} totalKeys=${result.totalCount} ` +
    `items=${result.itemCount}${result.changed ? '' : ' unchanged'} ` +
    `state=${result.filePath || statePath}`
  );
}

async function main() {
  const reportDate = await resolveReportDate();
  const now = new Date();
  const rawPath = path.join(ROOT, 'raw', reportDate, 'raw.json');
  const statePath = resolveStatePath({ env: process.env, root: ROOT });
  const vulnRawPath = path.join(ROOT, 'raw', reportDate, 'vulns.json');
  const vulnStatePath = resolveVulnStatePath({
    env: process.env,
    root: ROOT,
    cwd: process.cwd(),
  });

  // Preflight the vulnerability side without writing so both inputs/states are
  // valid before either state file is modified. The real commit happens after
  // the main state succeeds.
  await commitVulnReport({
    rawPath: vulnRawPath,
    statePath: vulnStatePath,
    reportDate,
    now,
    dryRun: true,
  });

  const result = await commitRawReport({ rawPath, statePath, reportDate, now });
  console.log(formatMainResult(reportDate, result, statePath));

  const vulnResult = await commitVulnReport({
    rawPath: vulnRawPath,
    statePath: vulnStatePath,
    reportDate,
    now,
    dryRun: false,
  });
  console.log(formatVulnResult(reportDate, vulnResult, vulnStatePath));
}

main().catch((error) => {
  console.error(`[commit-state] fatal: ${error.message}`);
  process.exit(1);
});
