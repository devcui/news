import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { XMLParser } from 'fast-xml-parser';
import {
  CHANNEL,
  ROOT,
  canonicalUrl,
  clip,
  fetchText,
  isHttpUrl,
  oneLine,
  parseDateValue,
  readJsonFile,
  statePath,
  stripHtml,
  todayInShanghai,
  writeJsonFile,
  rawDirPath,
} from './lib/common.mjs';

const CONFIG_PATH = path.join(ROOT, 'pipelines', CHANNEL, 'config', 'sources.json');
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  removeNSPrefix: true,
  trimValues: true,
  parseTagValue: false,
  processEntities: true,
});

const TECH_TERMS = /\b(?:technology|technologies|engineering|technical|computer|computing|software|hardware|algorithm|algorithms|artificial intelligence|machine learning|deep learning|neural network|robot|robots|robotic|robotics|autonomous|automation|chip|chips|semiconductor|semiconductors|transistor|circuit|quantum|laser|lasers|photon|photons|optic|optics|battery|batteries|energy|solar|nuclear|fusion|reactor|superconduct|superconductor|material|materials|graphene|nanotube|nanotubes|nanotech|nanotechnology|nanomaterial|catalyst|chemistry|chemical|physics|particle|particles|astronomy|astrophysics|cosmos|cosmic|space|spacecraft|satellite|satellites|telescope|telescopes|rocket|rockets|launch|orbit|planet|planets|galaxy|galaxies|exoplanet|exoplanets|mars|moon|jupiter|saturn|asteroid|comet|nebula|quasar|quasars|black hole|gravity|dark matter|dark energy|aerospace|aircraft|drone|drones|uav|3d printing|additive manufacturing|biotech|biotechnology|gene|genes|genome|crispr|synthetic biology|protein design|bioengineer|brain-computer|neural interface|earthquake|volcano|climate model|oceanography|geology|archaeology|fossil|fossils|dna|molecule|molecules|atomic|electron|electrons|magnetic|silicon|supercomputer|satellite data|deep sea|materials science|species|evolution|ancient|dinosaur|ocean|seafloor|earth|atmosphere|ecosystem|microbiome|protein|microbe|cells?|brain|neuron|implant)\b|(?:芯片|量子|激光|光子|电池|核聚变|材料|纳米|航天|火箭|卫星|望远镜|行星|引力|物理|化学|工程|机器人|人工智能|算法|计算机|生物技术|基因|细胞|分子|原子|超导|半导体|科技|能源|化石|物种|进化|海洋|地球|大气|气候|神经|芯片)/i;
const OFF_TOPIC_TERMS = /\b(?:flattery|hypemen|bellbird|gum tree|keynes|manuscript|economist|nightclub|christmas|holiday|film|movie|music|singer|actor|painting|poetry|religion|recipe|tourism)\b/i;
const HEALTH_ONLY_TERMS = /\b(?:cancer|tumou?r|diabetes|obesity|blood pressure|exercise|diet|nutrition|depression|alzheimer|parkinson|dementia|stroke|heart disease|infection|virus|vaccine|drug|medication|therapy|patients?|clinical|hospital|sleep|pregnancy|dental|brain-protecting)\b/i;

