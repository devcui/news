#!/usr/bin/env node
/**
 * 医学每日论文采集：Europe PMC 主抓 + PubMed 核对补漏。
 *
 * 只读取公开接口，不写任何文件。默认窗口为报告日前 4 天（含报告日），
 * 只接受 config/sources.json 中 25 本医学期刊的白名单记录；只保留有主摘要、
 * 非评论/社论/新闻/更正/撤稿等非研究项的论文。Europe PMC 与 PubMed 按
 * PMID / DOI / 规范化标题去重合并，再按研究类型、期刊层次、摘要信息量排序，
 * 最多取 maxPapers 条；不足不补。
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG_PATH = path.resolve(HERE, '../config/sources.json');

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (compatible; news-medical-pipeline/1.0; +https://github.com/devcui/news)';
const DEFAULT_EPMC_URL = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search';
const DEFAULT_EUTILS_BASE = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';

// ---------------------------------------------------------------------------
// 配置、日期与期刊标识
// ---------------------------------------------------------------------------

export function loadConfig(configPath = DEFAULT_CONFIG_PATH) {
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

function mergeConfig(base, override) {
  if (!override) return base;
  return {
    ...base,
    ...override,
    journals: Array.isArray(override.journals) ? override.journals : base.journals,
    europePmc: { ...(base.europePmc || {}), ...(override.europePmc || {}) },
    pubmed: { ...(base.pubmed || {}), ...(override.pubmed || {}) },
    network: { ...(base.network || {}), ...(override.network || {}) },
    quality: { ...(base.quality || {}), ...(override.quality || {}) },
  };
}

function parseDateOnly(value) {
  const text = String(value ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new Error(`日期必须为 YYYY-MM-DD：${text}`);
  }
  const date = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw new Error(`无效日期：${text}`);
  }
  return date;
}

export function formatDateInTimeZone(date = new Date(), timeZone = 'Asia/Shanghai') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function resolveDateInput(value) {
  if (value instanceof Date) return formatDateInTimeZone(value);
  return String(value ?? '');
}

export function makeDateWindow(date, maxAgeDays = 4) {
  const end = parseDateOnly(date);
  const days = Math.max(1, Math.floor(Number(maxAgeDays) || 1));
  const start = new Date(end.getTime());
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return {
    date: resolveDateInput(date),
    from: start.toISOString().slice(0, 10),
    to: end.toISOString().slice(0, 10),
    days,
    maxAgeDays: days,
  };
}

function digits(value) {
  return String(value ?? '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
}

function normalizeTitleKey(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function taKey(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/\s+/g, ' ');
}

export function buildJournalIndex(journals = []) {
  const index = {
    all: journals,
    byId: new Map(),
    byIssn: new Map(),
    byNlm: new Map(),
    byTa: new Map(),
    byTitle: new Map(),
  };
  for (const journal of journals) {
    if (!journal || !journal.id) continue;
    index.byId.set(journal.id, journal);
    for (const id of [journal.issn, journal.eissn]) {
      const key = digits(id);
      if (key && !index.byIssn.has(key)) index.byIssn.set(key, journal);
    }
    const nlm = digits(journal.nlmId);
    if (nlm && !index.byNlm.has(nlm)) index.byNlm.set(nlm, journal);
    for (const value of [journal.pubmedTa, journal.shortName, journal.name]) {
      const key = taKey(value);
      if (key && !index.byTa.has(key)) index.byTa.set(key, journal);
    }
    for (const value of [journal.name, journal.shortName]) {
      const key = normalizeTitleKey(value);
      if (key && !index.byTitle.has(key)) index.byTitle.set(key, journal);
    }
  }
  return index;
}

function resolveJournal(index, raw = {}) {
  if (!index || !raw) return null;
  for (const id of [raw.issn, raw.eissn, raw.issnLinking]) {
    const key = digits(id);
    if (key && index.byIssn.has(key)) return index.byIssn.get(key);
  }
  const nlm = digits(raw.nlmId);
  if (nlm && index.byNlm.has(nlm)) return index.byNlm.get(nlm);
  for (const value of [raw.ta, raw.iso, raw.shortName, raw.title, raw.journalTitle]) {
    const key = taKey(value);
    if (key && index.byTa.has(key)) return index.byTa.get(key);
  }
  for (const value of [raw.title, raw.journalTitle, raw.shortName, raw.ta]) {
    const key = normalizeTitleKey(value);
    if (key && index.byTitle.has(key)) return index.byTitle.get(key);
  }
  return null;
}

export function buildEpmcQuery(journals, from, to) {
  const clauses = journals
    .map((journal) => {
      const terms = [];
      // ISSN/EISSN 在 Europe PMC 查询中必须保留连字符；去掉连字符会被解析成
      // 另一个号码并返回 0 命中（已实测）。
      if (journal.issn) terms.push(`ISSN:${String(journal.issn).trim()}`);
      if (journal.eissn) terms.push(`ESSN:${String(journal.eissn).trim()}`);
      // Europe PMC 的查询解析器对 ((... ) OR (...)) 这种逐刊再加括号的写法
      // 会返回 0 命中；这里只在外层加一对括号，与已验证可工作的查询一致。
      return terms.join(' OR ');
    })
    .filter(Boolean);
  if (!clauses.length) throw new Error('Europe PMC 查询没有可用的期刊 ISSN/EISSN');
  return `(${clauses.join(' OR ')}) AND FIRST_PDATE:[${from} TO ${to}] AND SRC:MED`;
}

function pubmedTaOf(journal) {
  return journal.pubmedTa || journal.shortName || journal.name || journal.issn || journal.eissn || '';
}

export function buildPubmedTerm(journals, from, to) {
  const clauses = journals
    .map((journal) => {
      const ta = String(pubmedTaOf(journal)).replace(/"/g, '\\"').trim();
      return ta ? `"${ta}"[ta]` : '';
    })
    .filter(Boolean);
  if (!clauses.length) throw new Error('PubMed 查询没有可用的期刊 TA');
  return `(${clauses.join(' OR ')}) AND ("${from.replace(/-/g, '/')}"[EDAT] : "${to.replace(/-/g, '/')}"[EDAT])`;
}

// ---------------------------------------------------------------------------
// 文本清理与 HTML/XML 实体
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  minus: '−',
  times: '×',
  divide: '÷',
  plusmn: '±',
  deg: '°',
  micro: 'µ',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  theta: 'θ',
  lambda: 'λ',
  mu: 'μ',
  pi: 'π',
  sigma: 'σ',
  omega: 'ω',
  le: '≤',
  ge: '≥',
  ne: '≠',
  rarr: '→',
  larr: '←',
  uarr: '↑',
  darr: '↓',
  harr: '↔',
  infin: '∞',
  sim: '∼',
  asymp: '≈',
  equiv: '≡',
  bull: '•',
  middot: '·',
  prime: '′',
  permil: '‰',
  euro: '€',
  pound: '£',
  yen: '¥',
  copy: '©',
  reg: '®',
  trade: '™',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  sup1: '¹',
  sup2: '²',
  sup3: '³',
  laquo: '«',
  raquo: '»',
  iexcl: '¡',
  iquest: '¿',
  szlig: 'ß',
  agrave: 'à',
  aacute: 'á',
  acirc: 'â',
  atilde: 'ã',
  auml: 'ä',
  aring: 'å',
  aelig: 'æ',
  ccedil: 'ç',
  egrave: 'è',
  eacute: 'é',
  ecirc: 'ê',
  euml: 'ë',
  igrave: 'ì',
  iacute: 'í',
  icirc: 'î',
  iuml: 'ï',
  ntilde: 'ñ',
  ograve: 'ò',
  oacute: 'ó',
  ocirc: 'ô',
  otilde: 'õ',
  ouml: 'ö',
  oslash: 'ø',
  ugrave: 'ù',
  uacute: 'ú',
  ucirc: 'û',
  uuml: 'ü',
  yacute: 'ý',
  yuml: 'ÿ',
};

function fromCodePointSafe(codePoint, fallback) {
  if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return fallback;
  try {
    return String.fromCodePoint(codePoint);
  } catch {
    return fallback;
  }
}

export function decodeHtmlEntities(input) {
  let text = String(input ?? '');
  for (let pass = 0; pass < 2; pass += 1) {
    let changed = false;
    text = text.replace(/&#x([0-9a-f]+);?/gi, (match, hex) => {
      const decoded = fromCodePointSafe(parseInt(hex, 16), match);
      if (decoded !== match) changed = true;
      return decoded;
    });
    text = text.replace(/&#(\d+);?/g, (match, dec) => {
      const decoded = fromCodePointSafe(parseInt(dec, 10), match);
      if (decoded !== match) changed = true;
      return decoded;
    });
    text = text.replace(/&([a-zA-Z][a-zA-Z0-9]+);/g, (match, name) => {
      const key = name.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key)) {
        changed = true;
        return NAMED_ENTITIES[key];
      }
      return match;
    });
    if (!changed) break;
  }
  return text;
}

function stripTags(text) {
  return String(text ?? '').replace(/<\/?[a-zA-Z][^>]*>/g, '');
}

export function cleanTitle(input) {
  let text = String(input ?? '');
  for (let pass = 0; pass < 2; pass += 1) {
    text = decodeHtmlEntities(text);
    text = stripTags(text);
  }
  return text
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}

const EMPTY_ABSTRACT_PLACEHOLDERS = new Set([
  '',
  'noabstract',
  'noabstractavailable',
  'abstractnotavailable',
  'abstractunavailable',
  'notavailable',
  'na',
  'none',
  'null',
  'nil',
]);

export function cleanAbstract(input) {
  let text = String(input ?? '');
  text = decodeHtmlEntities(text);
  // EPMC/出版商的结构化摘要标题：<h4>Background</h4> → "Background: "。
  text = text.replace(/<\s*h([1-6])\b[^>]*>([\s\S]*?)<\s*\/\s*h\1\s*>/gi, (_match, _level, heading) => {
    const label = stripTags(decodeHtmlEntities(heading)).replace(/[:\s]+$/g, '').trim();
    return label ? `\n${label}: ` : '\n';
  });
  text = text.replace(/<\s*br\s*\/?>/gi, '\n');
  text = text.replace(/<\s*\/\s*(?:p|div|li|tr|section|article|blockquote)\s*>/gi, '\n');
  text = text.replace(/<\s*(?:p|div|li|tr|section|article|blockquote)(?:\s[^>]*)?>/gi, '\n');
  text = stripTags(text);
  text = decodeHtmlEntities(text);
  text = stripTags(text);
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim())
    .filter(Boolean);
  text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const compact = text.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (EMPTY_ABSTRACT_PLACEHOLDERS.has(compact)) return '';
  return text;
}

// ---------------------------------------------------------------------------
// 类型、标题与评分规则
// ---------------------------------------------------------------------------

function textValue(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value['#text'] === 'string') return value['#text'];
    if (typeof value.text === 'string') return value.text;
    if (typeof value.pubType === 'string') return value.pubType;
  }
  return value == null ? '' : String(value);
}

export function normalizePublicationTypes(types = []) {
  const list = Array.isArray(types) ? types : [types];
  const seen = new Set();
  const normalized = [];
  for (const type of list) {
    const label = cleanTitle(textValue(type));
    const key = label.toLowerCase();
    if (!label || seen.has(key)) continue;
    seen.add(key);
    normalized.push(label);
  }
  return normalized;
}

function normalizeType(value) {
  return cleanTitle(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const EXCLUDED_PUBLICATION_TYPES = new Set([
  'editorial',
  'comment',
  'commentary',
  'letter',
  'news',
  'published erratum',
  'erratum',
  'correction',
  'corrigendum',
  'retraction',
  'retraction of publication',
  'retraction notice',
  'retraction note',
  'retracted publication',
  'retracted article',
  'expression of concern',
  'case report',
  'case reports',
  'biography',
  'historical article',
  'interview',
  'address',
  'autobiography',
  'personal narrative',
  'poetry',
  'book review',
  'congress',
  'meeting abstract',
  'newspaper article',
  'webcast',
  'video audio media',
  'video audio',
  'preprint',
  'scientific integrity review',
  'corrected and republished article',
  'republished article',
  'withdrawn publication',
  'patient education handout',
  'legislation',
  'legal case',
]);

export function hasExcludedPublicationTypes(types = []) {
  return normalizePublicationTypes(types).some((type) => {
    const key = normalizeType(type);
    return (
      EXCLUDED_PUBLICATION_TYPES.has(key) ||
      key.startsWith('retracted ') ||
      key.startsWith('retraction ')
    );
  });
}

const NON_PAPER_TITLE_PATTERNS = [
  /\bpodcasts?\b/i,
  /\b(?:editor'?s|editors'?|research)\s+summary\b/i,
  /\b(?:audio|video)\s+(?:interview|summary|abstract|highlights?|digest)\b/i,
  /\bepisode\s+\d+\b/i,
  /\b(?:cme|continuing medical education)\b/i,
  /\bquiz\b/i,
  /\btest yourself\b/i,
  /\bimage challenge\b/i,
  /\b(?:clinical|case)\s+challenge\b/i,
  /\bclinical vignette\b/i,
  /\bpatient (?:page|information|handout|education)\b/i,
  /^what (?:is|are|you should know about)\b[^?]*\?$/i,
  /\beditorials?\b/i,
  /\bcommentar(?:y|ies)\b/i,
  /\berrat(?:um|a)\b/i,
  /\bcorrigendum\b/i,
  /\bcorrection\b/i,
  /\bretractions?\b/i,
  /\bretracted\b/i,
  /\bexpression of concern\b/i,
  /\bin memoriam\b/i,
  /\bobituar(?:y|ies)\b/i,
  /\binterview\b/i,
  /\bbook review\b/i,
  /\bpoetry\b|\bpoem\b/i,
  /\bsatirical\b|\bparody\b/i,
  /\bchristmas\b/i,
  /\bsanta\b/i,
  /\bfather christmas\b/i,
  /\bhome alone\b/i,
  /\bspinal tap\b/i,
  /\bice[- ]lolly\b|\bpopsicle\b/i,
  /\bapril fools?\b/i,
  /^comment\b/i,
  /\bcomment on\b/i,
  /^reply\b/i,
  /\breply to\b/i,
  /\s[-–—]\s*reply\b/i,
  /\breply$/i,
  /\bin reply\b/i,
  /\ba piece of my mind\b/i,
  /\beditor'?s note\b/i,
  /\bcase report\b/i,
  /\bclinical image\b/i,
  /\bimage of the month\b/i,
  /\bvisual diagnosis\b/i,
  /^news\b/i,
  /^in the news\b/i,
  /^letter\b/i,
  /\bletter to the editor\b/i,
  /^a \d{1,3}[- ]year[- ]old\b.*\b(?:with|who|presenting)\b/i,
];

export function isNonPaperTitle(title) {
  const text = cleanTitle(title);
  if (!text) return true;
  return NON_PAPER_TITLE_PATTERNS.some((pattern) => pattern.test(text));
}

const STUDY_TYPES = {
  meta_analysis: { id: 'meta_analysis', label: 'Meta 分析', weight: 44 },
  systematic_review: { id: 'systematic_review', label: '系统综述', weight: 42 },
  rct: { id: 'rct', label: '随机对照试验', weight: 44 },
  clinical_trial: { id: 'clinical_trial', label: '临床试验', weight: 38 },
  guideline: { id: 'guideline', label: '临床指南', weight: 36 },
  observational: { id: 'observational', label: '观察性研究', weight: 35 },
  original: { id: 'original', label: '原创研究', weight: 32 },
  review: { id: 'review', label: '综述', weight: 16 },
  other: { id: 'other', label: '医学论文', weight: 24 },
};

export function classifyStudyType(publicationTypes = [], title = '') {
  const types = normalizePublicationTypes(publicationTypes).map(normalizeType);
  const has = (test) => types.some(test);

  if (has((t) => t === 'meta analysis' || t.endsWith(' meta analysis'))) return STUDY_TYPES.meta_analysis;
  if (has((t) => t.includes('systematic review'))) return STUDY_TYPES.systematic_review;
  if (
    has((t) =>
      ['randomized controlled trial', 'randomised controlled trial', 'randomized clinical trial', 'randomised clinical trial'].includes(t),
    )
  ) {
    return STUDY_TYPES.rct;
  }
  if (has((t) => t.startsWith('clinical trial'))) return STUDY_TYPES.clinical_trial;
  if (
    has(
      (t) =>
        t.includes('guideline') ||
        t.startsWith('consensus development conference') ||
        t === 'consensus conference',
    )
  ) {
    return STUDY_TYPES.guideline;
  }
  if (
    has(
      (t) =>
        t === 'observational study' ||
        t.includes('cohort study') ||
        t.includes('case control study') ||
        t.includes('case cohort study'),
    )
  ) {
    return STUDY_TYPES.observational;
  }
  const reviewTitle = cleanTitle(title);
  if (
    has((t) => t === 'review' || t === 'review article' || t === 'research review' || t.endsWith(' review')) ||
    /:\s*(?:a\s+)?(?:systematic|narrative|critical|literature|comprehensive|focused|updated)?\s*review\b/i.test(reviewTitle) ||
    /^(?:a\s+)?(?:review\b|(?:systematic|narrative|critical|literature|comprehensive|focused|updated)\s+review\b)/i.test(reviewTitle)
  ) {
    return STUDY_TYPES.review;
  }
  if (
    has((t) =>
      [
        'journal article',
        'research article',
        'clinical study',
        'evaluation study',
        'validation study',
        'comparative study',
        'multicenter study',
      ].includes(t),
    )
  ) {
    return STUDY_TYPES.original;
  }
  return STUDY_TYPES.other;
}

export function scoreCandidate(candidate) {
  const study = classifyStudyType(candidate.publicationTypes || [], candidate.title || '');
  const tier = Number(candidate.journalTier);
  const tierScore = tier === 1 ? 30 : tier === 2 ? 22 : 14;
  const summary = String(candidate.summary || '');
  let abstractScore = Math.min(15, (summary.length / 2400) * 15);
  const structured =
    /\b(?:background|objectives?|importance|methods?|design|setting|participants|interventions?|main outcomes?|measures?|results?|findings?|conclusions?|interpretation|discussion|limitations?|trial registration)\s*:/i.test(
      summary,
    );
  if (structured) abstractScore += 3;
  if (/\d/.test(summary)) abstractScore += 2;
  abstractScore = Math.min(20, abstractScore);
  return study.weight + tierScore + abstractScore;
}

export function rankCandidates(candidates = []) {
  return candidates
    .map((candidate, index) => ({ candidate, index, score: scoreCandidate(candidate) }))
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      const dateCompare = String(right.candidate.published || '').localeCompare(
        String(left.candidate.published || ''),
      );
      if (dateCompare !== 0) return dateCompare;
      const tierCompare =
        (Number(left.candidate.journalTier) || 3) - (Number(right.candidate.journalTier) || 3);
      if (tierCompare !== 0) return tierCompare;
      const keyCompare = String(left.candidate.key || '').localeCompare(
        String(right.candidate.key || ''),
      );
      if (keyCompare !== 0) return keyCompare;
      return left.index - right.index;
    })
    .map((item) => item.candidate);
}

// ---------------------------------------------------------------------------
// 日期、作者与响应解析
// ---------------------------------------------------------------------------

const MONTH_NAMES = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

function parseMonth(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return 1;
  if (/^\d{1,2}$/.test(text)) {
    const month = Number(text);
    return month >= 1 && month <= 12 ? month : null;
  }
  const key = text.slice(0, 3);
  if (MONTH_NAMES[key]) return MONTH_NAMES[key];
  if (text.includes('winter')) return 12;
  if (text.includes('spring')) return 3;
  if (text.includes('summer')) return 6;
  if (text.includes('fall') || text.includes('autumn')) return 9;
  return null;
}

function makeIsoDate(year, month, day) {
  const y = Number(String(year ?? '').trim());
  if (!Number.isInteger(y) || y < 1000 || y > 9999) return '';
  const m = parseMonth(month);
  if (m == null) return '';
  const d = String(day ?? '').trim() === '' ? 1 : Number(String(day).trim());
  if (!Number.isInteger(d) || d < 1 || d > 31) return '';
  const date = new Date(Date.UTC(y, m - 1, d));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  ) {
    return '';
  }
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function parseLooseDate(value) {
  const text = decodeHtmlEntities(String(value ?? '')).trim();
  if (!text) return '';
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text);
  if (match) return makeIsoDate(match[1], match[2], match[3]);
  match = /^(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(text);
  if (match) return makeIsoDate(match[1], match[2], match[3]);
  match = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (match) return makeIsoDate(match[1], match[2], match[3]);
  match = /^(\d{4})(?:\s+([A-Za-z]{3,})|\s+(\d{1,2}))?/.exec(text);
  if (match) return makeIsoDate(match[1], match[2] || match[3] || '', 1);
  return '';
}

function matchFirst(source, regex) {
  const match = regex.exec(String(source ?? ''));
  return match ? match[1] : '';
}

function matchAll(source, regex) {
  const text = String(source ?? '');
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  const output = [];
  let match;
  while ((match = re.exec(text)) !== null) {
    output.push(match);
    if (match[0] === '') re.lastIndex += 1;
  }
  return output;
}

function getAttribute(attrs, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(String(attrs ?? ''));
  return match ? match[1] : '';
}

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function normalizeAuthorList(record) {
  const rawAuthors = asArray(record?.authorList?.author);
  const authors = rawAuthors
    .map((author) => {
      if (typeof author === 'string') return cleanTitle(author);
      if (!author || typeof author !== 'object') return '';
      return cleanTitle(
        author.fullName ||
          author.collectiveName ||
          [author.firstName, author.lastName].filter(Boolean).join(' ') ||
          [author.foreName, author.lastName].filter(Boolean).join(' '),
      );
    })
    .filter(Boolean);
  return authors;
}

function normalizeEpmcRecord(record) {
  const info = record?.journalInfo || {};
  const rawJournal = info.journal || {};
  const authors = normalizeAuthorList(record);
  const pubTypes = asArray(record?.pubTypeList?.pubType)
    .map((type) => cleanTitle(textValue(type)))
    .filter(Boolean);
  const firstPublicationDate = parseLooseDate(record.firstPublicationDate);
  const electronicPublicationDate = parseLooseDate(record.electronicPublicationDate);
  const publicationDate =
    parseLooseDate(info.printPublicationDate) || parseLooseDate(info.dateOfPublication);
  const published =
    firstPublicationDate ||
    electronicPublicationDate ||
    publicationDate ||
    parseLooseDate(record.pubYear);
  const pmid = String(record.pmid || (/^\d+$/.test(String(record.id || '')) ? record.id : '')).trim();
  return {
    origin: 'europepmc',
    pmid,
    doi: cleanTitle(record.doi || ''),
    title: cleanTitle(record.title || ''),
    summary: cleanAbstract(record.abstractText || ''),
    authors,
    authorString: cleanTitle(record.authorString || '') || authors.join(', '),
    publicationTypes: pubTypes,
    published,
    firstPublicationDate,
    electronicPublicationDate,
    publicationDate,
    entrezDate: parseLooseDate(record.firstIndexDate),
    publicationStatus: cleanTitle(record.publicationStatus || ''),
    journalRaw: {
      issn: cleanTitle(rawJournal.issn || ''),
      eissn: cleanTitle(rawJournal.essn || ''),
      nlmId: cleanTitle(rawJournal.nlmid || rawJournal.nlmId || ''),
      ta: cleanTitle(rawJournal.medlineAbbreviation || rawJournal.isoabbreviation || ''),
      iso: cleanTitle(rawJournal.isoabbreviation || ''),
      title: cleanTitle(rawJournal.title || ''),
    },
    sourceIds: ['europepmc'],
    abstractSource: record.abstractText ? 'europepmc' : '',
  };
}

export function parseEpmcPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Europe PMC 响应不是 JSON 对象');
  }
  if (payload.error) {
    const message = payload.error.message || payload.error.reason || JSON.stringify(payload.error);
    throw new Error(`Europe PMC 返回错误：${message}`);
  }
  const list = payload.resultList?.result;
  if (!Array.isArray(list)) {
    if (Number(payload.hitCount) === 0) return [];
    throw new Error('Europe PMC 响应缺少 resultList');
  }
  return list.map((record) => normalizeEpmcRecord(record));
}

function parseXmlDate(block) {
  if (!block) return '';
  const year = matchFirst(block, /<Year\b[^>]*>([\s\S]*?)<\/Year>/i);
  const month = matchFirst(block, /<Month\b[^>]*>([\s\S]*?)<\/Month>/i);
  const day = matchFirst(block, /<Day\b[^>]*>([\s\S]*?)<\/Day>/i);
  if (year) return makeIsoDate(year, cleanTitle(month), cleanTitle(day));
  const medlineDate = matchFirst(block, /<MedlineDate\b[^>]*>([\s\S]*?)<\/MedlineDate>/i);
  if (medlineDate) return parseLooseDate(medlineDate);
  return '';
}

function parsePubmedArticle(xml, index = null) {
  const medlineBlock =
    matchFirst(xml, /<MedlineCitation\b[^>]*>([\s\S]*?)<\/MedlineCitation>/i) || xml;
  const articleBlock = matchFirst(medlineBlock, /<Article\b[^>]*>([\s\S]*?)<\/Article>/i);
  if (!articleBlock) return null;
  const pmid = cleanTitle(matchFirst(medlineBlock, /<PMID\b[^>]*>([\s\S]*?)<\/PMID>/i));
  const journalBlock = matchFirst(articleBlock, /<Journal\b[^>]*>([\s\S]*?)<\/Journal>/i);
  const journalTitle = cleanTitle(
    matchFirst(journalBlock, /<Title\b[^>]*>([\s\S]*?)<\/Title>/i),
  );
  const iso = cleanTitle(
    matchFirst(journalBlock, /<ISOAbbreviation\b[^>]*>([\s\S]*?)<\/ISOAbbreviation>/i),
  );
  const journalIssue = matchFirst(
    journalBlock,
    /<JournalIssue\b[^>]*>([\s\S]*?)<\/JournalIssue>/i,
  );
  const journalPubDateBlock = matchFirst(
    journalIssue,
    /<PubDate\b[^>]*>([\s\S]*?)<\/PubDate>/i,
  );
  const journalIssn = cleanTitle(matchFirst(journalBlock, /<ISSN\b[^>]*>([\s\S]*?)<\/ISSN>/i));
  const articleTitleRaw = matchFirst(
    articleBlock,
    /<ArticleTitle\b[^>]*>([\s\S]*?)<\/ArticleTitle>/i,
  );
  const title = cleanTitle(articleTitleRaw);

  // 只解析 Article 下的一级 Abstract，绝不读取 OtherAbstract（通俗语言摘要等）。
  const abstractBlock = matchFirst(articleBlock, /<Abstract\b[^>]*>([\s\S]*?)<\/Abstract>/i);
  const abstractParts = matchAll(
    abstractBlock,
    /<AbstractText\b([^>]*)>([\s\S]*?)<\/AbstractText>/gi,
  )
    .map((match) => {
      const label = cleanTitle(getAttribute(match[1], 'Label'));
      const content = cleanAbstract(match[2]);
      if (!content) return '';
      return label ? `${label}: ${content}` : content;
    })
    .filter(Boolean);
  const summary = abstractParts.join('\n');

  const authorListBlock = matchFirst(articleBlock, /<AuthorList\b[^>]*>([\s\S]*?)<\/AuthorList>/i);
  const authors = matchAll(authorListBlock, /<Author\b[^>]*>([\s\S]*?)<\/Author>/gi)
    .map((match) => {
      const block = match[1];
      const collective = cleanTitle(
        matchFirst(block, /<CollectiveName\b[^>]*>([\s\S]*?)<\/CollectiveName>/i),
      );
      if (collective) return collective;
      const last = cleanTitle(matchFirst(block, /<LastName\b[^>]*>([\s\S]*?)<\/LastName>/i));
      const fore = cleanTitle(matchFirst(block, /<ForeName\b[^>]*>([\s\S]*?)<\/ForeName>/i));
      if (last || fore) return [fore, last].filter(Boolean).join(' ');
      const initials = cleanTitle(matchFirst(block, /<Initials\b[^>]*>([\s\S]*?)<\/Initials>/i));
      return initials;
    })
    .filter(Boolean);

  const publicationTypes = matchAll(
    matchFirst(articleBlock, /<PublicationTypeList\b[^>]*>([\s\S]*?)<\/PublicationTypeList>/i),
    /<PublicationType\b[^>]*>([\s\S]*?)<\/PublicationType>/gi,
  )
    .map((match) => cleanTitle(match[1]))
    .filter(Boolean);

  let doi = '';
  for (const match of matchAll(articleBlock, /<ELocationID\b([^>]*)>([\s\S]*?)<\/ELocationID>/gi)) {
    if (/EIdType\s*=\s*["']doi["']/i.test(match[1])) {
      doi = cleanTitle(match[2]);
      if (doi) break;
    }
  }
  const pubmedData = matchFirst(xml, /<PubmedData\b[^>]*>([\s\S]*?)<\/PubmedData>/i);
  if (!doi) {
    for (const match of matchAll(
      pubmedData,
      /<ArticleId\b([^>]*)>([\s\S]*?)<\/ArticleId>/gi,
    )) {
      if (/IdType\s*=\s*["']doi["']/i.test(match[1])) {
        doi = cleanTitle(match[2]);
        if (doi) break;
      }
    }
  }
  const historyDates = {};
  const historyBlock = matchFirst(pubmedData, /<History\b[^>]*>([\s\S]*?)<\/History>/i);
  for (const match of matchAll(
    historyBlock,
    /<PubMedPubDate\b([^>]*)>([\s\S]*?)<\/PubMedPubDate>/gi,
  )) {
    const status = getAttribute(match[1], 'PubStatus').toLowerCase();
    const date = parseXmlDate(match[2]);
    if (status && date && !historyDates[status]) historyDates[status] = date;
  }
  const articleDateMatches = matchAll(
    articleBlock,
    /<ArticleDate\b([^>]*)>([\s\S]*?)<\/ArticleDate>/gi,
  );
  let electronicArticleDate = '';
  for (const match of articleDateMatches) {
    const date = parseXmlDate(match[2]);
    if (!date) continue;
    const dateType = getAttribute(match[1], 'DateType');
    if (!electronicArticleDate || /electronic/i.test(dateType)) electronicArticleDate = date;
    if (/electronic/i.test(dateType)) break;
  }
  const journalDate = parseXmlDate(journalPubDateBlock);
  const epublishDate = historyDates.epublish || historyDates.electronic || '';
  const ppublishDate = historyDates.ppublish || historyDates.pubmed || '';
  const entrezDate = historyDates.entrez || historyDates.medline || '';
  const published = electronicArticleDate || epublishDate || ppublishDate || journalDate || entrezDate;
  const electronicPublicationDate = electronicArticleDate || epublishDate;
  const medlineJournalInfo = matchFirst(
    medlineBlock,
    /<MedlineJournalInfo\b[^>]*>([\s\S]*?)<\/MedlineJournalInfo>/i,
  );
  const medlineTa = cleanTitle(
    matchFirst(medlineJournalInfo, /<MedlineTA\b[^>]*>([\s\S]*?)<\/MedlineTA>/i),
  );
  const nlmId = cleanTitle(
    matchFirst(medlineJournalInfo, /<NlmUniqueID\b[^>]*>([\s\S]*?)<\/NlmUniqueID>/i),
  );
  const issnLinking = cleanTitle(
    matchFirst(medlineJournalInfo, /<ISSNLinking\b[^>]*>([\s\S]*?)<\/ISSNLinking>/i),
  );
  const publicationStatus = cleanTitle(
    matchFirst(pubmedData, /<PublicationStatus\b[^>]*>([\s\S]*?)<\/PublicationStatus>/i),
  );
  const journalRaw = {
    issn: journalIssn || issnLinking,
    eissn: journalIssn && journalIssn !== issnLinking ? journalIssn : '',
    issnLinking,
    nlmId,
    ta: medlineTa || iso,
    iso,
    title: journalTitle,
  };
  return {
    origin: 'pubmed',
    pmid,
    doi,
    title,
    summary,
    authors,
    authorString: authors.join(', '),
    publicationTypes,
    published,
    firstPublicationDate: electronicPublicationDate || published,
    electronicPublicationDate,
    publicationDate: journalDate,
    entrezDate,
    publicationStatus,
    journalRaw,
    journal: index ? resolveJournal(index, journalRaw) : null,
    sourceIds: ['pubmed'],
    abstractSource: summary ? 'pubmed' : '',
  };
}

export function parsePubMedXml(xml, index = null) {
  const text = String(xml ?? '');
  const articles = [];
  for (const match of matchAll(text, /<PubmedArticle\b[^>]*>([\s\S]*?)<\/PubmedArticle>/gi)) {
    const parsed = parsePubmedArticle(match[1], index);
    if (parsed) articles.push(parsed);
  }
  return articles;
}

// ---------------------------------------------------------------------------
// 候选构造、合并去重
// ---------------------------------------------------------------------------

export function makeCandidateKey({ pmid, doi } = {}) {
  const cleanPmid = String(pmid ?? '').trim();
  if (cleanPmid) return `paper:${cleanPmid}`;
  const cleanDoi = String(doi ?? '').trim();
  if (cleanDoi) return `paper:${cleanDoi.toLowerCase()}`;
  return '';
}

function makeCandidateUrl({ pmid, doi } = {}) {
  const cleanDoi = String(doi ?? '').trim();
  if (cleanDoi) return `https://doi.org/${cleanDoi}`;
  const cleanPmid = String(pmid ?? '').trim();
  if (cleanPmid) return `https://pubmed.ncbi.nlm.nih.gov/${cleanPmid}/`;
  return '';
}

function toCandidate(entry, journal) {
  const published = entry.published || '';
  const pmid = String(entry.pmid || '').trim();
  const doi = String(entry.doi || '').trim();
  const authors = Array.isArray(entry.authors) ? entry.authors : [];
  return {
    key: makeCandidateKey({ pmid, doi }),
    kind: 'paper',
    title: cleanTitle(entry.title || ''),
    url: makeCandidateUrl({ pmid, doi }),
    source: journal.name,
    sourceName: journal.name,
    sourceId: journal.id,
    venue: journal.name,
    journal: journal.name,
    journalId: journal.id,
    journalTier: Number(journal.tier) || 3,
    issn: journal.issn || '',
    eissn: journal.eissn || '',
    nlmId: journal.nlmId || '',
    kindLabel: '',
    studyType: '',
    publicationTypes: normalizePublicationTypes(entry.publicationTypes || []),
    published,
    publishedAt: published ? `${published}T00:00:00.000Z` : '',
    summary: cleanAbstract(entry.summary || ''),
    authors,
    authorString: cleanTitle(entry.authorString || '') || authors.join(', '),
    pmid,
    doi,
    firstPublicationDate: entry.firstPublicationDate || published,
    electronicPublicationDate: entry.electronicPublicationDate || '',
    publicationDate: entry.publicationDate || '',
    entrezDate: entry.entrezDate || '',
    publicationStatus: entry.publicationStatus || '',
    sourceIds: [...new Set(entry.sourceIds || [entry.origin || 'europepmc'])],
    abstractSource: entry.abstractSource || '',
  };
}

function unionPublicationTypes(left = [], right = []) {
  return normalizePublicationTypes([...normalizePublicationTypes(left), ...normalizePublicationTypes(right)]);
}

function mergeCandidatePair(base, extra) {
  const merged = { ...base };
  const fill = (field) => {
    const current = merged[field];
    const missing =
      current === undefined ||
      current === null ||
      current === '' ||
      (Array.isArray(current) && current.length === 0);
    if (missing && extra[field] !== undefined && extra[field] !== null) {
      merged[field] = extra[field];
    }
  };
  if (!base.summary && extra.summary) {
    merged.summary = extra.summary;
    merged.abstractSource = extra.abstractSource || extra.origin || '';
  }
  for (const field of [
    'title',
    'url',
    'source',
    'sourceName',
    'sourceId',
    'venue',
    'journal',
    'journalId',
    'journalTier',
    'issn',
    'eissn',
    'nlmId',
    'published',
    'publishedAt',
    'authors',
    'authorString',
    'pmid',
    'doi',
    'firstPublicationDate',
    'electronicPublicationDate',
    'publicationDate',
    'entrezDate',
    'publicationStatus',
  ]) {
    fill(field);
  }
  merged.publicationTypes = unionPublicationTypes(base.publicationTypes, extra.publicationTypes);
  merged.sourceIds = [...new Set([...(base.sourceIds || []), ...(extra.sourceIds || [])])];
  if (!merged.abstractSource && extra.abstractSource) merged.abstractSource = extra.abstractSource;
  return merged;
}

export function finalizeCandidate(candidate) {
  const publicationTypes = normalizePublicationTypes(candidate.publicationTypes || []);
  const study = classifyStudyType(publicationTypes, candidate.title || '');
  const title = cleanTitle(candidate.title || '');
  const summary = cleanAbstract(candidate.summary || '');
  const pmid = String(candidate.pmid || '').trim();
  const doi = String(candidate.doi || '').trim();
  const key = makeCandidateKey({ pmid, doi });
  const published = candidate.published || '';
  const authors = Array.isArray(candidate.authors) ? candidate.authors : [];
  return {
    ...candidate,
    key,
    kind: 'paper',
    title,
    url: makeCandidateUrl({ pmid, doi }),
    publicationTypes,
    studyType: study.id,
    kindLabel: study.label,
    summary,
    abstractSource: summary ? candidate.abstractSource || '' : '',
    authors,
    authorString: cleanTitle(candidate.authorString || '') || authors.join(', '),
    pmid,
    doi,
    published,
    publishedAt: published ? `${published}T00:00:00.000Z` : '',
  };
}

export function dedupeCandidates(candidates = []) {
  const list = candidates.filter(Boolean);
  const parent = list.map((_, index) => index);
  const find = (index) => {
    let current = index;
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]];
      current = parent[current];
    }
    return current;
  };
  const union = (left, right) => {
    const a = find(left);
    const b = find(right);
    if (a === b) return;
    if (a < b) parent[b] = a;
    else parent[a] = b;
  };
  const byPmid = new Map();
  const byDoi = new Map();
  const byTitle = new Map();
  list.forEach((candidate, index) => {
    const pmid = String(candidate.pmid || '').trim();
    if (pmid) {
      if (byPmid.has(pmid)) union(byPmid.get(pmid), index);
      else byPmid.set(pmid, index);
    }
    const doi = String(candidate.doi || '').trim().toLowerCase();
    if (doi) {
      if (byDoi.has(doi)) union(byDoi.get(doi), index);
      else byDoi.set(doi, index);
    }
    const title = normalizeTitleKey(candidate.title || '');
    if (title) {
      if (byTitle.has(title)) union(byTitle.get(title), index);
      else byTitle.set(title, index);
    }
  });
  const groups = new Map();
  list.forEach((candidate, index) => {
    const root = find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(candidate);
  });
  const merged = [];
  for (const group of groups.values()) {
    let candidate = group[0];
    for (let index = 1; index < group.length; index += 1) {
      candidate = mergeCandidatePair(candidate, group[index]);
    }
    merged.push(finalizeCandidate(candidate));
  }
  return merged;
}

// ---------------------------------------------------------------------------
// 网络重试与限速
// ---------------------------------------------------------------------------

function createLimiter(intervalMs, sleep) {
  let nextAt = 0;
  return async () => {
    const interval = Math.max(0, Number(intervalMs) || 0);
    const now = Date.now();
    if (now < nextAt) await sleep(nextAt - now);
    nextAt = Math.max(Date.now(), nextAt) + interval;
  };
}

function createRetrier({ attempts, retryBaseMs, retryMaxWaitMs, sleep, limiter }) {
  const maxAttempts = Math.max(1, Number(attempts) || 3);
  const baseDelay = Math.max(0, Number(retryBaseMs) || 0);
  const maxDelay = Math.max(0, Number(retryMaxWaitMs) || 0);
  return async (operation) => {
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      await limiter();
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        const status = Number(error?.status) || 0;
        const retryable =
          error?.retryable === true ||
          !status ||
          status === 408 ||
          status === 429 ||
          status >= 500;
        if (!retryable || attempt >= maxAttempts) break;
        const retryAfter = Number(error?.retryAfterMs) || 0;
        const delay = Math.min(maxDelay, Math.max(baseDelay * attempt, retryAfter));
        if (delay > 0) await sleep(delay);
      }
    }
    throw lastError;
  };
}

function parseRetryAfter(response) {
  const raw = response?.headers?.get?.('retry-after');
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? 0 : Math.max(0, at - Date.now());
}

// ---------------------------------------------------------------------------
// 采集主流程
// ---------------------------------------------------------------------------

export async function collectMedical({
  date,
  seen = new Set(),
  fetchImpl = globalThis.fetch,
  now = new Date(),
  config,
  configPath,
  maxAgeDays,
  maxPapers,
  reserveLimit,
  rateLimitMs,
  retryBaseMs,
  retryMaxWaitMs,
  timeoutMs,
  attempts,
  sleep,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('需要可用的 fetch 实现');
  const baseConfig = configPath ? loadConfig(configPath) : loadConfig();
  const effectiveConfig = config && typeof config === 'object' ? mergeConfig(baseConfig, config) : baseConfig;
  const journals = Array.isArray(effectiveConfig.journals) ? effectiveConfig.journals : [];
  if (!journals.length) throw new Error('医学期刊白名单为空');
  const nowDate = now instanceof Date ? now : new Date(now ?? Date.now());
  if (Number.isNaN(nowDate.getTime())) throw new Error('无效的 now');
  const resolvedDate = date ? resolveDateInput(date) : formatDateInTimeZone(nowDate);
  parseDateOnly(resolvedDate);
  const days = maxAgeDays ?? effectiveConfig.maxAgeDays ?? 4;
  const window = makeDateWindow(resolvedDate, days);
  const paperLimit = Math.max(0, Math.floor(Number(maxPapers ?? effectiveConfig.maxPapers ?? 50) || 0));
  const paperReserveLimit = Math.max(0, Math.floor(Number(reserveLimit ?? 0) || 0));
  const index = buildJournalIndex(journals);
  const seenSet = seen instanceof Set ? seen : new Set(Array.isArray(seen) ? seen : []);

  const network = effectiveConfig.network || {};
  const injectedFetch = fetchImpl !== globalThis.fetch;
  const effectiveTimeoutMs = Math.max(1, Number(timeoutMs ?? network.timeoutMs ?? 30000) || 30000);
  const effectiveAttempts = Math.max(1, Number(attempts ?? network.attempts ?? 3) || 3);
  const effectiveRateLimitMs = Math.max(
    0,
    Number((rateLimitMs ?? (injectedFetch ? 0 : (network.rateLimitMs ?? 350))) || 0),
  );
  const effectiveRetryBaseMs = Math.max(
    0,
    Number((retryBaseMs ?? (injectedFetch ? 0 : (network.retryBaseMs ?? 400))) || 0),
  );
  const effectiveRetryMaxWaitMs = Math.max(
    0,
    Number(retryMaxWaitMs ?? network.retryMaxWaitMs ?? 5000) || 0,
  );
  const sleepFn = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const limiter = createLimiter(effectiveRateLimitMs, sleepFn);
  const retry = createRetrier({
    attempts: effectiveAttempts,
    retryBaseMs: effectiveRetryBaseMs,
    retryMaxWaitMs: effectiveRetryMaxWaitMs,
    sleep: sleepFn,
    limiter,
  });
  const requestState = { count: 0 };
  const userAgent = network.userAgent || DEFAULT_USER_AGENT;

  async function requestText(url, { method = 'GET', headers = {}, body } = {}) {
    return retry(async () => {
      requestState.count += 1;
      const init = {
        method,
        headers: {
          'User-Agent': userAgent,
          Accept: 'application/json, application/xml, text/xml, */*',
          ...headers,
        },
        signal:
          typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(effectiveTimeoutMs)
            : undefined,
        redirect: 'follow',
      };
      if (body !== undefined) init.body = body;
      const response = await fetchImpl(url, init);
      if (!response || typeof response !== 'object') throw new Error('fetch 返回无效响应');
      const status = Number(response.status) || 0;
      if (response.ok === false || status >= 400) {
        const error = new Error(`HTTP ${status || response.status || 'error'}`);
        error.status = status || 0;
        error.retryAfterMs = parseRetryAfter(response);
        throw error;
      }
      return response.text();
    });
  }

  const epmcConfig = effectiveConfig.europePmc || {};
  const pubmedConfig = effectiveConfig.pubmed || {};
  const epmcStartCount = requestState.count;
  let epmcCandidates = [];
  let epmcError = '';
  let epmcFetched = 0;
  let epmcParsed = 0;
  let epmcPages = 0;
  let epmcTotal = null;
  let epmcTruncated = false;
  let epmcQuery = '';
  try {
    epmcQuery = buildEpmcQuery(journals, window.from, window.to);
    const baseUrl = String(epmcConfig.url || DEFAULT_EPMC_URL);
    const pageSize = Math.max(1, Math.min(1000, Number(epmcConfig.pageSize) || 500));
    const maxPages = Math.max(1, Number(epmcConfig.maxPages) || 10);
    const rawRecords = [];
    let cursor = '';
    for (let page = 0; page < maxPages; page += 1) {
      const url = new URL(baseUrl);
      const params = {
        query: epmcQuery,
        format: 'json',
        resultType: epmcConfig.resultType || 'core',
        pageSize: String(pageSize),
        sort: epmcConfig.sort || 'FIRST_PDATE_D desc',
      };
      if (cursor) params.cursorMark = cursor;
      url.search = new URLSearchParams(params).toString();
      const text = await requestText(url.toString());
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error('Europe PMC 返回非 JSON');
      }
      epmcPages += 1;
      if (!payload || typeof payload !== 'object') {
        throw new Error('Europe PMC 响应不是 JSON 对象');
      }
      if (page === 0) {
        const count = Number(payload.hitCount);
        epmcTotal = Number.isFinite(count) ? count : null;
      }
      const rows = Array.isArray(payload.resultList?.result) ? payload.resultList.result : [];
      rawRecords.push(...rows);
      epmcFetched += rows.length;
      if (!rows.length) break;
      if (epmcTotal !== null && epmcFetched >= epmcTotal) break;
      const next = payload.nextCursorMark;
      if (!next || next === cursor) break;
      cursor = next;
    }
    epmcTruncated = epmcTotal !== null ? epmcFetched < epmcTotal : false;
    const parsed = parseEpmcPayload({
      resultList: { result: rawRecords },
      hitCount: epmcTotal === null ? rawRecords.length : epmcTotal,
    });
    epmcParsed = parsed.length;
    for (const entry of parsed) {
      const journal = resolveJournal(index, entry.journalRaw);
      if (!journal) continue;
      epmcCandidates.push(toCandidate(entry, journal));
    }
  } catch (error) {
    epmcError = error instanceof Error ? error.message : String(error);
    epmcCandidates = [];
  }
  const epmcRequests = requestState.count - epmcStartCount;

  const pubmedStartCount = requestState.count;
  let pubmedCandidates = [];
  let pubmedError = '';
  let pubmedFetched = 0;
  let pubmedParsed = 0;
  let pubmedIds = 0;
  let pubmedTotal = null;
  let pubmedEsearchCalls = 0;
  let pubmedEfetchCalls = 0;
  let pubmedTruncated = false;
  let pubmedTerm = '';
  try {
    pubmedTerm = buildPubmedTerm(journals, window.from, window.to);
    const base = String(pubmedConfig.baseUrl || DEFAULT_EUTILS_BASE).replace(/\/+$/, '');
    const searchUrl = `${base}/${pubmedConfig.searchPath || 'esearch.fcgi'}`;
    const fetchUrl = `${base}/${pubmedConfig.fetchPath || 'efetch.fcgi'}`;
    const searchBatch = Math.max(1, Math.min(10000, Number(pubmedConfig.searchBatch) || 500));
    const fetchBatch = Math.max(1, Math.min(500, Number(pubmedConfig.fetchBatch) || 200));
    const maxRecords = Math.max(1, Number(pubmedConfig.maxRecords) || 2000);
    const tool = String(pubmedConfig.tool || '').trim();
    const email = String(process.env.NCBI_EMAIL || pubmedConfig.email || '').trim();
    const baseParams = { db: 'pubmed' };
    if (tool) baseParams.tool = tool;
    if (email) baseParams.email = email;

    const pmidList = [];
    let retstart = 0;
    for (let guard = 0; guard < 100; guard += 1) {
      const retmax = Math.min(searchBatch, maxRecords - retstart);
      if (retmax <= 0) break;
      const url = new URL(searchUrl);
      url.search = new URLSearchParams({
        ...baseParams,
        term: pubmedTerm,
        retmode: 'json',
        retmax: String(retmax),
        retstart: String(retstart),
        sort: pubmedConfig.sort || 'pub_date',
      }).toString();
      const text = await requestText(url.toString());
      pubmedEsearchCalls += 1;
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error('PubMed esearch 返回非 JSON');
      }
      if (!payload || typeof payload !== 'object' || !payload.esearchresult) {
        throw new Error('PubMed esearch 响应缺少 esearchresult');
      }
      const pageIds = asArray(payload.esearchresult.idlist)
        .map((id) => String(id).trim())
        .filter(Boolean);
      const count = Number(payload.esearchresult.count);
      if (pubmedTotal === null) pubmedTotal = Number.isFinite(count) ? count : pageIds.length;
      for (const id of pageIds) {
        if (!pmidList.includes(id)) pmidList.push(id);
      }
      retstart += pageIds.length;
      if (!pageIds.length || pmidList.length >= pubmedTotal || pmidList.length >= maxRecords) break;
    }
    const ids = pmidList.slice(0, maxRecords);
    pubmedIds = ids.length;
    pubmedTruncated = pubmedTotal !== null ? pubmedTotal > ids.length : false;
    for (let offset = 0; offset < ids.length; offset += fetchBatch) {
      const batch = ids.slice(offset, offset + fetchBatch);
      const body = new URLSearchParams({
        ...baseParams,
        id: batch.join(','),
        retmode: 'xml',
      }).toString();
      const xml = await requestText(fetchUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body,
      });
      pubmedEfetchCalls += 1;
      const articleCount = (String(xml).match(/<PubmedArticle\b/gi) || []).length;
      if (!articleCount) throw new Error('PubMed efetch 未返回 PubmedArticle');
      pubmedFetched += articleCount;
      const parsed = parsePubMedXml(xml, index);
      pubmedParsed += parsed.length;
      for (const entry of parsed) {
        if (!entry.journal) continue;
        pubmedCandidates.push(toCandidate(entry, entry.journal));
      }
    }
  } catch (error) {
    pubmedError = error instanceof Error ? error.message : String(error);
    pubmedCandidates = [];
  }

  const pubmedRequests = requestState.count - pubmedStartCount;

  const rawCount = epmcCandidates.length + pubmedCandidates.length;
  const merged = dedupeCandidates([...epmcCandidates, ...pubmedCandidates]);
  const pubmedOnly = merged.filter(
    (candidate) => candidate.sourceIds.includes('pubmed') && !candidate.sourceIds.includes('europepmc'),
  ).length;
  const bothSources = merged.filter(
    (candidate) => candidate.sourceIds.includes('pubmed') && candidate.sourceIds.includes('europepmc'),
  ).length;
  const epmcOnly = merged.filter(
    (candidate) => candidate.sourceIds.includes('europepmc') && !candidate.sourceIds.includes('pubmed'),
  ).length;

  const quality = effectiveConfig.quality || {};
  const includeReviews = quality.includeReviews !== false;
  const minAbstractChars = Math.max(0, Number(quality.minAbstractChars) || 0);
  const skipped = {
    outOfWindow: 0,
    excludedType: 0,
    reviewType: 0,
    nonPaperTitle: 0,
    noAbstract: 0,
    missingTitle: 0,
    missingId: 0,
    seen: 0,
  };
  const eligible = [];
  for (const candidate of merged) {
    if (!candidate.published || candidate.published < window.from || candidate.published > window.to) {
      skipped.outOfWindow += 1;
      continue;
    }
    if (hasExcludedPublicationTypes(candidate.publicationTypes)) {
      skipped.excludedType += 1;
      continue;
    }
    if (!includeReviews && candidate.studyType === 'review') {
      skipped.reviewType += 1;
      continue;
    }
    if (!candidate.title) {
      skipped.missingTitle += 1;
      continue;
    }
    if (isNonPaperTitle(candidate.title)) {
      skipped.nonPaperTitle += 1;
      continue;
    }
    if (!candidate.summary || candidate.summary.length < minAbstractChars) {
      skipped.noAbstract += 1;
      continue;
    }
    if (!candidate.key) {
      skipped.missingId += 1;
      continue;
    }
    if (seenSet.has(candidate.key)) {
      skipped.seen += 1;
      continue;
    }
    eligible.push(candidate);
  }
  const ranked = rankCandidates(eligible);
  const selected = ranked.slice(0, paperLimit).map((candidate, index) => ({
    id: `c${index + 1}`,
    ...candidate,
  }));
  const reserveCandidates = paperReserveLimit > 0
    ? ranked.slice(paperLimit, paperLimit + paperReserveLimit)
    : [];

  const diagnostics = [
    {
      source: 'europepmc',
      ok: !epmcError,
      items: epmcParsed,
      fetched: epmcFetched,
      candidates: epmcCandidates.length,
      total: epmcTotal,
      pages: epmcPages,
      requests: epmcRequests,
      truncated: epmcTruncated || (!epmcError && epmcTotal !== null && epmcParsed < epmcTotal),
      query: epmcQuery,
      ...(epmcError ? { error: epmcError } : {}),
    },
    {
      source: 'pubmed',
      ok: !pubmedError,
      items: pubmedParsed,
      fetched: pubmedFetched,
      candidates: pubmedCandidates.length,
      ids: pubmedIds,
      total: pubmedTotal,
      esearchCalls: pubmedEsearchCalls,
      efetchCalls: pubmedEfetchCalls,
      requests: pubmedRequests,
      truncated: pubmedTruncated,
      added: pubmedOnly,
      term: pubmedTerm,
      ...(pubmedError ? { error: pubmedError } : {}),
    },
    {
      source: 'medical-selection',
      ok: true,
      items: selected.length,
      raw: rawCount,
      unique: merged.length,
      eligible: eligible.length,
      selected: selected.length,
      maxPapers: paperLimit,
      window: { from: window.from, to: window.to, days: window.days },
      sources: { epmcOnly, pubmedOnly, both: bothSources },
      skipped,
      ...(paperReserveLimit > 0 ? { reserves: reserveCandidates.length, maxReserves: paperReserveLimit } : {}),
    },
  ];

  return {
    date: resolvedDate,
    generatedAt: nowDate.toISOString(),
    diagnostics,
    candidates: selected,
    ...(paperReserveLimit > 0 ? { reserves: reserveCandidates } : {}),
    counts: { news: 0, papers: selected.length },
  };
}

