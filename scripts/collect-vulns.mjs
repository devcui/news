#!/usr/bin/env node
/**
 * Collect up to 50 unseen high-severity vulnerability candidates for the daily
 * report's "漏洞情报" section and write raw/<date>/vulns.{json,md}.
 *
 * Sources (rolling window: REPORT_DATE - VULN_LOOKBACK_DAYS .. REPORT_DATE UTC):
 *   - CISA KEV feed (dateAdded in window)
 *   - NVD API 2.0 CVEs published in window (CVSS v3 HIGH + CRITICAL queries)
 *   - GitHub Global Security Advisories published in window
 *
 * This script NEVER writes dedupe state. Run commit-state (which calls
 * commitVulnReport from vuln-dedupe.mjs) only after the daily report succeeds.
 *
 * Environment:
 *   REPORT_DATE             YYYY-MM-DD; defaults to today in Asia/Shanghai
 *   NEWS_VULN_STATE_FILE    defaults to <root>/state/vuln-seen.json (read only here)
 *   VULN_LOOKBACK_DAYS      default 7 (window starts REPORT_DATE - days)
 *   GITHUB_TOKEN            optional GitHub API token
 *   NVD_API_KEY             optional NVD API key (shorter polite delay)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_VULN_STATE_FILE,
  filterNewVulns,
  hashVulnKey,
  loadVulnState,
  resolveVulnStatePath,
  vulnHashes,
  vulnKeys,
} from './vuln-dedupe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const TARGET_VULNS = 50;
export const DEFAULT_LOOKBACK_DAYS = 7;
export const MAX_AI_VULNS = 30;
export const MIN_NON_AI_VULNS = 20;
export const DEFAULT_RESERVE_VULNS = 20;
export const REQUEST_TIMEOUT_MS = 35_000;
export const TOTAL_BUDGET_MS = 270_000;
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';
export const MAX_CONTENT_CHARS = 2000;
export const USER_AGENT = 'ai-news-daily/1.0 (https://github.com/devcui/news)';
export const KEV_URL =
  'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
export const KEV_CATALOG_URL = 'https://www.cisa.gov/known-exploited-vulnerabilities-catalog';
export const NVD_API_URL = 'https://services.nvd.nist.gov/rest/json/cves/2.0';
export const GHSA_API_URL = 'https://api.github.com/advisories';
export const NVD_DETAIL_BASE = 'https://nvd.nist.gov/vuln/detail/';

const SOURCE_ORDER = ['kev', 'nvd', 'ghsa'];
const CVE_ID_RE = /^CVE-\d{4}-\d{4,}$/i;
const GHSA_ID_RE = /^GHSA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/i;

// ---------------------------------------------------------------------------
// Small generic helpers
// ---------------------------------------------------------------------------

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanInline(value) {
  return String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function cleanContent(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** Truncate to at most `max` UTF-16 units without leaving a dangling surrogate. */
export function truncateContent(value, max = MAX_CONTENT_CHARS) {
  const text = cleanContent(value);
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.trimEnd();
}

export function isValidReportDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function assertReportDate(value, label = 'REPORT_DATE') {
  if (!isValidReportDate(value)) {
    throw new Error(`${label} must be a valid YYYY-MM-DD calendar date, got: ${JSON.stringify(value)}`);
  }
  return value;
}