export function isTechRelevant(item) {
  const text = `${item.title || ''} ${item.summary || ''}`;
  if (!TECH_TERMS.test(item.title || '')) return false;
  if (OFF_TOPIC_TERMS.test(text) && !/\b(?:technology|computer|algorithm|chip|semiconductor|quantum|robot|spacecraft|satellite|rocket|material|physics|chemistry|engineering|laser|battery|fusion)\b/i.test(item.title || '')) {
    return false;
  }
  if (HEALTH_ONLY_TERMS.test(item.title || '') && !/\b(?:technology|computer|algorithm|chip|semiconductor|quantum|robot|spacecraft|satellite|rocket|material|physics|chemistry|engineering|laser|battery|fusion|implant|device|imaging)\b/i.test(item.title || '')) {
    return false;
  }
  if (item.sourceId === 'sciencenet' && /大学|学院|中学|小学|招聘|会议|论坛|通知|公示|名单|招生|校庆/.test(item.title || '')) return false;
  if (item.sourceId === 'nasa') {
    if (/^APOD\b|awards?|honor awards?|contract|solicitation|procurement|budget|intern|career|job|people of|what's up|podcast|calendar|snowy|image|snapshot|^TB \d/i.test(item.title || '')) return false;
    if (/\/image-article\/|\/earth-observatory\/|\/image-of-the-day\//i.test(item.url || '')) return false;
  }
  return true;
}

function asArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function nodeText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(nodeText).filter(Boolean).join(' ');
  if (typeof value === 'object') {
    if (typeof value['#text'] === 'string') return value['#text'];
    return Object.entries(value)
      .filter(([key]) => !key.startsWith('@_'))
      .map(([, child]) => nodeText(child))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function firstText(object, keys) {
  for (const key of keys) {
    if (object?.[key] !== undefined) {
      const text = nodeText(object[key]).trim();
      if (text) return text;
    }
  }
  return '';
}

function itemLink(item) {
  const link = item?.link;
  for (const candidate of asArray(link)) {
    if (typeof candidate === 'string' && isHttpUrl(candidate)) return candidate;
    if (candidate?.['@_href'] && isHttpUrl(candidate['@_href'])) {
      if (!candidate['@_rel'] || candidate['@_rel'] === 'alternate') return candidate['@_href'];
    }
  }
  for (const candidate of asArray(link)) {
    if (candidate?.['@_href'] && isHttpUrl(candidate['@_href'])) return candidate['@_href'];
  }
  const id = firstText(item, ['id', 'guid']);
  return isHttpUrl(id) ? id : '';
}

export function parseFeed(xml, { sourceId = 'source', sourceName = 'source', maxAgeDays = 4, now = new Date() } = {}) {
  const parsed = parser.parse(String(xml ?? ''));
  const rdf = parsed?.RDF ?? parsed?.['rdf:RDF'];
  if (!parsed?.rss && !parsed?.channel && !parsed?.feed && !rdf) {
    throw new Error('来源返回的不是可识别的 RSS、Atom 或 RDF 订阅源');
  }
  const channel = parsed?.rss?.channel ?? parsed?.channel ?? {};
  const entries = [...asArray(channel.item), ...asArray(parsed?.feed?.entry), ...asArray(rdf?.item)];
  const output = [];
  const nowMs = now.getTime();
  for (const item of entries) {
    const title = oneLine(stripHtml(firstText(item, ['title', 'name'])));
    const url = itemLink(item);
    if (!title || !url) continue;
    const summary = clip(stripHtml(firstText(item, ['encoded', 'content:encoded', 'description', 'summary', 'content'])), 1400);
    const publishedAt = parseDateValue(firstText(item, ['pubDate', 'published', 'updated', 'date', 'created']));
    if (publishedAt) {
      const ageMs = nowMs - new Date(publishedAt).getTime();
      if (ageMs > maxAgeDays * 86400000) continue;
    }
    const canonical = canonicalUrl(url);
    if (!canonical) continue;
    output.push({
      kind: 'news',
      title,
      url: canonical,
      summary,
      sourceId,
      sourceName,
      publishedAt,
    });
  }
  return output;
}

export function parseArxiv(xml, { maxAgeDays = 5, now = new Date() } = {}) {
  const parsed = parser.parse(String(xml ?? ''));
  if (!parsed?.feed) throw new Error('arXiv 返回内容不是可识别的 Atom 订阅源');
  const entries = asArray(parsed?.feed?.entry);
  const nowMs = now.getTime();
  const output = [];
  for (const entry of entries) {
    const title = oneLine(stripHtml(nodeText(entry.title)));
    if (!title) continue;
    const publishedAt = parseDateValue(firstText(entry, ['published', 'updated']));
    if (publishedAt) {
      const ageMs = nowMs - new Date(publishedAt).getTime();
      if (ageMs > maxAgeDays * 86400000) continue;
    }
    const links = asArray(entry.link);
    const alternate = links.find((link) => link?.['@_rel'] === 'alternate' && isHttpUrl(link?.['@_href']));
    const rawUrl = alternate?.['@_href'] || firstText(entry, ['id']);
    const url = canonicalUrl(rawUrl);
    if (!url) continue;
    const authors = asArray(entry.author)
      .map((author) => oneLine(nodeText(author?.name ?? author)))
      .filter(Boolean)
      .slice(0, 8);
    const categories = asArray(entry.category)
      .map((category) => category?.['@_term'])
      .filter(Boolean);
    if (entry.primary_category?.['@_term'] && !categories.includes(entry.primary_category['@_term'])) {
      categories.unshift(entry.primary_category['@_term']);
    }
    const pdfLink = links.find((link) => link?.['@_title'] === 'pdf' && isHttpUrl(link?.['@_href']));
    output.push({
      kind: 'paper',
      title,
      url,
      summary: clip(stripHtml(nodeText(entry.summary)), 1200),
      sourceId: 'arxiv',
      sourceName: 'arXiv',
      publishedAt,
      authors,
      categories: [...new Set(categories)].slice(0, 6),
      pdfUrl: pdfLink?.['@_href'] || '',
    });
  }
  return output;
}

function scoreItem(item, { now, nowMs, maxAgeDays }) {
  const ageHours = item.publishedAt
    ? Math.max(0, (nowMs - new Date(item.publishedAt).getTime()) / 3600000)
    : maxAgeDays * 24;
  const recency = Math.max(0, 1 - ageHours / (maxAgeDays * 24));
  if (item.kind === 'news') {
    const keywords = /breakthrough|discovery|first|new study|researchers|scientists|material|quantum|space|mission|fusion|battery|nanotech|chip|robot|创新|突破|首次|发现|研究|发射|材料|量子|芯片|机器人/i;
    return Number(item.priority || 5) + recency * 4 + (keywords.test(`${item.title} ${item.summary}`) ? 1 : 0);
  }
  return recency * 5 + (item.categories?.length ? 0.5 : 0);
}

function filterSeenAndDuplicate(items, seen) {
  const keys = new Set();
  const titles = new Set();
  const output = [];
  for (const item of items) {
    const rawKey = canonicalUrl(item.url) || `${item.sourceId}:${item.title}`;
    const key = /arxiv\.org\/abs\//i.test(rawKey) ? rawKey.replace(/v\d+$/, '') : rawKey;
    const titleKey = item.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!key || keys.has(key) || titles.has(titleKey) || seen.has(key)) continue;
    keys.add(key);
    titles.add(titleKey);
    output.push({ ...item, key, canonicalUrl: canonicalUrl(item.url) });
  }
  return output;
}

function interleaveBalanced(news, papers, limit) {
  const output = [];
  let n = 0;
  let p = 0;
  while (output.length < limit && (n < news.length || p < papers.length)) {
    if (n < news.length) output.push(news[n++]);
    if (output.length < limit && p < papers.length) output.push(papers[p++]);
  }
  return output;
}

export async function collectTech({ date, seen = new Set(), fetchImpl = globalThis.fetch, now = new Date() } = {}) {
  const config = await readJsonFile(CONFIG_PATH);
  const newsById = new Map();
  const diagnostics = [];
  await Promise.all(config.newsSources.filter((source) => source.enabled !== false).map(async (source) => {
    try {
      const xml = await fetchText(source.url, { fetchImpl, attempts: 2, timeoutMs: 25000 });
      const items = parseFeed(xml, {
        sourceId: source.id,
        sourceName: source.name,
        maxAgeDays: config.maxAgeDays,
        now,
      }).map((item) => ({ ...item, priority: source.priority }));
      const relevant = items.filter(isTechRelevant);
      newsById.set(source.id, relevant);
      diagnostics.push({ source: source.id, ok: true, items: relevant.length, fetched: items.length });
    } catch (error) {
      newsById.set(source.id, []);
      diagnostics.push({ source: source.id, ok: false, items: 0, error: error.message });
    }
  }));

  const news = filterSeenAndDuplicate([...newsById.values()].flat(), seen);
  const nowMs = now.getTime();
  news.sort((a, b) => scoreItem(b, { now, nowMs, maxAgeDays: config.maxAgeDays }) - scoreItem(a, { now, nowMs, maxAgeDays: config.maxAgeDays }) || String(b.publishedAt).localeCompare(String(a.publishedAt)));
  let papers = [];
  try {
    const arxivUrl = `${config.arxiv.url}?search_query=${encodeURIComponent(config.arxiv.query)}&start=0&max_results=${config.arxiv.maxResults}&sortBy=submittedDate&sortOrder=descending`;
    const xml = await fetchText(arxivUrl, { fetchImpl, attempts: 2, timeoutMs: 40000 });
    papers = filterSeenAndDuplicate(parseArxiv(xml, { maxAgeDays: config.maxAgeDays + 1, now }), seen);
    papers.sort((a, b) => scoreItem(b, { now, nowMs, maxAgeDays: config.maxAgeDays }) - scoreItem(a, { now, nowMs, maxAgeDays: config.maxAgeDays }) || String(b.publishedAt).localeCompare(String(a.publishedAt)));
    diagnostics.push({ source: 'arxiv', ok: true, items: papers.length });
  } catch (error) {
    diagnostics.push({ source: 'arxiv', ok: false, items: 0, error: error.message });
  }

  const targetNews = Math.min(news.length, config.newsCandidateTarget);
  const targetPapers = Math.min(papers.length, config.candidateLimit - Math.min(news.length, config.newsCandidateTarget));
  let selectedNews = news.slice(0, targetNews);
  let selectedPapers = papers.slice(0, targetPapers);
  if (selectedNews.length + selectedPapers.length < config.candidateLimit) {
    selectedPapers = papers.slice(0, config.candidateLimit - selectedNews.length);
  }
  if (selectedNews.length + selectedPapers.length < config.candidateLimit) {
    selectedNews = news.slice(0, config.candidateLimit - selectedPapers.length);
  }
  const merged = interleaveBalanced(selectedNews, selectedPapers, config.candidateLimit)
    .map((item, index) => ({
      id: `c${index + 1}`,
      ...item,
    }));
  return {
    date,
    generatedAt: now.toISOString(),
    diagnostics,
    candidates: merged,
    counts: { news: merged.filter((item) => item.kind === 'news').length, papers: merged.filter((item) => item.kind === 'paper').length },
  };
}

export async function loadSeenKeys() {
  const state = await readJsonFile(statePath('seen.json'), { version: 1, entries: {} });
  return new Set(Object.keys(state.entries || {}));
}

export async function main(argv = process.argv.slice(2)) {
  const dateIndex = argv.indexOf('--date');
  const date = dateIndex >= 0 ? argv[dateIndex + 1] : todayInShanghai();
  const seen = await loadSeenKeys();
  const result = await collectTech({ date, seen });
  await writeJsonFile(path.join(rawDirPath(date), 'candidates.json'), result);
  const failed = result.diagnostics.filter((item) => !item.ok);
  process.stdout.write(`${JSON.stringify({ date, counts: result.counts, diagnostics: result.diagnostics, failedSources: failed.length }, null, 2)}\n`);
  if (result.candidates.length === 0 && (result.diagnostics.length === 0 || failed.length === result.diagnostics.length)) {
    throw new Error('科技采集没有任何可用来源，无法判断当天是否有内容。');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
