#!/usr/bin/env node
/**
 * Dedupe state for the vulnerability intelligence section.
 *
 * This module is intentionally independent from the main digest state
 * (`state/seen.json`): it stores only truncated SHA-256 hashes of vulnerability
 * fingerprints in `state/vuln-seen.json`. Every hash preimage is namespaced
 * with `vuln:` so the two state files can never collide even if merged.
 *
 * Fingerprint keys (lowercase, before hashing):
 *   cve:<cve-id>, ghsa:<ghsa-id>, alias:<alias>, url:<canonical advisory url>,
 *   title:<normalized title> (informative titles only)
 *
 * The on-disk state shape is compatible with state/seen.json:
 *   { "version": 1, "updatedAt": "<ISO timestamp>|null", "seen": { "<32 hex>": "YYYY-MM-DD" } }
 * `updatedAt: null` is only valid for the initial, empty state.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const STATE_VERSION = 1;
export const HASH_BYTES = 16;
export const HASH_HEX_LENGTH = HASH_BYTES * 2;
export const VULN_KEY_NAMESPACE = 'vuln:';
export const DEFAULT_VULN_STATE_FILE = 'state/vuln-seen.json';
export const MIN_TITLE_KEY_LENGTH = 12;

const CVE_ID_RE = /^CVE-\d{4}-\d{4,}$/i;
const GHSA_ID_RE = /^GHSA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/i;
const TRACKING_PARAM_NAMES = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'twclid',
  'yclid',
  'mkt_tok',
  '_hsenc',
  '_hsmi',
  'ref',
  'ref_src',
  'source',
]);
const KNOWN_KEY_PREFIXES = ['cve:', 'ghsa:', 'alias:', 'url:', 'title:'];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isValidTimestamp(value) {
  if (typeof value !== 'string' || !ISO_TIMESTAMP_PATTERN.test(value)) return false;
  if (!isValidCalendarDate(value.slice(0, 10))) return false;
  const hours = Number(value.slice(11, 13));
  const minutes = Number(value.slice(14, 16));
  const seconds = Number(value.slice(17, 19));
  if (hours > 23 || minutes > 59 || seconds > 59) return false;
  return Number.isFinite(Date.parse(value));
}

/**
 * Canonicalize an advisory URL for use as a dedupe key: lowercase scheme/host,
 * strip `www.`, credentials, fragments, tracking params and trailing slashes,
 * sort remaining query parameters. Returns '' for empty/non-HTTP(S) input.
 */
export function normalizeVulnUrl(rawUrl) {
  const input = String(rawUrl ?? '').trim();
  if (!input) return '';
  let url;
  try {
    url = new URL(input);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  url.hash = '';
  url.username = '';
  url.password = '';
  const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (!host) return '';
  url.hostname = host;

  const kept = [];
  for (const [key, value] of url.searchParams.entries()) {
    const lower = key.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING_PARAM_NAMES.has(lower)) continue;
    kept.push([key, value]);
  }
  kept.sort(([ka, va], [kb, vb]) => {
    if (ka !== kb) return ka < kb ? -1 : 1;
    if (va !== vb) return va < vb ? -1 : 1;
    return 0;
  });
  url.search = '';
  for (const [key, value] of kept) url.searchParams.append(key, value);

  let pathname = url.pathname || '/';
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
  const suffix = pathname === '/' ? '' : pathname;
  return `${url.origin}${suffix}${url.search}`;
}

