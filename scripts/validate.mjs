#!/usr/bin/env node
/**
 * Validate a generated daily report before it can be committed together with
 * the dedupe state. The checks cover structure, provenance, count arithmetic,
 * duplicate raw items and basic Chinese "chewing" depth — not editorial taste.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_H2 = [
  '今日速览',
  'AI 前沿动态',
  'GitHub AI 项目 Top 20',
  'AI 论文精选',
  '多语言技术社区观察',
  '今日观察',
];
export const LANGUAGE_HEADINGS = [
  { id: 'zh', title: '中文社区' },
  { id: 'en', title: '英语社区' },
  { id: 'ja', title: '日语社区' },
  { id: 'ko', title: '韩语社区' },
];
export const REQUIRED_LANGS = LANGUAGE_HEADINGS;
export const TOTAL_SELECTION_LIMIT = 100;
export const GLANCE_MIN_ENTRIES = 3;
export const GLANCE_MAX_ENTRIES = 8;
export const FRONTIER_MIN_CHINESE = 60;
export const PAPER_MIN_CHINESE = 85;
export const COMMUNITY_ENTRY_MIN_CHINESE = 30;
export const OBSERVATION_MIN_CHINESE = 60;
export const GITHUB_DESCRIPTION_MIN_CHINESE = 20;
export const LENGTH_TARGET_MIN = 8000;
export const LENGTH_TARGET_MAX = 16000;
export const LENGTH_HARD_MIN = 5500;
export const LENGTH_HARD_MAX = 22000;
export const FRONTIER_LABELS = ['核心内容：', '为什么值得看：'];
export const PAPER_LABELS = ['研究问题：', '方法核心：', '主要结论：', '局限与注意：'];
export const PAPER_OPTIONAL_LABELS = ['值得关注：'];
const TABLE_HEADER = ['#', '项目', 'Stars', '语言', '是什么/为什么值得看', '榜单依据'];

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

function headingMatch(line) {
  const match = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
  if (!match) return null;
  return { level: match[1].length, title: match[2].trim() };
}

function normalizeCell(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalizeHeader(value) {
  return normalizeCell(value).replace(/\s+/g, '');
}

function splitTableRow(line) {
  const text = line.trim();
  const chunks = [];
  let current = '';
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\') {
      current += char;
      escaped = true;
      continue;
    }
    if (char === '|') {
      chunks.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  chunks.push(current);
  let cells = chunks.map((cell) => normalizeCell(cell));
  if (text.startsWith('|')) cells = cells.slice(1);
  if (text.endsWith('|')) cells = cells.slice(0, -1);
  return cells.map((cell) => cell.replace(/\\\|/g, '|'));
}

function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, '')));
}

function sectionAt(lines, headingIndex, maxLevel) {
  let end = lines.length;
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const heading = headingMatch(lines[index]);
    if (heading && heading.level <= maxLevel) {
      end = index;
      break;
    }
  }
  return { text: lines.slice(headingIndex + 1, end).join('\n').trim(), start: headingIndex + 1, end };
}

function extractUrls(text) {
  const matches = String(text || '').match(/https?:\/\/[^\s<>"')]+/g) || [];
  return matches
    .map((url) =>
      url
        .replace(/&amp;/g, '&')
        .replace(/[)\]）】」』，。；：、,.!?*`_]+$/g, '')
        .replace(/[.;:]+$/g, ''),
    )
    .filter(Boolean);
}

function normalizeUrlForCheck(value) {
  try {
    const url = new URL(value);
    url.hash = '';
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.+|fbclid|gclid|mc_cid|mc_eid)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString();
  } catch {
    return String(value || '').trim();
  }
}

function countUrls(text) {
  return extractUrls(text).length;
}

function countChinese(text) {
  return (String(text).match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
}

function countSentences(text) {
  return (String(text).match(/[。！？!?]+/g) || []).length;
}

function digitsOnly(value) {
  return String(value || '').replace(/[^\d]/g, '');
}

function stripEmphasis(value) {
  return String(value || '').replace(/\*\*|__/g, '');
}

function hasMeaningfulContent(text) {
  const remainder = stripEmphasis(text)
    .replace(/[*_`>#\-\s\u3000]/g, '')
    .replace(/[。；;，,、.!！?？：:…—\-()（）【】\[\]「」『』“”‘’"']/g, '');
  return remainder.length > 0;
}

function listItemMatch(line) {
  return line.match(/^\s*(?:[-*+]|\d+[.、)])\s+(.*)$/);
}

/**
 * Split a section/subsection into list entries. Continuation lines belong to
 * the preceding list item; blank lines do not start a new entry.
 */
function parseListEntries(text) {
  const entries = [];
  let current = null;
  for (const line of String(text || '').split('\n')) {
    const match = listItemMatch(line);
    if (match) {
      if (current) entries.push(current);
      current = { text: match[1].trim() };
    } else if (current && line.trim()) {
      current.text += `\n${line.trim()}`;
    }
  }
  if (current) entries.push(current);
  return entries;
}

