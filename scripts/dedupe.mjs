#!/usr/bin/env node
/**
 * Deterministic normalization, fingerprinting, cross-day dedupe state, and
 * ordered candidate selection shared by collect.mjs and commit-state.mjs.
 *
 * The state file only stores truncated SHA-256 hashes and first-seen dates;
 * URLs and titles never leave memory.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const STATE_VERSION = 1;
export const HASH_BYTES = 16;
export const HASH_HEX_LENGTH = HASH_BYTES * 2;
export const MIN_TITLE_KEY_LENGTH = 10;
export const DEFAULT_STATE_FILE = path.join('state', 'seen.json');
export const PAPER_COMBINED_LIMIT = 20;

const TRACKING_PARAM_NAMES = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'gclsrc',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'twclid',
  'yclid',
  'mkt_tok',
  '_hsenc',
  '_hsmi',
  'vero_conv',
  'vero_id',
  'oly_anon_id',
  'oly_enc_id',
  'rb_clickid',
  's_cid',
  'wickedid',
  '__twitter_impression',
  'guccounter',
  'guce_referrer',
  'guce_referrer_sig',
  'spm',
  'scm',
]);

const GITHUB_RESERVED_OWNERS = new Set([
  'about',
  'collections',
  'codespaces',
  'customer-stories',
  'enterprise',
  'events',
  'explore',
  'features',
  'issues',
  'login',
  'marketplace',
  'new',
  'notifications',
  'orgs',
  'pricing',
  'pulls',
  'readme',
  'search',
  'security',
  'settings',
  'signup',
  'site',
  'sponsors',
  'team',
  'topics',
  'trending',
]);

const MODERN_ARXIV_ID = /^\d{4}\.\d{4,5}$/;
const OLD_ARXIV_ID = /^[a-z-]+(?:\.[a-z]{2})?\/\d{7}$/;

function isTrackingParam(name) {
  const lower = String(name).toLowerCase();
  return lower.startsWith('utm_') || TRACKING_PARAM_NAMES.has(lower);
}

function parseHttpUrl(rawUrl) {
  const input = String(rawUrl ?? '').trim();
  if (!input) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Canonicalize an HTTP(S) URL: lowercase scheme/host, drop credentials and
 * `www.`, strip fragments and tracking params, sort the remaining query
 * parameters, and remove trailing slashes (except the origin root).
 * Returns '' for empty or non-HTTP(S) input.
 */
export function normalizeUrl(rawUrl) {
  const url = parseHttpUrl(rawUrl);
  if (!url) return '';

  url.hash = '';
  url.username = '';
  url.password = '';
  const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (!host) return '';
  url.hostname = host;

  const kept = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (!isTrackingParam(key)) kept.push([key, value]);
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

/**
 * Extract an arXiv paper id from an arXiv or Hugging Face Daily Papers URL.
 * Version suffixes (v1, v2, ...), `.pdf`, and query strings are ignored so
 * both sources produce the same `paper:<id>` key. Returns '' if not a paper URL.
 */
export function paperIdFromUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl ?? '').trim());
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  let rawId = '';

  if (host === 'arxiv.org' || host.endsWith('.arxiv.org')) {
    const match = url.pathname.match(/^\/(?:abs|pdf|html)\/(.+?)\/?$/i);
    if (match) rawId = match[1].replace(/\.pdf$/i, '');
  } else if (host === 'huggingface.co' || host === 'hf.co') {
    const match = url.pathname.match(/^\/papers\/([^/]+)\/?$/i);
    if (match) rawId = match[1];
  }
  if (!rawId) return '';

  const id = rawId.replace(/\.pdf$/i, '').replace(/v\d+$/i, '').toLowerCase();
  if (!MODERN_ARXIV_ID.test(id) && !OLD_ARXIV_ID.test(id)) return '';
  return id;
}

/**
 * Extract a lowercased `owner/repo` pair from a GitHub repository URL.
 * Extra path segments, `.git` suffixes, and git+https / SSH forms are ignored.
 * Returns '' for non-repository GitHub URLs (topics, orgs, ...) and non-GitHub URLs.
 */
