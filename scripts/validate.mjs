#!/usr/bin/env node
/**
 * Deterministic validator for the daily AI report.
 *
 * Contract (schemaVersion 2):
 *   raw.json  { meta: { reportDate, targetN }, frontier[], githubTop20[0..1], papers[] }
 *   vulns.json { meta: { reportDate, targetN }, vulns[] }
 *   report    YYYY_MM_DD.md
 *
 * The validator checks structure, main-item completeness (raw.meta.targetN is
 * the number of items the collector preselected and the report must include
 * every one of them, bounded by available material capacity), provenance of
 * every link, GitHub bundle integrity, writing-depth floors, and vulnerability
 * fields/enums. It does not
 * judge editorial taste, importance ranking or factual nuance; those remain
 * prompt rules and human review.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const MAX_MAIN_ITEMS = 100;
export const MAX_VULN_ITEMS = 50;
export const MAIN_BODY_MIN_CHINESE = 40;
export const GITHUB_ITEM_MIN_CHINESE = 40;
export const VULN_WHAT_MIN_CHINESE = 20;
export const SEVERITY_VALUES = ['严重', '高', '中', '低', '未标注'];
export const EXPLOITED_VALUES = ['是', '否', '未知'];
export const VULN_FIELDS = ['是什么', '影响谁', '严重度', '在野利用', '修复'];
export const DATA_NOTE_PREFIX = '> 数据说明：';
export const VULN_HEADING = '## 漏洞情报';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TRACKING_PARAM_RE =
  /^(?:utm_.+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi|mkt_tok|spm|scm|ref|ref_src|ref_url|source|si|twclid)$/i;
const OLD_SECTION_RE = /(?:今日速览|今日观察|重点深读)/;
const GROUP_LABEL_RE =
  /^(?:AI\s*前沿动态|AI\s*论文精选|多语言技术社区观察|前沿动态|论文精选|社区观察|中文社区|英语社区|日语社区|韩语社区|今日头条|其他动态)$/;
const SHORTAGE_NOTE_RE =
  /(?:不足|未满|未达|未凑|不凑数|不硬凑|未硬凑|不够|短缺|按实际|据实|实际收录|实际数量|实际精选|实收|仅收录|只收录|全部收录|全部入选|合格候选|候选不足|候选有限|候选较少|信息不足|材料不足|部分材料|部分候选)/;
const SHORTAGE_DETAIL_RE =
  /(?:(?:实际收录|按实际|实收|仅收录|只收录)\s*\d+\s*条|未凑数|不凑数|未硬凑|不硬凑)/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VULN_FIELD_RE =
  /^(是什么|影响谁|严重度|在野利用|修复)\s*(?:\*\*|__)?\s*([：:])\s*(.*)$/;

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

function isValidDateString(value) {
  if (!DATE_RE.test(String(value || ''))) return false;
  const [year, month, day] = String(value).split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * URL comparison used by the validator only. It never rewrites report text.
 * Ignores host case (and www.), trailing slash, fragment, tracking params and
 * query-parameter order.
 */
export function normalizeUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    url.hash = '';
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAM_RE.test(key)) url.searchParams.delete(key);
    }
    const query = [...url.searchParams.entries()].sort(([keyA, valueA], [keyB, valueB]) => {
      const byKey = keyA.localeCompare(keyB);
      return byKey !== 0 ? byKey : String(valueA).localeCompare(String(valueB));
    });
    url.search = '';
    for (const [key, val] of query) url.searchParams.append(key, val);
    let pathname = url.pathname;
    if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
    url.pathname = pathname || '/';
    return url.toString();
  } catch {
    return raw;
  }
}

/**
 * Comparison key for "is this the same source page" checks. The generator
 * sometimes writes http:// instead of https:// or drops an arXiv version
 * suffix when copying a link from raw material. Those point to the same page
 * and must not be rejected as fabricated links.
 */
export function urlMatchKey(value) {
  const normalized = normalizeUrl(value);
  if (!normalized) return '';
  try {
    const url = new URL(normalized);
    let pathname = url.pathname.replace(/\/+$/, '') || '/';
    pathname = pathname.replace(/(\/abs\/\d{4}\.\d{4,5})v\d+$/i, '$1');
    if (url.hostname === 'github.com' && /^\/advisories\//i.test(pathname)) pathname = pathname.toLowerCase();
    return `${url.hostname}${pathname}${url.search}`;
  } catch {
    return normalized.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
  }
}

function lineNumberAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

/**
 * Parse an inline Markdown link starting at `[`. Supports balanced parentheses
 * and an optional title in the destination. Returns the raw URL exactly as it
 * appears in the report.
 */
function parseInlineLink(text, start) {
  if (text[start] !== '[') return null;
  let i = start + 1;
  let depth = 1;
  let labelEnd = -1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\n') return null;
    if (ch === '[') depth += 1;
    if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        labelEnd = i;
        break;
      }
    }
    i += 1;
  }
  if (labelEnd === -1 || text[labelEnd + 1] !== '(') return null;
  const label = text.slice(start + 1, labelEnd);
  i = labelEnd + 2;
  while (i < text.length && /[ \t]/.test(text[i])) i += 1;
  let url = '';
  let urlStart = i;
  let urlEnd = i;
  if (text[i] === '<') {
    i += 1;
    urlStart = i;
    while (i < text.length && text[i] !== '>') {
      if (text[i] === '\n') return null;
      url += text[i];
      i += 1;
    }
    if (text[i] !== '>') return null;
    urlEnd = i;
    i += 1;
  } else {
    let parenDepth = 1;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\') {
        url += ch;
        i += 1;
        if (i < text.length) {
          url += text[i];
          i += 1;
        }
        continue;
      }
      if (ch === '(') {
        parenDepth += 1;
        url += ch;
        i += 1;
        continue;
      }
      if (ch === ')') {
        parenDepth -= 1;
        if (parenDepth === 0) break;
        url += ch;
        i += 1;
        continue;
      }
      if (ch === '\n' || /\s/.test(ch)) break;
      url += ch;
      i += 1;
    }
    urlEnd = i;
  }
  while (i < text.length && /[ \t]/.test(text[i])) i += 1;
  if (text[i] === ')') {
    i += 1;
  } else {
    // Optional link title, possibly quoted; skip to the closing parenthesis.
    let depth = 1;
    let quote = null;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '(') depth += 1;
      if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
      i += 1;
    }
  }
  return {
    label: label.trim(),
    url: url.trim(),
    start: urlStart,
    end: urlEnd,
    fullStart: start,
    fullEnd: i,
  };
}

function extractMarkdownLinks(text) {
  const links = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '[') {
      const link = parseInlineLink(text, i);
      if (link) {
        links.push({ ...link, line: lineNumberAt(text, i) });
        i = Math.max(link.fullEnd, i + 1);
        continue;
      }
    }
    i += 1;
  }
  return links;
}

function trimBareUrl(value) {
  let url = String(value || '');
  while (/[.,;:!?，。；：！？、]$/.test(url)) url = url.slice(0, -1);
  while (url.endsWith(')') && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
    url = url.slice(0, -1);
  }
  while (url.endsWith(']') && (url.match(/\[/g) || []).length < (url.match(/\]/g) || []).length) {
    url = url.slice(0, -1);
  }
  return url;
}