export function reportDateIn(timeZone, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const pick = (type) => parts.find((part) => part.type === type)?.value;
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

export function addDays(dateStr, days) {
  const date = new Date(`${dateStr}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/**
 * Rolling window for REPORT_DATE: starts at REPORT_DATE - lookbackDays
 * 00:00:00.000 UTC and ends at REPORT_DATE 23:59:59.999 UTC. With the default
 * lookback 7, report date 2026-12-30 covers 2026-12-23T00:00:00.000Z through
 * 2026-12-30T23:59:59.999Z (matching the NVD/KEV/GHSA query bounds).
 */
export function computeWindow(reportDate, lookbackDays = DEFAULT_LOOKBACK_DAYS) {
  assertReportDate(reportDate);
  const days = Number(lookbackDays);
  if (!Number.isInteger(days) || days < 1 || days > 60) {
    throw new Error(`VULN_LOOKBACK_DAYS must be an integer between 1 and 60, got: ${JSON.stringify(lookbackDays)}`);
  }
  const fromDate = addDays(reportDate, -days);
  const from = `${fromDate}T00:00:00.000Z`;
  const to = `${reportDate}T23:59:59.999Z`;
  return {
    fromDate,
    toDate: reportDate,
    from,
    to,
    fromMs: Date.parse(from),
    toMs: Date.parse(to),
    nvdStart: `${fromDate}T00:00:00.000+00:00`,
    nvdEnd: `${reportDate}T23:59:59.999+00:00`,
  };
}

/** Parse NVD's zone-less timestamps as UTC (and canonicalize all to ISO Z). */
export function normalizeTimestamp(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw}Z`;
  const time = Date.parse(withZone);
  return Number.isFinite(time) ? new Date(time).toISOString() : '';
}

export function isTimestampInWindow(value, window) {
  const iso = normalizeTimestamp(value);
  if (!iso) return false;
  const time = Date.parse(iso);
  return time >= window.fromMs && time <= window.toMs;
}

export function isDateInWindow(value, window) {
  const raw = String(value ?? '').trim();
  if (!isValidReportDate(raw)) return false;
  return raw >= window.fromDate && raw <= window.toDate;
}

function normalizeSeverityLevel(level) {
  const value = String(level ?? '').trim().toUpperCase();
  if (value === 'MEDIUM') return 'MODERATE';
  if (['CRITICAL', 'HIGH', 'MODERATE', 'LOW', 'UNKNOWN'].includes(value)) return value;
  return '';
}

/** CVSS v3 band from a numeric score. */
export function severityLevelFromScore(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '';
  if (score >= 9) return 'CRITICAL';
  if (score >= 7) return 'HIGH';
  if (score >= 4) return 'MODERATE';
  if (score > 0) return 'LOW';
  return 'UNKNOWN';
}

function nvdDetailUrl(cveId) {
  return `${NVD_DETAIL_BASE}${encodeURIComponent(String(cveId || '').trim())}`;
}

function isHttpUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function deriveTitle(text, fallback = '') {
  const flat = cleanInline(text);
  if (!flat) return fallback;
  const head = flat.slice(0, 200);
  const dot = head.indexOf('. ');
  let title = dot >= 20 ? head.slice(0, dot) : head.slice(0, 160);
  title = title.replace(/[.;:,]+$/u, '').trim();
  return title || fallback;
}

function uniqueStrings(values) {
  const out = [];
  for (const value of values) {
    const item = String(value ?? '').trim();
    if (item && !out.includes(item)) out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------------------
// AI relevance detection
// ---------------------------------------------------------------------------

// Ordered from specific products/frameworks to broader contextual phrases.
// "agent" and "model" only match in an AI/ML context so generic advisories
// (e.g. "user agent", "model number") are not mislabeled.
const AI_RULES = [
  {
    label: 'AI product/framework',
    regex:
      /\b(?:openai|anthropic|deepseek|huggingface|hugging face|langchain|llamaindex|ollama|vllm|sglang|pytorch|tensorflow|litellm|transformers|sentence-transformers|chatgpt|claude|gemini|gradio|mlflow|onnxruntime|torch|llama(?:[-.]?\d+)?|mistral|cohere|open-webui|flowise|dify|localai|text-generation-webui|gpt4all|llamafile)\b/i,
  },
  {
    label: 'AI/LLM term',
    regex:
      /\b(?:artificial intelligence|generative ai|genai|machine learning|deep learning|neural networks?|large language models?|foundation models?|language models?|llms?|gpt(?:-[a-z0-9][a-z0-9.-]*)?|ai agents?|agentic ai|retrieval[- ]augmented generation|rag|model context protocol|ai models?|ai-powered|ai powered|ai assistant|ai chatbot|ai inference|ai training|ai safety|ai alignment|ai gateway|ai proxy|ai coding|ai infrastructure|ai platform|ai service|prompt injection|fine-?tuning|pre-?trained)\b/i,
  },
  { label: 'AI', regex: /\bai\b|\ba\.i\./i },
  {
    label: 'AI model context',
    regex:
      /\b(?:language|foundation|machine learning|deep learning|neural|llm|ai|generative|pretrained|pre-trained|transformer|diffusion|embedding|vision|multimodal|chat)\s+models?\b/i,
  },
  {
    label: 'AI agent context',
    regex:
      /\b(?:ai|llm|autonomous|coding|software|browser|voice|chat|cua|computer-use)\s+agents?\b|\bagent(?:s|ic)?\s+(?:framework|platform|runtime|sdk|gateway|orchestration|memory|toolkit)\b|\b(?:ai|llm)[^.\n]{0,40}\bagents?\b/i,
  },
  {
    label: 'model serving/training',
    regex:
      /\b(?:model|llm)\s+(?:serving|inference|weights|training|fine-?tuning|hub|registry|gallery|artifacts?|context protocol|checkpoint|runtime|server|api|deployment)\b|\bmodel-?(?:serving|inference|training)\b/i,
  },
  {
    label: 'Chinese AI term',
    regex: /大模型|大语言模型|人工智能|生成式|智能体|机器学习|深度学习|神经网络|检索增强|提示词|微调|模型训练|模型推理/u,
  },
];

// Security advisories often credit an AI tool or "LLM code review agent" as
// the finder (e.g. Linux kernel fixes). That is attribution, not an AI-related
// product, so those sentences are ignored when matching advisory text.
const AI_CREDIT_PATTERNS = [
  /\b(?:found|discovered|identified|detected|reported|spotted|uncovered)\b[^.!?]{0,120}?\b(?:by|with|using|via)\b[^.!?]{0,100}?\b(?:ai|llm|claude|gpt|chatgpt|gemini|copilot)\b/i,
  /\b(?:with the help of|with assistance from|assistance from|help from|thanks to)\b[^.!?]{0,80}?\b(?:ai|llm|claude|gpt|chatgpt|gemini|copilot)\b/i,
  /\bclaude code\b/i,
  /\b(?:ai|llm) code review\b/i,
];

function stripAiCreditSentences(text) {
  return String(text ?? '')
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !AI_CREDIT_PATTERNS.some((pattern) => pattern.test(sentence)))
    .join(' ');
}

function aiSearchFields(item) {
  const affectedText = asArray(item?.affected)
    .map((entry) =>
      [entry?.vendor, entry?.product, entry?.ecosystem].filter((value) => cleanInline(value)).join(' '),
    )
    .filter(Boolean)
    .join('; ');
  return [
    { name: 'title', text: cleanInline(item?.title) },
    { name: 'affected', text: affectedText },
    { name: 'content', text: stripAiCreditSentences(cleanInline(item?.content ?? item?.summary)) },
  ];
}

/**
 * Detect AI relevance from title, affected vendor/product/ecosystem, and the
 * advisory text. Returns { aiRelated, aiEvidence } where aiEvidence is a short
 * sentence quoting the matched keyword and surrounding context.
 */
export function detectAiRelevance(item) {
  if (!isPlainObject(item)) return { aiRelated: false, aiEvidence: '' };
  const fields = aiSearchFields(item);
  for (const rule of AI_RULES) {
    for (const field of fields) {
      if (!field.text) continue;
      const flags = rule.regex.flags.includes('g') ? rule.regex.flags : `${rule.regex.flags}g`;
      const matcher = new RegExp(rule.regex.source, flags);
      const match = matcher.exec(field.text);
      if (!match) continue;
      const start = Math.max(0, match.index - 50);
      const end = Math.min(field.text.length, match.index + match[0].length + 70);
      const snippet = field.text.slice(start, end).trim();
      const prefix = start > 0 ? '…' : '';
      const suffix = end < field.text.length ? '…' : '';
      const evidence = `Matched "${match[0]}" (${rule.label}) in ${field.name}: "${prefix}${snippet}${suffix}"`;
      return { aiRelated: true, aiEvidence: evidence.slice(0, 260) };
    }
  }
  return { aiRelated: false, aiEvidence: '' };
}

// ---------------------------------------------------------------------------
// Quality gate, ranking and AI quota
// ---------------------------------------------------------------------------

function severityInfo(item) {
  const severity = isPlainObject(item?.severity) ? item.severity : {};
  const score =
    typeof severity.score === 'number' && Number.isFinite(severity.score) ? severity.score : null;
  const level = normalizeSeverityLevel(severity.level) || 'UNKNOWN';
  return { score, level };
}

function hasProductAndVersionInfo(item) {
  for (const entry of asArray(item?.affected)) {
    if (!isPlainObject(entry)) continue;
    const hasProduct = Boolean(cleanInline(entry.product) || cleanInline(entry.ecosystem));
    const hasVersion = Boolean(cleanInline(entry.versions) || cleanInline(entry.patchedVersions));
    if (hasProduct && hasVersion) return true;
  }
  return false;
}

function hasAdvisoryOrPatchLink(item) {
  if (isHttpUrl(item?.advisoryUrl) || isHttpUrl(item?.url)) return true;
  return asArray(item?.references).some(
    (ref) =>
      isHttpUrl(ref?.url) && ['advisory', 'patch'].includes(String(ref?.type ?? '').toLowerCase()),
  );
}

/**
 * Quality gate:
 *  - KEV / known-exploited items always qualify
 *  - otherwise CVSS >= 7 (or a HIGH/CRITICAL qualitative rating when no score),
 *    product/version information, and at least one advisory or patch link
 * No lower-threshold fallback; a shortfall is reported instead.
 */
export function isQualifiedVuln(item) {
  if (!isPlainObject(item)) return false;
  if (item.knownExploited === true || (isPlainObject(item.kev) && item.kev)) return true;
  const { score, level } = severityInfo(item);
  const highEnough = score !== null ? score >= 7 : level === 'CRITICAL' || level === 'HIGH';
  if (!highEnough) return false;
  if (!hasProductAndVersionInfo(item)) return false;
  return hasAdvisoryOrPatchLink(item);
}

function exploitationTier(item) {
  const ransomware = String(item?.kev?.knownRansomwareCampaignUse ?? '').toLowerCase();
  if (ransomware === 'known' && (item?.knownExploited === true || item?.kev)) return 2;
  if (item?.knownExploited === true || (isPlainObject(item?.kev) && item.kev)) return 1;
  return 0;
}

function hasPatchInfo(item) {
  if (typeof item?.remediation === 'string' && item.remediation.trim() !== '') return true;
  if (asArray(item?.affected).some((entry) => cleanInline(entry?.patchedVersions))) return true;
  if (
    asArray(item?.references).some(
      (ref) => String(ref?.type ?? '').toLowerCase() === 'patch' && isHttpUrl(ref?.url),
    )
  ) {
    return true;
  }
  return Boolean(item?.kev && cleanInline(item.kev.requiredAction));
}

function recencyMs(item) {
  const time = Date.parse(String(item?.publishedAt ?? ''));
  return Number.isFinite(time) ? time : 0;
}

/**
 * Main ranking: KEV/ransomware exploitation > CVSS score > AI relevance >
 * patch/fix availability > recency. Deterministic id tie-break.
 */
export function compareVulns(a, b) {
  const tierDiff = exploitationTier(b) - exploitationTier(a);
  if (tierDiff !== 0) return tierDiff;

  const aScore = severityInfo(a).score;
  const bScore = severityInfo(b).score;
  const aSortScore = aScore === null ? -1 : aScore;
  const bSortScore = bScore === null ? -1 : bScore;
  if (aSortScore !== bSortScore) return bSortScore - aSortScore;

  const aiDiff = (b?.aiRelated ? 1 : 0) - (a?.aiRelated ? 1 : 0);
  if (aiDiff !== 0) return aiDiff;

  const patchDiff = (hasPatchInfo(b) ? 1 : 0) - (hasPatchInfo(a) ? 1 : 0);
  if (patchDiff !== 0) return patchDiff;

  const recencyDiff = recencyMs(b) - recencyMs(a);
  if (recencyDiff !== 0) return recencyDiff;

  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
}

export function sortVulns(items) {
  return [...items].sort(compareVulns);
}

/**
 * Apply the AI/non-AI seat split to an already-sorted list:
 *  - when at least 20 non-AI items qualify, non-AI keeps at least 20 seats and
 *    AI is capped at 30 (so AI can never crowd out general high-severity items)
 *  - when fewer than 20 non-AI items qualify, AI may fill the remaining seats
 *  - total never exceeds `target`; no item below the quality gate is added
 */
export function selectFinalVulns(
  sortedItems,
  {
    target = TARGET_VULNS,
    maxAi = MAX_AI_VULNS,
    minNonAi = MIN_NON_AI_VULNS,
    reserveLimit = DEFAULT_RESERVE_VULNS,
  } = {},
) {
  const items = asArray(sortedItems);
  const nonAi = items.filter((item) => !item?.aiRelated);
  const ai = items.filter((item) => item?.aiRelated);
  const aiCap =
    nonAi.length < minNonAi
      ? Math.max(0, target - nonAi.length)
      : Math.min(maxAi, Math.max(0, target - minNonAi));
  const aiTake = ai.slice(0, Math.min(aiCap, target));
  const nonAiTake = nonAi.slice(0, Math.max(0, target - aiTake.length));
  const chosen = new Set([...aiTake, ...nonAiTake]);
  const selected = items.filter((item) => chosen.has(item));

  // Keep sorted, qualified, unselected candidates as fallback reserves for
  // downstream audits. Exclude duplicates of selected entries and duplicates
  // among reserves (by reference, vulnerability hash, and id). Reserves are
  // capped by `reserveLimit` (default 20) and never enter the seen state.
  const parsedLimit = Math.floor(Number(reserveLimit));
  const limit = Number.isFinite(parsedLimit) ? Math.max(0, parsedLimit) : DEFAULT_RESERVE_VULNS;
  const selectedIds = new Set(
    selected.filter((item) => item?.id != null).map((item) => String(item.id)),
  );
  const selectedHashes = new Set(selected.flatMap((item) => vulnHashes(item)));
  const reserveRefs = new Set();
  const reserveIds = new Set();
  const reserveHashes = new Set();
  const reserves = [];
  if (limit > 0) {
    for (const item of items) {
      if (chosen.has(item) || reserveRefs.has(item)) continue;
      const hashes = vulnHashes(item);
      if (hashes.some((hash) => selectedHashes.has(hash) || reserveHashes.has(hash))) continue;
      const id = item?.id == null ? null : String(item.id);
      if (id !== null && (selectedIds.has(id) || reserveIds.has(id))) continue;
      reserves.push(item);
      reserveRefs.add(item);
      if (id !== null) reserveIds.add(id);
      for (const hash of hashes) reserveHashes.add(hash);
      if (reserves.length >= limit) break;
    }
  }
  return {
    selected,
    aiCount: aiTake.length,
    nonAiCount: nonAiTake.length,
    reserves,
  };
}

// ---------------------------------------------------------------------------
// HTTP with timeout, one retry, and a global time budget
// ---------------------------------------------------------------------------

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function errorMessage(error) {
  return cleanInline(error?.message || error || 'unknown error');
}

/**
 * Fetch JSON with a per-request timeout (default 35s), at most one retry for
 * transient failures (network/timeout/408/425/429/5xx), and an overall deadline.
 */
export async function fetchJson(
  url,
  {
    fetchImpl = globalThis.fetch,
    headers = {},
    timeoutMs = REQUEST_TIMEOUT_MS,
    retries = 1,
    retryDelayMs = 1500,
    sleep = defaultSleep,
    deadlineAt = Date.now() + TOTAL_BUDGET_MS,
    label = 'request',
  } = {},
) {
  if (typeof fetchImpl !== 'function') throw new Error(`${label}: fetch is not available in this runtime`);
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) {
      const remainingBeforeSleep = deadlineAt - Date.now();
      if (remainingBeforeSleep <= 0) break;
      await sleep(Math.min(retryDelayMs, remainingBeforeSleep));
    }
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      lastError = lastError || new Error(`${label}: total time budget exhausted`);
      break;
    }
    const attemptTimeout = Math.max(1, Math.min(timeoutMs, remaining));
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(attemptTimeout),
      });
    } catch (error) {
      const name = error?.name || '';
      const detail =
        name === 'TimeoutError' || name === 'AbortError'
          ? `request timed out after ${attemptTimeout}ms`
          : `request failed: ${errorMessage(error)}`;
      lastError = new Error(`${label}: ${detail}`);
      continue;
    }
    if (!response?.ok) {
      const status = Number(response?.status) || 0;
      let snippet = '';
      try {
        if (typeof response?.text === 'function') snippet = cleanInline(await response.text()).slice(0, 200);
      } catch {
        snippet = '';
      }
      lastError = new Error(`${label}: HTTP ${status}${snippet ? ` (${snippet})` : ''}`);
      const retryable = status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
      if (!retryable) throw lastError;
      continue;
    }
    try {
      return await response.json();
    } catch (error) {
      lastError = new Error(`${label}: invalid JSON response: ${errorMessage(error)}`);
      continue;
    }
  }
  throw lastError || new Error(`${label}: request failed`);
}