export function githubRepoFromUrl(rawUrl) {
  let input = String(rawUrl ?? '').trim();
  if (!input) return '';
  if (/^git@github\.com:/i.test(input)) {
    input = input.replace(/^git@github\.com:/i, 'https://github.com/');
  }
  input = input.replace(/^git\+(?=https?:)/i, '');

  let url;
  try {
    url = new URL(input);
  } catch {
    return '';
  }
  if (!['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol)) return '';
  const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (host !== 'github.com') return '';

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return '';
  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (!owner || !repo) return '';
  if (GITHUB_RESERVED_OWNERS.has(owner.toLowerCase())) return '';
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return '';
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

/**
 * Primary URL fingerprint key:
 *   - `paper:<id>` for arXiv and Hugging Face paper URLs (shared key)
 *   - `github:<owner>/<repo>` for GitHub repositories
 *   - `url:<canonical-url>` otherwise
 * Returns '' when the URL is unusable.
 */
export function urlKey(rawUrl) {
  const paperId = paperIdFromUrl(rawUrl);
  if (paperId) return `paper:${paperId}`;

  const repo = githubRepoFromUrl(rawUrl);
  if (repo) return `github:${repo}`;

  const normalized = normalizeUrl(rawUrl);
  return normalized ? `url:${normalized}` : '';
}

/**
 * Normalize a title for comparison: NFKC, lowercase, strip apostrophes,
 * replace Unicode punctuation/symbols/control chars with spaces, collapse
 * whitespace, and normalize once more at the end. The final NFKC pass makes
 * the result idempotent even when lowercasing exposes combining marks whose
 * canonical order differs from the first pass. CJK punctuation and full-width
 * forms are handled by the Unicode property escapes and NFKC.
 */
export function normalizeTitle(rawTitle) {
  return String(rawTitle ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’`]/gu, '')
    .replace(/[\p{P}\p{S}\p{C}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .normalize('NFKC');
}

/**
 * Title fingerprint key. Only titles whose normalized form has at least
 * MIN_TITLE_KEY_LENGTH (10) Unicode code points are used, to avoid suppressing
 * unrelated short or generic titles. Returns '' when not informative.
 */
export function titleKey(rawTitle) {
  const normalized = normalizeTitle(rawTitle);
  if ([...normalized].length < MIN_TITLE_KEY_LENGTH) return '';
  return `title:${normalized}`;
}

/**
 * True when an item is an aggregate container rather than one candidate.
 * `github-top20` bundles (and any item carrying a non-empty `items` array) are
 * transparent: only their children are deduplicated and recorded in state.
 * In particular an empty `github-top20` bundle has no fingerprint of its own.
 */
export function isAggregateItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  if (item.type === 'github-top20') return true;
  return Array.isArray(item.items) && item.items.length > 0;
}

function collectFingerprintKeys(item, keys, visited) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return;
  if (isAggregateItem(item)) {
    if (visited.has(item)) return;
    visited.add(item);
    if (Array.isArray(item.items)) {
      for (const child of item.items) collectFingerprintKeys(child, keys, visited);
    }
    return;
  }
  const byUrl = urlKey(item.url);
  if (byUrl && !keys.includes(byUrl)) keys.push(byUrl);
  const byTitle = titleKey(item.title);
  if (byTitle && !keys.includes(byTitle)) keys.push(byTitle);
}

/**
 * Return all raw fingerprint keys for an item (URL key plus informative title key).
 * Plain candidates only need `url` and `title`. Aggregate items (`type:
 * 'github-top20'` or a non-empty `items` array) never produce their own
 * title/url keys: the result is the deduplicated union of their children's
 * keys, recursively. An empty aggregate returns [].
 */
export function fingerprintItem(item) {
  const keys = [];
  collectFingerprintKeys(item, keys, new WeakSet());
  return keys;
}

function flattenInto(items, flattened, visited) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (isAggregateItem(item)) {
      if (visited.has(item)) continue;
      visited.add(item);
      flattenInto(Array.isArray(item.items) ? item.items : [], flattened, visited);
      continue;
    }
    flattened.push(item);
  }
}

/**
 * Expand aggregate bundles into their leaf candidates in deterministic order.
 * Plain candidates pass through unchanged. Bundles themselves are never
 * returned, so callers can apply per-item dedupe and limits to GitHub repos
 * inside a `github-top20` bundle without treating the daily bundle as one
 * candidate. An aggregate with no children expands to nothing.
 */
export function flattenCandidateItems(items) {
  const flattened = [];
  flattenInto(items, flattened, new WeakSet());
  return flattened;
}

/**
 * Hash one fingerprint key with SHA-256, truncated to 128 bits (32 hex chars).
 */
export function hashKey(key) {
  return createHash('sha256').update(String(key), 'utf8').digest('hex').slice(0, HASH_HEX_LENGTH);
}

/**
 * Return the unique stored hashes for an item.
 */
export function itemHashes(item) {
  const hashes = [];
  for (const key of fingerprintItem(item)) {
    const hash = hashKey(key);
    if (!hashes.includes(hash)) hashes.push(hash);
  }
  return hashes;
}

/**
 * Create a deduper that checks persistent `seen` hashes first and then
 * same-run hashes. `seen` is the `seen` map from state/seen.json (or a Set /
 * array of hashes). `accept()` combines checking, same-run insertion, and
 * counters; `inspect()` checks without mutating; `add()` inserts an item's
 * keys into the same-run set.
 */
export function createDeduper({ seen = {} } = {}) {
  const seenHashes = new Set();
  if (seen instanceof Set) {
    for (const hash of seen) seenHashes.add(String(hash));
  } else if (Array.isArray(seen)) {
    for (const hash of seen) seenHashes.add(String(hash));
  } else if (seen && typeof seen === 'object') {
    for (const hash of Object.keys(seen)) seenHashes.add(hash);
  } else {
    throw new TypeError('createDeduper: seen must be an object map, Set, or array of hashes');
  }

  const runHashes = new Set();
  const counters = {
    processed: 0,
    accepted: 0,
    filteredSeen: 0,
    filteredSameRun: 0,
    untracked: 0,
  };

  function inspect(item) {
    const hashes = itemHashes(item);
    if (hashes.length === 0) {
      return { status: 'untracked', accepted: true, reason: null, hashes, matchedHash: null };
    }
    const seenMatch = hashes.find((hash) => seenHashes.has(hash));
    if (seenMatch) {
      return { status: 'seen', accepted: false, reason: 'seen', hashes, matchedHash: seenMatch };
    }
    const runMatch = hashes.find((hash) => runHashes.has(hash));
    if (runMatch) {
      return { status: 'same-run', accepted: false, reason: 'same-run', hashes, matchedHash: runMatch };
    }
    return { status: 'new', accepted: true, reason: null, hashes, matchedHash: null };
  }

  function add(itemOrHashes) {
    const hashes = Array.isArray(itemOrHashes) ? itemOrHashes : itemHashes(itemOrHashes);
    const newlyAdded = [];
    for (const hash of hashes) {
      if (!runHashes.has(hash)) {
        runHashes.add(hash);
        newlyAdded.push(hash);
      }
    }
    return newlyAdded;
  }

  function accept(item) {
    const result = inspect(item);
    counters.processed += 1;
    if (result.status === 'seen') {
      counters.filteredSeen += 1;
      return result;
    }
    if (result.status === 'same-run') {
      counters.filteredSameRun += 1;
      return result;
    }
    if (result.status === 'untracked') {
      counters.untracked += 1;
      counters.accepted += 1;
      return result;
    }
    for (const hash of result.hashes) runHashes.add(hash);
    counters.accepted += 1;
    return result;
  }

  return {
    inspect,
    check: inspect,
    add,
    accept,
    hasSeen(item) {
      return itemHashes(item).some((hash) => seenHashes.has(hash));
    },
    hasInRun(item) {
      return itemHashes(item).some((hash) => runHashes.has(hash));
    },
    get stats() {
      return { ...counters };
    },
  };
}

/**
 * Walk `items` in order and select at most `limit` accepted items. Seen and
 * same-run duplicates are skipped without consuming a slot; once `limit`
 * items are selected the loop stops, so items dropped by the limit are not
 * added to the same-run set. This is the shared primitive used for every
 * source in collect.mjs.
 */
export function selectCandidates(deduper, items, { limit = Number.POSITIVE_INFINITY } = {}) {
  if (!deduper || typeof deduper.accept !== 'function') {
    throw new TypeError('selectCandidates requires a deduper');
  }
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Number.POSITIVE_INFINITY;
  const selected = [];
  if (max === 0) return selected;
  // Aggregate bundles are transparent containers: their internal items are
  // deduplicated and selected independently, never the bundle title/url.
  for (const item of flattenCandidateItems(items)) {
    if (selected.length >= max) break;
    const result = deduper.accept(item);
    if (result.accepted) selected.push(item);
  }
  return selected;
}

/**
 * Pure, offline-testable candidate selection for the whole report. It applies
 * one shared deduper in deterministic priority order and only then applies
 * source limits and category caps, so seen/same-run duplicates never consume
 * slots and items dropped by a limit are never added to the same-run set.
 *
 * Priority:
 *   - frontier: Hacker News -> Qiita -> feeds in config order, each capped
 *     after historical + same-run dedupe.
 *   - GitHub: Trending (up to githubTop) -> unseen Search repos fill the rest.
 *   - papers: Hugging Face (up to hfPapers) -> arXiv, with arXiv capped by
 *     min(arxiv limit, remaining combined limit); combined cap 20.
 *
 * `candidates` keys: `feeds` ([{ id, items, limit }]), `hackerNews`, `qiita`,
 * `githubTrending`, `githubSearch`, `hfPapers`, `arxiv`.
 * `limits` keys: `hackerNews`, `qiita`, `githubTop`, `hfPapers`, `arxiv`,
 * `paperCombined` (default PAPER_COMBINED_LIMIT). Missing limits are unlimited.
 */
export function selectReportCandidates(deduper, candidates = {}, limits = {}) {
  if (!deduper || typeof deduper.accept !== 'function') {
    throw new TypeError('selectReportCandidates requires a deduper');
  }
  const {
    feeds = [],
    hackerNews = [],
    qiita = [],
    githubTrending = [],
    githubSearch = [],
    hfPapers = [],
    arxiv = [],
  } = candidates ?? {};
  const {
    hackerNews: hackerNewsLimit = Number.POSITIVE_INFINITY,
    qiita: qiitaLimit = Number.POSITIVE_INFINITY,
    githubTop: githubTopLimit = Number.POSITIVE_INFINITY,
    hfPapers: hfPapersLimit = Number.POSITIVE_INFINITY,
    arxiv: arxivLimit = Number.POSITIVE_INFINITY,
    paperCombined: paperCombinedLimit = PAPER_COMBINED_LIMIT,
  } = limits ?? {};

  const bySource = {};
  const before = deduper.stats;
  function selectForSource(sourceId, items, limit) {
    const sourceBefore = deduper.stats;
    // Expand any aggregate bundle first so limits and dedupe apply to its
    // internal candidates individually.
    const available = flattenCandidateItems(items);
    const selected = selectCandidates(deduper, available, { limit });
    const sourceAfter = deduper.stats;
    bySource[sourceId] = {
      fetched: available.length,
      selected: selected.length,
      filteredSeen: sourceAfter.filteredSeen - sourceBefore.filteredSeen,
      filteredSameRun: sourceAfter.filteredSameRun - sourceBefore.filteredSameRun,
      untracked: sourceAfter.untracked - sourceBefore.untracked,
    };
    return selected;
  }

  const hackerNewsSelected = selectForSource('hacker-news', hackerNews, hackerNewsLimit);
  const qiitaSelected = selectForSource('qiita', qiita, qiitaLimit);
  const feedSelections = (Array.isArray(feeds) ? feeds : []).map((feed) =>
    selectForSource(feed?.id ?? 'feed', feed?.items, feed?.limit),
  );
  const frontier = [...hackerNewsSelected, ...qiitaSelected, ...feedSelections.flat()];

  const githubTrendingSelected = selectForSource('github-trending', githubTrending, githubTopLimit);
  const githubSearchSelected = selectForSource(
    'github-search',
    githubSearch,
    Math.max(0, githubTopLimit - githubTrendingSelected.length),
  );
  const githubTop = [...githubTrendingSelected, ...githubSearchSelected]
    .slice(0, githubTopLimit)
    .map((item, index) => ({ rank: index + 1, ...item }));

  const hfSelected = selectForSource(
    'hf-papers',
    hfPapers,
    Math.min(hfPapersLimit, paperCombinedLimit),
  );
  const arxivSelected = selectForSource(
    'arxiv',
    arxiv,
    Math.min(arxivLimit, Math.max(0, paperCombinedLimit - hfSelected.length)),
  );
  const papers = [...hfSelected, ...arxivSelected];

  const after = deduper.stats;
  const filteredSeen = after.filteredSeen - before.filteredSeen;
  const filteredSameRun = after.filteredSameRun - before.filteredSameRun;
  return {
    frontier,
    githubTop,
    papers,
    stats: {
      filteredSeen,
      filteredSameRun,
      filteredTotal: filteredSeen + filteredSameRun,
      untracked: after.untracked - before.untracked,
      finalCounts: {
        frontier: frontier.length,
        githubTop20: githubTop.length,
        papers: papers.length,
      },
      bySource,
    },
    bySource,
    selections: {
      hackerNews: hackerNewsSelected,
      qiita: qiitaSelected,
      feeds: feedSelections,
      githubTrending: githubTrendingSelected,
      githubSearch: githubSearchSelected,
      hfPapers: hfSelected,
      arxiv: arxivSelected,
    },
  };
}

/**
 * Resolve the state file path: NEWS_STATE_FILE when non-empty (relative paths
 * resolve against `cwd`), otherwise `<root>/state/seen.json`.
 */
export function resolveStatePath({ env = process.env, root = ROOT, cwd = process.cwd() } = {}) {
  const override = env?.NEWS_STATE_FILE;
  if (typeof override === 'string' && override.trim() !== '') {
    const value = override.trim();
    return path.isAbsolute(value) ? path.normalize(value) : path.resolve(cwd, value);
  }
  return path.join(root, DEFAULT_STATE_FILE);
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
 * Validate a parsed state object. Throws a descriptive Error on any structural
 * or entry-level corruption (never silently resets).
 */
export function validateSeenState(data, source = 'seen state') {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`Invalid seen state in ${source}: expected a JSON object`);
  }
  if (data.version !== STATE_VERSION) {
    throw new Error(
      `Invalid seen state in ${source}: unsupported version ${JSON.stringify(data.version)} (expected ${STATE_VERSION})`,
    );
  }
  if (!isValidTimestamp(data.updatedAt)) {
    throw new Error(
      `Invalid seen state in ${source}: updatedAt must be a valid ISO timestamp, got ${JSON.stringify(data.updatedAt)}`,
    );
  }
  if (!data.seen || typeof data.seen !== 'object' || Array.isArray(data.seen)) {
    throw new Error(`Invalid seen state in ${source}: seen must be an object mapping hashes to dates`);
  }
  const seen = {};
  for (const [hash, date] of Object.entries(data.seen)) {
    if (!/^[0-9a-f]+$/.test(hash) || hash.length !== HASH_HEX_LENGTH) {
      throw new Error(`Invalid seen state in ${source}: malformed hash key ${JSON.stringify(hash)}`);
    }
    if (!isValidCalendarDate(date)) {
      throw new Error(`Invalid seen state in ${source}: hash ${hash} has invalid first-seen date ${JSON.stringify(date)}`);
    }
    seen[hash] = date;
  }
  return { version: STATE_VERSION, updatedAt: data.updatedAt, seen };
}

/**
 * Parse and validate state JSON text. `source` is only used in error messages.
 */
export function parseSeenState(text, source = 'seen state') {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid seen state JSON in ${source}: ${error.message}`);
  }
  return validateSeenState(parsed, source);
}

/**
 * Read and validate a state file. A missing or corrupt file fails clearly
 * instead of resetting history to empty.
 */
export async function loadSeenState(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('loadSeenState requires a state file path');
  }
  let text;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`Seen state file not found: ${filePath}. Refusing to continue with empty history.`);
    }
    throw new Error(`Failed to read seen state file ${filePath}: ${error.message}`);
  }
  return parseSeenState(text, filePath);
}