// Keep this in sync with scripts/dedupe.mjs normalizeTitle(): the trailing
// NFKC pass is required so normalizing an already-normalized title is a no-op.
function normalizeTitle(rawTitle) {
  return String(rawTitle ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’`]/gu, '')
    .replace(/[\p{P}\p{S}\p{C}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .normalize('NFKC');
}

function normalizeAliasToken(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLowerCase()
    .normalize('NFKC');
}

function addKey(keys, rawKey) {
  const raw = String(rawKey ?? '').trim();
  if (!raw) return;
  let key = '';
  const lower = raw.toLowerCase();
  if (lower.startsWith('cve:')) {
    key = `cve:${raw.slice(4).trim().toUpperCase()}`;
  } else if (lower.startsWith('ghsa:')) {
    key = `ghsa:${raw.slice(5).trim().toUpperCase()}`;
  } else if (lower.startsWith('url:')) {
    const normalized = normalizeVulnUrl(raw.slice(4));
    key = normalized ? `url:${normalized.toLowerCase()}` : '';
  } else if (lower.startsWith('title:')) {
    const normalized = normalizeTitle(raw.slice(6));
    key = [...normalized].length >= MIN_TITLE_KEY_LENGTH ? `title:${normalized}` : '';
  } else if (lower.startsWith('alias:')) {
    const token = normalizeAliasToken(raw.slice(6));
    key = token ? `alias:${token}` : '';
  } else if (CVE_ID_RE.test(raw)) {
    key = `cve:${raw.toUpperCase()}`;
  } else if (GHSA_ID_RE.test(raw)) {
    key = `ghsa:${raw.toUpperCase()}`;
  } else if (/^https?:\/\//i.test(raw)) {
    const normalized = normalizeVulnUrl(raw);
    key = normalized ? `url:${normalized.toLowerCase()}` : '';
  } else {
    const token = normalizeAliasToken(raw);
    key = token ? `alias:${token}` : '';
  }
  key = key.toLowerCase();
  if (key && !keys.includes(key)) keys.push(key);
}

function addIdentifier(keys, rawId) {
  const value = String(rawId ?? '').trim();
  if (!value) return;
  if (CVE_ID_RE.test(value)) {
    addKey(keys, `cve:${value.toUpperCase()}`);
  } else if (GHSA_ID_RE.test(value)) {
    addKey(keys, `ghsa:${value.toUpperCase()}`);
  } else {
    addKey(keys, `alias:${normalizeAliasToken(value)}`);
  }
}

/**
 * Derive all lowercase fingerprint keys for one vulnerability item.
 * Accepts either a raw merged item ({cveId, ghsaId, aliases, advisoryUrl,
 * title}) or an item carrying explicit `dedupeKeys`. Explicit keys are merged
 * in, so a raw report generated earlier stays dedupable even if its other
 * fields are edited.
 */
export function vulnKeys(item) {
  if (!isPlainObject(item)) return [];
  const keys = [];
  if (item.cveId) addIdentifier(keys, item.cveId);
  if (item.ghsaId) addIdentifier(keys, item.ghsaId);
  if (Array.isArray(item.aliases)) {
    for (const alias of item.aliases) addIdentifier(keys, alias);
  }
  const advisoryUrl = normalizeVulnUrl(item.advisoryUrl) || normalizeVulnUrl(item.url);
  if (advisoryUrl) addKey(keys, `url:${advisoryUrl.toLowerCase()}`);
  if (item.title) {
    const normalized = normalizeTitle(item.title);
    if ([...normalized].length >= MIN_TITLE_KEY_LENGTH) addKey(keys, `title:${normalized}`);
  }
  if (Array.isArray(item.dedupeKeys)) {
    for (const explicit of item.dedupeKeys) {
      if (typeof explicit === 'string' && explicit.trim()) addKey(keys, explicit.trim());
    }
  }
  return keys;
}

/**
 * SHA-256 of the namespaced key, truncated to 16 bytes (32 hex characters).
 * Identical to dedupe.mjs hashKey(`vuln:${key}`) while keeping this module
 * independent of the main digest implementation.
 */
export function hashVulnKey(key) {
  return createHash('sha256')
    .update(`${VULN_KEY_NAMESPACE}${String(key)}`, 'utf8')
    .digest('hex')
    .slice(0, HASH_HEX_LENGTH);
}

/** Return unique stored hashes for an item. */
export function vulnHashes(item) {
  const hashes = [];
  for (const key of vulnKeys(item)) {
    const hash = hashVulnKey(key);
    if (!hashes.includes(hash)) hashes.push(hash);
  }
  return hashes;
}

export function createEmptyVulnState({ updatedAt = null } = {}) {
  return validateVulnState({ version: STATE_VERSION, updatedAt, seen: {} }, 'new vuln state');
}

/**
 * Validate a parsed vulnerability state object. Throws a descriptive Error for
 * any structural or entry-level corruption; never silently resets.
 * `updatedAt: null` is accepted only for an empty `seen` map (initial state).
 */
export function validateVulnState(data, source = 'vuln state') {
  if (!isPlainObject(data)) {
    throw new Error(`Invalid vuln state in ${source}: expected a JSON object`);
  }
  if (data.version !== STATE_VERSION) {
    throw new Error(
      `Invalid vuln state in ${source}: unsupported version ${JSON.stringify(data.version)} (expected ${STATE_VERSION})`,
    );
  }
  if (!isPlainObject(data.seen)) {
    throw new Error(`Invalid vuln state in ${source}: seen must be an object mapping hashes to dates`);
  }
  const seen = {};
  for (const [hash, date] of Object.entries(data.seen)) {
    if (!/^[0-9a-f]+$/.test(hash) || hash.length !== HASH_HEX_LENGTH) {
      throw new Error(`Invalid vuln state in ${source}: malformed hash key ${JSON.stringify(hash)}`);
    }
    if (!isValidCalendarDate(date)) {
      throw new Error(
        `Invalid vuln state in ${source}: hash ${hash} has invalid first-seen date ${JSON.stringify(date)}`,
      );
    }
    seen[hash] = date;
  }
  if (data.updatedAt === null) {
    if (Object.keys(seen).length > 0) {
      throw new Error(`Invalid vuln state in ${source}: updatedAt may be null only when seen is empty`);
    }
  } else if (!isValidTimestamp(data.updatedAt)) {
    throw new Error(
      `Invalid vuln state in ${source}: updatedAt must be a valid ISO timestamp or null for an empty state, got ${JSON.stringify(data.updatedAt)}`,
    );
  }
  return { version: STATE_VERSION, updatedAt: data.updatedAt, seen };
}

/** Parse and validate vuln state JSON text. */
export function parseVulnState(text, source = 'vuln state') {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid vuln state JSON in ${source}: ${error.message}`);
  }
  return validateVulnState(parsed, source);
}