// ---------------------------------------------------------------------------
// CISA KEV
// ---------------------------------------------------------------------------

/** Parse KEV entries whose dateAdded falls inside the window. */
export function parseKevFeed(data, window) {
  const list = Array.isArray(data?.vulnerabilities) ? data.vulnerabilities : null;
  if (!list) throw new Error('KEV response missing "vulnerabilities" array');
  const byCve = new Map();
  for (const entry of list) {
    if (!isPlainObject(entry)) continue;
    const cveId = cleanInline(entry.cveID || entry.cveId).toUpperCase();
    const dateAdded = cleanInline(entry.dateAdded);
    if (!cveId || !isDateInWindow(dateAdded, window)) continue;
    if (byCve.has(cveId)) continue;
    const kev = {
      dateAdded,
      dueDate: cleanInline(entry.dueDate),
      knownRansomwareCampaignUse: cleanInline(entry.knownRansomwareCampaignUse),
      requiredAction: cleanInline(entry.requiredAction),
    };
    const content = truncateContent(entry.shortDescription ?? '');
    const advisoryUrl = nvdDetailUrl(cveId);
    const vendor = cleanInline(entry.vendorProject);
    const product = cleanInline(entry.product);
    const title = cleanInline(entry.vulnerabilityName) || deriveTitle(content, cveId);
    byCve.set(cveId, {
      source: 'kev',
      cveId,
      ghsaId: '',
      aliases: [],
      title,
      url: advisoryUrl,
      advisoryUrl,
      publishedAt: normalizeTimestamp(dateAdded),
      content,
      summary: content,
      severity: { level: 'UNKNOWN', score: null, vector: '', source: '' },
      kev,
      cisa: null,
      knownExploited: true,
      affected: vendor || product ? [{ vendor, product, ecosystem: '', versions: '', patchedVersions: '' }] : [],
      cwe: [],
      remediation: kev.requiredAction,
      references: [{ url: KEV_CATALOG_URL, type: 'advisory' }],
    });
  }
  return [...byCve.values()].sort((a, b) => a.cveId.localeCompare(b.cveId));
}

export async function fetchKevCandidates({
  window,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  deadlineAt = Date.now() + TOTAL_BUDGET_MS,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  try {
    const data = await fetchJson(KEV_URL, {
      fetchImpl,
      sleep,
      deadlineAt,
      timeoutMs,
      label: 'KEV',
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      retries: 1,
      retryDelayMs: 1200,
    });
    const items = parseKevFeed(data, window);
    return { items, status: 'ok', error: '' };
  } catch (error) {
    return { items: [], status: 'failed', error: errorMessage(error) };
  }
}

// ---------------------------------------------------------------------------
// NVD API 2.0
// ---------------------------------------------------------------------------

/** Build one NVD CVE API query with ISO-8601 millisecond + timezone bounds. */
export function buildNvdUrl({ window, severity, startIndex = 0, resultsPerPage = 2000 }) {
  const params = new URLSearchParams({
    pubStartDate: window.nvdStart,
    pubEndDate: window.nvdEnd,
    resultsPerPage: String(resultsPerPage),
    startIndex: String(startIndex),
    cvssV3Severity: severity,
  });
  return `${NVD_API_URL}?${params.toString()}`;
}

function pickEnglishDescription(descriptions) {
  const entries = asArray(descriptions).filter((entry) => isPlainObject(entry) && cleanInline(entry.value));
  const english = entries.find((entry) => String(entry.lang ?? '').toLowerCase() === 'en');
  const englishVariant = entries.find((entry) => String(entry.lang ?? '').toLowerCase().startsWith('en'));
  const chosen = english || englishVariant || entries[0];
  return chosen ? String(chosen.value) : '';
}

function pickNvdCvss(cve) {
  const metrics = isPlainObject(cve?.metrics) ? cve.metrics : {};
  for (const key of ['cvssMetricV31', 'cvssMetricV30']) {
    const parsed = [];
    for (const metric of asArray(metrics[key])) {
      if (!isPlainObject(metric)) continue;
      const data = isPlainObject(metric.cvssData) ? metric.cvssData : {};
      const score = Number(data.baseScore);
      if (!Number.isFinite(score)) continue;
      parsed.push({
        score,
        vector: cleanInline(data.vectorString),
        baseLevel: normalizeSeverityLevel(data.baseSeverity),
        type: String(metric.type ?? '').toLowerCase(),
      });
    }
    if (parsed.length === 0) continue;
    const primary = parsed.filter((entry) => entry.type === 'primary');
    const pool = primary.length > 0 ? primary : parsed;
    pool.sort((a, b) => b.score - a.score);
    const chosen = pool[0];
    return {
      level: severityLevelFromScore(chosen.score) || chosen.baseLevel || 'UNKNOWN',
      score: chosen.score,
      vector: chosen.vector,
      source: 'nvd',
    };
  }
  return { level: 'UNKNOWN', score: null, vector: '', source: '' };
}

function parseCpeCriteria(criteria) {
  const raw = String(criteria ?? '').trim();
  if (!/^cpe:2\.3:/i.test(raw)) return null;
  const parts = [];
  let current = '';
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char === '\\' && index + 1 < raw.length) {
      current += raw[index + 1];
      index += 1;
    } else if (char === ':') {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);
  if (parts.length < 6) return null;
  const cleanPart = (value) => {
    const text = String(value ?? '').trim();
    return text === '*' || text === '-' ? '' : text;
  };
  const vendor = cleanPart(parts[3]);
  const product = cleanPart(parts[4]);
  const version = cleanPart(parts[5]);
  if (!vendor && !product) return null;
  return { vendor, product, version };
}

