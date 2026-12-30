#!/usr/bin/env node
/**
 * Deterministically collect today's candidate material for the AI daily digest.
 * No model or API key is used here; every item keeps its source URL and timestamp.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { XMLParser } from 'fast-xml-parser';
import {
  PAPER_COMBINED_LIMIT,
  createDeduper,
  loadSeenState,
  resolveStatePath,
  selectReportCandidates,
} from './dedupe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(await fs.readFile(path.join(ROOT, 'config', 'sources.json'), 'utf8'));
const NOW = new Date();
const UA = 'Mozilla/5.0 (compatible; AI-News-Digest/1.0; +https://github.com/devcui/news)';

function reportDateIn(timeZone, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const pick = (type) => parts.find((p) => p.type === type)?.value;
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

const REPORT_DATE = process.env.REPORT_DATE || reportDateIn(config.timezone, NOW);
if (!/^\d{4}-\d{2}-\d{2}$/.test(REPORT_DATE)) {
  throw new Error(`REPORT_DATE must be YYYY-MM-DD, got: ${REPORT_DATE}`);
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

function truncateText(text, max) {
  if (max > 0 && text.length > max) return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
  return text;
}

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
const EXCERPT_NOISE_TEXT_RE = /^(?:we use cookies|this (?:site|website|page) uses cookies|cookies? (?:help|are used|to improve)|by (?:continuing|using (?:this|our) (?:site|website|services?))|accept (?:all )?cookies|cookie (?:policy|settings)|subscribe\b|sign (?:in|up)\b|log in\b|advertisement\b|share (?:this|on)\b|follow us\b|related (?:articles|posts|stories)\b|read more\b|skip to\b)/i;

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
  if (text.length <= maxChars) return text;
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

function toIso(value) {
  const text = textOf(value).trim();
  if (!text) return null;
  const date = new Date(text);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function addDays(dateStr, delta) {
  const date = new Date(`${dateStr}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

const AI_PATTERNS = [
  /\b(?:ai|a\.i\.|agi|artificial intelligence|llm|llms|gpt|chatgpt|openai|anthropic|claude|gemini|copilot|cursor|deepseek|qwen|llama|mistral|agent|agents|agentic|rag|transformer|transformers|diffusion|machine learning|deep learning|neural|inference|fine-tun\w*|embedding|vector database|mcp|prompt|prompts|hugging face|gradio|vllm|ollama|openrouter|multimodal|reasoning|sota|benchmark|robotics?)\b/i,
  /人工智能|大模型|大語言模型|语言模型|智能体|生成式|机器学习|深度学习|神经网络|算力|具身智能|机器人|多模态|推理模型|开源模型|智能驾驶|ai芯片|世界模型/,
  /人工知能|大規模言語モデル|言語モデル|エージェント|生成ai|機械学習|ディープラーニング|ニューラル|推論モデル|マルチモーダル|ロボット|ベンチマーク/,
  /인공지능|에이전트|생성형|머신러닝|딥러닝|뉴럴|추론|멀티모달|챗봇|클로드|제미나이|챗gpt|언어\s*모델|오픈소스\s*모델|ai\s*반도체|로봇/,
];

function isAiRelated(text) {
  const haystack = String(text || '');
  if (AI_PATTERNS.some((pattern) => pattern.test(haystack))) return true;
  // Short tokens such as "AI" or "LLM" surrounded by CJK/Hangul are still word-like.
  const lower = haystack.toLowerCase();
  return /(^|[^a-z])(ai|llm|gpt|claude|gemini|agent|agents)([^a-z]|$)/i.test(lower);
}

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
  { timeoutMs = 22000, headers = {}, attempts = 2, maxBytes = 0, htmlOnly = false } = {},
) {
  let lastError;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    try {
      const response = await fetch(url, {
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

function withinLookback(publishedAt, days) {
  if (!publishedAt) return false;
  const ageDays = (NOW.getTime() - new Date(publishedAt).getTime()) / 86_400_000;
  return ageDays <= days && ageDays >= -1;
}

function makeItem(fields) {
  return {
    sourceId: fields.sourceId,
    source: fields.source,
    lang: fields.lang,
    kind: fields.kind,
    title: fields.title,
    url: fields.url,
    summary: fields.summary || '',
    publishedAt: fields.publishedAt || null,
    heat: fields.heat || '',
    ...(fields.organization ? { organization: fields.organization } : {}),
    ...(fields.discussionUrl ? { discussionUrl: fields.discussionUrl } : {}),
    ...(fields.stars !== undefined ? { stars: fields.stars } : {}),
    ...(fields.starsToday ? { starsToday: fields.starsToday } : {}),
    ...(fields.language !== undefined ? { language: fields.language } : {}),
    ...(fields.basis ? { basis: fields.basis } : {}),
    ...(fields.pushedAt ? { pushedAt: fields.pushedAt } : {}),
    ...(fields.topics ? { topics: fields.topics } : {}),
  };
}

async function collectFeed(feed) {
  const xml = await fetchText(feed.url, { timeoutMs: 25000 });
  let items = parseFeed(xml).filter(
    (item) => item.title && item.url && withinLookback(item.publishedAt, feed.lookbackDays ?? 7),
  );
  if (feed.filter === 'ai') {
    items = items.filter((item) => isAiRelated(`${item.title} ${item.summary} ${item.url}`));
  }
  items.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
  return items.map((item) =>
    makeItem({
      sourceId: feed.id,
      source: feed.name,
      lang: feed.lang,
      kind: feed.kind,
      title: item.title,
      url: item.url,
      summary: item.summary,
      publishedAt: item.publishedAt,
      heat: item.bookmarkCount ? `${item.bookmarkCount} 用户收藏` : '',
    }),
  );
}

async function collectHackerNews() {
  const limits = config.limits;
  const since = Math.floor((NOW.getTime() - limits.hnHours * 3_600_000) / 1000);
  const url = `https://hn.algolia.com/api/v1/search?tags=story&numericFilters=created_at_i%3E${since},points%3E${limits.hnMinPoints}&hitsPerPage=80`;
  const data = JSON.parse(await fetchText(url, { timeoutMs: 25000 }));
  const hits = asArray(data.hits)
    .filter((hit) => hit?.title && isAiRelated(`${hit.title} ${hit.url || ''}`))
    .sort((a, b) => (b.points || 0) - (a.points || 0));
  return hits.map((hit) =>
    makeItem({
      sourceId: 'hacker-news',
      source: 'Hacker News',
      lang: 'en',
      kind: 'forum',
      title: cleanText(hit.title, 240),
      url: hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`,
      summary: '',
      publishedAt: toIso(hit.created_at),
      heat: `${hit.points ?? 0} 分 · ${hit.num_comments ?? 0} 评论`,
      discussionUrl: `https://news.ycombinator.com/item?id=${hit.objectID}`,
    }),
  );
}

async function collectQiita() {
  const url = 'https://qiita.com/api/v2/items?query=tag%3AAI&per_page=20';
  const data = JSON.parse(await fetchText(url, { timeoutMs: 25000 }));
  if (!Array.isArray(data)) throw new Error('Qiita API returned a non-array response');
  return data
    .filter((item) => item?.title && item?.url && withinLookback(toIso(item.created_at), 7))
    .sort((a, b) => (b.likes_count || 0) - (a.likes_count || 0))
    .map((item) =>
      makeItem({
        sourceId: 'qiita',
        source: 'Qiita',
        lang: 'ja',
        kind: 'forum',
        title: cleanText(item.title, 240),
        url: item.url,
        summary: cleanText(textOf(item.body), 500),
        publishedAt: toIso(item.created_at),
        heat: `${item.likes_count ?? 0} 赞 · ${item.stocks_count ?? 0} 收藏`,
      }),
    );
}

function parseGithubStars(text) {
  const value = String(text || '').replace(/[^\d]/g, '');
  return value ? Number.parseInt(value, 10) : 0;
}

async function collectGithubTrending() {
  const html = await fetchText('https://github.com/trending?since=daily', { timeoutMs: 25000 });
  const $ = cheerio.load(html);
  const items = [];
  $('article.Box-row').each((_, element) => {
    const $row = $(element);
    const fullName = ($row.find('h2 a').first().attr('href') || '').replace(/^\//, '').trim();
    if (!fullName || !fullName.includes('/')) return;
    const description = cleanText($row.find('p').first().html() || '', 400);
    const topics = $row
      .find('a[href^="/topics/"]')
      .map((__, link) => $(link).text().trim())
      .get()
      .filter(Boolean);
    if (!isAiRelated(`${fullName} ${description} ${topics.join(' ')}`)) return;
    const stars = parseGithubStars($row.find('a[href$="/stargazers"]').first().text());
    const starsToday = $row.find('span.d-inline-block.float-sm-right').first().text().replace(/\s+/g, ' ').trim();
    const language = $row.find('[itemprop="programmingLanguage"]').first().text().trim();
    items.push(
      makeItem({
        sourceId: 'github-trending',
        source: 'GitHub Trending',
        lang: 'en',
        kind: 'github',
        title: fullName,
        url: `https://github.com/${fullName}`,
        summary: description,
        stars,
        starsToday,
        language: language || '',
        basis: '今日 GitHub 趋势榜',
        topics,
      }),
    );
  });
  return items;
}

async function collectGithubSearch() {
  const limits = config.limits;
  const since = addDays(REPORT_DATE, -(Math.max(1, limits.githubSearchDays) - 1));
  const query = `topic:ai pushed:>=${since}`;
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=${limits.githubSearch}`;
  const token = process.env.GITHUB_TOKEN;
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const data = JSON.parse(await fetchText(url, { timeoutMs: 25000, headers }));
  if (!Array.isArray(data.items)) throw new Error(`GitHub search failed: ${data.message || 'no items array'}`);
  return data.items.map((repo) =>
    makeItem({
      sourceId: 'github-search',
      source: 'GitHub Search API',
      lang: 'en',
      kind: 'github',
      title: repo.full_name,
      url: repo.html_url,
      summary: cleanText(repo.description || '', 400),
      stars: repo.stargazers_count || 0,
      language: repo.language || '',
      basis: '近期活跃 AI 主题仓库（按星数）',
      pushedAt: repo.pushed_at || null,
      topics: asArray(repo.topics),
    }),
  );
}

async function collectHfPapers() {
  const limits = config.limits;
  const dates = Array.from({ length: limits.hfDates }, (_, index) => addDays(REPORT_DATE, -index));
  const settled = await Promise.allSettled(
    dates.map(async (date) => {
      const data = JSON.parse(
        await fetchText(`https://huggingface.co/api/daily_papers?date=${date}`, { timeoutMs: 25000 }),
      );
      if (!Array.isArray(data)) throw new Error('HF daily_papers returned a non-array response');
      return data;
    }),
  );
  const rows = settled.filter((result) => result.status === 'fulfilled').flatMap((result) => result.value);
  if (rows.length === 0) {
    const reason = settled.find((result) => result.status === 'rejected')?.reason;
    throw new Error(`Hugging Face Daily Papers unavailable: ${reason?.message || 'empty response'}`);
  }
  const seen = new Set();
  const papers = [];
  for (const row of rows) {
    const paper = row?.paper || {};
    const id = String(paper.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    papers.push({
      id,
      title: cleanText(row.title || paper.title || '', 260),
      summary: cleanText(paper.ai_summary || paper.summary || row.summary || '', 900),
      url: `https://huggingface.co/papers/${id}`,
      publishedAt: toIso(row.publishedAt || paper.publishedAt),
      upvotes: Number(row.upvotes ?? paper.upvotes ?? 0),
      numComments: Number(row.numComments ?? paper.numComments ?? 0),
      organization: paper.organization?.name || '',
      sourceId: 'hf-papers',
      source: 'Hugging Face Daily Papers',
    });
  }
  return papers
    .filter((paper) => paper.title)
    .sort((a, b) => b.upvotes - a.upvotes)
    .map((paper) =>
      makeItem({
        lang: 'en',
        kind: 'paper',
        sourceId: paper.sourceId,
        source: paper.source,
        title: paper.title,
        url: paper.url,
        summary: paper.summary,
        publishedAt: paper.publishedAt,
        heat: `${paper.upvotes} 赞 · ${paper.numComments} 评论`,
        organization: paper.organization,
      }),
    );
}

function arxivIdFromUrl(value) {
  const match = String(value || '').match(/\/abs\/([^/?#]+?)(?:v\d+)?$/);
  return match ? match[1] : '';
}

async function collectArxiv() {
  const limits = config.limits;
  const query = 'cat:cs.AI OR cat:cs.CL OR cat:cs.LG OR cat:cs.CV';
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(query)}&sortBy=submittedDate&sortOrder=descending&max_results=${Math.max(limits.arxiv * 2, 24)}`;
  const xml = await fetchText(url, { timeoutMs: 30000 });
  const parsed = parser.parse(xml);
  const entries = asArray(parsed?.feed?.entry);
  if (entries.length === 0) throw new Error('arXiv API returned no entries');
  const seen = new Set();
  const papers = [];
  for (const entry of entries) {
    const rawId = textOf(entry.id);
    const id = arxivIdFromUrl(rawId);
    const title = cleanText(textOf(entry.title), 260);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    papers.push(
      makeItem({
        lang: 'en',
        kind: 'paper',
        sourceId: 'arxiv',
        source: 'arXiv',
        title,
        url: `https://arxiv.org/abs/${id}`,
        summary: cleanText(textOf(entry.summary), 900),
        publishedAt: toIso(entry.published ?? entry.updated),
        heat: '',
      }),
    );
  }
  return papers;
}

const HN_EXCERPT_MAX_CHARS = 1200;
const HN_EXCERPT_TIMEOUT_MS = 9000;
const HN_EXCERPT_FETCH_MAX_BYTES = 2 * 1024 * 1024;
const HN_EXCERPT_HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};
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
    : Math.max(0, Math.floor(Number(config.limits.hn) || 0));
  const targets = (Array.isArray(items) ? items : [])
    .slice(0, limit)
    .filter((item) => item && typeof item === 'object' && !item.summary);
  if (targets.length === 0) return items;

  const results = await Promise.allSettled(
    targets.map(async (item) => {
      if (!isFetchableArticleUrl(item.url)) return;
      const html = await fetchText(item.url, {
        timeoutMs: HN_EXCERPT_TIMEOUT_MS,
        attempts: 1,
        headers: HN_EXCERPT_HEADERS,
        maxBytes: HN_EXCERPT_FETCH_MAX_BYTES,
        htmlOnly: true,
      });
      const excerpt = extractReadableExcerpt(html, { maxChars: HN_EXCERPT_MAX_CHARS });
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

async function runTask(id, name, task) {
  try {
    const items = await task();
    return { items, status: { sourceId: id, name, ok: true, count: items.length } };
  } catch (error) {
    return { items: [], status: { sourceId: id, name, ok: false, count: 0, error: String(error.message || error) } };
  }
}

async function main() {
  // Load persistent history before any network request. A missing or corrupt
  // state file is fatal so collection never silently falls back to empty history.
  const STATE_PATH = resolveStatePath();
  let seenState;
  try {
    seenState = await loadSeenState(STATE_PATH);
  } catch (error) {
    console.error(`[collect] fatal: ${error.message}`);
    process.exit(1);
  }
  const deduper = createDeduper({ seen: seenState.seen });

  const feedTasks = config.feeds.map((feed) => runTask(feed.id, feed.name, () => collectFeed(feed)));
  const hnTask = runTask('hacker-news', 'Hacker News', collectHackerNews);
  const qiitaTask = runTask('qiita', 'Qiita', collectQiita);
  const hfTask = runTask('hf-papers', 'Hugging Face Daily Papers', collectHfPapers);
  const arxivTask = runTask('arxiv', 'arXiv', collectArxiv);

  const githubTask = (async () => {
    const [trend, search] = await Promise.allSettled([collectGithubTrending(), collectGithubSearch()]);
    const statuses = [];
    let trendItems = [];
    let searchItems = [];
    if (trend.status === 'fulfilled') {
      trendItems = trend.value;
      statuses.push({ sourceId: 'github-trending', name: 'GitHub Trending', ok: true, count: trendItems.length });
    } else {
      statuses.push({
        sourceId: 'github-trending',
        name: 'GitHub Trending',
        ok: false,
        count: 0,
        error: String(trend.reason?.message || trend.reason),
      });
    }
    if (search.status === 'fulfilled') {
      searchItems = search.value;
      statuses.push({ sourceId: 'github-search', name: 'GitHub Search API', ok: true, count: searchItems.length });
    } else {
      statuses.push({
        sourceId: 'github-search',
        name: 'GitHub Search API',
        ok: false,
        count: 0,
        error: String(search.reason?.message || search.reason),
      });
    }

    return { trendItems, searchItems, statuses };
  })();

  const results = await Promise.all([...feedTasks, hnTask, qiitaTask, hfTask, arxivTask]);
  const feedResults = results.slice(0, feedTasks.length);
  const hn = results[feedTasks.length];
  const qiita = results[feedTasks.length + 1];
  const hf = results[feedTasks.length + 2];
  const arxiv = results[feedTasks.length + 3];
  const github = await githubTask;

  // The shared selector applies one deduper in priority order
  // (frontier -> GitHub -> papers) and only then source/category caps.
  const selection = selectReportCandidates(
    deduper,
    {
      feeds: feedResults.map((result, index) => ({
        id: config.feeds[index].id,
        items: result.items,
        limit: config.feeds[index].limit,
      })),
      hackerNews: hn.items,
      qiita: qiita.items,
      githubTrending: github.trendItems,
      githubSearch: github.searchItems,
      hfPapers: hf.items,
      arxiv: arxiv.items,
    },
    {
      hackerNews: config.limits.hn,
      qiita: config.limits.qiita,
      githubTop: config.limits.githubTop,
      hfPapers: config.limits.hfPapers,
      arxiv: config.limits.arxiv,
      paperCombined: PAPER_COMBINED_LIMIT,
    },
  );
  const { frontier, githubTop, papers } = selection;

  // Selected HN items keep their order and metadata; only their summary is
  // filled from the linked article when readable text is available.
  await enrichHackerNewsSummaries(selection.selections.hackerNews, { limit: config.limits.hn });

  // Source status counts reflect the final items contributed by each source.
  feedResults.forEach((result, index) => {
    result.status.count = selection.selections.feeds[index].length;
  });
  hn.status.count = selection.selections.hackerNews.length;
  qiita.status.count = selection.selections.qiita.length;
  const [trendStatus, searchStatus] = github.statuses;
  trendStatus.count = selection.selections.githubTrending.length;
  searchStatus.count = selection.selections.githubSearch.length;
  hf.status.count = selection.selections.hfPapers.length;
  arxiv.status.count = selection.selections.arxiv.length;

  const sources = [
    ...feedResults.map((result) => result.status),
    hn.status,
    qiita.status,
    ...github.statuses,
    hf.status,
    arxiv.status,
  ];

  const dedupeMeta = {
    ...selection.stats,
    seenKeys: Object.keys(seenState.seen).length,
  };

  const rawDir = path.join(ROOT, 'raw', REPORT_DATE);
  await fs.mkdir(rawDir, { recursive: true });
  const raw = {
    meta: {
      reportDate: REPORT_DATE,
      generatedAt: NOW.toISOString(),
      timezone: config.timezone,
      counts: {
        frontier: frontier.length,
        githubTop: githubTop.length,
        papers: papers.length,
      },
      dedupe: dedupeMeta,
    },
    sources,
    frontier,
    githubTop20: githubTop,
    papers,
  };
  await fs.writeFile(path.join(rawDir, 'raw.json'), `${JSON.stringify(raw, null, 2)}\n`, 'utf8');

  function heatLabel(item) {
    return item.heat || '无';
  }

  function renderDigest() {
    const lines = [];
    lines.push(`# 已抓取材料｜${REPORT_DATE}`);
    lines.push('');
    lines.push(`采集时间（UTC）：${NOW.toISOString()}；报告时区：${config.timezone}。`);
    lines.push(`历史去重：已跳过 ${dedupeMeta.filteredSeen} 条曾收录内容（同批重复 ${dedupeMeta.filteredSameRun} 条）。`);
    lines.push('');
    for (const lang of ['en', 'zh', 'ja', 'ko']) {
      const items = frontier.filter((item) => item.lang === lang);
      const label = { en: '英语', zh: '中文', ja: '日语', ko: '韩语' }[lang];
      lines.push(`## ${label}前沿与社区候选（${items.length} 条）`);
      lines.push('');
      let n = 0;
      for (const item of items) {
        n += 1;
        const id = `F${String(n).padStart(2, '0')}`;
        lines.push(`### ${id}｜${item.title}`);
        lines.push(`- 类型：${item.kind}｜来源：${item.source}｜语言：${item.lang}｜时间：${item.publishedAt || '未提供'}｜热度：${heatLabel(item)}`);
        lines.push(`- 链接：${item.url}`);
        if (item.discussionUrl) lines.push(`- 讨论页：${item.discussionUrl}`);
        if (item.organization) lines.push(`- 机构：${item.organization}`);
        lines.push(`- 摘要：${item.summary || '（材料没有提供摘要，只能依据标题与链接写作，不要补充未给出的细节）'}`);
        lines.push('');
      }
    }

    lines.push(`## GitHub AI 项目 Top ${githubTop.length}（请全部写入日报，顺序与字段以此为准）`);
    lines.push('');
    for (const repo of githubTop) {
      const id = `G${String(repo.rank).padStart(2, '0')}`;
      lines.push(`### ${id}｜${repo.title}`);
      lines.push(`- 链接：${repo.url}`);
      lines.push(`- Stars：${repo.stars ?? 0}｜语言：${repo.language || '未标注'}｜榜单依据：${repo.basis}`);
      if (repo.starsToday) lines.push(`- 今日新增：${repo.starsToday}`);
      if (repo.pushedAt) lines.push(`- 最近推送：${repo.pushedAt}`);
      if (repo.topics?.length) lines.push(`- 主题：${repo.topics.slice(0, 8).join(', ')}`);
      lines.push(`- 描述：${repo.summary || '（未提供描述）'}`);
      lines.push('');
    }

    lines.push(`## 论文候选（${papers.length} 篇，请选 8–10 篇去重后写入）`);
    lines.push('');
    let pIndex = 0;
    for (const paper of papers) {
      pIndex += 1;
      const id = `P${String(pIndex).padStart(2, '0')}`;
      lines.push(`### ${id}｜${paper.title}`);
      lines.push(`- 来源：${paper.source}｜日期：${paper.publishedAt || '未提供'}｜热度：${heatLabel(paper)}`);
      lines.push(`- 链接：${paper.url}`);
      lines.push(`- 摘要：${paper.summary || '（未提供摘要）'}`);
      lines.push('');
    }

    lines.push('## 来源抓取状态');
    lines.push('');
    for (const status of sources) {
      lines.push(`- ${status.name}（${status.sourceId}）：${status.ok ? `成功，${status.count} 条` : `失败，${status.error}`}`);
    }
    lines.push('');
    return lines.join('\n');
  }

  const digest = renderDigest();
  await fs.writeFile(path.join(rawDir, 'digest.md'), digest, 'utf8');

  const failed = sources.filter((status) => !status.ok);
  console.log(
    `[collect] ${REPORT_DATE}: frontier=${frontier.length}, githubTop20=${githubTop.length}, papers=${papers.length}, digestChars=${digest.length}, filteredSeen=${dedupeMeta.filteredSeen}, filteredSameRun=${dedupeMeta.filteredSameRun}, failedSources=${failed.map((s) => s.sourceId).join(',') || 'none'}`,
  );
  for (const status of failed) console.log(`[collect] source failed: ${status.sourceId}: ${status.error}`);

  const fatal = [];
  if (frontier.length < 10) fatal.push(`frontier candidates too few (${frontier.length})`);
  if (githubTop.length === 0) fatal.push('no GitHub projects');
  if (papers.length === 0) fatal.push('no papers');
  if (frontier.length + githubTop.length + papers.length < 20) fatal.push('total candidates too few');
  if (fatal.length) {
    console.error(`[collect] fatal: ${fatal.join('; ')}`);
    process.exitCode = 1;
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const modulePath = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? entry.toLowerCase() === modulePath.toLowerCase() : entry === modulePath;
}

if (isDirectExecution()) {
  await main();
}
