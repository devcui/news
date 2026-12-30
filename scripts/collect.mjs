#!/usr/bin/env node
/**
 * Deterministically collect today's candidate material for the AI daily digest.
 *
 * Orchestration only: third-party skill scripts do the fetching
 * (cclank news-aggregator-skill for news/community/RSS, huangkiki
 * dailypaper-skills for papers and GitHub Trending). This module parses their
 * output, filters/dedupes/selects candidates, and extracts full text for the
 * final frontier selection only. No model or AI API is called here.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { XMLParser } from 'fast-xml-parser';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { buildSafeEnv } from './lib/child-env.mjs';
import {
  createDeduper,
  itemHashes,
  loadSeenState,
  normalizeTitle,
  resolveStatePath,
} from './dedupe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(await fs.readFile(path.join(ROOT, 'config', 'sources.json'), 'utf8'));
const UA = 'Mozilla/5.0 (compatible; AI-News-Digest/2.0; +https://github.com/devcui/news)';
const ARTICLE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ARTICLE_HEADERS = {
  'User-Agent': ARTICLE_UA,
  Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7,ja;q=0.6,ko;q=0.5',
};

// Third-party skill scripts only get runtime essentials plus explicit inputs.
// Job tokens (GITHUB_TOKEN / NVD_API_KEY) stay in this Node process and are
// never handed to cclank, dailypaper or any other child process.
function safeChildEnv(source, additions = {}) {
  return buildSafeEnv(source, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...additions });
}

const AI_KEYWORDS = [
  'AI',
  'LLM',
  'GPT',
  'Claude',
  'Gemini',
  'agent',
  'machine learning',
  'deep learning',
  'reasoning',
  'multimodal',
  'diffusion',
  'transformer',
  'reinforcement learning',
  'RAG',
  'vision language',
  'speech',
  'robotics',
  'benchmark',
  'open source',
];

const DEFAULT_CCLANK_SOURCES = [
  { id: 'hackernews', key: 'hackernews', name: 'Hacker News', lang: 'en', kind: 'forum', fetchLimit: 30, timeoutMs: 90000, keywords: AI_KEYWORDS },
  { id: 'devto', key: 'devto', name: 'Dev.to', lang: 'en', kind: 'community', fetchLimit: 25, timeoutMs: 75000 },
  { id: 'lobsters', key: 'lobsters', name: 'Lobsters', lang: 'en', kind: 'community', fetchLimit: 25, timeoutMs: 75000 },
  { id: 'ai_newsletters', key: 'ai_newsletters', name: 'AI Newsletters', lang: 'en', kind: 'newsletter', fetchLimit: 20, timeoutMs: 90000 },
  { id: 'aihot', key: 'aihot', name: 'AIHot', lang: 'zh', kind: 'media', fetchLimit: 40, timeoutMs: 75000 },
  { id: 'import_ai', key: 'import_ai', name: 'Import AI', lang: 'en', kind: 'newsletter', fetchLimit: 15, timeoutMs: 75000 },
  { id: 'latentspace_ainews', key: 'latentspace_ainews', name: 'Latent Space', lang: 'en', kind: 'newsletter', fetchLimit: 15, timeoutMs: 75000 },
];

const DEFAULT_LIMITS = {
  hn: 10,
  hnHours: 48,
  hnMinPoints: 30,
  qiita: 5,
  githubTop: 20,
  githubSearchDays: 7,
  githubSearchPerPage: 50,
  githubReadmeMaxChars: 4200,
  githubReadmeMaxBytes: 2 * 1024 * 1024,
  githubTimeoutMs: 45000,
  targetTotal: 100,
  targetPapers: 40,
  minPapers: 30,
  frontierPerFeed: 4,
  frontierCclankCap: 12,
  frontierHnCap: 10,
  frontierQiitaCap: 5,
  frontierPerLangFloor: 4,
  maxPerSource: 4,
  cclankTimeoutMs: 75000,
  rssTimeoutMs: 60000,
  feedPerFetchLimit: 3,
  feedTotalLimit: 160,
  feedLookbackDefault: 7,
  paperDays: 3,
  paperTimeoutMs: 90000,
  hfDates: 3,
  papersFallbackTarget: 60,
  readabilityConcurrency: 6,
  readabilityTimeoutMs: 10000,
  readabilityMaxBytes: 2 * 1024 * 1024,
  readabilityMaxChars: 6000,
  readabilityMinSummary: 300,
  hnExcerptMaxChars: 1200,
  githubReadmeConcurrency: 5,
  hnExcerptTimeoutMs: 9000,
};

const REPORT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value) {
  if (typeof value !== 'string' || !REPORT_DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function reportDateIn(timeZone, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone || 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const pick = (type) => parts.find((p) => p.type === type)?.value;
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(value) {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join(' ');
  if (typeof value === 'object') {
    if (typeof value['#text'] === 'string') return value['#text'];
    if (typeof value.raw === 'string') return value.raw;
    return Object.entries(value)
      .filter(([key]) => !key.startsWith('@_'))
      .map(([, val]) => textOf(val))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function truncateText(text, max) {
  if (max > 0 && text.length > max) return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
  return text;
}

function cleanText(value, max = 360) {
  let text = '';
  try {
    const $ = cheerio.load(`<body>${String(value ?? '')}</body>`);
    $('script, style, noscript').remove();
    text = $('body').text();
  } catch {
    text = String(value ?? '');
  }
  text = text.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  return truncateText(text, max);
}

/* -------------------------------------------------------------------------- */
/* Readable excerpt extraction (cheerio; also used by HN enrichment)           */
/* -------------------------------------------------------------------------- */

const EXCERPT_DEFAULT_MAX_CHARS = 1200;
const EXCERPT_MIN_PARAGRAPH_CHARS = 40;
const EXCERPT_MIN_BODY_CHARS = 80;
const HTML_LIKE_RE = /<!doctype\s+html\b|<html[\s>]|<head[\s>]|<body[\s>]|<(?:article|main|section|p|div|span|meta|h[1-6]|ul|ol|li|table|a|br)\b[^>]*>/i;
const EXCERPT_NOISE_TAGS = 'script, style, noscript, template, svg, canvas, nav, header, footer, aside, form, button, iframe, select, textarea';
const EXCERPT_ARTICLE_SELECTORS = [
  'article',
  'main',
  '.article-body',
  '.article-content',
  '.post-content',
  '.entry-content',
  '.post-body',
  '.story-body',
  '.content-body',
  '.markdown-body',
  '#article-body',
  '#article-content',
];
const EXCERPT_NOISE_SELECTOR = [
  '[class*="cookie" i]',
  '[id*="cookie" i]',
  '[class*="consent" i]',
  '[id*="consent" i]',
  '[class*="newsletter" i]',
  '[class*="subscribe" i]',
  '[class*="promo" i]',
  '[class*="advert" i]',
  '[class*="sidebar" i]',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[aria-hidden="true"]',
].join(', ');
const EXCERPT_NOISE_TEXT_RE = /^(?:we use cookies|this (?:site|website|page) uses cookies|cookies? (?:help|are used|to improve)|by (?:continuing|using (?:this|our) (?:site|website|services?))|accept (?:all )?cookies|cookie (?:policy|settings)|privacy (?:settings|policy|choices)|manage (?:your )?(?:choices|preferences|cookies)|subscribe\b|sign (?:in|up)\b|log in\b|advertisement\b|share (?:this|on)\b|follow us\b|related (?:articles|posts|stories)\b|read more\b|skip to\b)/i;

function isBoilerplateLead(text) {
  return EXCERPT_NOISE_TEXT_RE.test(String(text || '').trim().slice(0, 160));
}