function isPlaceholderEntry(entry) {
  return countUrls(entry.text) === 0 && /本次抓取暂无可用条目|本次抓取没有可用条目/.test(entry.text);
}

function normalizeLabelLine(line) {
  return stripEmphasis(line.replace(/^\s*(?:[-*+]\s+)?/, '')).trimEnd();
}

/**
 * Require source and time fields in a single independent source line, e.g.
 * `来源：Hacker News ｜ 时间：2026-12-30 ｜ 热度：...`.
 */
function validateSourceLine(entryText, prefix, errors) {
  const lines = String(entryText || '').split('\n');
  let sourceLine = null;
  for (const rawLine of lines) {
    const cleaned = normalizeLabelLine(rawLine).trim();
    if (cleaned.startsWith('来源：')) {
      sourceLine = cleaned;
      break;
    }
  }
  if (!sourceLine) {
    errors.push(
      `${prefix}缺少来源行（须独立成行，以“来源：”开头并同时写明来源名与时间标签，例如“来源：Hacker News ｜ 时间：2026-12-30”）`,
    );
    return;
  }
  const after = sourceLine.slice('来源：'.length).trim();
  const timeMatch = after.match(/(?:时间|日期)[：:]\s*([^｜|]+)/);
  const separatorIndex = after.search(/[｜|]/);
  const timeIndex = timeMatch ? after.indexOf(timeMatch[0]) : -1;
  let sourceName = after;
  if (separatorIndex !== -1) sourceName = after.slice(0, separatorIndex);
  else if (timeIndex !== -1) sourceName = after.slice(0, timeIndex);
  sourceName = sourceName.trim();
  if (!sourceName || /^(?:时间|日期)[：:]?$/.test(sourceName)) {
    errors.push(`${prefix}来源行缺少来源名：${sourceLine.slice(0, 100)}`);
  }
  if (!timeMatch || !timeMatch[1].trim()) {
    errors.push(`${prefix}来源行缺少时间标签（须含“时间：…”或“日期：…”且值非空）`);
  }
}

/**
 * Find fixed labels that start their own line (optionally after a list marker
 * and emphasis markers) and return each label's body content. Bold markers are
 * tolerated, but the fixed Chinese colon is not.
 */
function extractLabeledFields(entryText, requiredLabels, optionalLabels, prefix, errors) {
  const allLabels = [...requiredLabels, ...optionalLabels];
  const lines = String(entryText || '').split('\n');
  const lineInfo = lines.map((rawLine, lineIndex) => {
    const cleaned = normalizeLabelLine(rawLine);
    let matchedLabel = null;
    for (const label of allLabels) {
      if (cleaned.trimStart().startsWith(label)) {
        matchedLabel = label;
        break;
      }
    }
    return { rawLine: cleaned, lineIndex, matchedLabel };
  });

  const fields = {};
  for (const label of requiredLabels) {
    const firstLine = lineInfo.find((info) => info.matchedLabel === label);
    if (!firstLine) {
      const appearsInline = stripEmphasis(String(entryText || '')).includes(label);
      if (appearsInline) {
        errors.push(`${prefix}“${label}”标签必须独立成行（行首除列表符号/加粗外不接其他文字）`);
      } else {
        errors.push(`${prefix}缺少必填标签“${label}”`);
      }
      fields[label] = '';
      continue;
    }
    const contentParts = [
      firstLine.rawLine.slice(firstLine.rawLine.indexOf(label) + label.length),
    ];
    for (let index = firstLine.lineIndex + 1; index < lines.length; index += 1) {
      const info = lineInfo[index];
      if (info.matchedLabel) break;
      const rawCleaned = normalizeLabelLine(lines[index]).trim();
      if (rawCleaned.startsWith('来源：')) break;
      contentParts.push(lines[index]);
    }
    const content = contentParts
      .join('\n')
      .replace(/^\s*(?:[-*+]\s+)?/gm, '')
      .replace(/\*\*|__/g, '')
      .trim();
    fields[label] = content;
    if (!hasMeaningfulContent(content)) {
      errors.push(`${prefix}“${label}”后缺少完整内容`);
    }
  }
  return fields;
}

/**
 * Parse top-level numbered entries. The heading must have the exact form
 * `N. [中文标题](原文链接)` and numbering must run 1..N.
 */