/**
 * Read and validate a vulnerability state file.
 * With `allowMissing: true`, ENOENT returns the initial empty state; a corrupt
 * file still throws (never silently resets). Without it, missing is fatal.
 */
export async function loadVulnState(filePath, { allowMissing = false } = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('loadVulnState requires a state file path');
  }
  let text;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (allowMissing) return createEmptyVulnState({ updatedAt: null });
      throw new Error(`Vuln state file not found: ${filePath}. Refusing to continue with empty history.`);
    }
    throw new Error(`Failed to read vuln state file ${filePath}: ${error.message}`);
  }
  return parseVulnState(text, filePath);
}

/** Serialize a validated state deterministically (sorted keys, trailing newline). */
export function serializeVulnState(state) {
  const normalized = validateVulnState(state, 'vuln state to serialize');
  const sortedSeen = {};
  for (const hash of Object.keys(normalized.seen).sort()) sortedSeen[hash] = normalized.seen[hash];
  return `${JSON.stringify(
    { version: STATE_VERSION, updatedAt: normalized.updatedAt, seen: sortedSeen },
    null,
    2,
  )}\n`;
}

/** Write state atomically (temp file + rename in the same directory). */
export async function saveVulnState(filePath, state) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('saveVulnState requires a state file path');
  }
  const normalized =
    state?.updatedAt === null && isPlainObject(state?.seen) && Object.keys(state.seen).length > 0
      ? { ...state, updatedAt: new Date().toISOString() }
      : state;
  const text = serializeVulnState(normalized);
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    await fs.writeFile(tempPath, text, 'utf8');
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw new Error(`Failed to write vuln state file ${filePath}: ${error.message}`);
  }
}