function formatCpeVersions(match, cpeVersion) {
  const parts = [];
  if (cpeVersion) parts.push(cpeVersion);
  if (cleanInline(match.versionStartIncluding)) parts.push(`>= ${cleanInline(match.versionStartIncluding)}`);
  if (cleanInline(match.versionStartExcluding)) parts.push(`> ${cleanInline(match.versionStartExcluding)}`);
  if (cleanInline(match.versionEndIncluding)) parts.push(`<= ${cleanInline(match.versionEndIncluding)}`);
  if (cleanInline(match.versionEndExcluding)) parts.push(`< ${cleanInline(match.versionEndExcluding)}`);
  return parts.join(', ');
}

/** Extract up to 12 unique vendor/product/version entries from NVD configurations. */
export function extractNvdAffected(configurations, limit = 12) {
  const entries = [];
  const seen = new Set();
  for (const config of asArray(configurations)) {
    if (!isPlainObject(config)) continue;
    for (const node of asArray(config.nodes)) {
      if (!isPlainObject(node)) continue;
      for (const match of asArray(node.cpeMatch)) {
        if (!isPlainObject(match) || match.vulnerable === false) continue;
        const parsed = parseCpeCriteria(match.criteria);
        if (!parsed) continue;
        const entry = {
          vendor: parsed.vendor,
          product: parsed.product,
          ecosystem: '',
          versions: formatCpeVersions(match, parsed.version),
          patchedVersions: '',
        };
        const key = `${entry.vendor}|${entry.product}|${entry.versions}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push(entry);
        if (entries.length >= limit) return entries;
      }
    }
  }
  return entries;
}

/** Parse both CPE 2.3 strings (cpe:2.3:...) and CPE 2.2 URIs (cpe:/...). */
function parseAnyCpe(criteria) {
  const parsed23 = parseCpeCriteria(criteria);
  if (parsed23) return parsed23;
  const raw = String(criteria ?? '').trim();
  if (!/^cpe:\//i.test(raw)) return null;
  const parts = raw.slice(5).split(':');
  if (parts.length < 3) return null;
  const cleanPart = (value) => {
    const text = String(value ?? '').trim();
    return text === '*' || text === '-' ? '' : text;
  };
  const vendor = cleanPart(parts[1]);
  const product = cleanPart(parts[2]);
  const version = cleanPart(parts[3]);
  if (!vendor && !product) return null;
  return { vendor, product, version };
}

/**
 * Format CVE 5.x `affected[].affectedData[].versions[]` ranges. Each range
 * looks like `{ version, lessThan?, lessThanOrEqual?, status, versionType }`.
 * Range bounds stay in `versions` only: an affected range does not guarantee
 * that a vendor fix exists, so patchedVersions is left empty here and only
 * populated from explicit fixed-version data (e.g. GHSA first_patched_version).
 */
function formatCveAffectedVersions(versions) {
  const ranges = [];
  for (const raw of asArray(versions)) {
    if (!isPlainObject(raw)) continue;
    const status = String(raw.status ?? 'affected').trim().toLowerCase();
    if (status && status !== 'affected') continue;
    const version = cleanInline(raw.version);
    const lessThan = cleanInline(raw.lessThan);
    const lessThanOrEqual = cleanInline(raw.lessThanOrEqual);
    if (!version && !lessThan && !lessThanOrEqual) continue;
    const parts = [];
    const usableVersion =
      version && version !== '*' && version !== '-' && version.toLowerCase() !== 'n/a'
        ? version
        : '';
    const hasBound = Boolean(lessThan || lessThanOrEqual);
    if (usableVersion && hasBound && usableVersion !== '0') {
      parts.push(`>= ${usableVersion}`);
    }
    if (lessThan) {
      parts.push(`< ${lessThan}`);
    }
    if (lessThanOrEqual) {
      parts.push(`<= ${lessThanOrEqual}`);
    }
    if (parts.length === 0 && usableVersion) parts.push(usableVersion);
    if (parts.length > 0) ranges.push(parts.join(', '));
  }
  return { versions: uniqueStrings(ranges).slice(0, 3).join('; ') };
}

function packageEcosystem(packageURL) {
  const match = /^pkg:([^/]+)\//i.exec(String(packageURL ?? '').trim());
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]).toLowerCase();
  } catch {
    return match[1].toLowerCase();
  }
}

/**
 * Extract affected products from NVD API 2.0 CVE data. Recent records now
 * expose CVE 5.x `affected[].affectedData[]` instead of legacy
 * `configurations[].nodes[].cpeMatch[]`; both shapes are normalized and
 * deduplicated here.
 */
export function extractNvdAffectedFromCve(cve, limit = 12) {
  const entries = [];
  const seen = new Set();
  const add = (entry) => {
    if (!entry || entries.length >= limit) return entries.length >= limit;
    const normalized = {
      vendor: cleanInline(entry.vendor),
      product: cleanInline(entry.product),
      ecosystem: cleanInline(entry.ecosystem),
      versions: cleanInline(entry.versions),
      patchedVersions: cleanInline(entry.patchedVersions),
    };
    if (!normalized.vendor && !normalized.product && !normalized.ecosystem) return false;
    const key = Object.values(normalized).join('|').toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    entries.push(normalized);
    return entries.length >= limit;
  };

  for (const entry of extractNvdAffected(cve?.configurations, limit)) {
    if (add(entry)) return entries;
  }

  for (const group of asArray(cve?.affected)) {
    if (!isPlainObject(group)) continue;
    for (const data of asArray(group.affectedData)) {
      if (!isPlainObject(data)) continue;
      if (entries.length >= limit) return entries;
      const cpes = asArray(data.cpes)
        .map((value) => String(value ?? '').trim())
        .filter(Boolean);
      const cpeParsed = cpes.map(parseAnyCpe).filter(Boolean);
      let vendor = cleanInline(data.vendor);
      let product = cleanInline(data.product);
      if (!vendor && !product) {
        const first = cpeParsed.find((parsed) => parsed.vendor || parsed.product);
        if (first) {
          vendor = first.vendor;
          product = first.product;
        }
      }
      if (!vendor && !product) continue;
      const ecosystem = packageEcosystem(data.packageURL);
      const { versions } = formatCveAffectedVersions(data.versions);
      if (versions) {
        if (add({ vendor, product, ecosystem, versions, patchedVersions: '' })) return entries;
        continue;
      }
      const cpeVersions = uniqueStrings(
        cpeParsed.map((parsed) => parsed.version).filter(Boolean),
      );
      if (cpeVersions.length > 0) {
        for (const version of cpeVersions.slice(0, 3)) {
          if (add({ vendor, product, ecosystem, versions: version, patchedVersions: '' })) {
            return entries;
          }
        }
        continue;
      }
      if (add({ vendor, product, ecosystem, versions: '', patchedVersions: '' })) return entries;
    }
  }
  return entries;
}

function normalizeCweValue(value) {
  if (isPlainObject(value)) {
    return normalizeCweValue(value.cwe_id ?? value.id ?? value.value ?? value.description ?? '');
  }
  const text = String(value ?? '');
  const matches = text.match(/CWE-\d+/gi);
  if (!matches) return [];
  return matches.map((match) => match.toUpperCase());
}

function normalizeCweList(values) {
  return uniqueStrings(asArray(values).flatMap((value) => normalizeCweValue(value)));
}

function normalizeReferenceType(type) {
  const value = String(type ?? '').toLowerCase();
  if (value === 'patch' || value === 'fix') return 'patch';
  if (value === 'advisory' || value === 'vendor advisory' || value === 'third party advisory') {
    return 'advisory';
  }
  return 'reference';
}

function referenceTypeRank(type) {
  const value = String(type ?? '').toLowerCase();
  if (value === 'patch') return 0;
  if (value === 'advisory') return 1;
  return 2;
}

function mapNvdReferences(references) {
  const byUrl = new Map();
  for (const reference of asArray(references)) {
    if (!isPlainObject(reference)) continue;
    const url = String(reference.url ?? '').trim();
    if (!isHttpUrl(url)) continue;
    const tags = asArray(reference.tags).map((tag) => String(tag ?? '').toLowerCase());
    let type = 'reference';
    if (tags.some((tag) => tag.includes('patch'))) type = 'patch';
    else if (tags.some((tag) => tag.includes('advisory'))) type = 'advisory';
    const existing = byUrl.get(url);
    if (!existing || referenceTypeRank(type) < referenceTypeRank(existing.type)) {
      byUrl.set(url, { url, type });
    }
  }
  return [...byUrl.values()];
}

/** Parse one NVD CVE object; returns null for rejected or out-of-window CVEs. */
export function parseNvdCve(cve, window) {
  if (!isPlainObject(cve)) return null;
  const cveId = cleanInline(cve.id).toUpperCase();
  if (!CVE_ID_RE.test(cveId)) return null;
  if (String(cve.vulnStatus ?? '').toLowerCase().includes('reject')) return null;
  const publishedAt = normalizeTimestamp(cve.published);
  if (!publishedAt || !isTimestampInWindow(publishedAt, window)) return null;

  const content = truncateContent(pickEnglishDescription(cve.descriptions));
  const cisaExploitAdd = cleanInline(cve.cisaExploitAdd);
  const cisa = cisaExploitAdd
    ? {
        dateAdded: cisaExploitAdd,
        dueDate: cleanInline(cve.cisaActionDue),
        requiredAction: cleanInline(cve.cisaRequiredAction),
      }
    : null;
  const cisaName = cleanInline(cve.cisaVulnerabilityName);
  const advisoryUrl = nvdDetailUrl(cveId);
  const cwe = uniqueStrings(
    asArray(cve.weaknesses).flatMap((weakness) => {
      if (!isPlainObject(weakness)) return [];
      return asArray(weakness.description)
        .filter((desc) => !desc?.lang || String(desc.lang).toLowerCase().startsWith('en'))
        .flatMap((desc) => normalizeCweValue(desc?.value ?? ''));
    }),
  );
  const affected = extractNvdAffectedFromCve(cve);
  const references = mapNvdReferences(cve.references);
  return {
    source: 'nvd',
    cveId,
    ghsaId: '',
    aliases: [],
    title: cisaName || deriveTitle(content, cveId),
    url: advisoryUrl,
    advisoryUrl,
    publishedAt,
    content,
    summary: content,
    severity: pickNvdCvss(cve),
    kev: null,
    cisa,
    knownExploited: cisa ? true : null,
    affected,
    cwe,
    remediation: cisa?.requiredAction || '',
    references,
  };
}

export async function fetchNvdCandidates({
  window,
  fetchImpl = globalThis.fetch,
  apiKey = '',
  sleep = defaultSleep,
  deadlineAt = Date.now() + TOTAL_BUDGET_MS,
  timeoutMs = REQUEST_TIMEOUT_MS,
  nvdDelayMs,
  maxPagesPerSeverity = 3,
} = {}) {
  const delayMs = Number.isFinite(nvdDelayMs) ? nvdDelayMs : apiKey ? 1200 : 6500;
  const byId = new Map();
  const errors = [];
  let succeededQueries = 0;
  let lastRequestAt = 0;
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'application/json',
    ...(apiKey ? { apiKey } : {}),
  };

  const requestPage = async (url, label) => {
    if (lastRequestAt > 0) {
      const wait = Math.max(0, delayMs - (Date.now() - lastRequestAt));
      if (wait > 0) await sleep(wait);
    }
    lastRequestAt = Date.now();
    return fetchJson(url, {
      fetchImpl,
      headers,
      sleep,
      deadlineAt,
      timeoutMs,
      label,
      retries: 1,
      retryDelayMs: delayMs,
    });
  };

  for (const severity of ['HIGH', 'CRITICAL']) {
    let startIndex = 0;
    let pages = 0;
    let totalResults = Number.POSITIVE_INFINITY;
    try {
      while (startIndex < totalResults && pages < maxPagesPerSeverity) {
        const url = buildNvdUrl({ window, severity, startIndex });
        const data = await requestPage(url, `NVD ${severity} startIndex=${startIndex}`);
        if (!Array.isArray(data?.vulnerabilities)) {
          throw new Error('NVD response missing "vulnerabilities" array');
        }
        for (const wrapper of data.vulnerabilities) {
          const parsed = parseNvdCve(wrapper?.cve, window);
          if (parsed && !byId.has(parsed.cveId)) byId.set(parsed.cveId, parsed);
        }
        const total = Number(data.totalResults);
        if (Number.isFinite(total) && total >= 0) totalResults = total;
        const returned = data.vulnerabilities.length;
        pages += 1;
        if (returned === 0) break;
        startIndex += returned;
      }
      succeededQueries += 1;
    } catch (error) {
      errors.push(`${severity}: ${errorMessage(error)}`);
    }
  }

  const items = [...byId.values()].sort((a, b) => a.cveId.localeCompare(b.cveId));
  const status = succeededQueries === 2 ? 'ok' : succeededQueries === 1 ? 'partial' : 'failed';
  return { items, status, error: errors.join('; ') };
}

// ---------------------------------------------------------------------------
// GitHub Global Security Advisories
// ---------------------------------------------------------------------------

export function buildGhsaUrl({ window, page = 1, perPage = 100 }) {
  const params = new URLSearchParams({
    published: `${window.fromDate}..${window.toDate}`,
    per_page: String(perPage),
    page: String(page),
  });
  return `${GHSA_API_URL}?${params.toString()}`;
}

function ghsaIdentifiers(adv) {
  const ids = [];
  for (const entry of asArray(adv?.identifiers)) {
    if (typeof entry === 'string') ids.push(entry);
    else if (isPlainObject(entry)) {
      const value = entry.value ?? entry.id ?? entry.identifier;
      if (typeof value === 'string') ids.push(value);
    }
  }
  return uniqueStrings(ids.map((value) => value.trim())).map((value) =>
    /^(?:CVE|GHSA)-/i.test(value) ? value.toUpperCase() : value,
  );
}

function ghsaReferences(adv, advisoryUrl) {
  const refs = [];
  if (isHttpUrl(advisoryUrl)) refs.push({ url: advisoryUrl, type: 'advisory' });
  for (const entry of asArray(adv?.references)) {
    const url =
      typeof entry === 'string'
        ? entry.trim()
        : isPlainObject(entry)
          ? String(entry.url ?? entry.href ?? '').trim()
          : '';
    if (!isHttpUrl(url)) continue;
    refs.push({ url, type: url === advisoryUrl ? 'advisory' : 'reference' });
  }
  return refs;
}

/**
 * Parse one GitHub global advisory. Returns null when it is withdrawn, outside
 * the window, or not critical/high by severity nor CVSS >= 7.
 */
export function parseGhsaAdvisory(adv, window) {
  if (!isPlainObject(adv)) return null;
  if (adv.withdrawn_at) return null;
  const rawLevel = normalizeSeverityLevel(adv.severity);
  const cvss = isPlainObject(adv.cvss) ? adv.cvss : {};
  const cvssFallback = isPlainObject(adv.cvss_severities?.cvss_v3)
    ? adv.cvss_severities.cvss_v3
    : {};
  const scoreCandidate = Number(cvss.score ?? cvssFallback.score);
  const score = Number.isFinite(scoreCandidate) && scoreCandidate >= 0 ? scoreCandidate : null;
  const qualifies = rawLevel === 'CRITICAL' || rawLevel === 'HIGH' || (score !== null && score >= 7);
  if (!qualifies) return null;

  const publishedAt = normalizeTimestamp(adv.published_at);
  if (!publishedAt || !isTimestampInWindow(publishedAt, window)) return null;

  const ids = ghsaIdentifiers(adv);
  const ghsaId = cleanInline(adv.ghsa_id).toUpperCase() || ids.find((id) => GHSA_ID_RE.test(id)) || '';
  const cveId = cleanInline(adv.cve_id).toUpperCase() || ids.find((id) => CVE_ID_RE.test(id)) || '';
  if (!ghsaId && !cveId) return null;
  const aliases = ids.filter((id) => id && id !== cveId && id !== ghsaId);
  const advisoryUrl =
    cleanInline(adv.html_url) || (ghsaId ? `https://github.com/advisories/${ghsaId}` : nvdDetailUrl(cveId));
  const content = truncateContent(adv.description ?? '');
  const title = cleanInline(adv.summary) || deriveTitle(content, cveId || ghsaId);
  const vector =
    cleanInline(cvss.vector_string) ||
    (typeof cvss.cvss === 'string' && cvss.cvss.toUpperCase().startsWith('CVSS:') ? cleanInline(cvss.cvss) : '') ||
    cleanInline(cvssFallback.vector_string);
  const level = score !== null ? severityLevelFromScore(score) : rawLevel || 'UNKNOWN';
  const affected = [];
  const affectedSeen = new Set();
  for (const entry of asArray(adv.vulnerabilities)) {
    if (!isPlainObject(entry)) continue;
    const pkg = isPlainObject(entry.package) ? entry.package : {};
    const firstPatched = isPlainObject(entry.first_patched_version)
      ? entry.first_patched_version.identifier ?? entry.first_patched_version.version ?? ''
      : entry.first_patched_version;
    const mapped = {
      vendor: '',
      product: cleanInline(pkg.name),
      ecosystem: cleanInline(pkg.ecosystem),
      versions: cleanInline(entry.vulnerable_version_range),
      patchedVersions: cleanInline(firstPatched),
    };
    if (!mapped.product && !mapped.ecosystem && !mapped.versions) continue;
    const key = `${mapped.ecosystem}|${mapped.product}|${mapped.versions}|${mapped.patchedVersions}`;
    if (affectedSeen.has(key)) continue;
    affectedSeen.add(key);
    affected.push(mapped);
    if (affected.length >= 20) break;
  }
  const references = ghsaReferences(adv, advisoryUrl);
  return {
    source: 'ghsa',
    cveId,
    ghsaId,
    aliases,
    title,
    url: advisoryUrl,
    advisoryUrl,
    publishedAt,
    content,
    summary: content,
    severity: {
      level,
      score,
      vector,
      source: score !== null || rawLevel || vector ? 'ghsa' : '',
    },
    kev: null,
    cisa: null,
    knownExploited: null,
    affected,
    cwe: normalizeCweList(adv.cwes),
    remediation: '',
    references,
  };
}

export async function fetchGhsaCandidates({
  window,
  fetchImpl = globalThis.fetch,
  token = '',
  sleep = defaultSleep,
  deadlineAt = Date.now() + TOTAL_BUDGET_MS,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxPages = 5,
  perPage = 100,
} = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const byGhsa = new Map();
  const errors = [];
  let failedPages = 0;
  let successfulPages = 0;
  let firstPageFailed = false;

  for (let page = 1; page <= maxPages; page += 1) {
    let data;
    try {
      data = await fetchJson(buildGhsaUrl({ window, page, perPage }), {
        fetchImpl,
        headers,
        sleep,
        deadlineAt,
        timeoutMs,
        label: `GHSA page ${page}`,
        retries: 1,
        retryDelayMs: 1200,
      });
      if (!Array.isArray(data)) throw new Error('GHSA response is not an array');
    } catch (error) {
      failedPages += 1;
      errors.push(`page ${page}: ${errorMessage(error)}`);
      if (page === 1) firstPageFailed = true;
      break;
    }
    successfulPages += 1;
    for (const advisory of data) {
      const parsed = parseGhsaAdvisory(advisory, window);
      if (!parsed) continue;
      const key = parsed.ghsaId || parsed.cveId || JSON.stringify(advisory).slice(0, 200);
      if (!byGhsa.has(key)) byGhsa.set(key, parsed);
    }
    if (data.length < perPage) break;
  }

  const items = [...byGhsa.values()].sort((a, b) =>
    (a.ghsaId || a.cveId).localeCompare(b.ghsaId || b.cveId),
  );
  let status = 'ok';
  if (firstPageFailed) status = 'failed';
  else if (failedPages > 0) status = 'partial';
  else if (items.length === 0 && successfulPages === 0) status = 'failed';
  return { items, status, error: errors.join('; ') };
}

// ---------------------------------------------------------------------------
// Merge, AI annotation, gate
// ---------------------------------------------------------------------------

function contributionIdentityKeys(contribution) {
  const keys = [];
  const add = (raw) => {
    const value = cleanInline(raw);
    if (!value) return;
    let key;
    if (CVE_ID_RE.test(value)) key = `cve:${value.toUpperCase()}`;
    else if (GHSA_ID_RE.test(value)) key = `ghsa:${value.toUpperCase()}`;
    else key = `alias:${value.toLowerCase()}`;
    if (!keys.includes(key)) keys.push(key);
  };
  add(contribution.cveId);
  add(contribution.ghsaId);
  for (const alias of asArray(contribution.aliases)) add(alias);
  return keys;
}

function pickContributionField(group, field, sourcePriority) {
  for (const source of sourcePriority) {
    const found = group.find((entry) => entry.source === source && cleanInline(entry[field]));
    if (found) return String(found[field]).trim();
  }
  for (const entry of group) {
    if (cleanInline(entry[field])) return String(entry[field]).trim();
  }
  return '';
}

function mergeSeverity(group) {
  const numeric = [];
  const qualitative = [];
  for (const entry of group) {
    const severity = isPlainObject(entry.severity) ? entry.severity : {};
    const score =
      typeof severity.score === 'number' && Number.isFinite(severity.score) ? severity.score : null;
    const level = normalizeSeverityLevel(severity.level) || 'UNKNOWN';
    const vector = cleanInline(severity.vector);
    const source = cleanInline(severity.source) || cleanInline(entry.source);
    if (score !== null) {
      numeric.push({ score, level, vector, source });
    } else if (level !== 'UNKNOWN' || vector) {
      qualitative.push({ score: null, level, vector, source });
    }
  }
  if (numeric.length > 0) {
    numeric.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      // Equal numeric scores: prefer NVD's primary CVSS vector.
      const rank = (value) => (value === 'nvd' ? 0 : value === 'ghsa' ? 1 : 2);
      return rank(a.source) - rank(b.source);
    });
    const chosen = numeric[0];
    return {
      level: severityLevelFromScore(chosen.score) || chosen.level || 'UNKNOWN',
      score: chosen.score,
      vector: chosen.vector,
      source: chosen.source,
    };
  }
  const levelRank = { CRITICAL: 5, HIGH: 4, MODERATE: 3, LOW: 2, UNKNOWN: 1 };
  if (qualitative.length > 0) {
    qualitative.sort((a, b) => (levelRank[b.level] || 0) - (levelRank[a.level] || 0));
    const chosen = qualitative[0];
    return { level: chosen.level || 'UNKNOWN', score: null, vector: chosen.vector, source: chosen.source };
  }
  return { level: 'UNKNOWN', score: null, vector: '', source: '' };
}

function mergeAffected(group) {
  const out = [];
  const seen = new Set();
  for (const source of ['ghsa', 'nvd', 'kev']) {
    for (const entry of group) {
      if (entry.source !== source) continue;
      for (const affected of asArray(entry.affected)) {
        if (!isPlainObject(affected)) continue;
        const mapped = {
          vendor: cleanInline(affected.vendor),
          product: cleanInline(affected.product),
          ecosystem: cleanInline(affected.ecosystem),
          versions: cleanInline(affected.versions),
          patchedVersions: cleanInline(affected.patchedVersions),
        };
        if (!mapped.vendor && !mapped.product && !mapped.ecosystem && !mapped.versions) continue;
        const key = Object.values(mapped).join('|');
        if (seen.has(key)) continue;
        // KEV only names vendor/product; merge it into the richer NVD/GHSA entry
        // for the same product instead of duplicating the affected product.
        if (!mapped.ecosystem && !mapped.versions && !mapped.patchedVersions && mapped.product) {
          const vendorLower = mapped.vendor.toLowerCase();
          const productLower = mapped.product.toLowerCase();
          const existing = out.find(
            (entry) =>
              !entry.ecosystem &&
              entry.product.toLowerCase() === productLower &&
              (vendorLower
                ? entry.vendor.toLowerCase() === vendorLower
                : !entry.vendor || entry.vendor === mapped.vendor),
          );
          if (existing) {
            if (!existing.vendor && mapped.vendor) existing.vendor = mapped.vendor;
            continue;
          }
        }
        seen.add(key);
        out.push(mapped);
        if (out.length >= 20) return out;
      }
    }
  }
  return out;
}

function mergeReferences(group, advisoryUrl) {
  const byUrl = new Map();
  const add = (entry) => {
    if (!entry || !isHttpUrl(entry.url)) return;
    const type = normalizeReferenceType(entry.type);
    const existing = byUrl.get(entry.url);
    if (!existing || referenceTypeRank(type) < referenceTypeRank(existing.type)) {
      byUrl.set(entry.url, { url: entry.url, type });
    }
  };
  if (isHttpUrl(advisoryUrl)) add({ url: advisoryUrl, type: 'advisory' });
  for (const source of ['ghsa', 'nvd', 'kev']) {
    for (const entry of group) {
      if (entry.source !== source) continue;
      for (const ref of asArray(entry.references)) add(ref);
    }
  }
  return [...byUrl.values()]
    .sort((a, b) => referenceTypeRank(a.type) - referenceTypeRank(b.type))
    .slice(0, 25);
}

function uniquePatchedVersions(affected) {
  const values = [];
  for (const entry of affected) {
    const raw = cleanInline(entry.patchedVersions);
    if (!raw) continue;
    for (const part of raw.split(/[;,]/).map((value) => value.trim()).filter(Boolean)) {
      if (!values.includes(part)) values.push(part);
    }
  }
  return values;
}

function buildRemediation({ kev, cisaRequiredAction, affected, references }) {
  const parts = [];
  const requiredAction = cleanInline(kev?.requiredAction) || cleanInline(cisaRequiredAction);
  if (requiredAction) parts.push(requiredAction);
  const fixed = uniquePatchedVersions(affected);
  if (fixed.length > 0) parts.push(`Fixed versions: ${fixed.join('; ')}`);
  const patchReference = references.find((ref) => ref.type === 'patch');
  if (!requiredAction && fixed.length === 0 && patchReference) {
    parts.push(`Apply the vendor patch: ${patchReference.url}`);
  }
  return parts.join(' ').trim();
}

function mergeGroup(group) {
  const sorted = [...group].sort((a, b) => {
    const rank = (value) => {
      const index = SOURCE_ORDER.indexOf(String(value ?? ''));
      return index === -1 ? 99 : index;
    };
    const diff = rank(a.source) - rank(b.source);
    return diff !== 0 ? diff : String(a.cveId || a.ghsaId || '').localeCompare(String(b.cveId || b.ghsaId || ''));
  });

  const allIds = uniqueStrings(
    sorted.flatMap((entry) => [entry.cveId, entry.ghsaId, ...asArray(entry.aliases)]).map((value) => cleanInline(value)),
  ).map((value) => (/^(?:CVE|GHSA)-/i.test(value) ? value.toUpperCase() : value));
  const cveId =
    allIds.find((value) => CVE_ID_RE.test(value)) || cleanInline(sorted.find((entry) => entry.cveId)?.cveId).toUpperCase() || '';
  const ghsaId =
    allIds.find((value) => GHSA_ID_RE.test(value)) || cleanInline(sorted.find((entry) => entry.ghsaId)?.ghsaId).toUpperCase() || '';
  const aliases = allIds.filter((value) => value && value !== cveId && value !== ghsaId);

  const kevEntry = sorted.find((entry) => isPlainObject(entry.kev));
  const kev = kevEntry
    ? {
        dateAdded: cleanInline(kevEntry.kev.dateAdded),
        dueDate: cleanInline(kevEntry.kev.dueDate),
        knownRansomwareCampaignUse: cleanInline(kevEntry.kev.knownRansomwareCampaignUse),
        requiredAction: cleanInline(kevEntry.kev.requiredAction),
      }
    : null;
  const cisaRequiredAction =
    sorted.find((entry) => cleanInline(entry.cisa?.requiredAction))?.cisa?.requiredAction || '';
  const knownExploited =
    kev || sorted.some((entry) => entry.knownExploited === true) ? true : null;

  const ghsaUrl = pickContributionField(sorted, 'advisoryUrl', ['ghsa', 'nvd', 'kev']);
  const advisoryUrl = ghsaUrl || (cveId ? nvdDetailUrl(cveId) : '');
  const content = truncateContent(pickContributionField(sorted, 'content', ['ghsa', 'nvd', 'kev']));
  const title =
    cleanInline(pickContributionField(sorted, 'title', ['ghsa', 'kev', 'nvd'])) ||
    deriveTitle(content, cveId || ghsaId || 'Untitled vulnerability');
  const firstReference = sorted
    .flatMap((entry) => asArray(entry.references))
    .find((ref) => isHttpUrl(ref?.url));
  const url = advisoryUrl || (firstReference ? firstReference.url : '');
  const publishedAt = normalizeTimestamp(
    pickContributionField(sorted, 'publishedAt', ['ghsa', 'nvd', 'kev']),
  );
  const severity = mergeSeverity(sorted);
  const affected = mergeAffected(sorted);
  const cwe = uniqueStrings(sorted.flatMap((entry) => normalizeCweList(entry.cwe))).sort();
  const references = mergeReferences(sorted, advisoryUrl);
  const remediation = buildRemediation({
    kev,
    cisaRequiredAction,
    affected,
    references,
  });
  const id =
    cveId ||
    ghsaId ||
    aliases[0] ||
    `vuln-${hashVulnKey(contributionIdentityKeys(sorted[0])[0] || JSON.stringify(sorted[0]).slice(0, 120)).slice(0, 12)}`;
  const ai = detectAiRelevance({ title, content, affected });
  const base = {
    id,
    cveId,
    ghsaId,
    aliases,
    title,
    url,
    advisoryUrl,
    publishedAt,
    summary: content,
    content,
    severity,
    kev,
    knownExploited,
    affected,
    cwe,
    aiRelated: ai.aiRelated,
    aiEvidence: ai.aiEvidence,
    remediation,
    references,
    sources: SOURCE_ORDER.filter((source) => sorted.some((entry) => entry.source === source)),
  };
  const dedupeKeys = vulnKeys(base);
  return { ...base, dedupeKeys };
}

/**
 * Merge KEV/NVD/GHSA contributions by CVE ID (primary) and GHSA ID / aliases
 * (secondary) using union-find over shared identifiers. Fields are completed
 * across sources; conflicting severities keep the highest numeric CVSS score
 * (NVD preferred on ties) or the highest qualitative level, recording `source`.
 */
export function mergeVulnSources({ kev = [], nvd = [], ghsa = [] } = {}) {
  const contributions = [...asArray(kev), ...asArray(nvd), ...asArray(ghsa)].filter(isPlainObject);
  const parent = contributions.map((_, index) => index);
  const find = (index) => {
    let current = index;
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]];
      current = parent[current];
    }
    return current;
  };
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };
  const owner = new Map();
  contributions.forEach((contribution, index) => {
    for (const key of contributionIdentityKeys(contribution)) {
      if (owner.has(key)) union(index, owner.get(key));
      else owner.set(key, index);
    }
  });
  const groups = new Map();
  contributions.forEach((contribution, index) => {
    const root = find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(contribution);
  });
  const merged = [...groups.values()].map(mergeGroup);
  merged.sort((a, b) => a.id.localeCompare(b.id));
  return merged;
}