function parseNumberedEntries(sectionText, sectionLabel, errors) {
  const lines = String(sectionText || '').split('\n');
  const starts = [];
  lines.forEach((line, index) => {
    const match = line.match(/^(\d+)\.\s+\S/);
    if (match) starts.push({ index, rawNumber: match[1] });
  });
  const entries = [];
  starts.forEach((start, index) => {
    const ordinal = index + 1;
    const end = index + 1 < starts.length ? starts[index + 1].index : lines.length;
    const entryLines = lines.slice(start.index, end);
    const headingLine = entryLines[0];
    const exact = headingLine.match(/^(\d+)\.\s+\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)\s*$/);
    let title = '';
    let primaryUrl = '';
    if (exact) {
      title = exact[2].trim();
      primaryUrl = exact[3];
    } else {
      errors.push(
        `${sectionLabel}第 ${ordinal} 条标题行必须为“数字. [中文标题](原文链接)”格式（顶层编号行），当前为：${headingLine.trim().slice(0, 100)}`,
      );
      const loose = headingLine.match(/^(\d+)\.\s+\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/);
      if (loose) {
        title = loose[2].trim();
        primaryUrl = loose[3];
      } else {
        title = headingLine
          .replace(/^\d+\.\s*/, '')
          .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
          .trim();
        primaryUrl = extractUrls(headingLine)[0] || '';
      }
    }
    if (Number(start.rawNumber) !== ordinal) {
      errors.push(`${sectionLabel}编号必须从 1 开始依次递增，第 ${ordinal} 条实际编号为 ${start.rawNumber}`);
    }
    if (title && countChinese(title) === 0) {
      errors.push(`${sectionLabel}第 ${ordinal} 条标题必须为中文标题，当前为：${title}`);
    }
    const body = entryLines.slice(1).join('\n').trim();
    entries.push({
      ordinal,
      rawNumber: start.rawNumber,
      title,
      primaryUrl,
      headingLine,
      body,
      entryText: entryLines.join('\n').trim(),
    });
  });
  return entries;
}

function describeRawItem(item) {
  if (!item) return '未知 raw 条目';
  const title = item.item?.title ? `《${String(item.item.title).slice(0, 40)}》` : '';
  return `${item.group}[${item.index + 1}]${title}${item.item?.url ? ` (${item.item.url})` : ''}`;
}

/**
 * @param {string} reportText full report markdown
 * @param {{ date: string, raw: any }} options
 * @returns {{ errors: string[], warnings: string[], stats: Record<string, any> }}
 */