/**
 * Validate a state and serialize it with deterministically sorted `seen` keys
 * and a trailing newline.
 */
export function serializeSeenState(state) {
  const normalized = validateSeenState(state, 'state to serialize');
  const sortedSeen = {};
  for (const hash of Object.keys(normalized.seen).sort()) {
    sortedSeen[hash] = normalized.seen[hash];
  }
  return `${JSON.stringify(
    { version: STATE_VERSION, updatedAt: normalized.updatedAt, seen: sortedSeen },
    null,
    2,
  )}\n`;
}

/**
 * Write state atomically (temp file + rename in the same directory) after
 * validation and deterministic serialization.
 */
export async function saveSeenState(filePath, state) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('saveSeenState requires a state file path');
  }
  const text = serializeSeenState(state);
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await fs.writeFile(tempPath, text, 'utf8');
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw new Error(`Failed to write seen state file ${filePath}: ${error.message}`);
  }
}

/**
 * Build a validated state object, defaulting to an empty history.
 */
export function createEmptyState({ updatedAt = new Date().toISOString(), seen = {} } = {}) {
  return validateSeenState({ version: STATE_VERSION, updatedAt, seen }, 'new state');
}

/**
 * Return a new state with every key of every item recorded under `reportDate`.
 * Existing first-seen dates are preserved; duplicate items/keys are ignored.
 * Never mutates the input state. Aggregate items contribute the union of their
 * internal items' keys via `itemHashes`; the bundle's own title/url are never
 * recorded. Items with no usable URL/title are counted as `unkeyed` and cannot
 * be recorded.
 */