// ---------------------------------------------------------------------------
// Raw output (JSON + Markdown)
// ---------------------------------------------------------------------------

async function writeFileAtomic(filePath, text) {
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
    throw new Error(`Failed to write ${filePath}: ${error.message}`);
  }
}

function formatSeverity(severity) {
  const level = severity?.level || 'UNKNOWN';
  const score = typeof severity?.score === 'number' ? ` ${severity.score}` : '';
  const vector = severity?.vector ? ` (${severity.vector})` : '';
  const source = severity?.source ? ` [${severity.source}]` : '';
  return `${level}${score}${vector}${source}`;
}

function formatAffected(entry) {
  const parts = [];
  const product = [entry.vendor, entry.product].filter(Boolean).join(' ');
  if (entry.ecosystem) parts.push(`[${entry.ecosystem}]`);
  if (product) parts.push(product);
  else if (!entry.ecosystem && entry.product) parts.push(entry.product);
  if (entry.versions) parts.push(`versions: ${entry.versions}`);
  if (entry.patchedVersions) parts.push(`fixed: ${entry.patchedVersions}`);
  return parts.join(' ').trim();
}

/** Render the human-readable raw material consumed by the summarizer. */
export function renderVulnsMarkdown(raw) {
  const meta = raw.meta || {};
  const vulns = Array.isArray(raw.vulns) ? raw.vulns : [];
  const lines = [];
  lines.push(`# 漏洞采集材料｜${meta.reportDate ?? ''}`);
  lines.push('');
  lines.push(
    `采集时间（UTC）：${meta.generatedAt ?? ''}；报告时区：${meta.timezone ?? DEFAULT_TIMEZONE}；` +
      `窗口（UTC）：${meta.window?.from ?? ''} → ${meta.window?.to ?? ''}；` +
      `目标 ${meta.target ?? TARGET_VULNS} 条，实际 ${meta.targetN ?? vulns.length} 条，缺口 ${meta.shortfall ?? Math.max(0, (meta.target ?? TARGET_VULNS) - vulns.length)} 条。`,
  );
  lines.push('');
  lines.push(
    `来源状态：${asArray(meta.sources)
      .map((source) => `${source.id}=${source.status}(${source.count})${source.error ? ` [${source.error}]` : ''}`)
      .join('；')}`,
  );
  lines.push('');
  lines.push(
    `合并候选 ${meta.counts?.candidates ?? ''} 条，合格 ${meta.qualified ?? ''} 条；` +
      `过滤已见 ${meta.filteredSeen ?? 0} 条，同轮重复 ${meta.filteredSameRun ?? 0} 条；` +
      `AI 相关 ${meta.aiRelated ?? ''} 条，非 AI ${meta.nonAi ?? ''} 条。`,
  );
  lines.push('');

  vulns.forEach((vuln, index) => {
    lines.push(`## ${index + 1}. ${vuln.id} — ${vuln.title || ''}`);
    lines.push('');
    lines.push(
      `- 来源：${asArray(vuln.sources).join(', ')}；严重性：${formatSeverity(vuln.severity)}；` +
        `发布时间：${vuln.publishedAt || '未知'}；已知在野利用：${vuln.knownExploited === true ? '是' : '未知'}；` +
        `AI 相关：${vuln.aiRelated ? '是' : '否'}`,
    );
    if (vuln.cveId) lines.push(`- CVE：${vuln.cveId}`);
    if (vuln.ghsaId) lines.push(`- GHSA：${vuln.ghsaId}`);
    if (asArray(vuln.aliases).length > 0) lines.push(`- 别名：${vuln.aliases.join(', ')}`);
    if (vuln.url) lines.push(`- 链接：${vuln.url}`);
    if (vuln.advisoryUrl && vuln.advisoryUrl !== vuln.url) lines.push(`- 公告：${vuln.advisoryUrl}`);
    if (vuln.kev) {
      lines.push(
        `- KEV：加入 ${vuln.kev.dateAdded || '未知'}；截止 ${vuln.kev.dueDate || '未知'}；` +
          `勒索利用 ${vuln.kev.knownRansomwareCampaignUse || '未知'}；要求 ${vuln.kev.requiredAction || '未提供'}`,
      );
    }
    const affectedLines = asArray(vuln.affected).map(formatAffected).filter(Boolean);
    lines.push(`- 受影响：${affectedLines.length > 0 ? affectedLines.join('；') : '未提供'}`);
    lines.push(`- CWE：${asArray(vuln.cwe).length > 0 ? vuln.cwe.join(', ') : '未提供'}`);
    if (vuln.aiEvidence) lines.push(`- AI 依据：${vuln.aiEvidence}`);
    lines.push(`- 修复建议：${vuln.remediation || '未提供'}`);
    if (asArray(vuln.references).length > 0) {
      lines.push('- 参考链接：');
      for (const ref of vuln.references) lines.push(`  - [${ref.type}] ${ref.url}`);
    }
    lines.push('- 摘要（英文原文，最多 2000 字符）：');
    lines.push('');
    lines.push(vuln.content || vuln.summary || '');
    lines.push('');
  });
  return `${lines.join('\n').trimEnd()}\n`;
}