// Short aliases for callers that prefer `parse` / `save`.
export const parse = parseVulnState;
export const save = saveVulnState;

/** Resolve the state path from NEWS_VULN_STATE_FILE, else <root>/state/vuln-seen.json. */
export function resolveVulnStatePath({ env = process.env, root = ROOT, cwd = process.cwd() } = {}) {
  const override = env?.NEWS_VULN_STATE_FILE;
  if (typeof override === 'string' && override.trim() !== '') {
    const value = override.trim();
    return path.isAbsolute(value) ? path.normalize(value) : path.resolve(cwd, value);
  }
  return path.join(root, DEFAULT_VULN_STATE_FILE);
}

/**
 * Return a new state with every fingerprint of every item recorded under
 * `reportDate`. Existing first-seen dates are preserved; duplicate items/keys
 * are ignored; items that cannot be fingerprinted are counted as `unkeyed`.
 * Never mutates the input state.
 */
export function markVulnsSeen(state, items, reportDate) {
  if (!isValidCalendarDate(reportDate)) {
    throw new Error(`reportDate must be a valid YYYY-MM-DD date, got: ${JSON.stringify(reportDate)}`);
  }
  if (!Array.isArray(items)) throw new TypeError('markVulnsSeen requires items to be an array');
  const base = validateVulnState(state, 'vuln state');
  const seen = { ...base.seen };
  const addedHashes = [];
  let unkeyed = 0;
  for (const item of items) {
    const hashes = vulnHashes(item);
    if (hashes.length === 0) {
      unkeyed += 1;
      continue;
    }
    for (const hash of hashes) {
      if (!Object.prototype.hasOwnProperty.call(seen, hash)) {
        seen[hash] = reportDate;
        addedHashes.push(hash);
      }
    }
  }
  return {
    state: {
      version: STATE_VERSION,
      updatedAt: base.updatedAt ?? (addedHashes.length > 0 ? new Date().toISOString() : null),
      seen,
    },
    addedHashes,
    addedCount: addedHashes.length,
    itemCount: items.length,
    unkeyed,
  };
}

function severityScoreOf(item) {
  const score = item?.severity?.score;
  return typeof score === 'number' && Number.isFinite(score) ? score : null;
}

function exploitationTier(item) {
  const ransomware = String(item?.kev?.knownRansomwareCampaignUse ?? '').toLowerCase();
  if (ransomware === 'known' && (item?.knownExploited === true || item?.kev)) return 2;
  if (item?.knownExploited === true || (item?.kev && typeof item.kev === 'object')) return 1;
  return 0;
}

function hasFixInformation(item) {
  if (typeof item?.remediation === 'string' && item.remediation.trim() !== '') return true;
  if (Array.isArray(item?.affected)) {
    if (item.affected.some((entry) => String(entry?.patchedVersions ?? '').trim() !== '')) return true;
  }
  if (Array.isArray(item?.references)) {
    if (item.references.some((ref) => String(ref?.type ?? '').toLowerCase() === 'patch' && ref?.url)) {
      return true;
    }
  }
  return Boolean(item?.kev && String(item.kev.requiredAction ?? '').trim() !== '');
}

function recencyValue(item) {
  const time = Date.parse(String(item?.publishedAt ?? ''));
  return Number.isFinite(time) ? time : 0;
}

/**
 * Same-run duplicate priority: KEV/ransomware > has CVSS > has fix info >
 * recency. Returns a negative number when `a` should be preferred over `b`.
 */