export function markItemsSeen(state, items, reportDate) {
  if (!isValidCalendarDate(reportDate)) {
    throw new Error(`reportDate must be a valid YYYY-MM-DD date, got: ${JSON.stringify(reportDate)}`);
  }
  if (!Array.isArray(items)) throw new TypeError('markItemsSeen requires items to be an array');
  const base = validateSeenState(state, 'seen state');
  const seen = { ...base.seen };
  const addedHashes = [];
  let unkeyed = 0;

  for (const item of items) {
    const hashes = itemHashes(item);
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
    state: { version: STATE_VERSION, updatedAt: base.updatedAt, seen },
    addedHashes,
    addedCount: addedHashes.length,
    itemCount: items.length,
    unkeyed,
  };
}

/**
 * Load state, mark `items` as seen under `reportDate`, and save only when new
 * hashes were added. A no-op run leaves the state file byte-for-byte unchanged
 * (including updatedAt), making repeated runs idempotent.
 */
export async function commitSeenItems({ statePath, items, reportDate, now = new Date() } = {}) {
  if (typeof statePath !== 'string' || statePath.trim() === '') {
    throw new TypeError('commitSeenItems requires statePath');
  }
  if (!Array.isArray(items)) throw new TypeError('commitSeenItems requires items to be an array');
  const nowDate = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(nowDate.getTime())) {
    throw new Error('commitSeenItems: now must be a valid Date or timestamp');
  }

  const state = await loadSeenState(statePath);
  const marked = markItemsSeen(state, items, reportDate);

  if (marked.addedCount === 0) {
    return {
      changed: false,
      addedCount: 0,
      totalCount: Object.keys(state.seen).length,
      updatedAt: state.updatedAt,
      itemCount: marked.itemCount,
      unkeyed: marked.unkeyed,
      addedHashes: [],
    };
  }

  const nextState = { version: STATE_VERSION, updatedAt: nowDate.toISOString(), seen: marked.state.seen };
  await saveSeenState(statePath, nextState);
  return {
    changed: true,
    addedCount: marked.addedCount,
    totalCount: Object.keys(nextState.seen).length,
    updatedAt: nextState.updatedAt,
    itemCount: marked.itemCount,
    unkeyed: marked.unkeyed,
    addedHashes: marked.addedHashes,
  };
}