// ---------------------------------------------------------------------------
// Main collector
// ---------------------------------------------------------------------------

function resolveLookbackDays(env, explicit) {
  const raw = explicit ?? env?.VULN_LOOKBACK_DAYS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_LOOKBACK_DAYS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 60) {
    throw new Error(`VULN_LOOKBACK_DAYS must be an integer between 1 and 60, got: ${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * Run the full collection. Never writes dedupe state (only reads it, treating a
 * missing file as empty). Writes raw/<reportDate>/vulns.json and vulns.md when
 * at least one unseen qualified candidate is selected; throws (non-zero exit
 * from the CLI) when all sources fail or no unseen qualified candidate exists.
 *
 * Options are injectable for offline tests: fetchImpl, sleep, now, env, root,
 * cwd, reportDate, lookbackDays, nvdDelayMs, timeoutMs, totalBudgetMs.
 */
export async function runCollect({
  env = process.env,
  reportDate,
  now = new Date(),
  root = ROOT,
  cwd = process.cwd(),
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  lookbackDays,
  nvdDelayMs,
  timeoutMs = REQUEST_TIMEOUT_MS,
  totalBudgetMs = TOTAL_BUDGET_MS,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(nowDate.getTime())) throw new Error('runCollect: now must be a valid Date');
  const resolvedReportDate = assertReportDate(
    reportDate || env?.REPORT_DATE || reportDateIn(DEFAULT_TIMEZONE, nowDate),
  );
  const days = resolveLookbackDays(env, lookbackDays);
  const window = computeWindow(resolvedReportDate, days);
  const startedAt = Date.now();
  const deadlineAt = startedAt + Math.max(1000, Number(totalBudgetMs) || TOTAL_BUDGET_MS);

  const statePath = resolveVulnStatePath({ env, root, cwd });
  // Missing state -> empty history for selection only; corrupt state always throws.
  const state = await loadVulnState(statePath, { allowMissing: true });

  const [kevResult, nvdResult, ghsaResult] = await Promise.all([
    fetchKevCandidates({ window, fetchImpl, sleep, deadlineAt, timeoutMs }),
    fetchNvdCandidates({
      window,
      fetchImpl,
      apiKey: cleanInline(env?.NVD_API_KEY),
      sleep,
      deadlineAt,
      timeoutMs,
      nvdDelayMs,
    }),
    fetchGhsaCandidates({
      window,
      fetchImpl,
      token: cleanInline(env?.GITHUB_TOKEN),
      sleep,
      deadlineAt,
      timeoutMs,
    }),
  ]);

  const kevItems = asArray(kevResult.items);
  const nvdItems = asArray(nvdResult.items);
  const ghsaItems = asArray(ghsaResult.items);
  const sources = [
    {
      id: 'kev',
      status: kevResult.status || 'failed',
      count: kevItems.length,
      ...(kevResult.error ? { error: kevResult.error } : {}),
    },
    {
      id: 'nvd',
      status: nvdResult.status || 'failed',
      count: nvdItems.length,
      ...(nvdResult.error ? { error: nvdResult.error } : {}),
    },
    {
      id: 'ghsa',
      status: ghsaResult.status || 'failed',
      count: ghsaItems.length,
      ...(ghsaResult.error ? { error: ghsaResult.error } : {}),
    },
  ];

  if (sources.every((source) => source.status === 'failed')) {
    const detail = sources.map((source) => `${source.id}: ${source.error || 'failed'}`).join(' | ');
    throw new Error(`All vulnerability sources failed; refusing to write raw output. ${detail}`);
  }

  const merged = mergeVulnSources({ kev: kevItems, nvd: nvdItems, ghsa: ghsaItems });
  const qualified = merged.filter(isQualifiedVuln);
  const sortedQualified = sortVulns(qualified);
  const filtered = filterNewVulns(sortedQualified, state, { compare: compareVulns });
  const selection = selectFinalVulns(filtered.items);
  const selected = selection.selected;
  const reserves = selection.reserves || [];

  if (selected.length === 0) {
    if (qualified.length === 0) {
      throw new Error(
        `No qualified vulnerabilities for ${resolvedReportDate}: merged=${merged.length}, gateRejected=${merged.length - qualified.length}; refusing to write an empty raw report.`,
      );
    }
    throw new Error(
      `No unseen vulnerabilities for ${resolvedReportDate}: qualified=${qualified.length}, filteredSeen=${filtered.filteredSeen}, filteredSameRun=${filtered.filteredSameRun}; refusing to write an empty raw report.`,
    );
  }

  const counts = {
    vulns: selected.length,
    candidates: merged.length,
    kev: kevItems.length,
    nvd: nvdItems.length,
    ghsa: ghsaItems.length,
  };
  const meta = {
    reportDate: resolvedReportDate,
    timezone: DEFAULT_TIMEZONE,
    generatedAt: nowDate.toISOString(),
    counts,
    target: TARGET_VULNS,
    targetN: selected.length,
    shortfall: Math.max(0, TARGET_VULNS - selected.length),
    window: { from: window.from, to: window.to },
    sources,
    lookbackDays: days,
    qualified: qualified.length,
    gateRejected: merged.length - qualified.length,
    filteredSeen: filtered.filteredSeen,
    filteredSameRun: filtered.filteredSameRun,
    unkeyed: filtered.unkeyed || 0,
    aiRelated: selection.aiCount,
    nonAi: selection.nonAiCount,
  };
  const raw = { schemaVersion: 1, meta, vulns: selected, reserves };
  const rawDir = path.join(root, 'raw', resolvedReportDate);
  const rawPath = path.join(rawDir, 'vulns.json');
  const markdownPath = path.join(rawDir, 'vulns.md');
  await writeFileAtomic(markdownPath, renderVulnsMarkdown(raw));
  await writeFileAtomic(rawPath, `${JSON.stringify(raw, null, 2)}\n`);
  return { reportDate: resolvedReportDate, rawPath, markdownPath, raw, statePath };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main() {
  const result = await runCollect({ env: process.env, now: new Date() });
  const { meta } = result.raw;
  const sourceSummary = meta.sources
    .map((source) => `${source.id}:${source.status}/${source.count}`)
    .join(',');
  console.log(
    `[collect-vulns] ${meta.reportDate}: selected=${meta.targetN}/${meta.target} shortfall=${meta.shortfall} ` +
      `candidates=${meta.counts.candidates} qualified=${meta.qualified} filteredSeen=${meta.filteredSeen} ` +
      `filteredSameRun=${meta.filteredSameRun} ai=${meta.aiRelated} nonAi=${meta.nonAi} ` +
      `sources=${sourceSummary} raw=${result.rawPath}`,
  );
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);
const isMain =
  invokedPath !== '' &&
  (process.platform === 'win32'
    ? invokedPath.toLowerCase() === modulePath.toLowerCase()
    : invokedPath === modulePath);

if (isMain) {
  main().catch((error) => {
    console.error(`[collect-vulns] fatal: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}

export { ROOT as REPO_ROOT, DEFAULT_VULN_STATE_FILE };
