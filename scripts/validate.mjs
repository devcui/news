#!/usr/bin/env node
/**
 * Validate a generated daily report before it can be committed together with
 * the dedupe state. The checks are intentionally about structure, provenance
 * and completeness — not about grading editorial quality.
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
export const REQUIRED_LANGS = [
  { id: 'zh', title: '中文社区' },
  { id: 'en', title: '英语社区' },
  { id: 'ja', title: '日语社区' },
  { id: 'ko', title: '韩语社区' },
];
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

function countUrls(sectionText) {
  return extractUrls(sectionText).length;
}

function countChinese(text) {
  return (String(text).match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
}

function digitsOnly(value) {
  return String(value || '').replace(/[^\d]/g, '');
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

  // --- link provenance: every URL in the report must be one of today's collected URLs ---
  const rawGitHub = Array.isArray(raw?.githubTop20) ? raw.githubTop20 : [];
  const rawFrontier = Array.isArray(raw?.frontier) ? raw.frontier : [];
  const rawPapers = Array.isArray(raw?.papers) ? raw.papers : [];
  const allowedUrls = new Set();
  for (const item of [...rawFrontier, ...rawGitHub, ...rawPapers]) {
    if (item?.url) allowedUrls.add(normalizeUrlForCheck(item.url));
    if (item?.discussionUrl) allowedUrls.add(normalizeUrlForCheck(item.discussionUrl));
  }
  const reportUrls = extractUrls(normalized);
  const unknownUrls = [...new Set(reportUrls.filter((url) => !allowedUrls.has(normalizeUrlForCheck(url))))];
  if (unknownUrls.length) {
    errors.push(`报告含材料之外的链接（可能编造或改写）：${unknownUrls.slice(0, 5).join(' , ')}${unknownUrls.length > 5 ? ' …' : ''}`);
  }
  stats.urlCount = reportUrls.length;
  stats.unknownUrlCount = unknownUrls.length;

  // --- quick look: 5-8 items, at least three linked sources ---
  const glanceUrls = countUrls(sections['今日速览']);
  stats.glanceLinks = glanceUrls;
  if (glanceUrls < 3) errors.push(`今日速览的原文链接过少（至少 3 个，当前 ${glanceUrls} 个）`);

  // --- frontier ---
  const frontierLinks = countUrls(sections['AI 前沿动态']);
  stats.frontierLinks = frontierLinks;
  if (frontierLinks < 8) errors.push(`AI 前沿动态至少应有 8 条带链接的内容，当前 ${frontierLinks} 个链接`);
  if (frontierLinks > 40) warnings.push(`AI 前沿动态链接较多（${frontierLinks}），请确认是否超过 12 条`);

  // --- GitHub table: every supplied project, in order, exactly once ---
  const githubSection = sections['GitHub AI 项目 Top 20'] || '';
  const tableLines = githubSection.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('|'));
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
      errors.push(`GitHub 表格列必须为：${TABLE_HEADER.join(' | ')}；当前为：${headerCells.join(' | ')}`);
    }
    const rest = tableRows.slice(headerIndex + 1);
    const separator = rest.find((row) => isSeparatorRow(row.cells));
    if (!separator) errors.push('GitHub 表格缺少表头分隔行');
    githubRows = rest.filter((row) => !isSeparatorRow(row.cells)).filter((row) => row.cells.some(Boolean));
  }
  stats.githubRows = githubRows.length;
  stats.githubExpected = rawGitHub.length;
  if (githubRows.length !== rawGitHub.length) {
    errors.push(`GitHub 表格必须恰好覆盖材料中的 ${rawGitHub.length} 个项目，当前 ${githubRows.length} 行`);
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
    if (!cells[1].includes(expectedUrl) || !cells[1].toLowerCase().includes(String(expected?.title || '').toLowerCase())) {
      errors.push(`GitHub 表格第 ${index + 1} 行应链接到 ${expected?.title || expected?.url}，链接或项目名不符`);
    }
    const starsExpected = digitsOnly(expected?.stars);
    if (starsExpected && digitsOnly(cells[2]) !== starsExpected) {
      errors.push(`GitHub 表格第 ${index + 1} 行 ${expected?.title} 的 Stars 应为 ${expected?.stars}，当前为“${cells[2]}”`);
    }
    if (expected?.language && !cells[3].includes(expected.language)) {
      errors.push(`GitHub 表格第 ${index + 1} 行 ${expected?.title} 的语言应为 ${expected.language}，当前为“${cells[3]}”`);
    }
    if (normalizeCell(cells[4]).length < 8) {
      errors.push(`GitHub 表格第 ${index + 1} 行缺少“是什么 / 为什么值得看”的描述`);
    }
    if (!cells[5].includes(String(expected?.basis || ''))) {
      errors.push(`GitHub 表格第 ${index + 1} 行的榜单依据应保留“${expected?.basis}”，当前为“${cells[5]}”`);
    }
  }
  if (new Set(githubRows.map((row) => row.cells[1])).size !== githubRows.length) {
    warnings.push('GitHub 表格中存在重复的项目单元格，请检查是否重复同一项目');
  }

  // --- papers ---
  const paperLinks = countUrls(sections['AI 论文精选']);
  stats.paperLinks = paperLinks;
  if (paperLinks < 8) errors.push(`AI 论文精选至少应有 8 篇带链接的论文，当前 ${paperLinks} 个链接`);
  if (paperLinks > 15) warnings.push(`AI 论文精选链接较多（${paperLinks}），请确认是否超过 10 篇`);

  // --- community by language ---
  const communityEntry = h2Entries.find((entry) => entry.heading.title === '多语言技术社区观察');
  const languageLinks = {};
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
    const expectedTitles = REQUIRED_LANGS.map((lang) => lang.title);
    const actualTitles = subEntries.map((entry) => entry.title);
    if (JSON.stringify(actualTitles) !== JSON.stringify(expectedTitles)) {
      errors.push(`多语言技术社区观察的三级标题必须依次为：${expectedTitles.join(' / ')}；当前为：${actualTitles.join(' / ') || '无'}`);
    }
    for (const lang of REQUIRED_LANGS) {
      const index = subEntries.findIndex((entry) => entry.title === lang.title);
      if (index === -1) continue;
      const start = subEntries[index].index;
      const end = index + 1 < subEntries.length ? subEntries[index + 1].index : communityEnd;
      const text = lines.slice(start + 1, end).join('\n').trim();
      if (!text) errors.push(`社区小节为空：### ${lang.title}`);
      const linkCount = countUrls(text);
      languageLinks[lang.id] = linkCount;
      const expectedCount = rawFrontier.filter((item) => item.lang === lang.id).length;
      const requiredLinks = Math.min(2, expectedCount);
      if (expectedCount === 0) {
        if (!/本次抓取没有可用条目/.test(text)) {
          warnings.push(`${lang.title} 当日材料中没有该语言条目，建议明确写“本次抓取没有可用条目”`);
        }
      } else if (linkCount < requiredLinks) {
        errors.push(`${lang.title} 至少应有 ${requiredLinks} 条带链接的内容（材料有 ${expectedCount} 条，本小节 ${linkCount} 个链接）`);
      }
    }
  }
  stats.languageLinks = languageLinks;

  // --- closing data note ---
  const lastLine = nonEmpty[nonEmpty.length - 1].line.trim();
  if (!lastLine.startsWith('> 数据说明：')) {
    errors.push('最后一行必须是以“> 数据说明：”开头的数据说明');
  } else {
    if (!lastLine.includes(date)) errors.push(`数据说明未写明报告日期 ${date}`);
    if (!/来源|抓取/.test(lastLine)) warnings.push('数据说明建议写明抓取成功/失败的来源情况');
  }

  // --- length guard: target is 4,500–7,000 Chinese characters ---
  const chineseCount = countChinese(normalized);
  stats.chineseChars = chineseCount;
  stats.totalChars = normalized.length;
  if (chineseCount < 3500) errors.push(`报告正文过短（中文字符 ${chineseCount}，要求至少 3500，目标 4500–7000）`);
  if (chineseCount > 9000) errors.push(`报告正文过长（中文字符 ${chineseCount}，目标 4500–7000，硬上限 9000）`);
  else if (chineseCount < 4500 || chineseCount > 7000) {
    warnings.push(`中文字符数 ${chineseCount} 不在建议区间 4500–7000 内`);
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
    `[validate] ${outputName}: 中文字符=${result.stats.chineseChars ?? 0}, 链接=${result.stats.urlCount ?? 0}, GitHub=${result.stats.githubRows ?? 0}/${result.stats.githubExpected ?? 0}, 论文链接=${result.stats.paperLinks ?? 0}, 速览链接=${result.stats.glanceLinks ?? 0}, 语种链接=${JSON.stringify(result.stats.languageLinks || {})}`,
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