export function validateReport(reportText, { date, raw }) {
  const errors = [];
  const warnings = [];
  const stats = {};
  const normalized = String(reportText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return { errors: ['报告内容为空'], warnings, stats };
  }
  const lines = normalized.split('\n');
  const nonEmpty = lines.map((line, index) => ({ line, index })).filter((entry) => entry.line.trim());
  if (nonEmpty.length === 0) {
    return { errors: ['报告内容为空'], warnings, stats };
  }

  if (!/^# AI 每日简报｜\d{4}-\d{2}-\d{2}$/.test(nonEmpty[0].line.trim())) {
    errors.push(`首行必须是“# AI 每日简报｜${date}”，当前为：${nonEmpty[0].line.trim().slice(0, 80)}`);
  } else if (nonEmpty[0].line.trim() !== `# AI 每日简报｜${date}`) {
    errors.push(`日报日期与目标日期 ${date} 不一致`);
  }
  if (normalized.includes('```')) errors.push('报告含有代码围栏（```），不符合纯 Markdown 正文要求');
  if (normalized.includes('YYYY-MM-DD')) errors.push('报告仍含占位日期 YYYY-MM-DD');

  const headings = lines
    .map((line, index) => ({ index, heading: headingMatch(line) }))
    .filter((entry) => entry.heading);
  const h1s = headings.filter((entry) => entry.heading.level === 1);
  if (h1s.length !== 1) errors.push(`一级标题应恰好 1 个，实际为 ${h1s.length} 个`);

  const h2Entries = headings.filter((entry) => entry.heading.level === 2);
  const h2Titles = h2Entries.map((entry) => entry.heading.title);
  stats.h2Titles = h2Titles;
  if (JSON.stringify(h2Titles) !== JSON.stringify(REQUIRED_H2)) {
    errors.push(`二级标题必须依次为：${REQUIRED_H2.join(' / ')}；当前为：${h2Titles.join(' / ') || '无'}`);
  }

  const sections = {};
  for (const title of REQUIRED_H2) {
    const entry = h2Entries.find((item) => item.heading.title === title);
    if (!entry) {
      errors.push(`缺少二级标题：## ${title}`);
      sections[title] = '';
      continue;
    }
    const section = sectionAt(lines, entry.index, 2);
    sections[title] = section.text;
    if (!section.text.trim()) errors.push(`章节为空：## ${title}`);
  }

  const h2Ranges = h2Entries.map((entry, index) => ({
    title: entry.heading.title,
    start: entry.index,
    end: index + 1 < h2Entries.length ? h2Entries[index + 1].index : lines.length,
  }));
  const h2ScopeFor = (lineIndex) =>
    h2Ranges.find((range) => lineIndex > range.start && lineIndex < range.end)?.title ?? null;

  // H3 is reserved for the four language sub-sections; H4+ is never allowed.
  for (const entry of headings) {
    if (entry.heading.level >= 4) {
      errors.push(`不允许四级及以上标题：${lines[entry.index].trim().slice(0, 80)}`);
    }
    if (entry.heading.level !== 3) continue;
    const scope = h2ScopeFor(entry.index);
    if (scope !== '多语言技术社区观察') {
      errors.push(
        `三级标题只能用于“多语言技术社区观察”的四个语种小节；位置不当的标题：### ${entry.heading.title}`,
      );
    }
  }

  // --- raw material index: every URL must map back to a collected raw item ---
  const rawFrontier = Array.isArray(raw?.frontier) ? raw.frontier : [];
  const rawGitHub = Array.isArray(raw?.githubTop20) ? raw.githubTop20 : [];
  const rawPapers = Array.isArray(raw?.papers) ? raw.papers : [];
  const rawItems = [];
  const rawItemByKey = new Map();
  const rawKeyByUrl = new Map();
  const addRawGroup = (group, items) => {
    items.forEach((item, index) => {
      const key = `${group}:${index}`;
      const urls = new Set();
      for (const candidate of [item?.url, item?.discussionUrl]) {
        if (!candidate) continue;
        const normalizedUrl = normalizeUrlForCheck(candidate);
        urls.add(normalizedUrl);
        if (!rawKeyByUrl.has(normalizedUrl)) rawKeyByUrl.set(normalizedUrl, new Set());
        rawKeyByUrl.get(normalizedUrl).add(key);
      }
      const meta = {
        key,
        group,
        index,
        item,
        urls,
        title: item?.title || '',
        lang: item?.lang || '',
      };
      rawItems.push(meta);
      rawItemByKey.set(key, meta);
    });
  };
  addRawGroup('frontier', rawFrontier);
  addRawGroup('github', rawGitHub);
  addRawGroup('papers', rawPapers);
  const allowedUrls = new Set(rawKeyByUrl.keys());
  const rawKeysForUrl = (url) => rawKeyByUrl.get(normalizeUrlForCheck(url)) || new Set();

  const reportUrls = extractUrls(normalized);
  const unknownUrls = [
    ...new Set(reportUrls.filter((url) => !allowedUrls.has(normalizeUrlForCheck(url)))),
  ];
  if (unknownUrls.length) {
    errors.push(
      `报告含材料之外的链接（可能编造或改写）：${unknownUrls.slice(0, 5).join(' , ')}${unknownUrls.length > 5 ? ' …' : ''}`,
    );
  }
  stats.urlCount = reportUrls.length;
  stats.unknownUrlCount = unknownUrls.length;

  // Selected entries across the four counted sections; used for raw-item dedupe.
  const selectedEntries = [];
  const addSelectedEntry = (label, text) => {
    selectedEntries.push({ label, text, urls: [...new Set(extractUrls(text).map(normalizeUrlForCheck))] });
  };

  // --- quick look: 3-8 index bullets, each linked; index is not counted in 100 ---
  const glanceSection = sections['今日速览'] || '';
  const glanceEntries = parseListEntries(glanceSection);
  const glanceLinks = countUrls(glanceSection);
  stats.glanceEntries = glanceEntries.length;
  stats.glanceLinks = glanceLinks;
  if (glanceEntries.length < GLANCE_MIN_ENTRIES || glanceEntries.length > GLANCE_MAX_ENTRIES) {
    errors.push(
      `今日速览必须有 ${GLANCE_MIN_ENTRIES}–${GLANCE_MAX_ENTRIES} 条索引式要点，当前 ${glanceEntries.length} 条`,
    );
  }
  glanceEntries.forEach((entry, index) => {
    if (countUrls(entry.text) < 1) {
      errors.push(`今日速览第 ${index + 1} 条至少应有 1 个材料链接`);
    }
  });
  if (glanceLinks < 3) {
    errors.push(`今日速览的原文链接过少（至少 3 个，当前 ${glanceLinks} 个）`);
  }

  // --- frontier: numbered entries, each source + time + two independent labels ---
  const frontierSection = sections['AI 前沿动态'] || '';
  const frontierParsedEntries = parseNumberedEntries(frontierSection, 'AI 前沿动态', errors);
  const frontierEntries = frontierParsedEntries.length;
  frontierParsedEntries.forEach((entry) => {
    const prefix = `AI 前沿动态第 ${entry.ordinal} 条`;
    validateSourceLine(entry.entryText, prefix, errors);
    const fields = extractLabeledFields(entry.entryText, FRONTIER_LABELS, [], prefix, errors);
    const chinese = countChinese((fields['核心内容：'] || '') + (fields['为什么值得看：'] || ''));
    if (chinese < FRONTIER_MIN_CHINESE) {
      errors.push(
        `${prefix}核心字段过短（“核心内容：”+“为什么值得看：”共 ${chinese} 个汉字，至少 ${FRONTIER_MIN_CHINESE}，不含原标题）`,
      );
    }
    addSelectedEntry(prefix, entry.entryText);
  });
  stats.frontierEntries = frontierEntries;
  stats.frontierLinks = countUrls(frontierSection);

  // --- GitHub table: every supplied project, in order, exactly once ---
  const githubSection = sections['GitHub AI 项目 Top 20'] || '';
  const tableLines = githubSection
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('|'));
  const tableRows = tableLines.map((line) => ({ line, cells: splitTableRow(line) }));
  const headerIndex = tableRows.findIndex((row) => row.cells.some((cell) => normalizeHeader(cell) === '#'));
  let githubRows = [];
  let headerCells = [];
  if (headerIndex === -1) {
    errors.push('GitHub 项目章节缺少 Markdown 表格');
  } else {
    headerCells = tableRows[headerIndex].cells;
    const normalizedHeader = headerCells.map(normalizeHeader);
    if (JSON.stringify(normalizedHeader) !== JSON.stringify(TABLE_HEADER)) {
      errors.push(
        `GitHub 表格列必须为：${TABLE_HEADER.join(' | ')}；当前为：${headerCells.join(' | ')}`,
      );
    }
    const rest = tableRows.slice(headerIndex + 1);
    const separator = rest.find((row) => isSeparatorRow(row.cells));
    if (!separator) errors.push('GitHub 表格缺少表头分隔行');
    githubRows = rest.filter((row) => !isSeparatorRow(row.cells)).filter((row) => row.cells.some(Boolean));
  }
  stats.githubRows = githubRows.length;
  stats.githubExpected = rawGitHub.length;
  if (githubRows.length !== rawGitHub.length) {
    errors.push(
      `GitHub 表格必须恰好覆盖材料中的 ${rawGitHub.length} 个项目，当前 ${githubRows.length} 行`,
    );
  }
  const maxCompare = Math.min(githubRows.length, rawGitHub.length);
  for (let index = 0; index < maxCompare; index += 1) {
    const cells = githubRows[index].cells;
    const expected = rawGitHub[index];
    if (cells.length !== 6) {
      errors.push(`GitHub 表格第 ${index + 1} 行应有 6 列，实际 ${cells.length} 列`);
      continue;
    }
    if (cells[0] !== String(index + 1)) {
      errors.push(`GitHub 表格第 ${index + 1} 行的序号应为 ${index + 1}，当前为“${cells[0]}”`);
    }
    const expectedUrl = String(expected?.url || '').replace(/\/+$/, '');
    if (
      !cells[1].includes(expectedUrl) ||
      !cells[1].toLowerCase().includes(String(expected?.title || '').toLowerCase())
    ) {
      errors.push(
        `GitHub 表格第 ${index + 1} 行应链接到 ${expected?.title || expected?.url}，链接或项目名不符`,
      );
    }
    const starsExpected = digitsOnly(expected?.stars);
    if (starsExpected && digitsOnly(cells[2]) !== starsExpected) {
      errors.push(
        `GitHub 表格第 ${index + 1} 行 ${expected?.title} 的 Stars 应为 ${expected?.stars}，当前为“${cells[2]}”`,
      );
    }
    if (expected?.language && !cells[3].includes(expected.language)) {
      errors.push(
        `GitHub 表格第 ${index + 1} 行 ${expected?.title} 的语言应为 ${expected.language}，当前为“${cells[3]}”`,
      );
    }
    const descriptionChinese = countChinese(cells[4]);
    if (descriptionChinese < GITHUB_DESCRIPTION_MIN_CHINESE) {
      errors.push(
        `GitHub 表格第 ${index + 1} 行“是什么 / 为什么值得看”描述过短（中文字符 ${descriptionChinese}，至少 ${GITHUB_DESCRIPTION_MIN_CHINESE}，需说明项目是什么/为什么值得看）`,
      );
    }
    if (!cells[5].includes(String(expected?.basis || ''))) {
      errors.push(
        `GitHub 表格第 ${index + 1} 行的榜单依据应保留“${expected?.basis}”，当前为“${cells[5]}”`,
      );
    }
  }
  if (new Set(githubRows.map((row) => row.cells[1])).size !== githubRows.length) {
    warnings.push('GitHub 表格中存在重复的项目单元格，请检查是否重复同一项目');
  }
  githubRows.forEach((row, index) => {
    addSelectedEntry(`GitHub 表格第 ${index + 1} 行`, row.line);
  });

  // --- papers: numbered entries, four independent labels + source/time ---
  const papersSection = sections['AI 论文精选'] || '';
  const paperParsedEntries = parseNumberedEntries(papersSection, 'AI 论文精选', errors);
  const paperEntries = paperParsedEntries.length;
  paperParsedEntries.forEach((entry) => {
    const prefix = `AI 论文精选第 ${entry.ordinal} 条`;
    if (entry.primaryUrl) {
      const keys = rawKeysForUrl(entry.primaryUrl);
      const fromPapers = [...keys].some((key) => rawItemByKey.get(key)?.group === 'papers');
      if (!fromPapers) {
        errors.push(`${prefix}主链接必须来自当日 raw.papers 材料：${entry.primaryUrl}`);
      }
    }
    validateSourceLine(entry.entryText, prefix, errors);
    const fields = extractLabeledFields(entry.entryText, PAPER_LABELS, PAPER_OPTIONAL_LABELS, prefix, errors);
    const chinese = countChinese(PAPER_LABELS.map((label) => fields[label] || '').join(''));
    if (chinese < PAPER_MIN_CHINESE) {
      errors.push(
        `${prefix}四个必填字段内容过短（共 ${chinese} 个汉字，至少 ${PAPER_MIN_CHINESE}，不含原标题与来源行）`,
      );
    }
    addSelectedEntry(prefix, entry.entryText);
  });
  stats.paperEntries = paperEntries;
  stats.paperLinks = countUrls(papersSection);

  // --- community by language: only H3 sub-sections; all URLs same-lang raw frontier ---
  const communityEntry = h2Entries.find((entry) => entry.heading.title === '多语言技术社区观察');
  const languageLinks = {};
  const languageEntries = {};
  let communityEntries = 0;
  if (communityEntry) {
    const communityStart = communityEntry.index;
    let communityEnd = lines.length;
    for (let index = communityStart + 1; index < lines.length; index += 1) {
      const heading = headingMatch(lines[index]);
      if (heading && heading.level <= 2) {
        communityEnd = index;
        break;
      }
    }
    const subEntries = [];
    for (let index = communityStart + 1; index < communityEnd; index += 1) {
      const heading = headingMatch(lines[index]);
      if (heading && heading.level === 3) subEntries.push({ index, title: heading.title });
    }
    const expectedTitles = LANGUAGE_HEADINGS.map((lang) => lang.title);
    const actualTitles = subEntries.map((entry) => entry.title);
    if (JSON.stringify(actualTitles) !== JSON.stringify(expectedTitles)) {
      errors.push(
        `多语言技术社区观察的三级标题必须依次为：${expectedTitles.join(' / ')}；当前为：${actualTitles.join(' / ') || '无'}`,
      );
    }
    for (const lang of LANGUAGE_HEADINGS) {
      const index = subEntries.findIndex((entry) => entry.title === lang.title);
      if (index === -1) continue;
      const start = subEntries[index].index;
      const end = index + 1 < subEntries.length ? subEntries[index + 1].index : communityEnd;
      const text = lines.slice(start + 1, end).join('\n').trim();
      if (!text) errors.push(`社区小节为空：### ${lang.title}`);
      const linkCount = countUrls(text);
      languageLinks[lang.id] = linkCount;
      const expectedCount = rawFrontier.filter((item) => item.lang === lang.id).length;

      const parsed = parseListEntries(text);
      const contentEntries = parsed.filter((entry) => !isPlaceholderEntry(entry));
      const entryCount = contentEntries.length;
      languageEntries[lang.id] = entryCount;
      communityEntries += entryCount;
      if (expectedCount === 0) {
        if (!/本次抓取暂无可用条目/.test(text)) {
          warnings.push(`${lang.title} 当日材料中没有该语言条目，建议明确写“本次抓取暂无可用条目”`);
        }
      } else if (entryCount < 1) {
        errors.push(
          `${lang.title}至少应有 1 条列表条目（材料有 ${expectedCount} 条该语种 raw.frontier 条目，当前 ${entryCount} 条，目标至少 1 条）`,
        );
      }
      contentEntries.forEach((entry, entryIndex) => {
        const prefix = `多语言技术社区观察·${lang.title}第 ${entryIndex + 1} 条`;
        const urls = [...new Set(extractUrls(entry.text).map(normalizeUrlForCheck))];
        if (urls.length === 0) {
          errors.push(`${prefix}缺少原文链接`);
        }
        for (const url of urls) {
          const keys = rawKeysForUrl(url);
          const sameLangFrontier = [...keys].some((key) => {
            const item = rawItemByKey.get(key);
            return item?.group === 'frontier' && item.lang === lang.id;
          });
          if (!sameLangFrontier) {
            errors.push(
              `${prefix}的链接不属于本语种 raw.frontier 材料（${lang.title}只能使用 lang=${lang.id} 的 raw.frontier URL）：${url}`,
            );
          }
        }
        const chinese = countChinese(entry.text);
        if (chinese < COMMUNITY_ENTRY_MIN_CHINESE) {
          errors.push(
            `${prefix}内容过短（中文字符 ${chinese}，至少 ${COMMUNITY_ENTRY_MIN_CHINESE}，需包含中文标题/主题、要点与价值，不能只贴标题）`,
          );
        }
        addSelectedEntry(prefix, entry.text);
      });
    }
  }
  stats.languageLinks = languageLinks;
  stats.languageEntries = languageEntries;
  stats.communityEntries = communityEntries;

  // --- closing analysis: one short paragraph, 3-5 sentences, no new facts/links ---
  let observationSection = sections['今日观察'] || '';
  const dataNoteOffset = observationSection.search(/^>\s*数据说明：/m);
  if (dataNoteOffset !== -1) observationSection = observationSection.slice(0, dataNoteOffset).trim();
  const observationChinese = countChinese(observationSection);
  const observationSentences = countSentences(observationSection);
  stats.observationChinese = observationChinese;
  stats.observationSentences = observationSentences;
  if (observationChinese < OBSERVATION_MIN_CHINESE) {
    errors.push(
      `今日观察过短（中文字符 ${observationChinese}，至少 ${OBSERVATION_MIN_CHINESE}，需用 3–5 句分析串起主线）`,
    );
  }
  if (observationSentences < 3 || observationSentences > 5) {
    errors.push(
      `今日观察必须为 3–5 句分析（当前检测到 ${observationSentences} 个句末标点，需合并或补足为 3–5 句）`,
    );
  }

  // --- total count arithmetic: targetTotal = min(100, raw total); quick look excluded ---
  const rawTotal = rawFrontier.length + rawGitHub.length + rawPapers.length;
  const targetTotal = Math.min(TOTAL_SELECTION_LIMIT, rawTotal);
  const totalSelected = frontierEntries + githubRows.length + paperEntries + communityEntries;
  stats.rawTotal = rawTotal;
  stats.targetTotal = targetTotal;
  stats.totalSelected = totalSelected;
  if (totalSelected !== targetTotal) {
    errors.push(
      `精选条目总数必须严格等于目标 ${targetTotal} 条（min(${TOTAL_SELECTION_LIMIT}, raw 共 ${rawTotal} 条 = 前沿 ${rawFrontier.length} + GitHub ${rawGitHub.length} + 论文 ${rawPapers.length})），当前合计 ${totalSelected} 条（前沿 ${frontierEntries} + GitHub ${githubRows.length} + 论文 ${paperEntries} + 社区 ${communityEntries}）；今日速览不计入`,
    );
  }

  // --- raw item ownership, URL duplicate and shortfall coverage ---
  const rawOwner = new Map();
  const urlOwner = new Map();
  let usedRawKeys = new Set();
  for (const entry of selectedEntries) {
    const entryRawKeys = new Set();
    for (const url of entry.urls) {
      for (const key of rawKeysForUrl(url)) entryRawKeys.add(key);
    }
    if (entryRawKeys.size === 0) {
      errors.push(`“${entry.label}”没有引用任何当日 raw 条目链接`);
    }
    for (const key of entryRawKeys) {
      if (rawOwner.has(key)) {
        errors.push(
          `同一条 raw 条目被多个选中条目重复计数（${rawOwner.get(key).label} 与 ${entry.label}）：${describeRawItem(rawItemByKey.get(key))}`,
        );
      } else {
        rawOwner.set(key, entry);
      }
    }
    for (const url of entry.urls) {
      if (urlOwner.has(url)) {
        errors.push(`跨条目重复使用主链接：${url}（${urlOwner.get(url)} 与 ${entry.label}）`);
      } else {
        urlOwner.set(url, entry.label);
      }
    }
    usedRawKeys = new Set([...usedRawKeys, ...entryRawKeys]);
  }
  if (targetTotal < TOTAL_SELECTION_LIMIT) {
    const missingRaw = rawItems.filter((item) => !usedRawKeys.has(item.key));
    if (missingRaw.length > 0) {
      errors.push(
        `当日候选不足 ${TOTAL_SELECTION_LIMIT} 条（raw 共 ${rawItems.length} 条），必须全部收录；当前遗漏 ${missingRaw.length} 条 raw 条目：${missingRaw
          .slice(0, 5)
          .map(describeRawItem)
          .join('、')}${missingRaw.length > 5 ? ' …' : ''}`,
      );
    }
  }
  stats.coveredRawItems = usedRawKeys.size;

  // --- closing data note ---
  const lastLine = nonEmpty[nonEmpty.length - 1].line.trim();
  if (!lastLine.startsWith('> 数据说明：')) {
    errors.push('最后一行必须是以“> 数据说明：”开头的数据说明');
  } else {
    if (!lastLine.includes(date)) errors.push(`数据说明未写明报告日期 ${date}`);
    if (!/来源|抓取/.test(lastLine)) warnings.push('数据说明建议写明抓取成功/失败的来源情况');
    const totalMatch = lastLine.match(/共精选\s*(\d+)\s*条/);
    if (totalMatch) {
      const notedTotal = Number(totalMatch[1]);
      if (notedTotal !== totalSelected) {
        errors.push(
          `数据说明写“共精选 ${notedTotal} 条”，但实际统计选中 ${totalSelected} 条（前沿 ${frontierEntries} + GitHub ${githubRows.length} + 论文 ${paperEntries} + 社区 ${communityEntries}）`,
        );
      }
    } else if (targetTotal < TOTAL_SELECTION_LIMIT) {
      warnings.push(
        `候选不足 100 条，建议在数据说明写明“共精选 ${totalSelected} 条”及实际收录情况`,
      );
    }
    if (targetTotal < TOTAL_SELECTION_LIMIT && !/(不足|实际|全部|候选)/.test(lastLine)) {
      warnings.push('候选不足 100 条时，数据说明建议写明按实际数量收录（未凑数）的情况');
    }
  }

  // --- length guard: hard 5,500-22,000 Chinese chars; target 8,000-16,000 ---
  const chineseCount = countChinese(normalized);
  stats.chineseChars = chineseCount;
  stats.totalChars = normalized.length;
  if (chineseCount < LENGTH_HARD_MIN) {
    errors.push(
      `报告正文过短（中文字符 ${chineseCount}，硬下限 ${LENGTH_HARD_MIN}，目标 ${LENGTH_TARGET_MIN}–${LENGTH_TARGET_MAX}，硬上限 ${LENGTH_HARD_MAX}）`,
    );
  }
  if (chineseCount > LENGTH_HARD_MAX) {
    errors.push(
      `报告正文过长（中文字符 ${chineseCount}，目标 ${LENGTH_TARGET_MIN}–${LENGTH_TARGET_MAX}，硬上限 ${LENGTH_HARD_MAX}）`,
    );
  } else if (chineseCount < LENGTH_TARGET_MIN || chineseCount > LENGTH_TARGET_MAX) {
    warnings.push(
      `中文字符数 ${chineseCount} 不在建议区间 ${LENGTH_TARGET_MIN}–${LENGTH_TARGET_MAX} 内（硬限 ${LENGTH_HARD_MIN}–${LENGTH_HARD_MAX}）`,
    );
  }

  return { errors, warnings, stats };
}