function extractBareUrls(text, markdownLinks) {
  const spans = markdownLinks.map((link) => ({ start: link.start, end: link.end }));
  const matches = [];
  const re = /https?:\/\/[^\s<>"'`]+/gi;
  let match;
  while ((match = re.exec(text))) {
    const start = match.index;
    if (spans.some((span) => start >= span.start && start < span.end)) continue;
    const url = trimBareUrl(match[0]);
    if (!url) continue;
    matches.push({ url, line: lineNumberAt(text, start) });
  }
  return matches;
}

function countChinese(text) {
  return (String(text ?? '').match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
}

function countCodePoints(text) {
  return [...String(text ?? '')].length;
}

function stripMarkdownInline(text) {
  return String(text ?? '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '');
}

function endsWithSentencePunctuation(text) {
  const cleaned = stripMarkdownInline(text)
    .replace(/[”"'’』」）)\]】\s]+$/g, '')
    .trim();
  return /[。！？!?…]$/.test(cleaned);
}

function meaningfulLength(value) {
  const cleaned = stripMarkdownInline(value)
    .replace(/\s+/g, '')
    .replace(/^[，。；：、,.!?！？;:—\-]+|[，。；：、,.!?！？;:—\-]+$/g, '');
  return countCodePoints(cleaned);
}

function hasLetterOrNumber(value) {
  return /[\p{L}\p{N}]/u.test(String(value ?? ''));
}

function isPlaceholder(value) {
  return /(?:材料未说明|材料没有说明|需查原文|请查原文|详见原文|请见原文|待核实|尚待核实|有待核实|信息不足|无法判断|未提供更多细节)/.test(
    String(value ?? ''),
  );
}

function looksLikeShortageNote(value) {
  const text = String(value ?? '').trim();
  if (!SHORTAGE_NOTE_RE.test(text)) return false;
  return SHORTAGE_DETAIL_RE.test(text) || !isPlaceholder(text);
}

function normalizeLabelLine(line) {
  return String(line ?? '')
    .trim()
    .replace(/^>\s*/, '')
    .replace(/^\*\*|\*\*$/g, '')
    .replace(/[：:]\s*$/, '')
    .trim();
}

function headingMatch(line) {
  const match = String(line ?? '').match(/^\s{0,3}(#{1,6})(?:\s+|$)(.*)$/);
  if (!match) return null;
  return { level: match[1].length, title: match[2].replace(/\s+#+\s*$/, '').trim() };
}

function urlFields(item, keys) {
  const urls = new Set();
  if (!item || typeof item !== 'object') return urls;
  for (const key of keys) {
    const value = item[key];
    if (typeof value === 'string' && value.trim()) {
      const normalized = normalizeUrl(value);
      if (normalized) urls.add(normalized);
    }
  }
  return urls;
}

function collectVulnUrls(item) {
  const urls = urlFields(item, ['url', 'advisoryUrl', 'link', 'sourceUrl']);
  if (Array.isArray(item?.references)) {
    for (const reference of item.references) {
      if (typeof reference === 'string') {
        const normalized = normalizeUrl(reference);
        if (normalized) urls.add(normalized);
      } else if (reference && typeof reference === 'object') {
        for (const key of ['url', 'href', 'link']) {
          if (typeof reference[key] === 'string') {
            const normalized = normalizeUrl(reference[key]);
            if (normalized) urls.add(normalized);
          }
        }
      }
    }
  }
  return urls;
}

function githubRepoNameFromUrl(url) {
  try {
    const parsed = new URL(url);
    if (!/^github\.com$/i.test(parsed.hostname.replace(/^www\./, ''))) return '';
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length >= 2) return `${parts[0]}/${parts[1].replace(/\.git$/i, '')}`;
  } catch {
    // ignore malformed URL here; raw validation reports it elsewhere
  }
  return '';
}

function expectedGithubItem(item, index) {
  const urlFieldsForItem = ['url', 'htmlUrl', 'html_url', 'repoUrl', 'link'];
  let url = '';
  for (const key of urlFieldsForItem) {
    if (typeof item?.[key] === 'string' && item[key].trim()) {
      url = item[key].trim();
      break;
    }
  }
  if (!url && typeof item?.title === 'string' && /^https?:\/\//i.test(item.title.trim())) {
    url = item.title.trim();
  }
  let name = '';
  for (const key of ['fullName', 'full_name', 'name', 'repo', 'repoName']) {
    if (typeof item?.[key] === 'string' && item[key].trim()) {
      name = item[key].trim().replace(/^\/+|\/+$/g, '');
      break;
    }
  }
  if (!name && typeof item?.title === 'string' && REPO_NAME_RE.test(item.title.trim())) {
    name = item.title.trim();
  }
  if (!name) name = githubRepoNameFromUrl(url);
  const description =
    typeof item?.summary === 'string'
      ? item.summary
      : typeof item?.description === 'string'
        ? item.description
        : '';
  return {
    index,
    item,
    name,
    url,
    urlNorm: normalizeUrl(url),
    description,
    rank: item?.rank ?? index + 1,
  };
}

function parseGithubSubitemLine(line) {
  const match = String(line ?? '').match(/^\s*(\d+)[.)]\s*\[/);
  if (!match) return null;
  const link = parseInlineLink(line, match[0].length - 1);
  if (!link) {
    return { ordinalRaw: match[1], ordinal: Number(match[1]), malformed: true };
  }
  const rest = line.slice(link.fullEnd).trim();
  const colon = rest.match(/^[：:]\s*(.*)$/);
  return {
    ordinalRaw: match[1],
    ordinal: Number(match[1]),
    name: link.label,
    url: link.url,
    desc: colon ? colon[1].trim() : '',
    missingColon: !colon,
    malformed: false,
  };
}

function parseMainHeadingLine(line) {
  const match = String(line ?? '').match(/^(\d+)\.\s+\[/);
  if (!match) return null;
  const link = parseInlineLink(line, match[0].length - 1);
  if (!link) return null;
  return {
    numberRaw: match[1],
    number: Number(match[1]),
    title: link.label,
    url: link.url,
    rest: line.slice(link.fullEnd).trim(),
  };
}

function parseVulnHeaderLine(line) {
  const strict = String(line ?? '').match(/^V(\d+)\.\s+\[/);
  if (!strict) return null;
  const link = parseInlineLink(line, strict[0].length - 1);
  if (!link) return null;
  return {
    ordinalRaw: strict[1],
    ordinal: Number(strict[1]),
    title: link.label,
    url: link.url,
    rest: line.slice(link.fullEnd).trim(),
  };
}

function parseVulnFieldLine(line) {
  let text = String(line ?? '').trim();
  text = text.replace(/^[-*+]\s+/, '');
  text = text.replace(/^(?:\*\*|__)/, '').trim();
  const match = text.match(VULN_FIELD_RE);
  if (!match) return null;
  let value = match[3] ?? '';
  value = value.replace(/^\s*(?:\*\*|__)\s*/, '');
  value = value.replace(/\s*(?:\*\*|__)\s*$/, '');
  return { label: match[1], value: value.trim() };
}

function extractTrailingDataNote(regionLines, sectionLabel, errors) {
  const nonEmpty = regionLines
    .map((entry, index) => ({ ...entry, index }))
    .filter((entry) => entry.text.trim());
  const noteIdxs = nonEmpty.filter((entry) => /^>\s*数据说明\s*[：:]/.test(entry.text.trim()));
  let hasNote = false;
  let noteText = '';
  let lastNonEmptyIndex = -1;
  if (nonEmpty.length > 0) {
    const last = nonEmpty[nonEmpty.length - 1];
    if (/^>\s*数据说明\s*[：:]/.test(last.text.trim())) {
      hasNote = true;
      noteText = last.text.trim();
      lastNonEmptyIndex = last.index;
    }
  }
  for (const entry of noteIdxs) {
    if (!hasNote || entry.index !== lastNonEmptyIndex) {
      errors.push(
        `${sectionLabel}第 ${entry.lineNo} 行的数据说明只能位于本节末尾，且只能有一行（须以“> 数据说明：”开头）`,
      );
    }
  }
  if (!hasNote) {
    errors.push(`${sectionLabel}末尾缺少数据说明行（须以“> 数据说明：”开头）`);
  } else if (!noteText.replace(/^>\s*数据说明\s*[：:]\s*/, '').trim()) {
    errors.push(`${sectionLabel}末尾的数据说明内容为空（以“> 数据说明：”开头后须有说明文字）`);
  }
  const contentEnd = hasNote ? lastNonEmptyIndex : regionLines.length;
  return {
    hasNote,
    noteText,
    contentLines: regionLines.slice(0, contentEnd),
  };
}

function validateGithubTitle(title, itemCount) {
  const issues = [];
  if (!/github/i.test(title)) issues.push('标题必须包含“GitHub”');
  if (!/(?:top|项目)/i.test(title)) issues.push('标题必须包含“Top”或“项目数量”');
  const countPattern = new RegExp(`(^|[^0-9])${itemCount}([^0-9]|$)`);
  if (!countPattern.test(title)) issues.push(`标题应标明实际收录的项目数量 ${itemCount}`);
  for (const match of title.matchAll(/top\s*(\d+)/gi)) {
    if (Number(match[1]) !== itemCount) {
      issues.push(`标题中的“Top ${match[1]}”与 raw 实际项目数量 ${itemCount} 不一致`);
    }
  }
  return issues;
}

function addSectionLinks(text, sectionAllowed, sectionLabel, errors) {
  const markdownLinks = extractMarkdownLinks(text);
  const bareUrls = extractBareUrls(text, markdownLinks);
  let unknown = 0;
  for (const link of markdownLinks) {
    if (!sectionAllowed.has(normalizeUrl(link.url))) {
      unknown += 1;
      errors.push(
        `${sectionLabel}第 ${link.line} 行含 raw 之外的链接（或链接格式不是 http/https）：${link.url}`,
      );
    }
  }
  for (const bare of bareUrls) {
    if (!sectionAllowed.has(normalizeUrl(bare.url))) {
      unknown += 1;
      errors.push(`${sectionLabel}第 ${bare.line} 行含 raw 之外的裸 URL：${bare.url}`);
    }
  }
  return { markdownLinks, bareUrls, unknown };
}

/**
 * @param {string} reportText full Markdown report
 * @param {{ date?: string, raw?: any, vulns?: any, filtered?: { mainShortfall?: number, vulnShortfall?: number, githubBundleDropped?: boolean } }} options
 * @returns {{ errors: string[], warnings: string[], stats: Record<string, any> }}
 */
export function validateReport(reportText, options = {}) {
  const { date: optionDate, raw, vulns, filtered } = options;
  const filteredMode = filtered && typeof filtered === 'object' ? filtered : null;
  const filteredMainShortfall =
    filteredMode && Number.isInteger(filteredMode.mainShortfall) && filteredMode.mainShortfall > 0
      ? filteredMode.mainShortfall
      : 0;
  const filteredVulnShortfall =
    filteredMode && Number.isInteger(filteredMode.vulnShortfall) && filteredMode.vulnShortfall > 0
      ? filteredMode.vulnShortfall
      : 0;
  const errors = [];
  const warnings = [];
  const stats = {
    date: '',
    targetN: null,
    mainEntries: 0,
    totalSelected: 0,
    targetTotal: null,
    papersAvailable: 0,
    paperAvailable: 0,
    paperEntries: 0,
    githubExpected: 0,
    githubItems: 0,
    githubBundleEntries: 0,
    vulnTarget: null,
    vulnEntries: 0,
    totalLinks: 0,
    mainLinks: 0,
    vulnLinks: 0,
    unknownLinks: 0,
    mainDataNote: false,
    vulnDataNote: false,
  };

  const normalizedInput = String(reportText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  if (!normalizedInput.trim()) {
    errors.push('报告内容为空');
    return { errors, warnings, stats };
  }
  const lines = normalizedInput.split('\n');

  // ---- date and raw meta ----
  const date = optionDate ?? raw?.meta?.reportDate ?? '';
  stats.date = date;
  if (!isValidDateString(date)) {
    errors.push(`日期参数无效：REPORT_DATE/date 必须是有效的 YYYY-MM-DD 日期，当前为“${String(date)}”`);
  }
  if (!raw || typeof raw !== 'object') {
    errors.push('缺少主清单原始材料 raw');
  } else {
    if (raw.meta?.reportDate && isValidDateString(date) && raw.meta.reportDate !== date) {
      errors.push(`raw.meta.reportDate=${raw.meta.reportDate} 与目标日期 ${date} 不一致`);
    }
  }
  if (!vulns || typeof vulns !== 'object') {
    errors.push('缺少漏洞原始材料 vulns（应为 raw/<date>/vulns.json 的内容）');
  } else if (vulns.meta?.reportDate && isValidDateString(date) && vulns.meta.reportDate !== date) {
    errors.push(`vulns.meta.reportDate=${vulns.meta.reportDate} 与目标日期 ${date} 不一致`);
  }

  let targetN = raw?.meta?.targetN;
  if (!Number.isInteger(targetN) || targetN < 0) {
    errors.push('raw.meta.targetN 必须是非负整数（主清单条数上限，取值 0..100）');
    targetN = null;
  } else {
    if (targetN > MAX_MAIN_ITEMS) {
      errors.push(`raw.meta.targetN=${targetN} 超过主清单上限 ${MAX_MAIN_ITEMS}，拒绝校验/生成`);
    }
    stats.targetN = targetN;
    stats.targetTotal = targetN;
  }

  let vulnTarget = vulns?.meta?.targetN;
  if (!Number.isInteger(vulnTarget) || vulnTarget < 0) {
    errors.push('vulns.meta.targetN 必须是非负整数（漏洞情报精确条数）');
    vulnTarget = null;
  } else {
    if (vulnTarget > MAX_VULN_ITEMS) {
      errors.push(`vulns.meta.targetN=${vulnTarget} 超过漏洞上限 ${MAX_VULN_ITEMS}`);
    }
    stats.vulnTarget = vulnTarget;
  }

  // ---- first heading and global structure ----
  const firstNonEmpty = lines.findIndex((line) => line.trim());
  const firstLine = lines[firstNonEmpty] ?? '';
  const h1Pattern = /^#\s+AI\s*每日简报\s*[｜|丨]\s*(\d{4}-\d{2}-\d{2})\s*$/;
  const h1Match = firstLine.match(h1Pattern);
  if (!h1Match) {
    errors.push(
      `首行必须是“# AI 每日简报｜${date || 'YYYY-MM-DD'}”（允许全角/半角竖线分隔，日期必须为有效日期），当前为：${firstLine.trim().slice(0, 100) || '（空）'}`,
    );
  } else {
    if (!isValidDateString(h1Match[1])) {
      errors.push(`标题日期不是有效日期：${h1Match[1]}`);
    } else if (isValidDateString(date) && h1Match[1] !== date) {
      errors.push(`标题日期 ${h1Match[1]} 与目标日期 ${date} 不一致`);
    }
  }

  const headings = [];
  lines.forEach((line, index) => {
    const heading = headingMatch(line);
    if (heading) headings.push({ index, line, ...heading });
  });
  const h1Headings = headings.filter((entry) => entry.level === 1);
  if (h1Headings.length !== 1) {
    errors.push(`一级标题必须恰好 1 个，实际为 ${h1Headings.length} 个`);
  }
  if (h1Headings.length > 0 && h1Headings[0].index !== firstNonEmpty) {
    errors.push('一级标题必须是报告第一行非空内容');
  }
  if (firstNonEmpty === -1) {
    errors.push('报告内容为空');
    return { errors, warnings, stats };
  }

  const vulnH2Indices = [];
  lines.forEach((line, index) => {
    if (/^##\s+漏洞情报\s*$/.test(line.trim())) vulnH2Indices.push(index);
  });
  if (vulnH2Indices.length === 0) {
    errors.push(`缺少唯一的二级标题“${VULN_HEADING}”`);
  } else if (vulnH2Indices.length > 1) {
    errors.push(`二级标题“${VULN_HEADING}”只能出现 1 次，实际出现 ${vulnH2Indices.length} 次`);
  }
  const vulnHeadingIndex = vulnH2Indices.length > 0 ? vulnH2Indices[0] : -1;

  for (const heading of headings) {
    if (heading.index === firstNonEmpty && heading.level === 1) continue;
    if (heading.level === 2 && /^漏洞情报$/.test(heading.title) && heading.index === vulnHeadingIndex) {
      continue;
    }
    if (heading.level >= 3) {
      errors.push(
        `不允许三级及以下标题（${'#'.repeat(heading.level)} ${heading.title}，第 ${heading.index + 1} 行）；全文只允许 H1 与唯一 H2“漏洞情报”`,
      );
    } else {
      errors.push(
        `存在不允许的额外标题/分组：第 ${heading.index + 1} 行“${heading.line.trim().slice(0, 80)}”；全文只允许 H1 与唯一 H2“漏洞情报”`,
      );
    }
  }

  // ---- global no-table / no-code / no-old-sections / no-group-label checks ----
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (index !== firstNonEmpty && /```|~~~/.test(line)) {
      errors.push(`不允许代码块（第 ${index + 1} 行含代码围栏）`);
    }
    if (index !== firstNonEmpty) {
      if (/<\/?(?:table|thead|tbody|tr|td|th)\b/i.test(line)) {
        errors.push(`不允许表格/HTML 表格（第 ${index + 1} 行）`);
      }
      const pipeCount = (line.replace(/\\\|/g, '').match(/\|/g) || []).length;
      const trimmed = line.trim();
      if (
        pipeCount >= 2 ||
        trimmed.startsWith('|') ||
        trimmed.endsWith('|') ||
        /^[\s|:\-]+$/.test(line) && line.includes('-') && line.includes('|')
      ) {
        errors.push(`不允许表格或多列结构（第 ${index + 1} 行）：${trimmed.slice(0, 80)}`);
      } else if ((line.match(/\t/g) || []).length >= 2) {
        errors.push(`不允许制表符多列结构（第 ${index + 1} 行）`);
      }
    }
    if (index > firstNonEmpty && OLD_SECTION_RE.test(line)) {
      errors.push(`报告不得出现旧板块/额外分组表述（第 ${index + 1} 行）：${line.trim().slice(0, 80)}`);
    }
    if (index > firstNonEmpty) {
      const cleanedLabel = normalizeLabelLine(line.replace(/^#{1,6}\s*/, ''));
      if (GROUP_LABEL_RE.test(cleanedLabel)) {
        errors.push(`不允许分组小标题或旧板块名（第 ${index + 1} 行）：${line.trim().slice(0, 80)}`);
      }
      if (/^\s*(?:\*\*|__)[^*_].{0,48}?(?:\*\*|__)\s*[：:]?\s*$/.test(line) && !/^>\s*数据说明/.test(line.trim())) {
        const inner = line.replace(/^\s*(?:\*\*|__)|(?:\*\*|__)\s*[：:]?\s*$/g, '').trim();
        if (!/[。！？!?]/.test(inner) && countChinese(inner) <= 24) {
          errors.push(`疑似加粗分组/小标题，正文不得使用独立加粗标题行（第 ${index + 1} 行）：${line.trim().slice(0, 80)}`);
        }
      }
    }
  }

  // ---- build raw URL indices ----
  const rawFrontier = Array.isArray(raw?.frontier) ? raw.frontier : [];
  const rawPapers = Array.isArray(raw?.papers) ? raw.papers : [];
  const rawGithub = Array.isArray(raw?.githubTop20) ? raw.githubTop20 : [];
  if (raw && raw.githubTop20 !== undefined && !Array.isArray(raw.githubTop20)) {
    errors.push('raw.githubTop20 必须是数组（空数组或仅含 1 个 GitHub 合集 bundle）');
  }
  if (rawGithub.length > 1) {
    errors.push(`raw.githubTop20 最多只能有 1 个 GitHub 合集 bundle，实际为 ${rawGithub.length} 个`);
  }
  const bundle = rawGithub.length === 1 && rawGithub[0] && typeof rawGithub[0] === 'object' ? rawGithub[0] : null;
  let bundleUrl = '';
  if (rawGithub.length === 1 && !bundle) {
    errors.push('raw.githubTop20[0] 必须是 bundle 对象（含 title/url/items）');
  }
  if (bundle) {
    if (typeof bundle.url === 'string' && bundle.url.trim()) bundleUrl = bundle.url.trim();
    else errors.push('raw.githubTop20[0].url 缺失或为空，无法定位 GitHub 合集条目');
    if (!Array.isArray(bundle.items)) {
      errors.push('raw.githubTop20[0].items 必须是数组');
    }
  }
  const rawGithubItems = Array.isArray(bundle?.items) ? bundle.items : [];
  const expectedGithub = rawGithubItems.map((item, index) => expectedGithubItem(item, index));
  for (const item of expectedGithub) {
    if (!item.url) errors.push(`raw.githubTop20[0].items[${item.index}] 缺少仓库 URL`);
    if (!item.name) errors.push(`raw.githubTop20[0].items[${item.index}] 缺少 fullName/title/仓库名`);
  }
  const bundleUrlNorm = normalizeUrl(bundleUrl);
  const bundleItemUrlSet = new Set(expectedGithub.map((item) => item.urlNorm).filter(Boolean));

  const mainAllowedUrls = new Set();
  const paperUrlSet = new Set();
  for (const item of rawFrontier) {
    for (const url of urlFields(item, ['url', 'discussionUrl'])) mainAllowedUrls.add(urlMatchKey(url));
  }
  for (const item of rawPapers) {
    const urls = urlFields(item, ['url', 'discussionUrl']);
    for (const url of urls) {
      mainAllowedUrls.add(urlMatchKey(url));
      paperUrlSet.add(url);
    }
  }
  if (bundle) {
    for (const url of urlFields(bundle, ['url', 'discussionUrl'])) mainAllowedUrls.add(urlMatchKey(url));
    for (const item of rawGithubItems) {
      for (const url of urlFields(item, ['url', 'htmlUrl', 'html_url', 'repoUrl', 'link', 'discussionUrl'])) {
        mainAllowedUrls.add(urlMatchKey(url));
      }
    }
  }

  const rawVulnItems = Array.isArray(vulns?.vulns) ? vulns.vulns : [];
  if (vulns && vulns.vulns !== undefined && !Array.isArray(vulns.vulns)) {
    errors.push('vulns.vulns 必须是数组');
  }
  const vulnAllowedUrls = new Set();
  const vulnUrlIndex = new Map();
  const vulnDetails = rawVulnItems.map((item, index) => {
    const urls = collectVulnUrls(item);
    for (const url of urls) {
      const key = urlMatchKey(url);
      vulnAllowedUrls.add(key);
      if (!vulnUrlIndex.has(key)) vulnUrlIndex.set(key, []);
      vulnUrlIndex.get(key).push(index);
    }
    return {
      index,
      item,
      urls,
      cveId: typeof item?.cveId === 'string' ? item.cveId.trim() : '',
      ghsaId: typeof item?.ghsaId === 'string' ? item.ghsaId.trim() : '',
      title: typeof item?.title === 'string' ? item.title.trim() : '',
    };
  });

  // ---- global link boundaries, split by section ----
  const allMarkdownLinks = extractMarkdownLinks(normalizedInput);
  const allBareUrls = extractBareUrls(normalizedInput, allMarkdownLinks);
  for (const link of allMarkdownLinks) {
    const inVuln = vulnHeadingIndex !== -1 && link.line - 1 > vulnHeadingIndex;
    const allowed = inVuln ? vulnAllowedUrls : mainAllowedUrls;
    if (!allowed.has(urlMatchKey(link.url))) {
      stats.unknownLinks += 1;
      errors.push(
        `${inVuln ? '漏洞情报' : '主清单'}第 ${link.line} 行含 raw 之外的链接（或非 http/https 链接）：${link.url}`,
      );
    }
  }
  for (const bare of allBareUrls) {
    const inVuln = vulnHeadingIndex !== -1 && bare.line - 1 > vulnHeadingIndex;
    const allowed = inVuln ? vulnAllowedUrls : mainAllowedUrls;
    if (!allowed.has(urlMatchKey(bare.url))) {
      stats.unknownLinks += 1;
      errors.push(`${inVuln ? '漏洞情报' : '主清单'}第 ${bare.line} 行含 raw 之外的裸 URL：${bare.url}`);
    }
  }
  stats.totalLinks = allMarkdownLinks.length + allBareUrls.length;
  stats.mainLinks = allMarkdownLinks.filter((l) => !(vulnHeadingIndex !== -1 && l.line - 1 > vulnHeadingIndex)).length;
  stats.vulnLinks = allMarkdownLinks.length - stats.mainLinks;

  // ============================================================
  // Main list
  // ============================================================
  const mainRegionStart = firstNonEmpty + 1;
  const mainRegionEnd = vulnHeadingIndex !== -1 ? vulnHeadingIndex : lines.length;
  const mainRegion = lines
    .slice(mainRegionStart, mainRegionEnd)
    .map((text, offset) => ({ text, lineNo: mainRegionStart + offset + 1 }));

  const mainNote = extractTrailingDataNote(mainRegion, '主清单', errors);
  stats.mainDataNote = mainNote.hasNote;
  const mainContent = mainNote.contentLines;

  const mainEntries = [];
  let current = null;
  let strayMain = false;
  let openingShortageNote = '';
  const pushCurrent = () => {
    if (current) {
      mainEntries.push(current);
      current = null;
    }
  };
  for (const item of mainContent) {
    const line = item.text;
    const trimmed = line.trim();
    if (!trimmed) {
      if (current) current.contentLines.push(item);
      continue;
    }
    if (headingMatch(line)) {
      // Already reported by heading rules; do not let a heading count as body.
      continue;
    }
    if (/^(?:>\s*)/.test(line.trim()) && !/^>\s*数据说明/.test(trimmed)) {
      errors.push(`主清单第 ${item.lineNo} 行不允许引用块/额外内容：${trimmed.slice(0, 80)}`);
      continue;
    }
    const dotMatch = line.match(/^(\d+)\.(?:\s+|\[|$)/);
    const inBundle = Boolean(current && current.isGithubBundle);
    if (inBundle && (/^\s+\d+[.)]\s+/.test(line) || /^\d+\)\s+/.test(line))) {
      const sub = parseGithubSubitemLine(line);
      if (!sub || sub.malformed || !sub.url) {
        errors.push(
          `GitHub 合集子项格式错误（第 ${item.lineNo} 行）：须为“序号) [owner/repo](仓库链接)：中文说明”，当前为：${trimmed.slice(0, 80)}`,
        );
      } else {
        current.subitemHintCount += 1;
      }
      current.contentLines.push(item);
      continue;
    }
    if (inBundle && dotMatch) {
      // Tolerate a GitHub subitem written as "1. [repo](url)：..." without
      // mistaking it for the next top-level entry.
      const sub = parseGithubSubitemLine(line);
      if (
        sub &&
        !sub.malformed &&
        sub.url &&
        /^\d+$/.test(String(sub.ordinalRaw)) &&
        Number(sub.ordinalRaw) === current.subitemHintCount + 1 &&
        current.subitemHintCount < expectedGithub.length &&
        bundleItemUrlSet.has(normalizeUrl(sub.url)) || [...bundleItemUrlSet].some((value) => urlMatchKey(value) === urlMatchKey(sub.url))
      ) {
        current.contentLines.push(item);
        current.subitemHintCount += 1;
        continue;
      }
    }
    if (dotMatch) {
      pushCurrent();
      const parsed = parseMainHeadingLine(line);
      const isGithubBundle = Boolean(
        bundle && bundleUrlNorm && parsed && normalizeUrl(parsed.url) === bundleUrlNorm,
      );
      current = {
        numberRaw: dotMatch[1],
        number: Number(dotMatch[1]),
        lineNo: item.lineNo,
        headingLine: line,
        parsed,
        isGithubBundle,
        contentLines: [],
        subitemHintCount: 0,
      };
      strayMain = false;
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line) || /^\s*(?:[（(]\s*\d+\s*[）)]|\d+\s*[、)）])\s*/.test(line)) {
      errors.push(`主清单不允许列表、分组或额外编号结构（第 ${item.lineNo} 行）：${trimmed.slice(0, 80)}`);
      continue;
    }
    if (!current) {
      // The user contract allows the shortfall explanation to be a single
      // plain sentence at the very beginning instead of in the closing note.
      if (
        targetN !== null &&
        !openingShortageNote &&
        !inBundle &&
        looksLikeShortageNote(trimmed) &&
        endsWithSentencePunctuation(trimmed)
      ) {
        openingShortageNote = trimmed;
        continue;
      }
      strayMain = true;
      errors.push(`主清单在首个编号条目之前出现额外内容（第 ${item.lineNo} 行）：${trimmed.slice(0, 100)}`);
      continue;
    }
    if (inBundle) {
      const sub = parseGithubSubitemLine(line);
      current.contentLines.push(item);
      if (sub && !sub.malformed && sub.url) current.subitemHintCount += 1;
      continue;
    }
    if (/^(?:[-*+]\s+)?(?:\*\*|__)?(?:核心事实|关键事实|关键点|关键数据|为什么值得看|为何值得看|标签|来源|热度|作者|发布时间)(?:\*\*|__)?\s*[：:]/.test(trimmed)) {
      errors.push(`主清单不得使用固定字段标签或来源/热度标签行（第 ${item.lineNo} 行）：${trimmed.slice(0, 80)}`);
    }
    if (/^(?:【(?:论文|新闻|社区|开源|GitHub|速览|观察|深读|前沿|重要|推荐|热点|资讯|项目|观点|综述)】|\[(?:论文|新闻|社区|开源|GitHub|速览|观察|深读|前沿|重要|推荐|热点|资讯|项目|观点|综述)\])/.test(trimmed)) {
      errors.push(`主清单正文不得使用分类标签（第 ${item.lineNo} 行）：${trimmed.slice(0, 80)}`);
    }
    current.contentLines.push(item);
  }
  pushCurrent();
  if (mainEntries.length === 0 && !strayMain && mainContent.some((item) => item.text.trim())) {
    // Extra prose is already reported per line; this only documents an empty list.
  }

  // ---- main entry validation ----
  const primaryUrlOwners = new Map();
  const bundleEntries = [];
  let paperEntries = 0;
  mainEntries.forEach((entry, index) => {
    const ordinal = index + 1;
    const prefix = `主清单第 ${ordinal} 条`;
    if (entry.numberRaw !== String(ordinal)) {
      errors.push(
        `主清单编号必须从 1 开始连续递增：第 ${ordinal} 条实际编号为 ${entry.numberRaw}（应为 ${ordinal}）`,
      );
    }
    if (!entry.parsed) {
      errors.push(
        `${prefix}标题行格式错误（第 ${entry.lineNo} 行）：必须为“${entry.numberRaw}. [中文标题](原始链接)”，当前为：${entry.headingLine.trim().slice(0, 100)}`,
      );
      return;
    }
    const { title, url, rest, numberRaw } = entry.parsed;
    const primaryNorm = normalizeUrl(url);
    if (!/^https?:\/\//i.test(url)) {
      errors.push(`${prefix}标题链接必须为原始材料中的 http(s) 地址，当前为：${url}`);
    }
    if (countChinese(title) === 0) {
      errors.push(`${prefix}标题必须为中文标题（专有名词可保留原文），不能用原文英文长句：${title}`);
    }
    if (/^(?:【(?:论文|新闻|社区|开源|GitHub|速览|观察|深读|前沿|重要|推荐|热点|资讯|项目|观点|综述)】|\[(?:论文|新闻|社区|开源|GitHub|速览|观察|深读|前沿|重要|推荐|热点|资讯|项目|观点|综述)\])/.test(title)) {
      errors.push(`${prefix}标题不得带分类/话题标签：${title}`);
    }
    if (primaryUrlOwners.has(primaryNorm)) {
      errors.push(
        `${prefix}与第 ${primaryUrlOwners.get(primaryNorm)} 条重复使用同一个主链接（raw 条目不得重复计数）：${url}`,
      );
    } else {
      primaryUrlOwners.set(primaryNorm, ordinal);
    }

    if (entry.isGithubBundle) {
      bundleEntries.push(entry);
      for (const issue of validateGithubTitle(title, expectedGithub.length)) {
        errors.push(`${prefix}GitHub 合集${issue}`);
      }
      return;
    }

    if (!bundle && /github/i.test(title) && /(?:top|项目)/i.test(title)) {
      errors.push(`${prefix}疑似 GitHub 项目合集，但 raw.githubTop20 为空，不得伪造 GitHub 条目`);
      return;
    }

    if (paperUrlSet.has(primaryNorm)) paperEntries += 1;

    const bodyLines = [];
    if (rest) bodyLines.push(rest);
    for (const item of entry.contentLines) {
      if (item.text.trim()) bodyLines.push(item.text);
    }
    const bodyText = bodyLines.join('\n').trim();
    const hanCount = countChinese(bodyText);
    if (!bodyText) {
      errors.push(`${prefix}缺少正文：${numberRaw}. [中文标题](链接) 后须有中文正文`);
    } else {
      if (hanCount < MAIN_BODY_MIN_CHINESE) {
        errors.push(
          `${prefix}正文过短：至少需要 ${MAIN_BODY_MIN_CHINESE} 个汉字（当前 ${hanCount} 个），且须含句末标点；本校验不设字数上限`,
        );
      }
      if (!endsWithSentencePunctuation(bodyText)) {
        errors.push(`${prefix}正文须以句末标点结尾（如“。”），防止标题党或残句`);
      }
      if (isPlaceholder(bodyText)) {
        errors.push(
          `${prefix}正文含“材料未说明/需查原文/待核实/信息不足”等占位或元话语；信息不足的候选应跳过，不得用占位凑数`,
        );
      }
      if (
        /^(?:[-*+]\s+)?(?:\*\*|__)?(?:核心事实|关键事实|关键点|关键数据|为什么值得看|为何值得看|标签|来源|热度|作者|发布时间)(?:\*\*|__)?\s*[：:]/.test(
          bodyText.trim(),
        )
      ) {
        errors.push(`${prefix}正文开头使用了固定字段标签/来源标签，须改为自然段落`);
      }
    }
  });

  stats.mainEntries = mainEntries.length;
  stats.totalSelected = mainEntries.length;
  stats.papersAvailable = rawPapers.length;
  stats.paperAvailable = rawPapers.length;
  stats.paperEntries = paperEntries;
  stats.githubExpected = expectedGithub.length;
  stats.githubBundleEntries = bundleEntries.length;

  if (targetN !== null) {
    if (mainEntries.length > targetN) {
      errors.push(
        `主清单条目数不得超过 raw.meta.targetN=${targetN} 条，当前实际为 ${mainEntries.length} 条；不得重复、拆分或自行增加条目`,
      );
    }
    const capacity = rawFrontier.length + rawPapers.length + (bundle ? 1 : 0);
    if (targetN > capacity) {
      warnings.push(
        `raw.meta.targetN=${targetN} 大于可用主材料容量 ${capacity}（frontier ${rawFrontier.length} + papers ${rawPapers.length} + GitHub 合集 ${bundle ? 1 : 0}），请检查采集层`,
      );
    }
    if (targetN <= MAX_MAIN_ITEMS) {
      const expectedMain = Math.max(0, Math.min(targetN, capacity) - filteredMainShortfall);
      if (mainEntries.length !== expectedMain) {
        errors.push(
          `主清单必须写满程序按权重预选的全部 ${expectedMain} 条（raw.meta.targetN=${targetN}，可用候选容量=${capacity}），当前实际为 ${mainEntries.length} 条；候选池够时主体条数应为 targetN，池子不足时最多写实际可用候选数，不允许再自行跳过、删减或合并预选条目`,
        );
      }
    }
  }
  if (mainEntries.length < MAX_MAIN_ITEMS) {
    const note = `${openingShortageNote}\n${mainNote.noteText}`;
    if (!SHORTAGE_NOTE_RE.test(note)) {
      errors.push(
        `主清单实际收录 ${mainEntries.length} 条（少于 ${MAX_MAIN_ITEMS} 条），须用一句平实说明交代候选不足或部分材料信息不足、按实际收录 ${mainEntries.length} 条、未凑数（可放在标题下开头一句，或写入末尾数据说明）；当前未检测到不足说明`,
      );
    }
  }
  if (paperEntries > rawPapers.length) {
    errors.push(
      `主清单论文条目数 ${paperEntries} 超过 raw.papers 候选数 ${rawPapers.length}，不得重复使用同一材料或把非论文写成论文`,
    );
  }

  // ---- GitHub bundle validation ----
  if (bundle) {
    if (bundleEntries.length === 0) {
      if (!(filteredMode?.githubBundleDropped === true)) {
        errors.push(
          `raw.githubTop20 提供 GitHub 项目合集，但主清单中没有条目使用其 bundle URL：${bundleUrl}`,
        );
      }
    } else if (bundleEntries.length > 1) {
      errors.push(
        `主清单中 GitHub 项目合集应恰好 1 条（使用 bundle URL），实际出现 ${bundleEntries.length} 条：疑似重复 bundle`,
      );
    }
    if (bundleEntries.length >= 1) {
      const entry = bundleEntries[0];
      const entryOrdinal = mainEntries.indexOf(entry) + 1;
      const prefix = `主清单第 ${entryOrdinal} 条 GitHub 合集`;
      const content = [];
      if (entry.parsed?.rest) content.push({ text: entry.parsed.rest, lineNo: entry.lineNo });
      content.push(...entry.contentLines);

      const subitems = [];
      for (const item of content) {
        const text = item.text;
        if (!text.trim()) continue;
        if (trimmedStartsAsSubitem(text)) {
          const sub = parseGithubSubitemLine(text);
          if (!sub || sub.malformed || !sub.url) {
            errors.push(
              `${prefix}第 ${item.lineNo} 行子项格式错误：必须为“n) [owner/repo](仓库 URL)：中文说明”`,
            );
            continue;
          }
          if (sub.missingColon) {
            errors.push(
              `${prefix}子项 ${sub.ordinalRaw}) 缺少中文冒号“：”后的中文说明（第 ${item.lineNo} 行）`,
            );
          }
          subitems.push({ ...sub, lineNo: item.lineNo });
          continue;
        }
        if (/^\s*#/.test(text)) continue;
        if (subitems.length > 0) {
          subitems[subitems.length - 1].desc = `${subitems[subitems.length - 1].desc}\n${text.trim()}`.trim();
        } else {
          // A short intro before the sub-list is tolerated; it is not counted as an item.
        }
      }
      stats.githubItems = subitems.length;
      if (subitems.length !== expectedGithub.length) {
        errors.push(
          `${prefix}子项数量应为 ${expectedGithub.length} 个（等于 raw.githubTop20[0].items.length），实际为 ${subitems.length} 个`,
        );
      }
      const maxLen = Math.max(subitems.length, expectedGithub.length);
      for (let index = 0; index < maxLen; index += 1) {
        const expected = expectedGithub[index];
        const actual = subitems[index];
        const itemPrefix = `${prefix}第 ${index + 1} 个子项`;
        if (!expected && actual) {
          errors.push(`${itemPrefix}为多余项（raw 只有 ${expectedGithub.length} 个项目）：${actual.name || actual.url || ''}`);
          continue;
        }
        if (expected && !actual) {
          errors.push(
            `${itemPrefix}缺失：应为第 ${index + 1}) 项 ${expected.name || '（未知仓库名）'}（${expected.url || '无 URL'}）`,
          );
          continue;
        }
        if (actual.ordinalRaw !== String(index + 1)) {
          errors.push(
            `${itemPrefix}顺序/编号错误：应为 ${index + 1})，实际为 ${actual.ordinalRaw})；子项必须按 raw 原始顺序逐项列出`,
          );
        }
        if (!REPO_NAME_RE.test(actual.name)) {
          errors.push(`${itemPrefix}名称须为 owner/repo 格式，当前为“${actual.name}”`);
        }
        if (expected.name && actual.name !== expected.name) {
          errors.push(`${itemPrefix}名称与 raw 不一致：应为 ${expected.name}，实际为 ${actual.name}`);
        }
        if (expected.urlNorm && normalizeUrl(actual.url) !== expected.urlNorm) {
          errors.push(
            `${itemPrefix}仓库 URL 与 raw 不一致：应为 ${expected.url}，实际为 ${actual.url}`,
          );
        }
        const desc = String(actual.desc || '').trim();
        const hanCount = countChinese(desc);
        if (hanCount < GITHUB_ITEM_MIN_CHINESE) {
          errors.push(
            `${itemPrefix}中文说明不足：至少 ${GITHUB_ITEM_MIN_CHINESE} 个汉字，讲清是什么、核心设计/技术路线或差异、为什么火/值得看、适合谁（当前 ${hanCount} 个）`,
          );
        }
        if (expected.description && desc === expected.description.trim()) {
          errors.push(`${itemPrefix}直接复制了 raw 描述，必须用中文重新说明`);
        }
      }
    }
  } else if (rawGithub.length === 0) {
    for (const entry of mainEntries) {
      if (
        entry.parsed &&
        /github/i.test(entry.parsed.title) &&
        /(?:top|项目)/i.test(entry.parsed.title) &&
        !bundleEntries.includes(entry)
      ) {
        // Already reported in the per-entry section when raw has no bundle;
        // keep this branch for clarity if detection changes.
      }
    }
  }

  // ============================================================
  // Vulnerability section
  // ============================================================
  if (vulnHeadingIndex !== -1) {
    const vulnRegion = lines
      .slice(vulnHeadingIndex + 1)
      .map((text, offset) => ({ text, lineNo: vulnHeadingIndex + offset + 2 }));
    const vulnNote = extractTrailingDataNote(vulnRegion, '漏洞情报', errors);
    stats.vulnDataNote = vulnNote.hasNote;
    const vulnContent = vulnNote.contentLines;

    const vStarts = [];
    for (const item of vulnContent) {
      const match = item.text.match(/^V\s*(\d+)\s*[.、．)]\s*/);
      if (match) {
        vStarts.push({ index: item.lineNo, ordinalRaw: match[1], ...item, match });
      } else if (/^V\s*\d/.test(item.text.trim())) {
        errors.push(
          `漏洞情报第 ${item.lineNo} 行编号格式错误：应为“V1. [CVE 中文标题](公告链接)”`,
        );
      }
    }
    const vEntries = [];
    if (vStarts.length > 0) {
      const firstContentLineNo = vulnContent.find((item) => item.text.trim())?.lineNo;
      if (firstContentLineNo !== undefined && firstContentLineNo < vStarts[0].index) {
        const stray = vulnContent.filter(
          (item) => item.lineNo >= firstContentLineNo && item.lineNo < vStarts[0].index && item.text.trim(),
        );
        if (stray.length) {
          errors.push(
            `漏洞情报在 V1 之前只允许出现标题，不得有额外导语/分组（第 ${stray[0].lineNo} 行）：${stray[0].text.trim().slice(0, 80)}`,
          );
        }
      }
      vStarts.forEach((start, index) => {
        const endIndex = index + 1 < vStarts.length ? vStarts[index + 1].lineNo : Infinity;
        const entryLines = vulnContent.filter(
          (item) => item.lineNo >= start.lineNo && item.lineNo < endIndex,
        );
        vEntries.push({ start, lines: entryLines, ordinal: index + 1 });
      });
    }

    const rawEmpty = rawVulnItems.length === 0;
    if (rawEmpty && vulnTarget !== 0) {
      if (vulnTarget !== null) {
        // Count mismatch is reported below; explanation still required if M=0.
      }
    }

    if (rawEmpty && vulnTarget === 0 && vEntries.length === 0) {
      const explanation = vulnContent
        .filter((item) => item.text.trim())
        .map((item) => item.text.trim())
        .join('\n');
      if (!explanation || countChinese(explanation) < 2) {
        errors.push('raw.vulns 为空（M=0）时，漏洞情报仍需保留“## 漏洞情报”标题和一句中文说明（例如“没有合格且未读的漏洞候选。”）');
      }
    }

    if (vEntries.length > 0) {
      const firstVLineNo = vEntries[0].start.lineNo;
      const before = vulnContent.filter(
        (item) => item.lineNo < firstVLineNo && item.text.trim() && !/^V\s*\d/.test(item.text.trim()),
      );
      // The "before V" message above already covers non-V prose when the first
      // non-empty line precedes V1; avoid duplicating for malformed V lines.
      if (before.length > 0 && !vEntries.length) {
        // unreachable; kept for clarity
      }
    }

    const seenVulnOrdinals = new Set();
    const matchedVulnIndexes = new Set();
    vEntries.forEach((entry, index) => {
      const ordinal = entry.ordinal;
      const prefix = `漏洞情报第 ${ordinal} 条`;
      const headerItem = entry.lines[0];
      const headerLine = headerItem?.text ?? '';
      if (entry.start.ordinalRaw !== String(ordinal)) {
        errors.push(
          `漏洞情报编号必须从 V1 开始连续递增：第 ${ordinal} 条实际编号为 V${entry.start.ordinalRaw}（应为 V${ordinal}）`,
        );
      }
      if (seenVulnOrdinals.has(entry.start.ordinalRaw)) {
        errors.push(`${prefix}编号 V${entry.start.ordinalRaw} 重复`);
      }
      seenVulnOrdinals.add(entry.start.ordinalRaw);

      const header = parseVulnHeaderLine(headerLine);
      if (!header || header.rest) {
        errors.push(
          `${prefix}标题行格式错误（第 ${headerItem.lineNo} 行）：必须为“V${ordinal}. [CVE 中文标题](公告链接)”，当前为：${headerLine.trim().slice(0, 120)}`,
        );
      } else {
        if (!/^https?:\/\//i.test(header.url)) {
          errors.push(`${prefix}标题中的公告链接必须为 http(s) 地址：${header.url}`);
        }
        if (countChinese(header.title) === 0) {
          errors.push(`${prefix}标题须为中文标题（可保留 CVE/产品名等专有名词）：${header.title}`);
        }
      }

      const labels = new Map();
      for (let lineIndex = 1; lineIndex < entry.lines.length; lineIndex += 1) {
        const lineObj = entry.lines[lineIndex];
        if (!lineObj.text.trim()) continue;
        const field = parseVulnFieldLine(lineObj.text);
        if (!field) continue;
        if (!labels.has(field.label)) labels.set(field.label, []);
        labels.get(field.label).push({ ...field, lineNo: lineObj.lineNo });
      }
      for (const label of VULN_FIELDS) {
        const occurrences = labels.get(label) || [];
        if (occurrences.length === 0) {
          errors.push(`${prefix}缺少固定字段标签“${label}：”（须独立成行，可带“- ”或“- **”前缀）`);
          continue;
        }
        if (occurrences.length > 1) {
          errors.push(`${prefix}字段标签“${label}：”重复出现 ${occurrences.length} 次，每个标签只能出现一次`);
        }
        for (const occurrence of occurrences) {
          const value = occurrence.value;
          if (!value) {
            errors.push(`${prefix}字段“${label}：”的值为空（第 ${occurrence.lineNo} 行）`);
            continue;
          }
          if (label === '严重度') {
            const cleaned = value.replace(/[。；;，,]+$/g, '').trim();
            if (!SEVERITY_VALUES.includes(cleaned)) {
              errors.push(
                `${prefix}“严重度”取值非法：只能是 ${SEVERITY_VALUES.join('/')}，当前为“${value}”（第 ${occurrence.lineNo} 行）`,
              );
            }
          } else if (label === '在野利用') {
            const cleaned = value.replace(/[。；;，,]+$/g, '').trim();
            if (!EXPLOITED_VALUES.includes(cleaned)) {
              errors.push(
                `${prefix}“在野利用”取值非法：只能是 ${EXPLOITED_VALUES.join('/')}，当前为“${value}”（第 ${occurrence.lineNo} 行）`,
              );
            }
          } else {
            if (meaningfulLength(value) < 2 || !hasLetterOrNumber(value)) {
              errors.push(
                `${prefix}“${label}：”须至少有 2 个有效字/字符的具体内容，当前为“${value}”（第 ${occurrence.lineNo} 行）`,
              );
            }
            if (label === '是什么') {
              const hanCount = countChinese(value);
              if (hanCount < VULN_WHAT_MIN_CHINESE) {
                errors.push(
                  `${prefix}“是什么：”须至少 ${VULN_WHAT_MIN_CHINESE} 个汉字，写清漏洞成因、机制与影响（当前 ${hanCount} 个，第 ${occurrence.lineNo} 行）`,
                );
              }
              if (isPlaceholder(value)) {
                warnings.push(`${prefix}“是什么”疑似占位/空泛内容，材料不足以说明核心事实时宁可不选该漏洞`);
              }
            }
          }
        }
      }

      if (header) {
        const entryText = entry.lines.map((item) => item.text).join('\n');
        const entryLinks = extractMarkdownLinks(entryText);
        const allowedLinks = entryLinks.filter((link) => vulnAllowedUrls.has(urlMatchKey(link.url)));
        if (allowedLinks.length === 0) {
          errors.push(`${prefix}至少需要一个指向 raw.vulns 原始公告的链接（advisory URL）`);
        }
        const headerUpper = headerLine.toUpperCase();
        const matched = new Set();
        for (const link of entryLinks) {
          const indexes = vulnUrlIndex.get(urlMatchKey(link.url)) || [];
          for (const vulnIndex of indexes) matched.add(vulnIndex);
        }
        for (const detail of vulnDetails) {
          const ids = [detail.cveId, detail.ghsaId].filter(Boolean).map((id) => id.toUpperCase());
          if (ids.some((id) => headerUpper.includes(id))) matched.add(detail.index);
        }
        if (matched.size > 0) {
          for (const vulnIndex of matched) {
            matchedVulnIndexes.add(vulnIndex);
            const detail = vulnDetails[vulnIndex];
            if (detail.cveId && !headerUpper.includes(detail.cveId.toUpperCase())) {
              errors.push(
                `${prefix}标题中缺少 raw 漏洞编号 ${detail.cveId}（第 ${headerItem.lineNo} 行；可同时附 GHSA 别名）`,
              );
            } else if (!detail.cveId && detail.ghsaId && !headerUpper.includes(detail.ghsaId.toUpperCase())) {
              errors.push(
                `${prefix}标题中缺少 raw 漏洞编号 ${detail.ghsaId}（第 ${headerItem.lineNo} 行）`,
              );
            }
            if (
              detail.cveId &&
              matched.size > 1 &&
              !headerUpper.includes(detail.cveId.toUpperCase())
            ) {
              errors.push(`${prefix}的标题编号与公告链接指向不同 raw 漏洞（${detail.cveId}）`);
            }
          }
        } else if (rawVulnItems.length > 0) {
          const fallback = vulnDetails[index];
          const expectedId = fallback?.cveId || fallback?.ghsaId || '';
          if (expectedId && !headerUpper.includes(expectedId.toUpperCase())) {
            errors.push(
              `${prefix}无法对应到 raw 漏洞，且标题中缺少 raw 漏洞编号 ${expectedId}（raw 该漏洞的 URL 未出现在本条中）`,
            );
          } else {
            errors.push(`${prefix}无法对应到任何 raw 漏洞条目（标题编号与链接均未命中 raw）`);
          }
        } else {
          errors.push(`${prefix}出现在漏洞情报中，但 raw.vulns 为空，不得编造漏洞条目`);
        }
      }
    });

    stats.vulnEntries = vEntries.length;
    const expectedVuln = vulnTarget === null ? null : Math.max(0, vulnTarget - filteredVulnShortfall);
    if (expectedVuln !== null && vEntries.length !== expectedVuln) {
      errors.push(
        `漏洞情报条目数必须精确等于 vulns.meta.targetN=${vulnTarget} 条，当前实际为 ${vEntries.length} 条`,
      );
    }
    if (vulnTarget === 0 && vEntries.length === 0) {
      if (!rawEmpty) {
        warnings.push('vulns.meta.targetN=0 且报告没有 V 条目；请确认 raw.vulns 是否确实无可选漏洞');
      }
    }
    if (rawVulnItems.length > 0 && vulnTarget !== null) {
      const unused = vulnDetails.filter((detail) => !matchedVulnIndexes.has(detail.index));
      if (vEntries.length === vulnTarget && unused.length > 0 && vEntries.length > 0) {
        warnings.push(`有 ${unused.length} 个 raw 漏洞未被任何 V 条目引用（可能是未选中，也可能编号/链接未命中）`);
      }
    }
  } else {
    // Missing heading already reported; still avoid silently ignoring V content.
    const leftover = lines
      .slice(firstNonEmpty + 1)
      .filter((line) => /^V\s*\d/.test(line.trim()));
    if (leftover.length > 0) {
      errors.push(`发现 ${leftover.length} 个 V 条目，但缺少唯一的二级标题“${VULN_HEADING}”`);
    }
  }

  return { errors, warnings, stats };
}

function trimmedStartsAsSubitem(text) {
  return /^\s*\d+[.)]\s*/.test(String(text ?? ''));
}

function sha256Text(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

async function runCli() {
  const date = process.env.REPORT_DATE || reportDateIn(process.env.NEWS_TIMEZONE || 'Asia/Shanghai');
  if (!isValidDateString(date)) {
    throw new Error(`REPORT_DATE 必须是有效的 YYYY-MM-DD 日期，当前为：${date}`);
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const outputName = `${date.replaceAll('-', '_')}.md`;
  const cliArg = process.argv[2]?.trim();
  const envReport = process.env.REPORT_FILE?.trim();
  const resolveReportPath = (value) =>
    path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value);
  const defaultReportPath = path.join(root, 'reports', date.slice(0, 7), outputName);
  const reportPath = cliArg
    ? resolveReportPath(cliArg)
    : envReport
      ? resolveReportPath(envReport)
      : defaultReportPath;
  const displayPath = path.relative(root, reportPath).replaceAll('\\', '/') || path.basename(reportPath);
  const rawDir = path.join(root, 'raw', date);
  const rawPath = path.join(rawDir, 'raw.json');
  const vulnsPath = path.join(rawDir, 'vulns.json');

  let reportText;
  try {
    reportText = await fs.readFile(reportPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`找不到报告文件：${displayPath}（默认按 REPORT_DATE 查找；可用第一个参数或 REPORT_FILE 覆盖）`);
    }
    throw new Error(`读取报告文件失败（${displayPath}）：${error.message}`);
  }
  let rawText;
  let vulnsText;
  try {
    [rawText, vulnsText] = await Promise.all([
      fs.readFile(rawPath, 'utf8'),
      fs.readFile(vulnsPath, 'utf8'),
    ]);
  } catch (error) {
    throw new Error(`读取 raw 输入失败（raw/${date}/）：${error.message}`);
  }

  let raw;
  let vulns;
  try {
    raw = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`raw.json 不是有效 JSON（${rawPath}）：${error.message}`);
  }
  try {
    vulns = JSON.parse(vulnsText);
  } catch (error) {
    throw new Error(`vulns.json 不是有效 JSON（${vulnsPath}）：${error.message}`);
  }

  let auditFiltered = null;
  try {
    const audit = JSON.parse(await fs.readFile(path.join(rawDir, 'audit.json'), 'utf8'));
    if (
      audit &&
      audit.verdict === 'pass' &&
      audit.filtered &&
      typeof audit.reportSha256 === 'string' &&
      audit.reportSha256 === sha256Text(reportText)
    ) {
      auditFiltered = audit.filtered;
    }
  } catch {
    // No usable audit artifact: keep the strict validation contract.
  }
  const result = validateReport(reportText, {
    date,
    raw,
    vulns,
    ...(auditFiltered ? { filtered: auditFiltered } : {}),
  });
  const { stats } = result;
  console.log(
    `[validate] ${displayPath}: 主清单=${stats.mainEntries}/${stats.targetN ?? '?'} 条（上限），论文入选=${stats.paperEntries} 篇/候选 ${stats.paperAvailable} 篇，GitHub 合集=${stats.githubBundleEntries} 条，子项=${stats.githubItems}/${stats.githubExpected}；漏洞=${stats.vulnEntries}/${stats.vulnTarget ?? '?'} 条；数据说明（主/漏洞）=${stats.mainDataNote ? '有' : '无'}/${stats.vulnDataNote ? '有' : '无'}，链接=${stats.totalLinks}，raw 外链接=${stats.unknownLinks}`,
  );
  if (auditFiltered) {
    console.log(
      `[validate] 按词库过滤后的实收条数校验：主清单允许少 ${auditFiltered.mainShortfall ?? 0} 条、漏洞允许少 ${auditFiltered.vulnShortfall ?? 0} 条${auditFiltered.githubBundleDropped ? '、允许 GitHub 合集整条被过滤' : ''}`,
    );
  }
  for (const warning of result.warnings) console.warn(`[validate] 警告：${warning}`);
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`[validate] 错误：${error}`);
    console.error(`[validate] 未通过，共 ${result.errors.length} 项错误`);
    process.exitCode = 1;
  } else {
    console.log('[validate] 校验通过');
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  runCli().catch((error) => {
    console.error(`[validate] 失败：${error?.message || String(error)}`);
    process.exitCode = 1;
  });
}