export function compareVulnPriority(a, b) {
  const tierDiff = exploitationTier(b) - exploitationTier(a);
  if (tierDiff !== 0) return tierDiff;

  const aScore = severityScoreOf(a);
  const bScore = severityScoreOf(b);
  const hasScoreDiff = (bScore !== null ? 1 : 0) - (aScore !== null ? 1 : 0);
  if (hasScoreDiff !== 0) return hasScoreDiff;
  if (aScore !== null && bScore !== null && aScore !== bScore) return bScore - aScore;

  const fixDiff = (hasFixInformation(b) ? 1 : 0) - (hasFixInformation(a) ? 1 : 0);
  if (fixDiff !== 0) return fixDiff;

  const recencyDiff = recencyValue(b) - recencyValue(a);
  if (recencyDiff !== 0) return recencyDiff;

  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
}

function seenHashSet(state) {
  if (state === null || state === undefined) return new Set();
  if (state instanceof Set) return new Set([...state].map(String));
  if (Array.isArray(state)) return new Set(state.map(String));
  if (typeof state === 'object') {
    const source = isPlainObject(state.seen) ? state.seen : state;
    if (Array.isArray(source) || typeof source !== 'object') {
      throw new TypeError('filterNewVulns: state.seen must be an object map of hashes');
    }
    return new Set(Object.keys(source));
  }
  throw new TypeError('filterNewVulns: state must be an object, Set, or array of hashes');
}

/**
 * Filter out already-seen items (any key hash present in state) and same-run
 * duplicates (any key hash already accepted from a higher-priority item).
 *
 * Items are considered in priority order (compareVulnPriority by default), so
 * when two items share a fingerprint the preferred one wins: KEV/ransomware >
 * has CVSS > has fix info > most recent. Returned `items` follow that order.
 * `compare` can be overridden by the collector to keep its broader ranking
 * order (which also includes AI relevance).
 */
export function filterNewVulns(items, state, { compare = compareVulnPriority } = {}) {
  if (!Array.isArray(items)) throw new TypeError('filterNewVulns requires items to be an array');
  if (typeof compare !== 'function') throw new TypeError('filterNewVulns: compare must be a function');
  const seenHashes = seenHashSet(state);
  const runHashes = new Set();
  const decorated = items.map((item, index) => ({ item, index, hashes: vulnHashes(item) }));
  decorated.sort((a, b) => {
    let result = 0;
    try {
      result = Number(compare(a.item, b.item)) || 0;
    } catch {
      result = 0;
    }
    return result !== 0 ? result : a.index - b.index;
  });

  const accepted = [];
  let filteredSeen = 0;
  let filteredSameRun = 0;
  let unkeyed = 0;
  for (const { item, hashes } of decorated) {
    if (hashes.length === 0) {
      unkeyed += 1;
      accepted.push(item);
      continue;
    }
    if (hashes.some((hash) => seenHashes.has(hash))) {
      filteredSeen += 1;
      continue;
    }
    if (hashes.some((hash) => runHashes.has(hash))) {
      filteredSameRun += 1;
      continue;
    }
    for (const hash of hashes) runHashes.add(hash);
    accepted.push(item);
  }
  return { items: accepted, filteredSeen, filteredSameRun, unkeyed };
}

/**
 * Read raw/<date>/vulns.json. `vulns` must be an array; `meta.targetN`, when
 * present, must be an integer equal to vulns.length. Missing/unreadable/invalid
 * raw files throw (never treated as empty).
 */