async function runCli() {
  const date = process.env.REPORT_DATE || reportDateIn(process.env.NEWS_TIMEZONE || 'Asia/Shanghai');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`REPORT_DATE 必须是 YYYY-MM-DD，当前为：${date}`);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const outputName = `${date.replaceAll('-', '_')}.md`;
  const reportPath = path.join(root, outputName);
  const rawPath = path.join(root, 'raw', date, 'raw.json');
  const [report, rawText] = await Promise.all([
    fs.readFile(reportPath, 'utf8').catch((error) => {
      throw new Error(`读取报告失败（${reportPath}）：${error.message}`);
    }),
    fs.readFile(rawPath, 'utf8').catch((error) => {
      throw new Error(`读取原始材料失败（${rawPath}）：${error.message}`);
    }),
  ]);
  const raw = JSON.parse(rawText);
  const result = validateReport(report, { date, raw });
  console.log(
    `[validate] ${outputName}: 中文字符=${result.stats.chineseChars ?? 0}, 链接=${result.stats.urlCount ?? 0}, 总精选=${result.stats.totalSelected ?? 0}/${result.stats.targetTotal ?? 0}, 速览=${result.stats.glanceEntries ?? 0}条/链接${result.stats.glanceLinks ?? 0}, 前沿=${result.stats.frontierEntries ?? 0}条/链接${result.stats.frontierLinks ?? 0}, GitHub=${result.stats.githubRows ?? 0}/${result.stats.githubExpected ?? 0}, 论文=${result.stats.paperEntries ?? 0}条/链接${result.stats.paperLinks ?? 0}, 社区=${result.stats.communityEntries ?? 0}条(语种条目=${JSON.stringify(result.stats.languageEntries || {})}, 语种链接=${JSON.stringify(result.stats.languageLinks || {})}), raw覆盖=${result.stats.coveredRawItems ?? 0}/${result.stats.rawTotal ?? 0}`,
  );
  for (const warning of result.warnings) console.warn(`[validate] 警告：${warning}`);
  if (result.errors.length) {
    for (const error of result.errors) console.error(`[validate] 错误：${error}`);
    console.error(`[validate] 未通过，共 ${result.errors.length} 项错误`);
    process.exitCode = 1;
  } else {
    console.log('[validate] 通过');
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  runCli().catch((error) => {
    console.error(`[validate] 失败：${error?.message || error}`);
    process.exitCode = 1;
  });
}
