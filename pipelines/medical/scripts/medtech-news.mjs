import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { XMLParser } from 'fast-xml-parser';
import { collectMedical } from './collect.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.resolve(HERE, '../config/sources.json');
const USER_AGENT = 'Mozilla/5.0 (compatible; news-medical-pipeline/1.0; +https://github.com/devcui/news)';
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  removeNSPrefix: true,
  trimValues: true,
  parseTagValue: false,
  processEntities: true,
});

const MEDTECH_TITLE = /\b(?:ai|artificial intelligence|machine learning|algorithm|software|device|devices|wearable|wearables|sensor|sensors|robot|robotic|imaging|scan|scanner|diagnostic|diagnostics|precision medicine|gene therapy|gene editing|crispr|genomic|genomics|biotech|biotechnology|medtech|health tech|digital health|telehealth|telemedicine|implant|prosthesis|nanomedicine|nanotech|biomarker|drug discovery|fda|vaccine|clinical trial|therapy|treatment|medicine|medical|health|hospital|surgery|cancer|tumor|tumour|alzheimer|parkinson|diabetes|heart|cardio|stroke|infection|antibiotic|microbiome|brain|neuron|protein|antibody|cell|immunotherapy|mrna|dna|rna|obesity|blood)\b|医疗|医学|药物|疗法|疫苗|诊断|成像|器械|设备|手术|基因|细胞|蛋白|神经|心脏|癌症|肿瘤|医院|健康|科技/i;
const LIFESTYLE_TITLE = /\b(?:recipe|weight loss|diet|fitness|horoscope|celebrity|beauty|dating|relationship|parenting|sleep tips|food|travel)\b/i;

function asArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function decodeText(value) {
  return String(value ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function nodeText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(nodeText).filter(Boolean).join(' ');
  if (typeof value === 'object') {
    if (typeof value['#text'] === 'string') return value['#text'];
    return Object.entries(value).filter(([key]) => !key.startsWith('@_')).map(([, child]) => nodeText(child)).filter(Boolean).join(' ');
  }
  return '';
}

function itemLink(item) {
  for (const link of asArray(item?.link)) {
    if (typeof link === 'string' && /^https?:\/\//i.test(link)) return link;
    if (link?.['@_href'] && /^https?:\/\//i.test(link['@_href']) && (!link['@_rel'] || link['@_rel'] === 'alternate')) return link['@_href'];
  }
  for (const link of asArray(item?.link)) {
    if (link?.['@_href'] && /^https?:\/\//i.test(link['@_href'])) return link['@_href'];
  }
  const guid = nodeText(item?.guid ?? item?.id);
  return /^https?:\/\//i.test(guid) ? guid : '';
}

export function canonicalNewsUrl(input) {
  try {
    const url = new URL(String(input));
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.+|fbclid|gclid|mc_cid|mc_eid|ref|s_cid|guccounter)$/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

function inWindow(publishedAt, reportDate, maxAgeDays) {
  if (!publishedAt) return false;
  const value = String(publishedAt).slice(0, 10);
  const end = new Date(`${reportDate}T00:00:00.000Z`).getTime();
  const start = end - Math.max(1, maxAgeDays) * 86400000 + 86400000;
  const day = new Date(`${value}T00:00:00.000Z`).getTime();
  return Number.isFinite(day) && day >= start && day <= end;
}

export function parseNewsFeed(xml, { sourceId, sourceName, reportDate, maxAgeDays = 7, priority = 5 } = {}) {
  const parsed = parser.parse(String(xml ?? ''));
  const rdf = parsed?.RDF ?? parsed?.['rdf:RDF'];
  if (!parsed?.rss && !parsed?.channel && !parsed?.feed && !rdf) throw new Error('不是可识别的 RSS、Atom 或 RDF 订阅源');
  const channel = parsed?.rss?.channel ?? parsed?.channel ?? {};
  const entries = [...asArray(channel.item), ...asArray(parsed?.feed?.entry), ...asArray(rdf?.item)];
  const items = [];
  for (const entry of entries) {
    const title = decodeText(nodeText(entry?.title ?? entry?.name));
    const url = canonicalNewsUrl(itemLink(entry));
    if (!title || !url || !MEDTECH_TITLE.test(title)) continue;
    if (LIFESTYLE_TITLE.test(title) && !/\b(?:device|ai|algorithm|app|digital|machine|robot|sensor|trial|drug|fda)\b/i.test(title)) continue;
    const rawDate = nodeText(entry?.pubDate ?? entry?.published ?? entry?.updated ?? entry?.date ?? entry?.created);
    const parsedDate = new Date(rawDate);
    if (Number.isNaN(parsedDate.getTime())) continue;
    const publishedAt = parsedDate.toISOString();
    if (!inWindow(publishedAt, reportDate, maxAgeDays)) continue;
    const summary = decodeText(nodeText(entry?.encoded ?? entry?.['content:encoded'] ?? entry?.description ?? entry?.summary ?? entry?.content)).slice(0, 1400);
    const keywordHits = (title.match(/\b(?:ai|artificial intelligence|machine|robot|device|diagnostic|imaging|gene|genom|biotech|medtech|vaccine|therapy|drug|fda|cancer|neuro|cardio|digital|sensor|wearable|trial|health|medical|medicine)\b/gi) || []).length;
    items.push({
      kind: 'news',
      kindLabel: '医疗科技新闻',
      title,
      url,
      canonicalUrl: url,
      summary,
      sourceId,
      sourceName,
      source: sourceName,
      venue: sourceName,
      publishedAt,
      published: publishedAt.slice(0, 10),
      priority: Number(priority) || 5,
      keywordHits,
      key: `medtech:${url}`,
    });
  }
  return items;
}

function scoreNews(item, reportDate, maxAgeDays) {
  const ageDays = Math.max(0, (new Date(`${reportDate}T00:00:00.000Z`).getTime() - new Date(`${item.published}T00:00:00.000Z`).getTime()) / 86400000);
  return Number(item.priority || 5) + Math.max(0, maxAgeDays - ageDays) * 0.5 + item.keywordHits;
}

function publishedDate(candidate) {
  const value = String(candidate?.publishedAt || candidate?.published || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
}

export function partitionMedicalCandidates(
  papers,
  news,
  limit = 50,
  paperQuota = limit,
  { paperReserveLimit = 0, newsReserveLimit = 0 } = {},
) {
  const allPapers = Array.isArray(papers) ? papers : [];
  const paperPool = allPapers.slice(0, limit);
  const quota = Math.min(limit, Math.max(0, Number(paperQuota)));
  const chosenPapers = paperPool.slice(0, quota);
  const seenKeys = new Set(paperPool.map((candidate) => candidate.key || candidate.url));
  const seenTitles = new Set(paperPool.map((candidate) => String(candidate.title || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim()));
  const newsList = [];
  const newsReservePool = [];
  const paperReserveCap = Math.max(0, Math.floor(Number(paperReserveLimit) || 0));
  const newsReserveCap = Math.max(0, Math.floor(Number(newsReserveLimit) || 0));
  for (const candidate of news || []) {
    if (!candidate?.key || seenKeys.has(candidate.key)) continue;
    const titleKey = String(candidate.title || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
    if (seenTitles.has(titleKey)) continue;
    seenKeys.add(candidate.key);
    seenTitles.add(titleKey);
    if (chosenPapers.length + newsList.length < limit) newsList.push(candidate);
    else if (newsReservePool.length < newsReserveCap) newsReservePool.push(candidate);
  }
  const selectedPapers = [...chosenPapers];
  for (const candidate of paperPool.slice(quota)) {
    if (selectedPapers.length + newsList.length >= limit) break;
    selectedPapers.push(candidate);
  }
  const compareDates = (a, b) => {
    const left = publishedDate(a);
    const right = publishedDate(b);
    if (left === right) return 0;
    if (!left) return 1;
    if (!right) return -1;
    return right.localeCompare(left);
  };
  // 选定后再按发布日期从近到远排列；同一日期保持论文在前、新闻在后的原始相对顺序。
  const selected = [...selectedPapers, ...newsList]
    .slice(0, limit)
    .sort(compareDates)
    .map((candidate, index) => ({ ...candidate, id: `c${index + 1}` }));
  const selectedKeys = new Set(selected.map((candidate) => candidate.key || candidate.url));
  const paperReservePool = [];
  for (const candidate of [...paperPool, ...allPapers.slice(limit)]) {
    const key = candidate?.key || candidate?.url;
    if (!key || selectedKeys.has(key)) continue;
    selectedKeys.add(key);
    if (paperReservePool.length < paperReserveCap) paperReservePool.push(candidate);
  }
  const nextId = limit + 1;
  const reserves = [...paperReservePool, ...newsReservePool].map((candidate, index) => ({
    ...candidate,
    id: `c${nextId + index}`,
  }));
  return { candidates: selected, reserves };
}

export function mergeMedicalCandidates(papers, news, limit = 50, paperQuota = limit) {
  return partitionMedicalCandidates(papers, news, limit, paperQuota).candidates;
}

async function fetchNewsXml(url, fetchImpl) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
        signal: AbortSignal.timeout(25000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (!text || text.length < 100) throw new Error('返回内容为空');
      return text;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export async function collectMedtechNews({ date, seen = new Set(), fetchImpl = globalThis.fetch, limit = 50, reserveLimit = 0, configPath = CONFIG_PATH } = {}) {
  if (limit <= 0) return { candidates: [], reserves: [], diagnostics: [] };
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const sources = (config.newsSources || []).filter((source) => source.enabled !== false);
  const maxAgeDays = Number(config.newsMaxAgeDays) || 7;
  const diagnostics = [];
  const all = [];
  await Promise.all(sources.map(async (source) => {
    try {
      const xml = await fetchNewsXml(source.url, fetchImpl);
      const items = parseNewsFeed(xml, { sourceId: source.id, sourceName: source.name, reportDate: date, maxAgeDays, priority: source.priority });
      all.push(...items);
      diagnostics.push({ source: source.id, ok: true, items: items.length });
    } catch (error) {
      diagnostics.push({ source: source.id, ok: false, items: 0, error: error?.message || String(error) });
    }
  }));
  const seenSet = seen instanceof Set ? seen : new Set(Array.isArray(seen) ? seen : []);
  const keys = new Set();
  const titles = new Set();
  const unique = [];
  for (const item of all) {
    const titleKey = item.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
    if (keys.has(item.key) || titles.has(titleKey) || seenSet.has(item.key)) continue;
    keys.add(item.key);
    titles.add(titleKey);
    unique.push(item);
  }
  unique.sort((a, b) => scoreNews(b, date, maxAgeDays) - scoreNews(a, date, maxAgeDays) || String(b.publishedAt).localeCompare(String(a.publishedAt)));
  const selected = unique.slice(0, limit);
  const reserves = Math.max(0, Math.floor(Number(reserveLimit) || 0)) > 0
    ? unique.slice(limit, limit + Math.max(0, Math.floor(Number(reserveLimit) || 0)))
    : [];
  diagnostics.push({ source: 'medtech-news', ok: diagnostics.some((item) => item.ok), items: selected.length, reserves: reserves.length, candidates: unique.length, sources: sources.length });
  return { candidates: selected, reserves, diagnostics };
}

export async function collectMedicalWithNews(options = {}) {
  const config = JSON.parse(fs.readFileSync(options.configPath || CONFIG_PATH, 'utf8'));
  const paperReserveLimit = Math.max(0, Math.floor(Number(options.paperReserveLimit ?? config.paperReserveLimit ?? 20) || 0));
  const newsReserveLimit = Math.max(0, Math.floor(Number(options.newsReserveLimit ?? config.newsReserveLimit ?? 10) || 0));
  const papers = await collectMedical({ ...options, reserveLimit: options.reserveLimit ?? paperReserveLimit });
  const selection = papers.diagnostics?.find((item) => item.source === 'medical-selection');
  const limit = Math.max(0, Math.floor(Number(options.maxPapers ?? selection?.maxPapers ?? 50) || 0));
  const newsMax = Math.max(0, Math.min(limit, Number(options.newsMaxPerReport ?? config.newsMaxPerReport ?? 0) || 0));
  const paperQuota = Math.max(0, limit - newsMax);
  const basePapers = Math.min(papers.candidates.length, paperQuota);
  const newsCapacity = limit - basePapers;
  let news = { candidates: [], reserves: [], diagnostics: [] };
  if (newsCapacity > 0) {
    try {
      news = await collectMedtechNews({
        date: papers.date,
        seen: options.seen,
        fetchImpl: options.fetchImpl ?? globalThis.fetch,
        limit: newsCapacity + newsReserveLimit,
        reserveLimit: 0,
        configPath: options.configPath || CONFIG_PATH,
      });
    } catch (error) {
      news = { candidates: [], reserves: [], diagnostics: [{ source: 'medtech-news', ok: false, items: 0, error: error?.message || String(error) }] };
    }
  }
  const partitioned = partitionMedicalCandidates(
    [...(papers.candidates || []), ...(papers.reserves || [])],
    news.candidates || [],
    limit,
    paperQuota,
    { paperReserveLimit, newsReserveLimit },
  );
  const merged = partitioned.candidates;
  const reserves = partitioned.reserves;
  return {
    ...papers,
    candidates: merged,
    reserves,
    counts: { news: merged.filter((item) => item.kind === 'news').length, papers: merged.filter((item) => item.kind === 'paper').length },
    reserveCounts: {
      news: reserves.filter((item) => item.kind === 'news').length,
      papers: reserves.filter((item) => item.kind === 'paper').length,
    },
    diagnostics: [...(papers.diagnostics || []), ...(news.diagnostics || [])],
  };
}

async function main() {
  const args = process.argv.slice(2);
  const date = args[0] || new Date().toISOString().slice(0, 10);
  const result = await collectMedtechNews({ date });
  process.stdout.write(`${JSON.stringify({ date, counts: result.candidates.length, diagnostics: result.diagnostics }, null, 2)}\n`);
  for (const item of result.candidates) process.stdout.write(`${item.id || '-'} ${item.published} ${item.sourceName} | ${item.title}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