// ---------------------------------------------------------------------------
// CLI（只读，不写 raw）
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--date') args.date = argv[++index];
    else if (token === '--max-papers') args.maxPapers = Number(argv[++index]);
    else if (token === '--max-age-days') args.maxAgeDays = Number(argv[++index]);
    else if (token === '--config') args.configPath = path.resolve(argv[++index]);
    else if (token === '--help' || token === '-h') args.help = true;
    else throw new Error(`未知参数：${token}`);
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      '用法：node scripts/collect.mjs [--date YYYY-MM-DD] [--max-papers N] [--max-age-days N] [--config path]',
    );
    return;
  }
  const result = await collectMedical({
    date: args.date,
    maxPapers: args.maxPapers,
    maxAgeDays: args.maxAgeDays,
    configPath: args.configPath,
  });
  for (const diagnostic of result.diagnostics) {
    if (diagnostic.source === 'medical-selection') continue;
    if (diagnostic.ok) {
      console.log(
        `[ok] ${diagnostic.source}: items=${diagnostic.items}, fetched=${diagnostic.fetched}, requests=${diagnostic.requests}, truncated=${Boolean(diagnostic.truncated)}`,
      );
    } else {
      console.error(`[failed] ${diagnostic.source}: ${diagnostic.error}`);
    }
  }
  const selection = result.diagnostics.find((item) => item.source === 'medical-selection');
  console.log(
    `[selection] unique=${selection.unique}, eligible=${selection.eligible}, selected=${result.candidates.length}, skipped=${JSON.stringify(selection.skipped)}`,
  );
  console.log(`\n${result.date}: ${result.candidates.length} 篇医学论文（最多 ${selection.maxPapers} 篇）`);
  for (const candidate of result.candidates) {
    console.log(
      `${candidate.id}. [${candidate.kindLabel}] ${candidate.journal} | ${candidate.published} | ${candidate.title} | ${candidate.url}`,
    );
  }
  if (!result.candidates.length) throw new Error('今日没有符合条件的医学论文');
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]).toLowerCase() : '';
const modulePath = fileURLToPath(import.meta.url).toLowerCase();
if (invokedPath && invokedPath === modulePath) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
