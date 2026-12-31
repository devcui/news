import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const CHANNEL = 'medical';
export const TITLE_BASE = '医学每日简报';
export const REPORT_PREFIX = 'reports/medical';
export const AUDIT_PREFIX = 'audits/medical';
export const STATE_PREFIX = 'state/medical';
export const RAW_PREFIX = 'raw/medical';
export const REPORT_LIMIT = 50;

const SAFE_ENV_KEYS = [
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'USERNAME', 'USER', 'LOGNAME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'SystemRoot',
  'SYSTEMROOT', 'windir', 'WINDIR', 'COMSPEC', 'ComSpec', 'TEMP', 'TMP',
  'TMPDIR', 'RUNNER_TEMP', 'RUNNER_TOOL_CACHE', 'RUNNER_OS', 'CI',
  'GITHUB_ACTIONS', 'OS', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'NO_COLOR',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'DSH_HOME', 'DSH_PROFILE', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
];

export function buildSafeEnv(source = process.env, additions = {}) {
  const env = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = source?.[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  for (const [key, value] of Object.entries(additions || {})) {
    if (value === undefined || value === null || value === '') continue;
    env[key] = String(value);
  }
  return env;
}

const SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/gi,
];

export function redactSecrets(text, secrets = []) {
  let output = String(text ?? '');
  for (const secret of secrets) {
    const value = String(secret ?? '');
    if (value.length >= 8) output = output.split(value).join('[REDACTED]');
  }
  for (const pattern of SECRET_PATTERNS) output = output.replace(pattern, '[REDACTED]');
  return output;
}

export function findCredentialLikeStrings(text, limit = 50) {
  const found = new Set();
  const source = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) {
    const regex = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    for (const match of source.matchAll(regex)) {
      found.add(match[0].startsWith('-----BEGIN') ? '-----BEGIN PRIVATE KEY-----' : match[0].slice(0, 24));
      if (found.size >= limit) return [...found];
    }
  }
  return [...found];
}

export function todayInShanghai(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function isValidDateString(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

export function reportRelPath(date) {
  return `${REPORT_PREFIX}/${date.slice(0, 7)}/${date.replaceAll('-', '_')}.md`;
}

export function auditRelPath(date) {
  return `${AUDIT_PREFIX}/${date.slice(0, 7)}/${date.replaceAll('-', '_')}.json`;
}

export function rawDirPath(date) {
  return path.join(ROOT, RAW_PREFIX, date);
}

export function statePath(name) {
  return path.join(ROOT, STATE_PREFIX, name);
}

export async function readJsonFile(filePath, fallback = undefined) {
  try {
    return JSON.parse((await fs.readFile(filePath, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error?.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
}

export async function writeJsonFile(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export async function writeTextFile(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, value, 'utf8');
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function clip(value, maxChars) {
  const text = String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return '';
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

export function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function stripHtml(value) {
  const text = String(value ?? '');
  if (!text) return '';
  if (!/[<&]/.test(text)) return text.trim();
  const $ = cheerio.load(`<div id="__root">${text}</div>`);
  return $('#__root').text().replace(/\u00a0/g, ' ').trim();
}

const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'mc_cid', 'mc_eid', 'ref', 'ref_src', 'ref_url',
  'spm', 'cmpid', 'guccounter', 'guce_referrer', 'guce_referrer_sig',
]);

export function canonicalUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw ?? '').trim());
  } catch {
    return '';
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return '';
  parsed.hash = '';
  for (const key of [...parsed.searchParams.keys()]) {
    if (key.toLowerCase().startsWith('utm_') || TRACKING_PARAMS.has(key.toLowerCase())) {
      parsed.searchParams.delete(key);
    }
  }
  parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (parsed.pathname.length > 1) parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  return parsed.toString();
}

export function isHttpUrl(value) {
  try {
    const parsed = new URL(String(value ?? ''));
    return ['http:', 'https:'].includes(parsed.protocol);
  } catch {
    return false;
  }
}

export function isMostlyChinese(text) {
  const value = String(text ?? '');
  const cjk = (value.match(/[\u3400-\u9fff]/g) || []).length;
  return cjk >= 12 && cjk >= value.replace(/\s/g, '').length * 0.35;
}

export function parseModelJson(raw, label = '模型输出') {
  let text = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  const fenced = text.match(/^```(?:json)?[ \t]*\n([\s\S]*?)\n```[ \t]*$/i);
  if (fenced) text = fenced[1].trim();
  if (!text) throw new Error(`${label}为空。`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label}不是完整、可解析的 JSON。`);
  }
}

export function escapeLinkLabel(value) {
  return oneLine(value).replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

export function markdownLink(label, url) {
  const safeUrl = String(url).replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20');
  return `[${escapeLinkLabel(label)}](${safeUrl})`;
}

export function setTimeoutAbort(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

export async function fetchText(url, options = {}) {
  const {
    timeoutMs = 25000,
    attempts = 3,
    headers = {},
    fetchImpl = globalThis.fetch,
  } = options;
  if (typeof fetchImpl !== 'function') throw new Error('运行环境缺少 fetch。');
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; news-pipeline/1.0; +https://github.com/devcui/news)',
          accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, application/json, text/plain, */*',
          ...headers,
        },
        signal: setTimeoutAbort(timeoutMs),
        redirect: 'follow',
      });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
    }
  }
  throw new Error(`请求失败：${new URL(url).hostname}（${lastError?.message || '未知错误'}）`);
}

export function parseDateValue(value) {
  if (!value) return null;
  const text = String(value).trim();
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  return null;
}