/**
 * Read raw/<REPORT_DATE>/raw.json and validate the three final candidate arrays.
 * Supports both v1 raw files (`githubTop20` holding plain repository entries)
 * and v2 raw files (`schemaVersion: 2`, `githubTop20` holding zero or one
 * `github-top20` bundle). Extra fields such as `schemaVersion` and
 * `meta.targetN` are preserved untouched.
 */
export async function readRawReport(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new TypeError('readRawReport requires a raw report path');
  }
  let text;
  try {
    text = await fs.readFile(rawPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`Raw report not found: ${rawPath}`);
    throw new Error(`Failed to read raw report ${rawPath}: ${error.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid raw report JSON in ${rawPath}: ${error.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid raw report in ${rawPath}: expected a JSON object`);
  }
  for (const field of ['frontier', 'githubTop20', 'papers']) {
    if (!Array.isArray(raw[field])) {
      throw new Error(`Invalid raw report in ${rawPath}: "${field}" must be an array`);
    }
  }
  return raw;
}

/**
 * Mark exactly the final candidates actually sent to the model
 * (`frontier`, `githubTop20`, `papers` from raw.json) as seen. Anything not in
 * these arrays (filtered candidates, items dropped by limits) is not marked.
 * For v2 raw files, `githubTop20` bundles contribute only their internal
 * repository items' hashes; the daily bundle's own title/url are never stored.
 */
export async function commitRawReport({ rawPath, statePath, reportDate, now = new Date() } = {}) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new TypeError('commitRawReport requires rawPath');
  }
  if (typeof statePath !== 'string' || statePath.trim() === '') {
    throw new TypeError('commitRawReport requires statePath');
  }
  const raw = await readRawReport(rawPath);
  const items = [...raw.frontier, ...raw.githubTop20, ...raw.papers];
  const result = await commitSeenItems({ statePath, items, reportDate, now });
  return {
    ...result,
    counts: {
      frontier: raw.frontier.length,
      githubTop20: raw.githubTop20.length,
      papers: raw.papers.length,
    },
  };
}