function normalizeExcerptText(value) {
  return String(value || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function isNoiseExcerptText(text) {
  if (text.length < EXCERPT_MIN_PARAGRAPH_CHARS) return true;
  return EXCERPT_NOISE_TEXT_RE.test(text);
}

function paragraphsTextFrom($, root) {
  const parts = [];
  $(root)
    .find('p')
    .each((_, el) => {
      const text = normalizeExcerptText($(el).text());
      if (!isNoiseExcerptText(text)) parts.push(text);
    });
  return normalizeExcerptText(parts.join(' '));
}

function metaDescriptionFrom($) {
  const wanted = ['description', 'og:description', 'twitter:description'];
  const found = new Map();
  $('meta').each((_, el) => {
    const $el = $(el);
    const key = String($el.attr('name') || $el.attr('property') || '')
      .trim()
      .toLowerCase();
    if (!wanted.includes(key) || found.has(key)) return;
    const content = normalizeExcerptText($el.attr('content') || '');
    if (content) found.set(key, content);
  });
  for (const key of wanted) {
    if (found.has(key)) return found.get(key);
  }
  return '';
}

function limitExcerpt(text, maxChars) {
  if (!(maxChars > 0) || text.length <= maxChars) return text;
  if (maxChars <= 1) return '…';
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Extract a readable plain-text excerpt from an article HTML page.
 * Prefers body paragraphs, falls back to meta description tags, and returns
 * '' for empty input, non-HTML input, failed parses, or pages without text.
 */
export function extractReadableExcerpt(html, options = {}) {
  try {
    if (typeof html !== 'string' || !html.trim() || !HTML_LIKE_RE.test(html)) return '';
    const requested = options && typeof options === 'object' ? Number(options.maxChars) : Number.NaN;
    const maxChars = options?.maxChars !== undefined && Number.isFinite(requested) && requested > 0
      ? Math.floor(requested)
      : EXCERPT_DEFAULT_MAX_CHARS;
    const $ = cheerio.load(html);
    $(EXCERPT_NOISE_TAGS).remove();
    $(EXCERPT_NOISE_SELECTOR).remove();

    let bodyText = '';
    for (const selector of EXCERPT_ARTICLE_SELECTORS) {
      let best = '';
      $(selector).each((_, el) => {
        const text = paragraphsTextFrom($, el);
        if (text.length > best.length) best = text;
      });
      if (best.length >= EXCERPT_MIN_BODY_CHARS) {
        bodyText = best;
        break;
      }
    }
    if (bodyText.length < EXCERPT_MIN_BODY_CHARS) {
      const fallbackBody = paragraphsTextFrom($, 'body');
      if (fallbackBody.length > bodyText.length) bodyText = fallbackBody;
    }

    const excerpt = bodyText.length >= EXCERPT_MIN_BODY_CHARS ? bodyText : metaDescriptionFrom($);
    return limitExcerpt(excerpt, maxChars);
  } catch {
    return '';
  }
}

/**
 * Extract main article text with Mozilla Readability + linkedom. Returns ''
 * when the page cannot be parsed or has no meaningful body text.
 */
export function extractArticleContent(html, options = {}) {
  const requested = Number(options?.maxChars);
  const maxChars = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 6000;
  try {
    if (typeof html !== 'string' || !html.trim() || !HTML_LIKE_RE.test(html)) return '';
    let readableText = '';
    try {
      const { document } = parseHTML(html);
      const article = new Readability(document, { charThreshold: 100 }).parse();
      readableText = normalizeExcerptText(article?.textContent || '');
    } catch {
      readableText = '';
    }
    if (isBoilerplateLead(readableText)) {
      // Some sites inject a privacy/cookie modal as the first readable block;
      // prefer a clean paragraph extraction rather than keeping that noise.
      const cleanExcerpt = extractReadableExcerpt(html, { maxChars: Math.max(maxChars, 1200) });
      readableText = cleanExcerpt && !isBoilerplateLead(cleanExcerpt) ? cleanExcerpt : '';
    }
    if (readableText.length < 80) {
      const fallback = extractReadableExcerpt(html, { maxChars: Math.max(maxChars, 1200) });
      if (fallback.length > readableText.length) readableText = fallback;
    }
    return readableText ? limitExcerpt(readableText, maxChars) : '';
  } catch {
    return '';
  }
}

/* -------------------------------------------------------------------------- */
/* Time, language and text helpers                                             */
/* -------------------------------------------------------------------------- */

function toIso(value) {
  const text = textOf(value).trim();
  if (!text) return null;
  const date = new Date(text);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parseRelativeTime(value, now) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const iso = toIso(text);
  if (iso) return iso;
  const lower = text.toLowerCase();
  if (lower === 'today' || lower === 'just now' || lower === 'now') return now.toISOString();
  if (lower === 'yesterday') return new Date(now.getTime() - 86_400_000).toISOString();
  const match = lower.match(/^(\d+)\s*(minute|hour|day)s?\s+ago$/);
  if (match) {
    const amount = Number(match[1]);
    const unit = match[2] === 'minute' ? 60_000 : match[2] === 'hour' ? 3_600_000 : 86_400_000;
    return new Date(now.getTime() - amount * unit).toISOString();
  }
  return null;
}

function addDays(dateStr, delta) {
  const date = new Date(`${dateStr}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

function withinLookback(publishedAt, days, referenceDate) {
  if (!publishedAt) return true;
  const time = new Date(publishedAt).getTime();
  if (!Number.isFinite(time)) return true;
  const ageDays = (new Date(`${referenceDate}T23:59:59Z`).getTime() - time) / 86_400_000;
  return ageDays <= days && ageDays >= -2;
}

function inferLang(text) {
  const value = String(text || '');
  if (/[\u3040-\u30ff]/.test(value)) return 'ja';
  if (/[\uac00-\ud7af]/.test(value)) return 'ko';
  if (/[\u4e00-\u9fff]/.test(value)) return 'zh';
  return 'en';
}

function langKey(lang) {
  const value = String(lang || '').trim().toLowerCase();
  if (value.startsWith('zh')) return 'zh';
  if (value.startsWith('ja')) return 'ja';
  if (value.startsWith('ko')) return 'ko';
  if (value.startsWith('en')) return 'en';
  return value || 'other';
}

const LANG_PRIORITY = ['en', 'zh', 'ja', 'ko'];

// Strong AI/ML signals only. Standalone weak terms (agent/agents, open source,
// benchmark, prompt, inference, robotics, reasoning, neural, diffusion, sota)
// are deliberately absent so general tech/business titles do not pass.
const AI_PATTERNS = [
  /\b(?:ai|a\.i\.|agi|artificial intelligence|llms?|gpt(?:-\d+(?:\.\d+)?)?|chatgpt|openai|anthropic|claude|gemini|copilot|deepseek|qwen|llama|mistral|grok|agentic|multi-agent|hugging face|gradio|vllm|ollama|openrouter|mcp|machine learning|deep learning|reinforcement learning|neural networks?|computer vision|natural language processing|nlp|multimodal|vision[- ]language|fine-tun\w*|embedding models?|vector database|vector embeddings?|prompt engineering|prompt injection|reasoning models?|transformers?|diffusion models?|stable diffusion|foundation models?|world models?|chatbots?|text-to-(?:image|video|speech)|autonomous driving|self-driving|llama\.cpp)\b/i,
  /\ba\.i\./i,
  /\bRAG\b/,
  /\b(?:BERT|ResNet|ImageNet|AlexNet|Midjourney|Sora)\b/,
  /人工智能|大模型|大語言模型|大语言模型|语言模型|語言模型|智能体|智能體|生成式|机器学习|機器學習|深度学习|深度學習|神经网络|神經網絡|具身智能|多模态|多模態|推理模型|开源模型|開源模型|智能驾驶|智駕|世界模型|基础模型|基座模型|机器人大脑|人形机器人/,
  /人工知能|大規模言語モデル|言語モデル|生成ai|機械学習|ディープラーニング|ニューラルネットワーク|推論モデル|マルチモーダル|基盤モデル|世界モデル|画像生成|動画生成|音声生成|エージェンティック|クロード|ジェミニ/,
  /인공지능|생성형|머신러닝|딥러닝|뉴럴\s*네트워크|멀티모달|챗봇|클로드|제미나이|챗gpt|언어\s*모델|오픈소스\s*모델|ai\s*반도체|추론\s*모델|에이전틱|휴머노이드/,
];

export function isAiRelated(text) {
  const haystack = String(text || '');
  return AI_PATTERNS.some((pattern) => pattern.test(haystack));
}

function aiExemptSet(value) {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value.map(String));
  if (value && typeof value === 'object') return new Set(Object.keys(value).filter((key) => value[key]).map(String));
  return new Set();
}

export function resolveAiExemptSources(config = {}) {
  const ids = new Set();
  for (const feed of asArray(config.feeds)) {
    if (feed?.aiExempt === true && feed.id) ids.add(String(feed.id));
  }
  for (const spec of asArray(config.cclankSources)) {
    if (spec?.aiExempt === true) {
      if (spec.id) ids.add(String(spec.id));
      if (spec.key) ids.add(String(spec.key));
    }
  }
  return ids;
}

function isAiFrontierItem(item, options = {}) {
  const exemptValue = options && typeof options === 'object' && 'aiExemptSources' in options
    ? options.aiExemptSources
    : options;
  const exempt = aiExemptSet(exemptValue);
  if (exempt.has(String(item?.sourceId || '')) || exempt.has(String(item?.sourceName || ''))) return true;
  return isAiRelated(String(item?.title || ''));
}

function bumpAiFiltered(stats, key, count = 1) {
  if (!stats) return;
  stats[key] = (Number(stats[key]) || 0) + count;
}

function makeId(prefix, url, title = '') {
  const digest = createHash('sha1').update(`${url || ''}|${title || ''}`).digest('hex').slice(0, 12);
  return `${prefix}-${digest}`;
}

function parseHeatValue(heat) {
  if (typeof heat === 'number' && Number.isFinite(heat)) return Math.max(0, heat);
  const match = String(heat ?? '').replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  return match ? Math.max(0, Number(match[0])) : 0;
}

function candidateQuality(item, nowMs) {
  const heat = Math.min(parseHeatValue(item.heat), 800);
  let recency = 0;
  if (item.publishedAt) {
    const ageHours = Math.max(0, (nowMs - new Date(item.publishedAt).getTime()) / 3_600_000);
    recency = ageHours <= 48 ? (48 - ageHours) / 4 : 0;
  } else {
    recency = 3;
  }
  const summaryQuality = Math.min(800, String(item.summary || '').length) / 100;
  return heat + recency + summaryQuality;
}

/* -------------------------------------------------------------------------- */
/* Network + subprocess primitives                                             */
/* -------------------------------------------------------------------------- */

async function readResponseText(response, maxBytes) {
  if (!maxBytes || !response.body) return response.text();
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body.cancel().catch(() => {});
    throw new Error(`Response too large (${declared} bytes)`);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error(`Response too large (>${maxBytes} bytes)`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

async function fetchText(
  url,
  { timeoutMs = 22000, headers = {}, attempts = 2, maxBytes = 0, htmlOnly = false, fetchImpl } = {},
) {
  let lastError;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    try {
      const fetchFn = fetchImpl || globalThis.fetch;
      const response = await fetchFn(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'User-Agent': UA,
          Accept: '*/*',
          ...headers,
        },
      });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      if (htmlOnly) {
        const contentType = response.headers.get('content-type') || '';
        if (contentType && !/text\/html|application\/xhtml\+xml/i.test(contentType)) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`Unsupported content type: ${contentType.split(';')[0].trim()}`);
        }
      }
      return await readResponseText(response, maxBytes);
    } catch (error) {
      lastError = error;
      const retriable = error instanceof SyntaxError || !error.status || error.status === 429 || error.status >= 500;
      if (attempt + 1 < attempts && retriable) {
        await sleep(1200);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

export function runProcess(command, args = [], options = {}) {
  const {
    cwd = ROOT,
    env = safeChildEnv(process.env),
    timeoutMs = 75_000,
    maxStdoutBytes = 32 * 1024 * 1024,
    maxStderrBytes = 4 * 1024 * 1024,
  } = options;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ ok: false, code: null, stdout: '', stderr: '', error: error.message, timedOut: false });
      return;
    }
    const out = [];
    const err = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;
    let overflow = false;
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };
    const kill = (reason) => {
      if (reason === 'timeout') timedOut = true;
      if (reason === 'overflow') overflow = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    };
    const timer = setTimeout(() => kill('timeout'), Math.max(1000, timeoutMs));
    child.stdout.on('data', (chunk) => {
      outLen += chunk.length;
      if (outLen > maxStdoutBytes) {
        kill('overflow');
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errLen += chunk.length;
      if (errLen <= maxStderrBytes) err.push(chunk);
    });
    child.on('error', (error) => {
      finish({
        ok: false,
        code: null,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        error: error.message,
        timedOut,
        overflow,
      });
    });
    child.on('close', (code, signal) => {
      finish({
        ok: !timedOut && !overflow && code === 0,
        code,
        signal: signal || null,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        overflow,
        ...(timedOut ? { error: `timeout after ${timeoutMs}ms` } : {}),
        ...(overflow ? { error: `stdout exceeded ${maxStdoutBytes} bytes` } : {}),
      });
    });
  });
}

function normalizeCommandResult(result) {
  if (typeof result === 'string' || Buffer.isBuffer(result)) {
    return { ok: true, code: 0, stdout: String(result), stderr: '', error: '', timedOut: false };
  }
  const raw = result && typeof result === 'object' ? result : {};
  const code = raw.code ?? raw.status ?? null;
  const ok = raw.ok !== undefined ? Boolean(raw.ok) : code === 0;
  let stdout = raw.stdout;
  if (stdout == null) stdout = '';
  if (typeof stdout !== 'string') stdout = JSON.stringify(stdout);
  let stderr = raw.stderr;
  if (stderr == null) stderr = '';
  if (typeof stderr !== 'string') stderr = String(stderr);
  const error = raw.error || raw.message || (!ok ? (stderr.trim() || `exit code ${code ?? 'unknown'}`) : '');
  return { ok, code, stdout, stderr, error: String(error || ''), timedOut: Boolean(raw.timedOut) };
}

function parseJsonLoose(text) {
  const value = String(text ?? '').trim();
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    /* fall through to locating an embedded JSON value */
  }
  for (const [open, close] of [['[', ']'], ['{', '}']]) {
    const start = value.indexOf(open);
    const end = value.lastIndexOf(close);
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(value.slice(start, end + 1));
      } catch {
        /* keep trying */
      }
    }
  }
  return null;
}

function extractRows(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  for (const key of ['items', 'papers', 'results', 'data', 'repos', 'entries']) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
}

async function readJsonFileIfExists(filePath) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return parseJsonLoose(text);
  } catch {
    return null;
  }
}

function validateReportDate(date) {
  if (!isCalendarDate(date)) throw new Error(`REPORT_DATE must be YYYY-MM-DD, got: ${date}`);
}

function skillPaths(root) {
  return {
    fetchNews: path.join(root, '.dsh', 'skills', 'news-aggregator-skill', 'scripts', 'fetch_news.py'),
    fetchUserFeeds: path.join(root, '.dsh', 'skills', 'news-aggregator-skill', 'scripts', 'fetch_user_feeds.py'),
    dailyPapers: path.join(root, '.dsh', 'skills', 'dailypaper-skills', 'skills', 'daily-papers', 'fetch_and_score.py'),
    githubTrending: path.join(root, '.dsh', 'skills', 'dailypaper-skills', 'skills', 'github-trending', 'fetch_trending.py'),
  };
}

function getRunPaths(root, date) {
  const rawDir = path.join(root, 'raw', date);
  const tmpDir = path.join(rawDir, 'tmp');
  return {
    rawDir,
    tmpDir,
    rawJsonPath: path.join(rawDir, 'raw.json'),
    rawMdPath: path.join(rawDir, 'raw.md'),
    opmlPath: path.join(tmpDir, 'main_sources.opml'),
    papersOutput: path.join(tmpDir, 'papers.json'),
    papersCandidates: path.join(tmpDir, 'paper-candidates.json'),
    papersUsage: path.join(tmpDir, 'paper-usage.json'),
    githubTrendingOutput: path.join(tmpDir, 'github-trending.json'),
    skills: skillPaths(root),
  };
}

/* -------------------------------------------------------------------------- */
/* RSS parsing + OPML                                                          */
/* -------------------------------------------------------------------------- */

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
  processEntities: true,
});

function linkFrom(node) {
  const links = asArray(node.link);
  for (const link of links) {
    if (typeof link === 'string' && /^https?:\/\//i.test(link)) return link;
    if (link && typeof link === 'object') {
      const rel = link['@_rel'];
      const href = link['@_href'] || link['#text'];
      if (href && /^https?:\/\//i.test(href) && (!rel || rel === 'alternate')) return href;
    }
  }
  for (const fallback of [node.guid, node.id]) {
    const value = typeof fallback === 'string' ? fallback : fallback?.['#text'];
    if (typeof value === 'string' && /^https?:\/\//i.test(value)) return value;
  }
  return '';
}

export function parseFeed(xml) {
  const doc = parser.parse(xml);
  let nodes = [];
  if (doc?.rss?.channel) nodes = asArray(doc.rss.channel.item);
  else if (doc?.feed?.entry) nodes = asArray(doc.feed.entry);
  else if (doc?.RDF?.item) nodes = asArray(doc.RDF.item);

  return nodes.map((node) => {
    const title = cleanText(textOf(node.title), 240);
    const url = linkFrom(node);
    // Prefer the thickest available field: descriptions are often a one-line
    // teaser while content:encoded carries the full post body.
    const summaryCandidates = [node.description, node.summary, node.content, node.encoded]
      .map((part) => cleanText(textOf(part), 0))
      .filter(Boolean);
    const longestSummary = summaryCandidates.reduce(
      (longest, candidate) => (candidate.length > longest.length ? candidate : longest),
      '',
    );
    const summary = truncateText(longestSummary, 800);
    const publishedAt = toIso(node.pubDate ?? node.published ?? node.updated ?? node.date ?? node.created ?? node.modified);
    const bookmarkCount = Number.parseInt(textOf(node.bookmarkcount).replace(/[^\d]/g, ''), 10);
    return {
      title,
      url,
      summary,
      publishedAt,
      bookmarkCount: Number.isFinite(bookmarkCount) && bookmarkCount > 0 ? bookmarkCount : null,
    };
  });
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildOpml(feeds, options = {}) {
  const title = options.title || 'AI News Daily Main Feeds';
  const outlines = asArray(feeds)
    .filter((feed) => feed && feed.url)
    .map(
      (feed) =>
        `    <outline type="rss" text="${escapeXml(feed.name || feed.id || feed.url)}" title="${escapeXml(feed.name || feed.id || feed.url)}" xmlUrl="${escapeXml(feed.url)}"${feed.lang ? ` category="${escapeXml(feed.lang)}"` : ''}/>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head>\n    <title>${escapeXml(title)}</title>\n  </head>\n  <body>\n${outlines}\n  </body>\n</opml>\n`;
}

/* -------------------------------------------------------------------------- */
/* Hacker News article enrichment (legacy export + frontier enrichment)        */
/* -------------------------------------------------------------------------- */

const HN_EXCERPT_MAX_CHARS = 1200;
const HN_EXCERPT_TIMEOUT_MS = 9000;
const HN_EXCERPT_FETCH_MAX_BYTES = 2 * 1024 * 1024;
const UNFETCHABLE_ARTICLE_HOSTS = [
  'x.com',
  'twitter.com',
  't.co',
  'news.ycombinator.com',
  'ycombinator.com',
  'youtube.com',
  'youtu.be',
  'vimeo.com',
  'github.com',
  'gist.github.com',
  'gitlab.com',
  'bitbucket.org',
  'reddit.com',
  'instagram.com',
  'facebook.com',
  'fb.com',
  'tiktok.com',
  'linkedin.com',
  'threads.net',
  'bsky.app',
  'discord.com',
  'discord.gg',
  'apps.apple.com',
  'itunes.apple.com',
  'play.google.com',
];

export function isFetchableArticleUrl(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (UNFETCHABLE_ARTICLE_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`))) return false;
  if (/\.(?:pdf|jpe?g|png|gif|webp|svg|mp4|mov|mp3|zip|gz|exe|dmg)$/i.test(url.pathname)) return false;
  return true;
}

/**
 * Fill in summaries for selected Hacker News items by fetching their external
 * articles in parallel. This is best-effort: failures leave the summary empty
 * and never fail the Hacker News source or alter item selection/fields.
 */
export async function enrichHackerNewsSummaries(items, options = {}) {
  const requestedLimit = Number(options.limit);
  const limit = Number.isFinite(requestedLimit) && requestedLimit >= 0
    ? Math.floor(requestedLimit)
    : Math.max(0, Math.floor(Number(config.limits?.hn) || 0));
  const targets = (Array.isArray(items) ? items : [])
    .slice(0, limit)
    .filter((item) => item && typeof item === 'object' && !item.summary);
  if (targets.length === 0) return items;

  const results = await Promise.allSettled(
    targets.map(async (item) => {
      if (!isFetchableArticleUrl(item.url)) return;
      const html = await fetchText(item.url, {
        timeoutMs: options.timeoutMs || HN_EXCERPT_TIMEOUT_MS,
        attempts: 1,
        headers: ARTICLE_HEADERS,
        maxBytes: options.maxBytes || HN_EXCERPT_FETCH_MAX_BYTES,
        htmlOnly: true,
        fetchImpl: options.fetchImpl,
      });
      const excerpt = extractReadableExcerpt(html, { maxChars: options.maxChars || HN_EXCERPT_MAX_CHARS });
      if (excerpt) item.summary = excerpt;
    }),
  );
  for (const result of results) {
    if (result.status === 'rejected') {
      console.warn(`[collect] HN article excerpt skipped: ${String(result.reason?.message || result.reason || 'unknown error')}`);
    }
  }
  return items;
}

/* -------------------------------------------------------------------------- */
/* Candidate normalization                                                     */
/* -------------------------------------------------------------------------- */

function cclankSourceSpecs(configValue) {
  const configured = Array.isArray(configValue?.cclankSources) ? configValue.cclankSources : [];
  const base = configured.length > 0 ? configured : DEFAULT_CCLANK_SOURCES;
  const defaults = new Map(DEFAULT_CCLANK_SOURCES.map((spec) => [spec.key || spec.id, spec]));
  return base
    .filter((spec) => spec && (spec.key || spec.id))
    .map((spec) => {
      const key = spec.key || spec.id;
      const fallback = defaults.get(key) || {};
      return {
        ...fallback,
        ...spec,
        id: spec.id || spec.key || fallback.id || key,
        key,
        name: spec.name || fallback.name || key,
        lang: spec.lang || fallback.lang || 'en',
        kind: spec.kind || fallback.kind || 'news',
        fetchLimit: Math.max(1, Math.floor(Number(spec.fetchLimit) || fallback.fetchLimit || 20)),
        timeoutMs: Math.max(1000, Math.floor(Number(spec.timeoutMs) || fallback.timeoutMs || 75_000)),
        keywords: asArray(spec.keywords ?? fallback.keywords).map(String).filter(Boolean),
      };
    });
}

export function normalizeCclankItem(raw, sourceConfig = {}, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const spec = typeof sourceConfig === 'string'
    ? cclankSourceSpecs({ cclankSources: DEFAULT_CCLANK_SOURCES }).find((s) => s.key === sourceConfig || s.id === sourceConfig) || { key: sourceConfig, id: sourceConfig, name: sourceConfig, lang: 'en' }
    : sourceConfig;
  const key = spec.key || spec.id || 'cclank';
  const now = options.now instanceof Date ? options.now : new Date();
  if (key === 'hackernews' && raw.smart_fill) return null;
  const title = cleanText(raw.title || raw.story_title || '', 240);
  const hnUrl = raw.hn_url || raw.hnUrl || (String(raw.url || '').includes('news.ycombinator.com/item') ? raw.url : '');
  const url = String(raw.url || raw.link || hnUrl || '').trim();
  if (!title || !/^https?:\/\//i.test(url)) return null;
  const summaryRaw = raw.summary ?? raw.description ?? raw.content ?? raw.text ?? raw.excerpt ?? '';
  const summary = cleanText(summaryRaw, 800);
  if (spec?.aiExempt !== true && !isAiRelated(title)) {
    bumpAiFiltered(options.stats, 'cclank');
    return null;
  }
  const rawTime = raw.time ?? raw.publishedAt ?? raw.published_at ?? raw.date ?? raw.created_at ?? null;
  const publishedAt = parseRelativeTime(rawTime, now);
  const timeMs = publishedAt ? new Date(publishedAt).getTime() : now.getTime();
  const heatRaw = raw.heat ?? raw.points ?? raw.reactions ?? raw.score ?? '';
  const heat = typeof heatRaw === 'number' ? String(heatRaw) : String(heatRaw || '').trim();
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map(String).filter(Boolean)
    : typeof raw.tags === 'string' && raw.tags.trim()
      ? raw.tags.split(',').map((tag) => tag.trim()).filter(Boolean)
      : undefined;
  return {
    id: makeId(key, url, title),
    sourceId: spec.id || key,
    sourceName: spec.name || key,
    lang: spec.lang || inferLang(`${title} ${summary}`),
    kind: spec.kind || 'news',
    title,
    url,
    summary,
    publishedAt,
    time: timeMs,
    heat,
    ...(hnUrl && key === 'hackernews' ? { discussionUrl: hnUrl } : {}),
    ...(tags ? { tags } : {}),
    contentStatus: summary ? 'summary_only' : 'pending',
  };
}

function findRssFeed(raw, feeds) {
  const source = String(raw?.source || raw?.sourceName || raw?.feedName || raw?.feed || '').trim();
  const sourceId = String(raw?.sourceId || raw?.feedId || '').trim();
  if (sourceId) {
    const byId = feeds.find((feed) => feed.id === sourceId);
    if (byId) return byId;
  }
  if (source) {
    const exact = feeds.find((feed) => feed.name === source || feed.id === source);
    if (exact) return exact;
    const lower = source.toLowerCase();
    const loose = feeds.find(
      (feed) => String(feed.name || '').toLowerCase() === lower || String(feed.name || '').toLowerCase().includes(lower) || lower.includes(String(feed.name || '').toLowerCase()),
    );
    if (loose) return loose;
  }
  const host = (() => {
    try {
      return new URL(String(raw?.url || '')).hostname.replace(/^www\./, '').toLowerCase();
    } catch {
      return '';
    }
  })();
  if (host) {
    const byHost = feeds.find((feed) => {
      try {
        const feedHost = new URL(feed.url).hostname.replace(/^www\./, '').toLowerCase();
        return feedHost === host || feedHost.endsWith(`.${host}`) || host.endsWith(`.${feedHost}`);
      } catch {
        return false;
      }
    });
    if (byHost) return byHost;
  }
  return null;
}

export function normalizeRssItem(raw, feeds, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const now = options.now instanceof Date ? options.now : new Date();
  const reportDate = options.reportDate || reportDateIn(options.timezone || 'Asia/Shanghai', now);
  const feed = findRssFeed(raw, feeds);
  const title = cleanText(raw.title || '', 240);
  const url = String(raw.url || raw.link || '').trim();
  if (!title || !/^https?:\/\//i.test(url)) return null;
  const summary = cleanText(raw.summary ?? raw.description ?? raw.content ?? '', 800);
  if (feed?.aiExempt !== true && !isAiRelated(title)) {
    bumpAiFiltered(options.stats, 'rss');
    return null;
  }
  const publishedRaw = raw.time ?? raw.publishedAt ?? raw.pubDate ?? raw.date ?? null;
  const publishedAt = parseRelativeTime(publishedRaw, now);
  const timeMs = publishedAt ? new Date(publishedAt).getTime() : now.getTime();
  if (feed) {
    const lookback = Number(feed.lookbackDays) > 0 ? Number(feed.lookbackDays) : (options.limits?.feedLookbackDefault ?? 7);
    if (publishedAt && !withinLookback(publishedAt, lookback, reportDate)) return null;
    return {
      id: makeId(feed.id, url, title),
      sourceId: feed.id,
      sourceName: feed.name,
      lang: feed.lang || inferLang(`${title} ${summary}`),
      kind: feed.kind || 'media',
      title,
      url,
      summary,
      publishedAt,
      time: timeMs,
      heat: raw.heat != null ? String(raw.heat) : (raw.bookmarkCount ? `${raw.bookmarkCount} 用户收藏` : ''),
      contentStatus: summary ? 'summary_only' : 'pending',
    };
  }
  const sourceName = cleanText(raw.source || raw.sourceName || 'RSS', 80) || 'RSS';
  const inferred = inferLang(`${title} ${summary}`);
  return {
    id: makeId(`rss-${inferred}`, url, title),
    sourceId: raw.sourceId ? String(raw.sourceId) : `rss-${inferred}`,
    sourceName,
    lang: inferred,
    kind: 'media',
    title,
    url,
    summary,
    publishedAt,
    time: timeMs,
    heat: raw.heat != null ? String(raw.heat) : '',
    contentStatus: summary ? 'summary_only' : 'pending',
  };
}

function normalizePaperRow(row, options = {}) {
  if (!row || typeof row !== 'object') return null;
  const now = options.now instanceof Date ? options.now : new Date();
  const title = cleanText(row.title || row.name || '', 300);
  let url = String(row.url || row.link || '').trim();
  if (!url && row.pdf) url = String(row.pdf).replace('/pdf/', '/abs/').replace(/\.pdf$/i, '');
  if (!url && row.id && /^\d{4}\.\d{4,5}(v\d+)?$/.test(String(row.id))) url = `https://arxiv.org/abs/${row.id}`;
  if (!title || !/^https?:\/\//i.test(url)) return null;
  const abstract = cleanText(row.abstract ?? row.summary ?? row.ai_summary ?? '', 4000);
  const summary = truncateText(abstract, 2000);
  const rawDate = row.date ?? row.publishedAt ?? row.published ?? row.updated ?? null;
  let publishedAt = parseRelativeTime(rawDate, now);
  if (publishedAt && /^\d{4}-\d{2}-\d{2}$/.test(String(rawDate).trim())) {
    publishedAt = `${String(rawDate).trim()}T00:00:00.000Z`;
  }
  const timeMs = publishedAt ? new Date(publishedAt).getTime() : now.getTime();
  const authors = (() => {
    const value = row.authors ?? row.author ?? '';
    if (Array.isArray(value)) {
      return value
        .map((entry) => (typeof entry === 'string' ? entry : entry?.name || entry?.author || ''))
        .filter(Boolean)
        .join(', ');
    }
    return cleanText(value, 500);
  })();
  const scoreRaw = Number(row.score ?? 0);
  const score = Number.isFinite(scoreRaw) ? scoreRaw : 0;
  const upvotesCandidate = row.hf_upvotes ?? row.upvotes ?? row.upvotes_count ?? null;
  const upvotesNum = upvotesCandidate == null || upvotesCandidate === '' ? Number.NaN : Number(upvotesCandidate);
  const upvotes = Number.isFinite(upvotesNum) ? upvotesNum : null;
  const source = String(row.source || 'hf').trim() || 'hf';
  const paperId = String(row.id || row.arxiv_id || '').trim();
  const canonicalPaperId = paperId || (url.match(/\/(?:abs|papers)\/([^/?#]+)/)?.[1] || '').replace(/v\d+$/i, '');
  const sourceName = /arxiv/i.test(source)
    ? 'arXiv'
    : /hf-daily/i.test(source)
      ? 'Hugging Face Daily Papers'
      : /hf-trending/i.test(source)
        ? 'Hugging Face Trending Papers'
        : `Hugging Face (${source})`;
  const heat = upvotes != null ? `${upvotes} upvotes` : score ? `score ${score}` : '';
  return {
    id: makeId('paper', url, title),
    sourceId: `paper-${source.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    sourceName,
    lang: 'en',
    kind: 'paper',
    title,
    url,
    summary,
    abstract,
    authors,
    publishedAt,
    time: timeMs,
    heat,
    score,
    upvotes: upvotes ?? 0,
    hf_upvotes: upvotes,
    canonicalPaperId,
    paperDate: rawDate ? String(rawDate) : null,
    category: row.category || row.primary_category || '',
    pdf: row.pdf || row.pdfUrl || '',
    source,
    contentStatus: 'abstract',
  };
}

/* -------------------------------------------------------------------------- */
/* Pure selection helpers                                                      */
/* -------------------------------------------------------------------------- */

function paperPriorityCompare(a, b) {
  const ua = a.hf_upvotes ?? -1;
  const ub = b.hf_upvotes ?? -1;
  if (ua !== ub) return ub - ua;
  if (a.score !== b.score) return b.score - a.score;
  if (a.time !== b.time) return b.time - a.time;
  return String(a.id).localeCompare(String(b.id));
}

/**
 * Filter papers against persistent seen hashes and in-pool duplicates, keeping
 * the highest hf_upvotes/score first. URL/arXiv-id matching comes from dedupe's
 * itemHashes; full normalized titles are additionally compared so short titles
 * are deduped too.
 */
export function selectPaperCandidates(papers, options = {}) {
  const seenMap = options.seen && typeof options.seen === 'object' && options.seen.seen && typeof options.seen.seen === 'object'
    ? options.seen.seen
    : options.seen || {};
  const sorted = [...asArray(papers)].filter(Boolean).sort(paperPriorityCompare);
  const seenKeys = new Set(Object.keys(seenMap));
  const poolKeys = new Set();
  const poolTitles = new Set();
  const unseen = [];
  for (const paper of sorted) {
    const hashes = itemHashes(paper);
    if (hashes.some((hash) => seenKeys.has(hash))) continue;
    if (hashes.some((hash) => poolKeys.has(hash))) continue;
    const title = normalizeTitle(paper.title);
    if (title && poolTitles.has(title)) continue;
    for (const hash of hashes) poolKeys.add(hash);
    if (title) poolTitles.add(title);
    unseen.push(paper);
  }
  return unseen;
}

/**
 * Pick final frontier candidates with per-source caps, language floors and
 * source-rotating round robin. `deduper` is shared with papers so any URL/title
 * already accepted (or in seen history) is skipped and never consumes a slot.
 */
export function selectFrontierCandidates(items, options = {}) {
  const deduper = options.deduper || createDeduper({ seen: {} });
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
  const limit = Number.isFinite(Number(options.limit))
    ? Math.max(0, Math.floor(Number(options.limit)))
    : limits.targetTotal;
  if (limit <= 0) return [];
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const nowMs = now.getTime();
  const perFeed = Math.max(1, Math.floor(Number(limits.frontierPerFeed) || 4));
  const cclankCap = Math.max(perFeed, Math.floor(Number(limits.frontierCclankCap) || 12));
  const hnCap = Math.max(1, Math.floor(Number(limits.frontierHnCap) || 10));
  const qiitaCap = Math.max(1, Math.floor(Number(limits.frontierQiitaCap) || 5));
  const cclankCommunityKeys = new Set(['devto', 'ai_newsletters']);
  const floor = Math.max(0, Math.min(limit, Math.floor(Number(limits.frontierPerLangFloor ?? 4))));

  const queued = [];
  for (let index = 0; index < asArray(items).length; index += 1) {
    const item = items[index];
    if (!item || typeof item !== 'object') continue;
    if (!item.title || !item.url || !/^https?:\/\//i.test(String(item.url))) continue;
    if (!isAiFrontierItem(item, { aiExemptSources: options.aiExemptSources })) {
      bumpAiFiltered(options.stats, 'frontier');
      continue;
    }
    const sourceKey = String(item.sourceId || item.sourceName || 'unknown');
    const lang = langKey(item.lang);
    queued.push({ item, index, lang, sourceKey, sourceName: String(item.sourceName || ''), quality: candidateQuality(item, nowMs) });
  }

  const queuesByLang = new Map();
  for (const entry of queued) {
    if (!queuesByLang.has(entry.lang)) queuesByLang.set(entry.lang, new Map());
    const bySource = queuesByLang.get(entry.lang);
    if (!bySource.has(entry.sourceKey)) bySource.set(entry.sourceKey, []);
    bySource.get(entry.sourceKey).push(entry);
  }
  const queues = new Map();
  for (const [lang, bySource] of queuesByLang.entries()) {
    const list = [];
    for (const [sourceKey, entries] of bySource.entries()) {
      entries.sort((a, b) => b.quality - a.quality || b.index - a.index || (a.item.time > b.item.time ? -1 : 1));
      list.push({ key: sourceKey, name: entries[0].sourceName, items: entries, pos: 0 });
    }
    list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    queues.set(lang, list);
  }

  const selected = [];
  const selectedBySource = new Map();
  const selectedByLang = new Map();
  const capFor = (queue) => {
    const key = queue.key.toLowerCase();
    const name = queue.name.toLowerCase();
    if (key === 'hackernews' || key === 'hacker-news' || key === 'hn' || key === 'hacker news') return hnCap;
    if (key.includes('qiita') || name.includes('qiita')) return qiitaCap;
    // Dev.to and AI Newsletters are large non-RSS cclank pools, not OPML feeds.
    // Keep them bounded per source but allow more than an RSS feed's 4 so a
    // day with thin RSS output can still reach the frontier target. OPML feeds
    // (including devto-ai etc.), HN and Qiita caps are unchanged.
    if (cclankCommunityKeys.has(key)) return cclankCap;
    return perFeed;
  };
  const isRejected = (item) => {
    const status = deduper.inspect(item).status;
    return status === 'seen' || status === 'same-run';
  };

  const pickOne = (lang) => {
    const list = queues.get(lang) || [];
    for (;;) {
      const available = [];
      for (const queue of list) {
        const used = selectedBySource.get(queue.key) || 0;
        if (used >= capFor(queue)) continue;
        while (queue.pos < queue.items.length && isRejected(queue.items[queue.pos].item)) queue.pos += 1;
        if (queue.pos >= queue.items.length) continue;
        available.push(queue);
      }
      if (available.length === 0) return null;
      available.sort((a, b) => {
        const usedA = selectedBySource.get(a.key) || 0;
        const usedB = selectedBySource.get(b.key) || 0;
        if (usedA !== usedB) return usedA - usedB;
        const entryA = a.items[a.pos];
        const entryB = b.items[b.pos];
        if (entryA.quality !== entryB.quality) return entryB.quality - entryA.quality;
        if (entryA.index !== entryB.index) return entryA.index - entryB.index;
        return a.key < b.key ? -1 : 1;
      });
      const queue = available[0];
      const entry = queue.items[queue.pos];
      queue.pos += 1;
      const result = deduper.accept(entry.item);
      if (!result.accepted) continue;
      selectedBySource.set(queue.key, (selectedBySource.get(queue.key) || 0) + 1);
      selectedByLang.set(lang, (selectedByLang.get(lang) || 0) + 1);
      selected.push(entry.item);
      return entry.item;
    }
  };

  // 1. Language floors: try to guarantee en/zh/ja/ko presence before filling.
  for (const lang of LANG_PRIORITY) {
    if (!queues.has(lang)) continue;
    while (selected.length < limit && (selectedByLang.get(lang) || 0) < floor) {
      if (!pickOne(lang)) break;
    }
  }

  // 2. Fill remaining slots by round-robin across languages (least selected
  //    first), rotating sources inside each language by current usage.
  const allLangs = [...queues.keys()];
  const langOrder = (lang) => {
    const pos = LANG_PRIORITY.indexOf(lang);
    return pos >= 0 ? pos : LANG_PRIORITY.length;
  };
  while (selected.length < limit) {
    const order = allLangs
      .slice()
      .sort((a, b) => (selectedByLang.get(a) || 0) - (selectedByLang.get(b) || 0) || langOrder(a) - langOrder(b));
    let progressed = false;
    for (const lang of order) {
      if (selected.length >= limit) break;
      if (pickOne(lang)) progressed = true;
    }
    if (!progressed) break;
  }
  return selected;
}

/**
 * Build the github-ai-top20 bundle. Returns null when there are no items so
 * callers can emit `githubTop20: []` without creating a bundle-level key.
 */
export function buildGithubBundle(items, options = {}) {
  const list = asArray(items).filter(Boolean);
  if (list.length === 0) return null;
  const removed = options.maxItems ? Math.max(0, Math.floor(options.maxItems)) : 20;
  const bounded = list.slice(0, removed);
  const normalized = bounded.map((item, index) => ({
    id: item.id || makeId('github', item.url, item.fullName || item.title || ''),
    rank: index + 1,
    fullName: item.fullName || item.title || '',
    title: item.fullName || item.title || '',
    url: item.url,
    stars: Number.isFinite(Number(item.stars)) ? Number(item.stars) : 0,
    starsToday: item.starsToday == null ? null : Number(item.starsToday),
    language: item.language ?? null,
    basis: item.basis || 'trending-daily',
    summary: String(item.summary || '').trim() || `${item.fullName || item.title || 'GitHub 项目'}（${item.url}）`,
  }));
  const trendingCount = normalized.filter((item) => String(item.basis).startsWith('trending')).length;
  const searchCount = normalized.length - trendingCount;
  return {
    id: 'github-ai-top20',
    type: 'github-top20',
    title: `GitHub 当日 AI 项目 Top ${normalized.length}`,
    url: 'https://github.com/trending',
    summary: `GitHub 当日 AI 热门项目共 ${normalized.length} 个：今日趋势榜 ${trendingCount} 个，Search API 补齐 ${searchCount} 个（已读项目不重复展示）。`,
    items: normalized,
  };
}

/**
 * Enrich only the final selected frontier items. Items whose existing summary
 * is short (roughly < 300 chars, or visibly truncated) get Readability body
 * extraction; failures and unfetchable URLs keep the original summary and are
 * marked contentStatus: 'summary_only'. Every candidate ends up with a
 * non-empty factual summary.
 */
export async function enrichFrontierContent(items, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return list;
  const logger = options.logger || console;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const now = options.now instanceof Date ? options.now : new Date();
  const concurrency = Math.min(6, Math.max(1, Math.floor(Number(limits.readabilityConcurrency) || 6)));
  const minSummary = Math.max(0, Number(limits.readabilityMinSummary) || 300);
  const maxBytes = Math.max(1024, Number(limits.readabilityMaxBytes) || 2 * 1024 * 1024);
  const timeoutMs = Math.max(1000, Number(limits.readabilityTimeoutMs) || 10_000);
  const maxCharsDefault = Math.max(500, Number(limits.readabilityMaxChars) || 6000);
  const hnChars = Math.max(200, Number(limits.hnExcerptMaxChars) || 1200);
  const fallbackSummary = (item) => {
    const title = String(item.title || '').trim();
    const sourceName = String(item.sourceName || '来源').trim();
    if (item.sourceId === 'hackernews') {
      const points = item.heat ? `（${item.heat}）` : '';
      return `Hacker News 热门讨论：${title}${points}。原文正文暂不可抓取，摘要来自标题与热度信息。`;
    }
    if (title) return `${sourceName}：${title}。正文暂不可抓取，摘要来自来源标题与元信息。`;
    return `${sourceName} 条目（正文暂不可抓取）`;
  };
  const needsFullText = (item) => {
    const summary = String(item.summary || '').trim();
    if (!summary) return true;
    if (item.sourceId === 'hackernews' && summary.length < Math.max(minSummary, hnChars)) return true;
    if (summary.length < minSummary) return true;
    if (summary.length <= minSummary + 40 && /(?:\.\.\.|…)\s*$/.test(summary)) return true;
    return false;
  };

  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      const item = list[index];
      item.contentStatus = 'summary_only';
      if (!needsFullText(item)) {
        if (!String(item.summary || '').trim()) item.summary = fallbackSummary(item);
        continue;
      }
      if (!isFetchableArticleUrl(item.url)) {
        if (!String(item.summary || '').trim()) item.summary = fallbackSummary(item);
        continue;
      }
      try {
        const maxChars = item.sourceId === 'hackernews' ? hnChars : maxCharsDefault;
        const html = await fetchText(item.url, {
          timeoutMs,
          attempts: 1,
          headers: ARTICLE_HEADERS,
          maxBytes,
          htmlOnly: true,
          fetchImpl,
        });
        const extracted = extractArticleContent(html, { maxChars }) || extractReadableExcerpt(html, { maxChars });
        const existing = String(item.summary || '').trim();
        if (extracted && (!existing || extracted.length > existing.length)) {
          item.summary = extracted;
          item.contentStatus = 'full';
        }
      } catch (error) {
        logger.warn?.(`[collect] readability fallback for ${item.url}: ${String(error?.message || error)}`);
      }
      if (!String(item.summary || '').trim()) item.summary = fallbackSummary(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, () => worker()));
  return list;
}

/* -------------------------------------------------------------------------- */
/* Source orchestration                                                        */
/* -------------------------------------------------------------------------- */

function makeSourceStatus(id, name, lang, status, count, extra = {}) {
  return {
    id,
    name,
    lang,
    status,
    count,
    ...(extra.error ? { error: String(extra.error) } : {}),
    ...(extra.fallback !== undefined ? { fallback: Boolean(extra.fallback) } : {}),
  };
}

function commandInvoker(ctx) {
  return async (spec) => {
    try {
      const result = ctx.runCommand ? await ctx.runCommand(spec) : await runProcess(spec.command, spec.args, spec);
      return normalizeCommandResult(result);
    } catch (error) {
      return { ok: false, code: null, stdout: '', stderr: '', error: String(error?.message || error), timedOut: false };
    }
  };
}

async function fetchHackerNewsFallback(ctx, spec) {
  const limits = ctx.limits;
  const hours = Number(limits.hnHours) > 0 ? Number(limits.hnHours) : 48;
  const minPoints = Number.isFinite(Number(limits.hnMinPoints)) ? Number(limits.hnMinPoints) : 30;
  const since = Math.floor((ctx.now.getTime() - hours * 3_600_000) / 1000);
  const url = `https://hn.algolia.com/api/v1/search?tags=story&numericFilters=created_at_i%3E${since},points%3E${minPoints}&hitsPerPage=60`;
  const data = JSON.parse(await fetchText(url, { timeoutMs: 20_000, attempts: 1, fetchImpl: ctx.fetchImpl }));
  const hits = asArray(data.hits)
    .map((hit) => {
      const title = cleanText(hit.title || hit.story_title || '', 240);
      if (!title) return null;
      if (!isAiRelated(title)) {
        bumpAiFiltered(ctx.aiFiltered, 'cclank');
        return null;
      }
      const hnUrl = `https://news.ycombinator.com/item?id=${hit.objectID ?? hit.objectId ?? ''}`;
      return {
        source: 'Hacker News',
        title,
        url: hit.url || hit.story_url || hnUrl,
        hn_url: hnUrl,
        heat: `${hit.points ?? 0} points`,
        time: hit.created_at || (hit.created_at_i ? new Date(hit.created_at_i * 1000).toISOString() : ''),
      };
    })
    .filter(Boolean);
  return hits.slice(0, spec.fetchLimit);
}

async function fetchDevtoFallback(ctx, spec) {
  const data = JSON.parse(await fetchText('https://dev.to/api/articles?top=1&per_page=30', { timeoutMs: 20_000, attempts: 1, fetchImpl: ctx.fetchImpl }));
  const rows = [];
  for (const row of asArray(data)) {
    if (!row || !row.title || !row.url) continue;
    if (!isAiRelated(row.title)) {
      bumpAiFiltered(ctx.aiFiltered, 'cclank');
      continue;
    }
    rows.push({
      source: 'Dev.to',
      title: row.title,
      url: row.url,
      summary: row.description || '',
      heat: row.positive_reactions_count ?? row.public_reactions_count ?? 0,
      time: row.published_at || row.created_at || '',
      tags: row.tag_list || [],
    });
  }
  return rows.slice(0, spec.fetchLimit);
}

async function fetchLobstersFallback(ctx, spec) {
  const data = JSON.parse(await fetchText('https://lobste.rs/hottest.json', { timeoutMs: 20_000, attempts: 1, fetchImpl: ctx.fetchImpl }));
  const rows = [];
  for (const row of asArray(data)) {
    if (!row || !row.title || !row.url) continue;
    if (!isAiRelated(row.title)) {
      bumpAiFiltered(ctx.aiFiltered, 'cclank');
      continue;
    }
    rows.push({
      source: 'Lobsters',
      title: row.title,
      url: row.url,
      summary: row.description || '',
      heat: row.score ?? row.points ?? 0,
      time: row.created_at || '',
      tags: row.tags || [],
    });
  }
  return rows.slice(0, spec.fetchLimit);
}

/**
 * The Latent Space RSS feed ships guid-like `urn:latent-space:post:<id>` URLs
 * with an empty <link>. Resolve those ids to public post slugs through the
 * site's search API; any unresolved/failed lookup leaves the row untouched.
 */
export async function resolveLatentspaceRows(rows, options = {}) {
  const list = asArray(rows);
  const needsResolution = (row) => /^urn:latent-space:post:/i.test(String(row?.url || ''));
  if (!list.some(needsResolution)) return list;
  try {
    const data = JSON.parse(
      await fetchText(options.url || 'https://www.latent.space/api/search?query=AINews&limit=50', {
        timeoutMs: Math.max(1000, Number(options.timeoutMs) || 15_000),
        attempts: 1,
        headers: { ...ARTICLE_HEADERS, Accept: 'application/json,text/plain,*/*' },
        fetchImpl: options.fetchImpl,
      }),
    );
    const slugById = new Map();
    for (const item of asArray(data?.items)) {
      const id = String(item?.id || '').trim();
      const slug = String(item?.slug || '').trim();
      if (id && slug) slugById.set(id, slug);
    }
    return list.map((row) => {
      if (!needsResolution(row)) return row;
      const postId = String(row.url).replace(/^urn:latent-space:post:/i, '');
      const slug = slugById.get(postId);
      return slug ? { ...row, url: `https://www.latent.space/p/${slug}/` } : row;
    });
  } catch {
    return list;
  }
}

async function fetchImportAiDirectRows(ctx, spec) {
  const xml = await fetchText('https://importai.substack.com/feed', {
    timeoutMs: 20_000,
    attempts: 1,
    headers: { ...ARTICLE_HEADERS, Accept: 'application/rss+xml,application/xml,text/xml,*/*' },
    fetchImpl: ctx.fetchImpl,
  });
  const limit = Math.max(1, Number(spec.fetchLimit) || 5);
  return parseFeed(xml)
    .filter((row) => row.title && /^https?:\/\//i.test(row.url || ''))
    .slice(0, limit);
}

async function collectCclankSources(ctx) {
  const specs = cclankSourceSpecs(ctx.config);
  const invoke = commandInvoker(ctx);
  const results = await Promise.all(
    specs.map(async (spec) => {
      const args = [
        ctx.paths.skills.fetchNews,
        '--source',
        spec.key,
        '--limit',
        String(spec.fetchLimit),
        '--no-save',
      ];
      if (spec.key === 'hackernews' && spec.keywords.length > 0) args.push('--keyword', spec.keywords.join(','));
      const commandSpec = {
        command: ctx.python,
        args,
        cwd: ctx.root,
        env: ctx.childEnv,
        timeoutMs: Math.min(90_000, Math.max(60_000, spec.timeoutMs || ctx.limits.cclankTimeoutMs || 75_000)),
      };
      const evaluate = (result) => {
        if (!result.ok) {
          return { parsed: null, rows: [], error: result.error || `exit code ${result.code}` };
        }
        const parsed = parseJsonLoose(result.stdout);
        if (parsed == null) {
          return { parsed: null, rows: [], error: `invalid JSON output: ${String(result.stdout || '').slice(0, 160)}` };
        }
        return { parsed, rows: extractRows(parsed), error: '' };
      };
      const fallbackKeys = ['hackernews', 'devto', 'lobsters'];
      let cmdResult = await invoke(commandSpec);
      let outcome = evaluate(cmdResult);
      const stderrText = String(cmdResult.stderr || '').trim();
      const emptyFailure = outcome.rows.length === 0 && (stderrText !== '' || fallbackKeys.includes(spec.key));
      const shouldRetry = !cmdResult.ok || outcome.error !== '' || emptyFailure;
      if (shouldRetry) {
        await sleep(300);
        const retryResult = await invoke(commandSpec);
        const retryOutcome = evaluate(retryResult);
        const primaryBad = Boolean(outcome.error) || emptyFailure;
        if (!retryOutcome.error && (!primaryBad || retryOutcome.rows.length >= outcome.rows.length)) {
          cmdResult = retryResult;
          outcome = retryOutcome;
        } else if (primaryBad && retryOutcome.error) {
          // Keep the primary error but record that the retry also failed.
          outcome = { ...outcome, error: `${outcome.error || stderrText || 'empty output'}; retry failed: ${retryOutcome.error}` };
        } else if (primaryBad) {
          cmdResult = retryResult;
          outcome = retryOutcome;
        }
      }
      let items = [];
      let status = 'ok';
      let error = '';
      if (outcome.error) {
        status = 'error';
        error = outcome.error;
      } else if (outcome.rows.length === 0 && (stderrText !== '' || fallbackKeys.includes(spec.key))) {
        status = 'error';
        error = stderrText ? stderrText.slice(-300) : 'empty output';
      } else {
        const rows = spec.key === 'latentspace_ainews'
          ? await resolveLatentspaceRows(outcome.rows, { fetchImpl: ctx.fetchImpl })
          : outcome.rows;
        for (const raw of rows) {
          const item = normalizeCclankItem(raw, spec, { now: ctx.now, stats: ctx.aiFiltered });
          if (item) items.push(item);
        }
        if (items.length === 0) {
          status = 'error';
          error = 'AI 相关性过滤后无可用条目';
        }
      }
      // Import AI is a weekly newsletter and its upstream helper only keeps
      // posts from the last 7 days, so a normal publishing gap returns zero.
      // Fall back to the latest entries from its public RSS feed.
      if (spec.key === 'import_ai' && items.length === 0) {
        try {
          const directRows = await fetchImportAiDirectRows(ctx, spec);
          const directItems = directRows
            .map((raw) => normalizeCclankItem(raw, spec, { now: ctx.now, stats: ctx.aiFiltered }))
            .filter(Boolean);
          if (directItems.length > 0) {
            items = directItems;
            status = 'fallback';
            error = '';
          } else if (status === 'error' && !error) {
            error = 'Import AI direct RSS fallback returned no usable rows';
          }
        } catch (directError) {
          if (status === 'ok') status = 'error';
          error = error
            ? `${error}; Import AI direct RSS fallback failed: ${directError.message || directError}`
            : `Import AI direct RSS fallback failed: ${directError.message || directError}`;
        }
      }
      if (status === 'error' && fallbackKeys.includes(spec.key)) {
        try {
          const fallbackRows = spec.key === 'hackernews'
            ? await fetchHackerNewsFallback(ctx, spec)
            : spec.key === 'devto'
              ? await fetchDevtoFallback(ctx, spec)
              : await fetchLobstersFallback(ctx, spec);
          const fallbackItems = fallbackRows
            .map((raw) => normalizeCclankItem(raw, spec, { now: ctx.now, stats: ctx.aiFiltered }))
            .filter(Boolean);
          if (fallbackItems.length > 0) {
            items = fallbackItems;
            status = 'fallback';
          }
        } catch (fallbackError) {
          error = `${error}; fallback failed: ${fallbackError.message || fallbackError}`;
        }
      }
      if (items.length > spec.fetchLimit) items = items.slice(0, spec.fetchLimit);
      return {
        items,
        status: makeSourceStatus(spec.id, spec.name, spec.lang, status, items.length, { ...(error ? { error } : {}), ...(status === 'fallback' ? { fallback: true } : {}) }),
      };
    }),
  );
  return {
    items: results.flatMap((result) => result.items),
    statuses: results.map((result) => result.status),
  };
}

async function fetchRssFeeds(ctx, feeds) {
  const settled = await Promise.allSettled(
    feeds.map(async (feed) => {
      const xml = await fetchText(feed.url, { timeoutMs: 20_000, attempts: 1, fetchImpl: ctx.fetchImpl });
      const parsed = parseFeed(xml);
      const limit = Math.max(1, Number(feed.limit) || ctx.limits.feedPerFetchLimit || 3);
      const items = [];
      for (const raw of parsed) {
        const item = normalizeRssItem(
          { ...raw, source: feed.name, sourceId: feed.id },
          feeds,
          { now: ctx.now, reportDate: ctx.reportDate, limits: ctx.limits, stats: ctx.aiFiltered },
        );
        if (item) items.push(item);
        if (items.length >= limit) break;
      }
      return items;
    }),
  );
  const items = [];
  const errors = [];
  for (const result of settled) {
    if (result.status === 'fulfilled') {
      items.push(...result.value.filter((item) => isAiFrontierItem(item, { aiExemptSources: ctx.aiExemptSources })));
    } else errors.push(result.reason?.message || String(result.reason));
  }
  return { items, errors };
}

async function fetchRssFallback(ctx) {
  return fetchRssFeeds(ctx, asArray(ctx.config.feeds).filter((feed) => feed && feed.url));
}

async function collectMainFeeds(ctx) {
  const feeds = asArray(ctx.config.feeds).filter((feed) => feed && feed.url);
  const invoke = commandInvoker(ctx);
  await fs.mkdir(ctx.paths.tmpDir, { recursive: true });
  const opml = buildOpml(feeds);
  await fs.writeFile(ctx.paths.opmlPath, opml, 'utf8');
  const args = [
    ctx.paths.skills.fetchUserFeeds,
    '--opml',
    ctx.paths.opmlPath,
    '--per-feed',
    String(ctx.limits.feedPerFetchLimit || 3),
    '--limit',
    String(ctx.limits.feedTotalLimit || 160),
  ];
  const opmlSpec = {
    command: ctx.python,
    args,
    cwd: ctx.root,
    env: ctx.childEnv,
    timeoutMs: Math.max(30_000, Number(ctx.limits.rssTimeoutMs) || 60_000),
  };
  let cmdResult = await invoke(opmlSpec);
  let items = [];
  let status = 'ok';
  let error = '';
  const appendRows = (result) => {
    const parsed = parseJsonLoose(result.stdout);
    if (parsed == null) return false;
    const seenUrls = new Set(items.map((item) => item.url));
    for (const raw of extractRows(parsed)) {
      const item = normalizeRssItem(raw, feeds, {
        now: ctx.now,
        reportDate: ctx.reportDate,
        limits: ctx.limits,
        stats: ctx.aiFiltered,
      });
      if (item && !seenUrls.has(item.url)) {
        seenUrls.add(item.url);
        items.push(item);
      }
    }
    return true;
  };
  if (cmdResult.ok) {
    if (!appendRows(cmdResult)) {
      status = 'error';
      error = `invalid JSON output: ${cmdResult.stdout.slice(0, 160)}`;
    }
  } else {
    status = 'error';
    error = cmdResult.error || `exit code ${cmdResult.code}`;
  }
  // The OPML fetcher exits 0 even when several feeds time out; retry it once
  // and merge whatever new rows the second pass returns. This keeps the main
  // RSS pool stable across transient feed failures without raising per-feed
  // caps.
  if (status === 'ok' && feeds.length > 0) {
    const returnedIds = new Set(items.map((item) => item.sourceId));
    if (returnedIds.size < feeds.length) {
      await sleep(500);
      const retryResult = await invoke(opmlSpec);
      if (retryResult.ok) appendRows(retryResult);
      else if (!error) error = `OPML retry failed: ${retryResult.error || `exit code ${retryResult.code}`}`;
    }
  }
  if (status === 'ok' && feeds.length > 0) {
    // cclank's OPML fetcher sometimes silently drops feeds after transient
    // network errors but still exits 0. Fill feeds that returned no rows with
    // a direct RSS fetch (still limited to per-feed 3), so one flaky feed does
    // not shrink the whole frontier.
    const returnedIds = new Set(items.map((item) => item.sourceId));
    const missingFeeds = feeds.filter((feed) => !returnedIds.has(feed.id));
    if (missingFeeds.length > 0) {
      try {
        const supplement = await fetchRssFeeds(ctx, missingFeeds);
        if (supplement.items.length > 0) {
          items.push(...supplement.items);
          status = 'fallback';
          error = `OPML+retry returned ${feeds.length - missingFeeds.length}/${feeds.length} feeds; direct RSS supplemented ${supplement.items.length} items from ${missingFeeds.length - supplement.errors.length} feeds`;
        }
      } catch (supplementError) {
        error = `supplement failed: ${supplementError.message || supplementError}`;
      }
    }
  }
  if (status === 'error') {
    try {
      const fallback = await fetchRssFallback(ctx);
      if (fallback.items.length > 0) {
        items = fallback.items;
        status = 'fallback';
        if (fallback.errors.length > 0) error = `${error}; partial fallback feed failures: ${fallback.errors.slice(0, 2).join('; ')}`;
      } else if (fallback.errors.length > 0) {
        error = `${error}; fallback failed: ${fallback.errors.slice(0, 2).join('; ')}`;
      }
    } catch (fallbackError) {
      error = `${error}; fallback failed: ${fallbackError.message || fallbackError}`;
    }
  }
  const finalItems = items.filter((item) => isAiFrontierItem(item, { aiExemptSources: ctx.aiExemptSources }));
  if (finalItems.length === 0 && status === 'ok') {
    status = 'error';
    error = error || 'AI 相关性过滤后无可用 RSS 条目';
  }
  return {
    items: finalItems,
    status: makeSourceStatus('main-feeds', 'RSS 主源池 (OPML)', 'multi', status, finalItems.length, { ...(error ? { error } : {}), ...(status === 'fallback' ? { fallback: true } : {}) }),
  };
}

async function fetchHfFallback(ctx) {
  const limits = ctx.limits;
  const dates = Array.from({ length: Math.max(1, Number(limits.hfDates) || 3) }, (_, index) => addDays(ctx.reportDate, -index));
  const settled = await Promise.allSettled(
    dates.map(async (date) => {
      const data = JSON.parse(await fetchText(`https://huggingface.co/api/daily_papers?date=${date}`, { timeoutMs: 20_000, attempts: 1, fetchImpl: ctx.fetchImpl }));
      if (!Array.isArray(data)) throw new Error('HF daily_papers returned a non-array response');
      return data;
    }),
  );
  const rows = [];
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    for (const row of result.value) {
      const paper = row?.paper || {};
      const id = String(paper.id || row?.id || '').trim();
      if (!id) continue;
      const authors = asArray(paper.authors).map((author) => author?.name || author).filter(Boolean);
      rows.push({
        title: row?.title || paper.title || '',
        abstract: paper.ai_summary || paper.summary || row?.summary || '',
        url: `https://huggingface.co/papers/${id}`,
        pdf: paper.pdf || '',
        authors,
        date: row?.publishedAt || paper.publishedAt || paper.date || '',
        source: 'hf-daily',
        score: 0,
        hf_upvotes: row?.upvotes ?? paper.upvotes ?? null,
        category: paper.organization?.name || '',
      });
    }
  }
  if (rows.length === 0) {
    const reason = settled.find((result) => result.status === 'rejected')?.reason;
    throw new Error(`HF fallback unavailable: ${reason?.message || 'empty response'}`);
  }
  return rows;
}

async function fetchArxivFallback(ctx) {
  const limits = ctx.limits;
  const query = 'cat:cs.AI OR cat:cs.CL OR cat:cs.LG OR cat:cs.CV';
  const maxResults = Math.max(Number(limits.papersFallbackTarget) || 60, 30);
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(query)}&sortBy=submittedDate&sortOrder=descending&max_results=${maxResults}`;
  const xml = await fetchText(url, { timeoutMs: 25_000, attempts: 1, fetchImpl: ctx.fetchImpl });
  const doc = parser.parse(xml);
  const entries = asArray(doc?.feed?.entry);
  if (entries.length === 0) throw new Error('arXiv fallback returned no entries');
  return entries.map((entry) => {
    const rawId = textOf(entry.id);
    const id = rawId.match(/\/abs\/([^/?#]+?)(?:v\d+)?$/)?.[1] || rawId.split('/').pop() || '';
    const authors = asArray(entry.author).map((author) => textOf(author?.name ?? author)).filter(Boolean);
    return {
      title: textOf(entry.title),
      abstract: textOf(entry.summary),
      url: id ? `https://arxiv.org/abs/${id}` : rawId,
      pdf: id ? `https://arxiv.org/pdf/${id}` : '',
      authors,
      date: textOf(entry.published ?? entry.updated),
      source: 'arxiv',
      score: 0,
      hf_upvotes: null,
      category: textOf(entry.primary_category?.['@_term'] ?? entry.category?.['@_term'] ?? ''),
    };
  });
}

async function collectPapers(ctx) {
  const limits = ctx.limits;
  const invoke = commandInvoker(ctx);
  const papersEnv = {
    ...ctx.childEnv,
    DAILYPAPER_CONFIG: path.join(ctx.root, 'config', 'dailypaper.json'),
    DAILYPAPER_TEMP_DIR: ctx.paths.tmpDir,
  };
  const args = [
    ctx.paths.skills.dailyPapers,
    '--date',
    ctx.reportDate,
    '--days',
    String(limits.paperDays || 3),
    '--ranker',
    'keyword',
    '--output',
    ctx.paths.papersOutput,
    '--candidates-output',
    ctx.paths.papersCandidates,
    '--usage-output',
    ctx.paths.papersUsage,
  ];
  const cmdResult = await invoke({
    command: ctx.python,
    args,
    cwd: ctx.root,
    env: papersEnv,
    timeoutMs: Math.max(60_000, Number(limits.paperTimeoutMs) || 90_000),
  });
  let primaryError = '';
  let primaryRows = [];
  if (cmdResult.ok) {
    let data = await readJsonFileIfExists(ctx.paths.papersOutput);
    if (data == null) data = parseJsonLoose(cmdResult.stdout);
    primaryRows = extractRows(data);
    if (primaryRows.length === 0) primaryError = 'dailypaper script produced no paper rows';
  } else {
    primaryError = cmdResult.error || `exit code ${cmdResult.code}`;
  }
  const primaryNormalized = primaryRows.map((row) => normalizePaperRow(row, { now: ctx.now })).filter(Boolean);
  let unseen = selectPaperCandidates(primaryNormalized, { seen: ctx.seenMap });
  let usedFallback = false;
  let fallbackError = '';
  const minPapers = Math.max(1, Math.floor(Number(limits.minPapers) || 30));
  const targetPapers = Math.max(minPapers, Math.floor(Number(limits.targetPapers) || 40));
  if (unseen.length < minPapers) {
    usedFallback = true;
    const settled = await Promise.allSettled([fetchHfFallback(ctx), fetchArxivFallback(ctx)]);
    const fallbackRows = settled.filter((result) => result.status === 'fulfilled').flatMap((result) => result.value);
    fallbackError = settled
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason?.message || String(result.reason))
      .join('; ');
    const fallbackNormalized = fallbackRows.map((row) => normalizePaperRow(row, { now: ctx.now })).filter(Boolean);
    unseen = selectPaperCandidates([...primaryNormalized, ...fallbackNormalized], { seen: ctx.seenMap });
  }
  if (unseen.length < minPapers) {
    const detail = [primaryError, fallbackError].filter(Boolean).join('; ');
    throw new Error(`论文候选不足：至少需要 ${minPapers} 篇，去重与未见过滤后仅有 ${unseen.length} 篇${detail ? `（${detail}）` : ''}`);
  }
  const selected = unseen.slice(0, targetPapers);
  for (const paper of selected) ctx.editorialDeduper.accept(paper);
  const status = usedFallback ? 'fallback' : 'ok';
  const error = usedFallback ? (primaryError || fallbackError || 'paper fallback used') : '';
  return {
    papers: selected,
    status: makeSourceStatus('papers', 'Daily Papers (HF/arXiv)', 'en', status, selected.length, { ...(error ? { error } : {}), ...(usedFallback ? { fallback: true } : {}) }),
  };
}

function normalizeTrendingRepo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fullName = String(raw.fullName || raw.full_name || raw.repo || (raw.owner && raw.name ? `${raw.owner}/${raw.name}` : '') || '').trim();
  const url = String(raw.url || raw.html_url || (fullName ? `https://github.com/${fullName}` : '')).trim();
  if (!fullName || !/^https?:\/\//i.test(url)) return null;
  if (raw.relevant === false) return null;
  const description = cleanText(raw.description || '', 600);
  const starsTodayRaw = raw.stars_period ?? raw.starsToday ?? raw.stars_today;
  const starsTodayNum = starsTodayRaw == null || starsTodayRaw === '' ? null : Number(starsTodayRaw);
  const starsRaw = raw.stars_total ?? raw.stars ?? raw.stargazers_count ?? 0;
  return {
    fullName,
    title: fullName,
    url,
    description,
    summary: description,
    stars: Number.isFinite(Number(starsRaw)) ? Number(starsRaw) : 0,
    starsToday: Number.isFinite(starsTodayNum) ? starsTodayNum : null,
    language: raw.language || null,
    basis: 'trending-daily',
    matchedKeywords: Array.isArray(raw.matched_keywords) ? raw.matched_keywords : [],
    relevant: raw.relevant,
    rank: Number(raw.rank) || null,
  };
}

function normalizeSearchRepo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fullName = String(raw.full_name || raw.fullName || raw.repo || '').trim();
  const url = String(raw.html_url || raw.url || (fullName ? `https://github.com/${fullName}` : '')).trim();
  if (!fullName || !/^https?:\/\//i.test(url)) return null;
  const description = cleanText(raw.description || '', 600);
  const stars = Number(raw.stargazers_count ?? raw.stars ?? 0);
  return {
    fullName,
    title: fullName,
    url,
    description,
    summary: description,
    stars: Number.isFinite(stars) ? stars : 0,
    starsToday: null,
    language: raw.language || null,
    basis: 'search-topic-ai-7d',
    matchedKeywords: [],
    relevant: true,
    rank: null,
    pushedAt: raw.pushed_at || null,
  };
}

export function cleanReadmeExcerpt(text, maxChars = 4200) {
  let value = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^[\s#>*_`~\-+|]+/gm, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  value = truncateText(value, maxChars);
  return value;
}

async function fetchGithubReadmes(items, ctx) {
  const limits = ctx.limits;
  const concurrency = Math.min(8, Math.max(1, Math.floor(Number(limits.githubReadmeConcurrency) || 5)));
  const maxChars = Math.max(200, Number(limits.githubReadmeMaxChars) || 4200);
  const maxBytes = Math.max(64 * 1024, Number(limits.githubReadmeMaxBytes) || 2 * 1024 * 1024);
  const readmeNames = ['README.md', 'readme.md', 'README.MD', 'README.rst', 'README.txt', 'README'];
  const readmeTimeoutMs = Math.max(1000, Number(limits.githubReadmeTimeoutMs) || 9000);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      const item = items[index];
      for (const name of readmeNames) {
        try {
          const url = `https://raw.githubusercontent.com/${item.fullName}/HEAD/${name}`;
          const text = await fetchText(url, {
            timeoutMs: readmeTimeoutMs,
            attempts: 1,
            headers: { ...ARTICLE_HEADERS, Accept: 'text/plain,*/*;q=0.8' },
            maxBytes,
            fetchImpl: ctx.fetchImpl,
          });
          const excerpt = cleanReadmeExcerpt(text, maxChars);
          if (excerpt) {
            item.summary = [item.description, excerpt].filter(Boolean).join(' ').trim();
            break;
          }
        } catch (error) {
          // A missing conventional filename is common; any other failure
          // (timeout, network, size) is not worth retrying for README variants.
          if (error?.status === 404) continue;
          break;
        }
      }
      if (!String(item.summary || '').trim()) {
        item.summary = `${item.fullName} — GitHub AI 项目（README 暂不可读）`;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => worker()));
}

async function collectGithub(ctx, trendingResult) {
  const limits = ctx.limits;
  const topN = Math.max(0, Math.floor(Number(limits.githubTop) || 20));
  const maxItems = Math.min(20, topN);
  let trendingError = '';
  let trendingEntries = [];
  if (trendingResult && trendingResult.ok) {
    let data = await readJsonFileIfExists(ctx.paths.githubTrendingOutput);
    if (data == null) data = parseJsonLoose(trendingResult.stdout);
    trendingEntries = extractRows(data).map(normalizeTrendingRepo).filter(Boolean);
    if (trendingEntries.length === 0) trendingError = 'GitHub Trending returned no AI-related items';
  } else {
    trendingError = trendingResult?.error || 'GitHub Trending command failed';
  }

  const selected = [];
  const seenKeys = new Set();
  const addUnique = (repo) => {
    if (selected.length >= maxItems) return false;
    const key = repo.fullName.toLowerCase();
    const urlKey = String(repo.url || '').toLowerCase();
    if (seenKeys.has(key) || seenKeys.has(urlKey)) return false;
    if (!ctx.githubDeduper.accept(repo).accepted) return false;
    seenKeys.add(key);
    seenKeys.add(urlKey);
    selected.push(repo);
    return true;
  };
  for (const repo of trendingEntries) {
    if (!addUnique(repo)) {
      if (selected.length >= maxItems) break;
    }
  }

  let searchError = '';
  let searchCountRaw = 0;
  if (selected.length < maxItems) {
    const since = addDays(ctx.reportDate, -((Math.max(1, Number(limits.githubSearchDays) || 7)) - 1));
    const query = `topic:ai pushed:>=${since}`;
    const perPage = Math.min(100, Math.max(1, Math.floor(Number(limits.githubSearchPerPage) || 50)));
    const token = ctx.env.GITHUB_TOKEN;
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    for (let page = 1; page <= 2 && selected.length < maxItems; page += 1) {
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=${perPage}&page=${page}`;
      try {
        const data = JSON.parse(await fetchText(url, { timeoutMs: 20_000, attempts: 1, headers, fetchImpl: ctx.fetchImpl }));
        const items = asArray(data?.items);
        searchCountRaw += items.length;
        if (items.length === 0) break;
        for (const raw of items) {
          const repo = normalizeSearchRepo(raw);
          if (!repo) continue;
          addUnique(repo);
          if (selected.length >= maxItems) break;
        }
        if (items.length < perPage) break;
      } catch (error) {
        searchError = error.message || String(error);
        break;
      }
    }
  }

  await fetchGithubReadmes(selected, ctx);
  const bundle = buildGithubBundle(selected, { maxItems });
  const items = bundle ? bundle.items : [];
  const status = items.length === 0
    ? 'error'
    : (trendingError || searchError ? 'fallback' : 'ok');
  const error = [trendingError, searchError].filter(Boolean).join('; ');
  return {
    bundle,
    status: makeSourceStatus('github', 'GitHub Trending + Search (topic:ai)', 'en', status, items.length, {
      ...(error ? { error } : {}),
      ...(status === 'fallback' ? { fallback: true } : {}),
    }),
    searchRawCount: searchCountRaw,
  };
}

/* -------------------------------------------------------------------------- */
/* Markdown rendering                                                          */
/* -------------------------------------------------------------------------- */

function renderRawMarkdown(report) {
  const lines = [];
  lines.push(`# AI 日报原始素材 ${report.meta.reportDate}`);
  lines.push('');
  lines.push(`- 目标总数：${report.meta.target.total}；实际目标数 targetN：${report.meta.targetN}`);
  lines.push(`- 数量：frontier ${report.meta.counts.frontier} / githubTop20 ${report.meta.counts.githubTop20}（子项 ${report.meta.counts.githubItems}）/ papers ${report.meta.counts.papers} / total ${report.meta.counts.total}`);
  if (report.meta.shortfall) lines.push(`- 容量不足：${report.meta.shortfall}`);
  lines.push(`- 生成时间：${report.meta.generatedAt}（${report.meta.timezone}）`);
  lines.push('');
  lines.push('## 来源状态');
  lines.push('');
  lines.push('| sourceId | 名称 | 语种 | 状态 | 数量 | 错误 |');
  lines.push('| --- | --- | --- | --- | ---: | --- |');
  for (const source of report.meta.sources) {
    lines.push(`| ${source.id} | ${source.name} | ${source.lang} | ${source.status} | ${source.count} | ${(source.error || '').replace(/\|/g, '/')} |`);
  }
  lines.push('');
  lines.push(`## Frontier（${report.frontier.length}）`);
  lines.push('');
  for (const item of report.frontier) {
    lines.push(`### ${item.title}`);
    lines.push(`- ${item.sourceName} · ${item.lang} · ${item.publishedAt || '时间未知'} · ${item.contentStatus}${item.heat ? ` · ${item.heat}` : ''}`);
    lines.push(`- ${item.url}`);
    lines.push(`- 摘要：${item.summary}`);
    lines.push('');
  }
  lines.push('## GitHub 当日 AI 项目');
  lines.push('');
  for (const bundle of report.githubTop20) {
    lines.push(`### ${bundle.title}`);
    lines.push(`- ${bundle.summary}`);
    for (const item of bundle.items || []) {
      lines.push(`- #${item.rank} ${item.fullName} · ★${item.stars}${item.starsToday != null ? `（今日 +${item.starsToday}）` : ''} · ${item.language || '未知语言'} · ${item.basis}`);
      lines.push(`  - ${item.url}`);
      lines.push(`  - ${item.summary}`);
    }
    lines.push('');
  }
  lines.push(`## 论文（${report.papers.length}）`);
  lines.push('');
  for (const paper of report.papers) {
    lines.push(`### ${paper.title}`);
    lines.push(`- ${paper.sourceName} · score ${paper.score} · ${paper.upvotes ?? 0} upvotes · ${paper.paperDate || paper.publishedAt || ''}`);
    lines.push(`- ${paper.url}`);
    lines.push(`- 作者：${paper.authors || '未知'}`);
    lines.push(`- 摘要：${paper.summary}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

/* -------------------------------------------------------------------------- */
/* Main orchestrator                                                           */
/* -------------------------------------------------------------------------- */

export async function runCollect(options = {}) {
  const root = path.resolve(options.root || ROOT);
  const env = { ...process.env, ...(options.env || {}) };
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const configValue = options.config || JSON.parse(await fs.readFile(path.join(root, 'config', 'sources.json'), 'utf8'));
  const timezone = configValue.timezone || 'Asia/Shanghai';
  const reportDate = options.date || env.REPORT_DATE || reportDateIn(timezone, now);
  validateReportDate(reportDate);
  const childEnv = safeChildEnv(env, { REPORT_DATE: reportDate });
  const limits = { ...DEFAULT_LIMITS, ...(configValue.limits || {}) };
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const logger = options.logger || console;
  const paths = getRunPaths(root, reportDate);
  await fs.mkdir(paths.tmpDir, { recursive: true });
  await fs.mkdir(paths.rawDir, { recursive: true });

  let seenState;
  if (options.seenState !== undefined) {
    if (!options.seenState || typeof options.seenState !== 'object') throw new TypeError('seenState must be an object with a seen map');
    seenState = options.seenState;
  } else {
    seenState = await loadSeenState(resolveStatePath({ env, root, cwd: root }));
  }
  const seenMap = seenState.seen && typeof seenState.seen === 'object' ? seenState.seen : seenState;

  const ctx = {
    root,
    env,
    childEnv,
    now,
    reportDate,
    timezone,
    config: configValue,
    limits,
    fetchImpl,
    runCommand: options.runCommand || null,
    logger,
    paths,
    python: env.PYTHON_COMMAND || 'python',
    seenMap,
    editorialDeduper: createDeduper({ seen: seenMap }),
    githubDeduper: createDeduper({ seen: seenMap }),
    aiFiltered: { rss: 0, cclank: 0, frontier: 0 },
    aiExemptSources: resolveAiExemptSources(configValue),
  };

  const invoke = commandInvoker(ctx);
  const githubArgs = [
    paths.skills.githubTrending,
    '--since',
    'daily',
    '--output',
    paths.githubTrendingOutput,
  ];

  // Primary sources run in parallel: cclank per-source subprocesses, cclank RSS
  // OPML subprocess, dailypaper script, and GitHub Trending script.
  const [cclankResult, rssResult, paperResult, trendingResult] = await Promise.all([
    collectCclankSources(ctx),
    collectMainFeeds(ctx),
    collectPapers(ctx),
    invoke({
      command: ctx.python,
      args: githubArgs,
      cwd: root,
      env: { ...childEnv, DAILYPAPER_CONFIG: path.join(root, 'config', 'dailypaper.json'), DAILYPAPER_TEMP_DIR: paths.tmpDir },
      timeoutMs: Math.max(30_000, Number(limits.githubTimeoutMs) || 45_000),
    }),
  ]);

  // GitHub Search + README enrichment is independent from editorial dedupe.
  const githubResult = await collectGithub(ctx, trendingResult);

  const githubSlot = githubResult.bundle ? 1 : 0;
  const targetTotal = Math.max(1, Math.floor(Number(limits.targetTotal) || 100));
  const targetPapers = Math.max(1, Math.floor(Number(limits.targetPapers) || 40));
  const paperCount = paperResult.papers.length;
  const frontierTarget = Math.max(0, targetTotal - paperCount - githubSlot);
  const frontierPool = [...cclankResult.items, ...rssResult.items];
  const frontier = selectFrontierCandidates(frontierPool, {
    limit: frontierTarget,
    limits,
    deduper: ctx.editorialDeduper,
    now,
    stats: ctx.aiFiltered,
    aiExemptSources: ctx.aiExemptSources,
  });
  await enrichFrontierContent(frontier, { limits, fetchImpl, logger, now });

  const githubTop20 = githubResult.bundle ? [githubResult.bundle] : [];
  const githubItems = githubTop20[0]?.items?.length ?? 0;
  const targetN = frontier.length + paperCount + githubSlot;
  const shortfall = targetN < targetTotal
    ? `候选容量不足：目标 ${targetTotal} 条，实际 ${targetN} 条（frontier ${frontier.length}、githubTop20 ${githubSlot}、papers ${paperCount}）；已按实际可用数量发布。`
    : null;
  const aiFiltered = {
    rss: ctx.aiFiltered.rss,
    cclank: ctx.aiFiltered.cclank,
    frontier: ctx.aiFiltered.frontier,
    total: ctx.aiFiltered.rss + ctx.aiFiltered.cclank + ctx.aiFiltered.frontier,
  };
  const sources = [
    ...cclankResult.statuses,
    rssResult.status,
    paperResult.status,
    githubResult.status,
  ];
  const report = {
    schemaVersion: 2,
    meta: {
      reportDate,
      timezone,
      generatedAt: now.toISOString(),
      targetN,
      counts: {
        frontier: frontier.length,
        githubTop20: githubTop20.length,
        githubItems,
        papers: paperCount,
        total: targetN,
      },
      target: { total: targetTotal, papers: targetPapers, minPapers: Math.floor(Number(limits.minPapers) || 30) },
      aiFiltered,
      shortfall,
      sources,
      dedupe: {
        stateFile: 'state/seen.json',
        seenCount: Object.keys(seenMap).length,
        editorial: ctx.editorialDeduper.stats,
        github: ctx.githubDeduper.stats,
      },
    },
    frontier,
    githubTop20,
    papers: paperResult.papers,
  };
  await fs.writeFile(paths.rawJsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  await fs.writeFile(paths.rawMdPath, renderRawMarkdown(report), 'utf8');
  return report;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  try {
    const report = await runCollect({});
    console.log(
      `[collect] raw.json ready: total=${report.meta.targetN}/100, frontier=${report.meta.counts.frontier}, githubTop20=${report.meta.counts.githubTop20} (${report.meta.counts.githubItems} items), papers=${report.meta.counts.papers}`,
    );
    if (report.meta.shortfall) console.warn(`[collect] shortfall: ${report.meta.shortfall}`);
    for (const source of report.meta.sources) {
      if (source.status !== 'ok') {
        console.warn(`[collect] source ${source.id}: ${source.status} (${source.count})${source.error ? ` — ${source.error}` : ''}`);
      }
    }
  } catch (error) {
    console.error(`[collect] FAILED: ${error?.message || error}`);
    process.exitCode = 1;
  }
}