export async function readVulnRawReport(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new TypeError('readVulnRawReport requires a raw report path');
  }
  let text;
  try {
    text = await fs.readFile(rawPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`Vulnerability raw report not found: ${rawPath}`);
    throw new Error(`Failed to read vulnerability raw report ${rawPath}: ${error.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid vulnerability raw report JSON in ${rawPath}: ${error.message}`);
  }
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid vulnerability raw report in ${rawPath}: expected a JSON object`);
  }
  if (!Array.isArray(raw.vulns)) {
    throw new Error(`Invalid vulnerability raw report in ${rawPath}: "vulns" must be an array`);
  }
  if (raw.meta !== undefined) {
    if (!isPlainObject(raw.meta)) {
      throw new Error(`Invalid vulnerability raw report in ${rawPath}: "meta" must be an object`);
    }
    if (raw.meta.targetN !== undefined) {
      if (!Number.isInteger(raw.meta.targetN) || raw.meta.targetN < 0) {
        throw new Error(`Invalid vulnerability raw report in ${rawPath}: "meta.targetN" must be a non-negative integer`);
      }
      if (raw.meta.targetN !== raw.vulns.length) {
        throw new Error(
          `Invalid vulnerability raw report in ${rawPath}: "meta.targetN" (${raw.meta.targetN}) must equal vulns.length (${raw.vulns.length})`,
        );
      }
    }
  }
  return raw;
}

/**
 * Mark exactly `raw.vulns` as seen in the vulnerability state. Idempotent:
 * a repeated call (or a call with no new keys) leaves the state untouched
 * byte-for-byte. Existing entries that are not in raw.vulns are always kept.
 *
 * Rules:
 *  - missing raw or invalid raw/state -> throw before writing anything
 *  - missing state file -> throw (never auto-initialize / lose history)
 *  - corrupt state file -> throw and never overwrite
 *  - empty state + zero new keys -> throw (refuse to write an empty state)
 *  - dryRun: run every read/validation step and report what would change, but
 *    do not write. Useful for commit-state preflight before mutating state.
 *
 * Returns { addedCount, totalCount, itemCount, changed, filePath, counts,
 *           updatedAt, addedHashes, dryRun }.
 */
export async function commitVulnReport({
  rawPath,
  statePath,
  reportDate,
  now = new Date(),
  dryRun = false,
} = {}) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new TypeError('commitVulnReport requires rawPath');
  }
  if (typeof statePath !== 'string' || statePath.trim() === '') {
    throw new TypeError('commitVulnReport requires statePath');
  }
  if (!isValidCalendarDate(reportDate)) {
    throw new Error(`commitVulnReport: reportDate must be a valid YYYY-MM-DD date, got ${JSON.stringify(reportDate)}`);
  }
  const nowDate = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(nowDate.getTime())) {
    throw new Error('commitVulnReport: now must be a valid Date or timestamp');
  }

  const raw = await readVulnRawReport(rawPath);
  const state = await loadVulnState(statePath);
  const marked = markVulnsSeen(state, raw.vulns, reportDate);
  const rawCounts = isPlainObject(raw.meta?.counts) ? raw.meta.counts : {};
  const counts = { ...rawCounts, vulns: raw.vulns.length };
  const baseResult = {
    itemCount: raw.vulns.length,
    filePath: statePath,
    counts,
    dryRun: Boolean(dryRun),
  };

  if (Object.keys(state.seen).length === 0 && marked.addedCount === 0) {
    throw new Error(
      `Vuln state ${statePath} is empty and raw report ${rawPath} adds no new vulnerability keys; refusing to write an empty state.`,
    );
  }

  if (marked.addedCount === 0) {
    return {
      ...baseResult,
      addedCount: 0,
      totalCount: Object.keys(state.seen).length,
      changed: false,
      updatedAt: state.updatedAt,
      addedHashes: [],
    };
  }

  const nextState = {
    version: STATE_VERSION,
    updatedAt: nowDate.toISOString(),
    seen: marked.state.seen,
  };
  if (!dryRun) {
    await saveVulnState(statePath, nextState);
  }
  return {
    ...baseResult,
    addedCount: marked.addedCount,
    totalCount: Object.keys(nextState.seen).length,
    changed: true,
    updatedAt: nextState.updatedAt,
    addedHashes: marked.addedHashes,
  };
}
