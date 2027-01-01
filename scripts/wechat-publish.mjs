#!/usr/bin/env node
/**
 * Publish the audited daily report to a WeChat Official Account.
 *
 * The module is intentionally dependency-free: it only uses Node.js built-ins
 * and the global fetch/FormData/Blob APIs (Node.js 18+). All Markdown-derived
 * text is escaped. Raw HTML in the report never becomes live HTML.
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { renderMarkdownToWechat } from '@rbbtsn0w/wechat-markdown';
import {
  AI_PUBLISH_LABEL,
  assertPublishArticlesClean,
  formatPublishGatePass,
  loadAiPublishLexicon,
} from './lib/publish-gate.mjs';

export const MAX_CONTENT_CHARS = 20000;
export const DEFAULT_MAX_HTML_CHARS = 18000;
export const MAX_ARTICLES_PER_DRAFT = 8;
export const DEFAULT_POLL_ATTEMPTS = 60;
export const DEFAULT_POLL_INTERVAL_MS = 5000;
export const DEFAULT_WECHAT_PROXY_URL = 'https://aged-resonance-9dd8.devcui.workers.dev';

const DEFAULT_AUTHOR = '小崔';
const DEFAULT_REPOSITORY = 'devcui/news';
const DEFAULT_BRANCH = 'main';
const WECHAT_API_BASE = 'https://api.weixin.qq.com';
const WECHAT_API_HOST = 'api.weixin.qq.com';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WECHAT_RENDER_OPTIONS = Object.freeze({
  theme: 'tech',
  footnoteLinks: true,
  macCodeBlock: false,
  tableScroller: true,
});
const TOP_LEVEL_UNIT_RE = /^(?:#{1,6}\s|V\d+\.\s|\d+\.\s+\[)/;

const ROOT_STYLE =
  "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;font-size:16px;line-height:1.75;color:#333333;letter-spacing:0.5px;word-wrap:break-word;";
const P_STYLE = 'margin:0 0 14px 0;line-height:1.75;';
const P_TIGHT_STYLE = 'margin:0 0 8px 0;line-height:1.75;';
const STRONG_STYLE = 'font-weight:bold;color:#1a1a1a;';
const EM_STYLE = 'font-style:italic;';
const DEL_STYLE = 'text-decoration:line-through;color:#888888;';
const LINK_STYLE = 'color:#576b95;text-decoration:none;word-break:break-all;';
const INLINE_CODE_STYLE =
  "font-family:Menlo,Consolas,'Courier New',monospace;font-size:14px;background-color:#f5f5f5;padding:1px 4px;border-radius:3px;";
const H_STYLES = {
  1: 'font-size:22px;line-height:1.4;margin:22px 0 14px 0;font-weight:bold;color:#1a1a1a;',
  2: 'font-size:20px;line-height:1.4;margin:24px 0 14px 0;font-weight:bold;color:#1a1a1a;',
  3: 'font-size:18px;line-height:1.4;margin:20px 0 12px 0;font-weight:bold;color:#1a1a1a;',
  4: 'font-size:16px;line-height:1.4;margin:18px 0 10px 0;font-weight:bold;color:#1a1a1a;',
  5: 'font-size:16px;line-height:1.4;margin:18px 0 10px 0;font-weight:bold;color:#444444;',
  6: 'font-size:15px;line-height:1.4;margin:16px 0 10px 0;font-weight:bold;color:#444444;',
};
const QUOTE_STYLE =
  'margin:14px 0;padding:10px 14px;border-left:3px solid #576b95;background-color:#f7f8fa;color:#555555;line-height:1.75;';
const PRE_STYLE =
  'margin:14px 0;padding:12px;background-color:#f5f5f5;border-radius:4px;overflow-x:auto;font-size:13px;line-height:1.6;white-space:pre-wrap;word-break:break-all;';
const CODE_BLOCK_STYLE = "font-family:Menlo,Consolas,'Courier New',monospace;font-size:13px;";
const ORDERED_LIST_STYLE = 'margin:0 0 12px 0;padding-left:0;list-style:none;line-height:1.75;';
const BULLET_LIST_STYLE = 'margin:0 0 12px 0;padding-left:22px;line-height:1.75;';
const LABELED_LIST_STYLE = 'margin:0 0 12px 0;padding-left:0;list-style:none;line-height:1.75;';
const LI_STYLE = 'margin:0 0 10px 0;line-height:1.75;';
const TABLE_STYLE = 'width:100%;border-collapse:collapse;margin:14px 0;font-size:14px;line-height:1.6;';
const TH_BASE_STYLE = 'border:1px solid #d9d9d9;padding:6px 8px;background-color:#f5f6f8;font-weight:bold;';
const TD_BASE_STYLE = 'border:1px solid #d9d9d9;padding:6px 8px;vertical-align:top;';
const HR_STYLE = 'border:0;border-top:1px solid #e5e5e5;margin:20px 0;';

const ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escape text or an attribute value for HTML. */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPE_MAP[char]);
}

function isBlank(line) {
  return /^\s*$/.test(line);
}

function getIndent(line) {
  return /^ */.exec(line)?.[0].length ?? 0;
}

/** Expand leading tabs to 4-column stops so indentation comparisons are stable. */
function expandLeadingTabs(line) {
  const match = /^[ \t]*/.exec(line);
  const prefix = match?.[0] ?? '';
  let expanded = '';
  let column = 0;
  for (const char of prefix) {
    if (char === '\t') {
      const width = 4 - (column % 4);
      expanded += ' '.repeat(width);
      column += width;
    } else {
      expanded += ' ';
      column += 1;
    }
  }
  return expanded + line.slice(prefix.length);
}

function isEscaped(text, index) {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function findUnescapedDelimiter(text, delimiter, fromIndex) {
  let index = text.indexOf(delimiter, fromIndex);
  while (index !== -1) {
    if (!isEscaped(text, index)) return index;
    index = text.indexOf(delimiter, index + delimiter.length);
  }
  return -1;
}

function findMatching(text, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') {
      i += 1;
      continue;
    }
    if (char === openChar) depth += 1;
    else if (char === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isWordChar(char) {
  return typeof char === 'string' && /[A-Za-z0-9]/.test(char);
}

function normalizeSafeUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function parseLinkDestination(inner) {
  let source = String(inner ?? '').trim();
  let url = '';
  if (source.startsWith('<')) {
    const end = source.indexOf('>');
    if (end !== -1) {
      url = source.slice(1, end);
      source = source.slice(end + 1).trim();
    }
  }
  if (!url) {
    const match = /^([^\s]+)(?:\s+.*)?$/s.exec(source);
    url = match?.[1] ?? '';
  }
  return { url: url.replace(/\\([\\()<>])/g, '$1') };
}

/**
 * Render a Markdown inline fragment. Raw HTML is escaped, never emitted as
 * tags, and links are limited to http(s)/mailto URLs.
 */
function renderInline(input) {
  const text = String(input ?? '');
  let output = '';
  let i = 0;

  while (i < text.length) {
    const char = text[i];

    if (char === '\\') {
      if (i + 1 < text.length && /[\\`*_{}\[\]()#+\-.!>|~]/.test(text[i + 1])) {
        output += escapeHtml(text[i + 1]);
        i += 2;
      } else {
        output += '\\';
        i += 1;
      }
      continue;
    }

    if (char === '`') {
      let run = 0;
      while (text[i + run] === '`') run += 1;
      const fence = '`'.repeat(run);
      const close = text.indexOf(fence, i + run);
      if (close !== -1) {
        output += `<code style="${INLINE_CODE_STYLE}">${escapeHtml(text.slice(i + run, close))}</code>`;
        i = close + run;
      } else {
        output += escapeHtml(fence);
        i += run;
      }
      continue;
    }

    if (char === '[' || (char === '!' && text[i + 1] === '[')) {
      const isImage = char === '!';
      const openIndex = isImage ? i + 1 : i;
      const closeBracket = findMatching(text, openIndex, '[', ']');
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = findMatching(text, closeBracket + 1, '(', ')');
        if (closeParen !== -1) {
          const label = text.slice(openIndex + 1, closeBracket);
          const destination = parseLinkDestination(text.slice(closeBracket + 2, closeParen));
          const safeUrl = normalizeSafeUrl(destination.url);
          if (safeUrl) {
            const labelHtml = isImage
              ? renderInline(label || destination.url)
              : renderInline(label);
            output += `<a href="${escapeHtml(safeUrl)}" style="${LINK_STYLE}">${labelHtml || escapeHtml(safeUrl)}</a>`;
          } else {
            const visible = isImage ? label || destination.url : label;
            output += renderInline(visible);
            const unsafeScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(destination.url.trim());
            // Keep visible relative paths, but never echo javascript:/data: style URLs.
            if (destination.url && destination.url !== visible && !unsafeScheme) {
              output += `（${escapeHtml(destination.url)}）`;
            }
          }
          i = closeParen + 1;
          continue;
        }
      }
      output += isImage ? '![' : '[';
      i += isImage ? 2 : 1;
      continue;
    }

    if (char === '*' || char === '_' || char === '~') {
      if (char === '~' && text[i + 1] !== '~') {
        output += '~';
        i += 1;
        continue;
      }

      if (text[i + 1] === char && text[i + 2] === char && char !== '~') {
        const delimiter = char.repeat(3);
        const close = findUnescapedDelimiter(text, delimiter, i + 3);
        if (close !== -1) {
          const inner = renderInline(text.slice(i + 3, close));
          output += `<strong style="${STRONG_STYLE}"><em style="${EM_STYLE}">${inner}</em></strong>`;
          i = close + 3;
          continue;
        }
      }

      if (text[i + 1] === char) {
        const delimiter = char + char;
        if (char === '_' && isWordChar(text[i - 1]) && isWordChar(text[i + 2])) {
          output += escapeHtml(delimiter);
          i += 2;
          continue;
        }
        const close = findUnescapedDelimiter(text, delimiter, i + 2);
        if (close !== -1 && close > i + 2) {
          const inner = renderInline(text.slice(i + 2, close));
          output += char === '~'
            ? `<del style="${DEL_STYLE}">${inner}</del>`
            : `<strong style="${STRONG_STYLE}">${inner}</strong>`;
          i = close + 2;
          continue;
        }
        output += escapeHtml(delimiter);
        i += 2;
        continue;
      }

      if (char === '~') {
        output += '~';
        i += 1;
        continue;
      }
      if (char === '_' && isWordChar(text[i - 1])) {
        output += '_';
        i += 1;
        continue;
      }
      if (/\s/.test(text[i + 1] ?? '') || text[i + 1] === char) {
        output += escapeHtml(char);
        i += 1;
        continue;
      }
      const close = findUnescapedDelimiter(text, char, i + 1);
      if (close !== -1 && !/\s/.test(text[close - 1] ?? '')) {
        if (char === '_' && isWordChar(text[close + 1])) {
          output += '_';
          i += 1;
          continue;
        }
        output += `<em style="${EM_STYLE}">${renderInline(text.slice(i + 1, close))}</em>`;
        i = close + 1;
        continue;
      }
      output += escapeHtml(char);
      i += 1;
      continue;
    }

    if (char === '\n') {
      output += '<br>';
      i += 1;
      continue;
    }

    const codePoint = text.codePointAt(i);
    const fullChar = String.fromCodePoint(codePoint);
    output += escapeHtml(fullChar);
    i += fullChar.length;
  }

  return output;
}

function matchFenceOpen(line) {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  if (match[2][0] === '`' && match[3].includes('`')) return null;
  return {
    char: match[2][0],
    length: match[2].length,
    info: match[3].trim(),
  };
}

function matchHeading(line) {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
  if (!match) return null;
  let text = match[2] ?? '';
  text = text.replace(/[ \t]+#+[ \t]*$/, '').trimEnd();
  return { level: match[1].length, text };
}

function isHr(line) {
  return /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line);
}

function isBlockquoteLine(line) {
  return /^ {0,3}>/.test(line);
}

function matchListMarker(line) {
  const match = /^( *)([-+*]|\d+[.)]|[A-Za-z]+\d+[.)])(\s+)(.*)$/.exec(line);
  if (!match) return null;
  const marker = match[2];
  const kind = /^[-+*]$/.test(marker)
    ? 'bullet'
    : /^\d+[.)]$/.test(marker)
      ? 'ordered'
      : 'labeled';
  return {
    indent: match[1].length,
    marker,
    kind,
    contentColumn: match[1].length + match[2].length + match[3].length,
    content: match[4],
  };
}

function splitTableRow(line) {
  const placeholder = '\u0000WECHAT_PIPE\u0000';
  let source = String(line).trim();
  if (source.startsWith('|')) source = source.slice(1);
  if (source.endsWith('|') && !source.endsWith('\\|')) source = source.slice(0, -1);
  source = source.replace(/\\\|/g, placeholder);
  return source
    .split('|')
    .map((cell) => cell.split(placeholder).join('|').trim());
}

function isTableSeparator(line) {
  if (!line.includes('|')) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isTableStart(lines, index) {
  if (!lines[index]?.includes('|') || !isTableSeparator(lines[index + 1] ?? '')) return false;
  const header = splitTableRow(lines[index]);
  const separator = splitTableRow(lines[index + 1]);
  return header.length > 0 && header.length === separator.length;
}

function isMajorBlockStart(line) {
  return Boolean(matchFenceOpen(line) || matchHeading(line) || isHr(line) || isBlockquoteLine(line));
}

function isBlockStartForParagraph(lines, index) {
  const line = lines[index];
  if (isBlank(line)) return true;
  if (isMajorBlockStart(line)) return true;
  if (isTableStart(lines, index)) return true;
  const list = matchListMarker(line);
  return Boolean(list && list.indent <= 3);
}

function parseList(lines, start) {
  const first = matchListMarker(lines[start]);
  const baseIndent = first.indent;
  const kind = first.kind;
  const items = [];
  let i = start;

  while (i < lines.length) {
    let siblingStart = i;
    while (siblingStart < lines.length && isBlank(lines[siblingStart])) siblingStart += 1;
    if (siblingStart >= lines.length) break;
    const marker = matchListMarker(lines[siblingStart]);
    if (!marker || marker.indent !== baseIndent || marker.kind !== kind) break;

    const contentColumn = marker.contentColumn;
    const itemLines = [marker.content];
    i = siblingStart + 1;
    let pendingBlanks = [];

    while (i < lines.length) {
      const line = lines[i];
      if (isBlank(line)) {
        pendingBlanks.push('');
        i += 1;
        continue;
      }

      const nextMarker = matchListMarker(line);
      if (nextMarker && nextMarker.indent <= baseIndent) break;

      const indent = getIndent(line);
      if (pendingBlanks.length > 0 && indent <= baseIndent) break;
      if (indent <= baseIndent && isMajorBlockStart(line)) break;

      if (pendingBlanks.length > 0) {
        itemLines.push(...pendingBlanks);
        pendingBlanks = [];
      }

      let stripped = line;
      if (indent >= contentColumn) stripped = line.slice(contentColumn);
      else if (indent > baseIndent) stripped = line.slice(baseIndent);
      itemLines.push(stripped);
      i += 1;
    }

    while (itemLines.length > 0 && itemLines[itemLines.length - 1] === '') itemLines.pop();
    const firstLine = marker.content;
    const restLines = itemLines.slice(1);
    items.push({
      marker: marker.marker,
      kind,
      firstLine,
      restBlocks: parseBlocks(restLines),
    });
  }

  return {
    block: { type: 'list', kind, items },
    next: i,
  };
}

function parseTable(lines, start) {
  const headers = splitTableRow(lines[start]);
  const separator = splitTableRow(lines[start + 1]);
  const rows = [];
  let i = start + 2;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line) || !line.includes('|')) break;
    if (isMajorBlockStart(line)) break;
    rows.push(splitTableRow(line));
    i += 1;
  }

  const columnCount = Math.max(headers.length, separator.length, ...rows.map((row) => row.length));
  const normalizeRow = (row) => {
    const padded = row.slice();
    while (padded.length < columnCount) padded.push('');
    return padded;
  };
  const aligns = Array.from({ length: columnCount }, (_, index) => {
    const cell = separator[index] ?? '';
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });

  return {
    block: {
      type: 'table',
      headers: normalizeRow(headers),
      aligns,
      rows: rows.map(normalizeRow),
    },
    next: i,
  };
}

function parseBlocks(lines) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    if (isBlank(lines[i])) {
      i += 1;
      continue;
    }

    const fence = matchFenceOpen(lines[i]);
    if (fence) {
      const codeLines = [];
      i += 1;
      const closing = new RegExp(`^ {0,3}${fence.char}{${fence.length},}[ \\t]*$`);
      while (i < lines.length && !closing.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', code: codeLines.join('\n'), lang: fence.info });
      continue;
    }

    const heading = matchHeading(lines[i]);
    if (heading) {
      blocks.push({ type: 'heading', level: heading.level, raw: heading.text });
      i += 1;
      continue;
    }

    if (isHr(lines[i])) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (isBlockquoteLine(lines[i])) {
      const quoteLines = [];
      let j = i;
      while (j < lines.length) {
        if (isBlockquoteLine(lines[j])) {
          quoteLines.push(lines[j].replace(/^ {0,3}> ?/, ''));
          j += 1;
          continue;
        }
        if (isBlank(lines[j])) {
          let k = j;
          while (k < lines.length && isBlank(lines[k])) k += 1;
          if (k < lines.length && isBlockquoteLine(lines[k])) {
            quoteLines.push('');
            j += 1;
            continue;
          }
        }
        break;
      }
      blocks.push({ type: 'blockquote', blocks: parseBlocks(quoteLines) });
      i = j;
      continue;
    }

    if (isTableStart(lines, i)) {
      const { block, next } = parseTable(lines, i);
      blocks.push(block);
      i = next;
      continue;
    }

    const list = matchListMarker(lines[i]);
    if (list && list.indent <= 3) {
      const { block, next } = parseList(lines, i);
      let afterList = next;
      // The report writes vulnerability records as "V1. [title]" immediately
      // followed by plain "- field: value" detail bullets. Attach those bullets
      // to the labeled record so each vulnerability renders as one nested unit.
      if (block.kind === 'labeled' && afterList < lines.length) {
        const detailMarker = matchListMarker(lines[afterList]);
        if (detailMarker && detailMarker.indent <= 3 && detailMarker.kind === 'bullet') {
          const details = parseList(lines, afterList);
          if (details.block.items.length > 0) {
            block.items[block.items.length - 1].restBlocks.push(details.block);
            afterList = details.next;
          }
        }
      }
      blocks.push(block);
      i = afterList;
      continue;
    }

    const paragraphLines = [];
    const paragraphStart = i;
    while (i < lines.length) {
      if (isBlank(lines[i])) break;
      if (i > paragraphStart && isBlockStartForParagraph(lines, i)) break;
      paragraphLines.push(lines[i].trim());
      i += 1;
    }
    if (paragraphLines.length > 0) {
      blocks.push({ type: 'paragraph', raw: paragraphLines.join('\n') });
    } else {
      blocks.push({ type: 'paragraph', raw: lines[i].trim() });
      i += 1;
    }
  }
  return blocks;
}

function tableAlignStyle(aligns, index) {
  return `text-align:${aligns[index] ?? 'left'};`;
}

function renderTableRows(block, rows) {
  const headCells = block.headers
    .map(
      (cell, index) =>
        `<th style="${TH_BASE_STYLE}${tableAlignStyle(block.aligns, index)}">${renderInline(cell)}</th>`,
    )
    .join('');
  const bodyRows = rows
    .map(
      (row) =>
        `<tr>${row
          .map(
            (cell, index) =>
              `<td style="${TD_BASE_STYLE}${tableAlignStyle(block.aligns, index)}">${renderInline(cell)}</td>`,
          )
          .join('')}</tr>`,
    )
    .join('');
  return `<table style="${TABLE_STYLE}"><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table>`;
}

function listTag(list) {
  if (list.kind === 'ordered') return { open: `<ol style="${ORDERED_LIST_STYLE}">`, close: '</ol>' };
  if (list.kind === 'bullet') return { open: `<ul style="${BULLET_LIST_STYLE}">`, close: '</ul>' };
  return { open: `<ol style="${LABELED_LIST_STYLE}">`, close: '</ol>' };
}

function renderListItemInner(list, item) {
  const markerText = list.kind === 'bullet' ? '' : item.marker;
  const titleInline = renderInline(item.firstLine);
  const hasRest = item.restBlocks.length > 0;

  if (!hasRest) {
    if (markerText) {
      return `<strong style="${STRONG_STYLE}">${escapeHtml(markerText)}</strong>${titleInline ? ` ${titleInline}` : ''}`;
    }
    return titleInline;
  }

  const titleHtml =
    item.firstLine || markerText
      ? `<p style="${P_TIGHT_STYLE}"><strong style="${STRONG_STYLE}">${
          markerText ? escapeHtml(markerText) + (titleInline ? ' ' : '') : ''
        }${titleInline}</strong></p>`
      : '';
  return titleHtml + renderBlocks(item.restBlocks);
}

function renderListBlock(list) {
  const { open, close } = listTag(list);
  return `${open}${list.items
    .map((item) => `<li style="${LI_STYLE}">${renderListItemInner(list, item)}</li>`)
    .join('')}${close}`;
}

function renderStandaloneListItem(list, item) {
  const { open, close } = listTag(list);
  return `${open}<li style="${LI_STYLE}">${renderListItemInner(list, item)}</li>${close}`;
}

function renderBlock(block) {
  switch (block.type) {
    case 'heading': {
      const style = H_STYLES[block.level] ?? H_STYLES[6];
      return `<h${block.level} style="${style}">${renderInline(block.raw)}</h${block.level}>`;
    }
    case 'paragraph':
      return `<p style="${P_STYLE}">${renderInline(block.raw)}</p>`;
    case 'list':
      return renderListBlock(block);
    case 'blockquote':
      return `<blockquote style="${QUOTE_STYLE}">${renderBlocks(block.blocks)}</blockquote>`;
    case 'code':
      return `<pre style="${PRE_STYLE}"><code style="${CODE_BLOCK_STYLE}">${escapeHtml(block.code)}</code></pre>`;
    case 'table':
      return renderTableRows(block, block.rows);
    case 'hr':
      return `<hr style="${HR_STYLE}">`;
    default:
      return '';
  }
}

function renderBlocks(blocks) {
  return blocks.map((block) => renderBlock(block)).join('');
}

function wrapRoot(innerHtml) {
  return `<section style="${ROOT_STYLE}">${innerHtml}</section>`;
}

function htmlFits(html, limit) {
  return wrapRoot(html).length < limit;
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'wbr']);

/**
 * Split generated inline HTML into balanced chunks. The tokenizer only accepts
 * tags generated by renderInline (attributes are already escaped), so raw report
 * HTML can never enter this path as markup.
 */
function splitInlineHtml(html, maxChars) {
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new Error('单篇可用字符预算过小，无法拆分 HTML。');
  }
  if (!html) return [];

  const tokens = [];
  let index = 0;
  while (index < html.length) {
    if (html[index] === '<') {
      const end = html.indexOf('>', index);
      if (end === -1) {
        tokens.push({ type: 'text', raw: html.slice(index) });
        break;
      }
      const raw = html.slice(index, end + 1);
      if (raw.startsWith('</')) {
        const name = /^<\/([A-Za-z0-9]+)/.exec(raw)?.[1]?.toLowerCase() ?? '';
        tokens.push({ type: 'close', raw, name });
      } else {
        const name = /^<([A-Za-z0-9]+)/.exec(raw)?.[1]?.toLowerCase() ?? '';
        tokens.push({ type: 'open', raw, name, void: VOID_TAGS.has(name) || /\/>$/.test(raw) });
      }
      index = end + 1;
      continue;
    }

    if (html[index] === '&') {
      const match = /^&(?:#\d+|#x[0-9A-Fa-f]+|[A-Za-z][A-Za-z0-9]+);/.exec(html.slice(index));
      if (match) {
        tokens.push({ type: 'text', raw: match[0] });
        index += match[0].length;
        continue;
      }
    }

    const codePoint = html.codePointAt(index);
    const fullChar = String.fromCodePoint(codePoint);
    tokens.push({ type: 'text', raw: fullChar });
    index += fullChar.length;
  }

  const chunks = [];
  const stack = [];
  let buffer = '';
  let bufferHasText = false;

  const closingTags = () =>
    stack
      .slice()
      .reverse()
      .map((tag) => `</${tag.name}>`)
      .join('');

  const flush = () => {
    if (!bufferHasText) return;
    chunks.push(buffer + closingTags());
    buffer = stack.map((tag) => tag.raw).join('');
    bufferHasText = false;
  };

  for (const token of tokens) {
    if (token.type === 'open') {
      const prospective = buffer + token.raw;
      const prospectiveStack = token.void ? stack : [...stack, token];
      const prospectiveClosers = prospectiveStack
        .slice()
        .reverse()
        .map((tag) => `</${tag.name}>`)
        .join('');
      if (bufferHasText && (prospective + prospectiveClosers).length > maxChars) {
        flush();
      }
      buffer += token.raw;
      if (!token.void) stack.push(token);
      continue;
    }

    if (token.type === 'close') {
      buffer += token.raw;
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].name === token.name) {
          stack.splice(i, 1);
          break;
        }
      }
      continue;
    }

    const prospective = buffer + token.raw + closingTags();
    if (prospective.length <= maxChars) {
      buffer += token.raw;
      bufferHasText = true;
      continue;
    }

    if (bufferHasText) {
      flush();
      const reopened = buffer + token.raw + closingTags();
      if (reopened.length > maxChars) {
        throw new Error('maxHtmlChars 太小：一个字符加上标签后仍超过单篇上限。');
      }
      buffer += token.raw;
      bufferHasText = true;
    } else {
      throw new Error('maxHtmlChars 太小：单个内容单元连标签一起超过单篇上限。');
    }
  }

  if (bufferHasText) {
    chunks.push(buffer + closingTags());
  }
  return chunks;
}

function splitInlineForLimit(inlineHtml, limit, open, close) {
  const rootLength = wrapRoot('').length;
  const budget = limit - rootLength - open.length - close.length - 1;
  if (budget < 1) {
    throw new Error(
      `maxHtmlChars（${limit}）太小，无法容纳单篇的 HTML 包裹结构；请使用 200 以上的值。`,
    );
  }
  const fragments = splitInlineHtml(inlineHtml, budget);
  return fragments.map((fragment) => {
    const html = `${open}${fragment}${close}`;
    if (!htmlFits(html, limit)) {
      throw new Error('内部拆分结果超过单篇上限，已中止；请提高 maxHtmlChars。');
    }
    return html;
  });
}

function paragraphPiecesFromInline(inlineHtml, limit) {
  return splitInlineForLimit(inlineHtml, limit, `<p style="${P_STYLE}">`, '</p>');
}

function buildTablePieces(block, limit) {
  const full = renderTableRows(block, block.rows);
  if (htmlFits(full, limit)) return [full];

  const pieces = [];
  let group = [];

  const flushGroup = () => {
    if (group.length === 0) return;
    const html = renderTableRows(block, group);
    if (!htmlFits(html, limit)) {
      throw new Error('内部错误：表格分片超过单篇上限。');
    }
    pieces.push(html);
    group = [];
  };

  const cellsAsParagraphs = (row) => {
    const cellCount = Math.max(block.headers.length, row.length);
    for (let column = 0; column < cellCount; column += 1) {
      const cell = row[column] ?? '';
      if (!cell) continue;
      const header = block.headers[column] ?? '';
      const inlineHtml = `${
        header ? `<strong style="${STRONG_STYLE}">${renderInline(header)}</strong>：` : ''
      }${renderInline(cell)}`;
      pieces.push(...paragraphPiecesFromInline(inlineHtml, limit));
    }
  };

  for (const row of block.rows) {
    const candidate = renderTableRows(block, [...group, row]);
    if (htmlFits(candidate, limit)) {
      group.push(row);
      continue;
    }
    flushGroup();
    const single = renderTableRows(block, [row]);
    if (htmlFits(single, limit)) {
      group.push(row);
    } else {
      cellsAsParagraphs(row);
    }
  }
  flushGroup();

  if (pieces.length === 0) {
    cellsAsParagraphs(block.headers);
  }
  return pieces;
}

function splitOversizedListItem(list, item, limit) {
  const { open: listOpen, close: listClose } = listTag(list);
  const markerText = list.kind === 'bullet' ? '' : item.marker;
  const titleInline = renderInline(item.firstLine);
  const hasRest = item.restBlocks.length > 0;
  const pieces = [];

  let titleHtml;
  if (hasRest) {
    const content = `${markerText ? escapeHtml(markerText) + (titleInline ? ' ' : '') : ''}${titleInline}`;
    titleHtml = content ? `<strong style="${STRONG_STYLE}">${content}</strong>` : '';
  } else {
    titleHtml = `${
      markerText
        ? `<strong style="${STRONG_STYLE}">${escapeHtml(markerText)}</strong>${titleInline ? ' ' : ''}`
        : ''
    }${titleInline}`;
  }

  if (titleHtml) {
    const liOpen = `<li style="${LI_STYLE}">`;
    const liClose = '</li>';
    const pOpen = `<p style="${P_TIGHT_STYLE}">`;
    const pClose = '</p>';
    const rootLength = wrapRoot('').length;
    const budget =
      limit -
      rootLength -
      listOpen.length -
      liOpen.length -
      pOpen.length -
      pClose.length -
      liClose.length -
      listClose.length -
      1;
    if (budget < 1) {
      throw new Error(
        `maxHtmlChars（${limit}）太小，无法容纳带列表标记的条目；请提高该参数（建议接近 18000）。`,
      );
    }

    let fragments;
    try {
      fragments = splitInlineHtml(titleHtml, budget);
    } catch (error) {
      throw new Error(
        `maxHtmlChars（${limit}）太小，无法拆分超长列表条目：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (fragments.length > 0) {
      const firstHtml = `${listOpen}${liOpen}${pOpen}${fragments[0]}${pClose}${liClose}${listClose}`;
      if (!htmlFits(firstHtml, limit)) {
        throw new Error('内部错误：超长列表条目的首个分片超过单篇上限。');
      }
      pieces.push(firstHtml);
      for (let i = 1; i < fragments.length; i += 1) {
        const html = `${pOpen}${fragments[i]}${pClose}`;
        if (!htmlFits(html, limit)) {
          throw new Error('内部错误：超长列表条目的后续分片超过单篇上限。');
        }
        pieces.push(html);
      }
    }
  }

  if (hasRest) pieces.push(...buildPieces(item.restBlocks, limit));

  if (pieces.length === 0) {
    const emptyItem = renderStandaloneListItem(list, item);
    if (htmlFits(emptyItem, limit)) pieces.push(emptyItem);
  }
  return pieces;
}

function buildBlockPieces(block, limit) {
  switch (block.type) {
    case 'paragraph': {
      const html = `<p style="${P_STYLE}">${renderInline(block.raw)}</p>`;
      if (htmlFits(html, limit)) return [html];
      return paragraphPiecesFromInline(renderInline(block.raw), limit);
    }
    case 'heading': {
      const style = H_STYLES[block.level] ?? H_STYLES[6];
      const open = `<h${block.level} style="${style}">`;
      const close = `</h${block.level}>`;
      const html = `${open}${renderInline(block.raw)}${close}`;
      if (htmlFits(html, limit)) return [html];
      return splitInlineForLimit(renderInline(block.raw), limit, open, close);
    }
    case 'list': {
      const pieces = [];
      for (const item of block.items) {
        const html = renderStandaloneListItem(block, item);
        if (htmlFits(html, limit)) pieces.push(html);
        else pieces.push(...splitOversizedListItem(block, item, limit));
      }
      return pieces;
    }
    case 'blockquote': {
      const html = renderBlock(block);
      if (htmlFits(html, limit)) return [html];
      // Oversized quotes are flattened to their child blocks so no text is cut.
      return buildPieces(block.blocks, limit);
    }
    case 'code': {
      const open = `<pre style="${PRE_STYLE}"><code style="${CODE_BLOCK_STYLE}">`;
      const close = '</code></pre>';
      const codeHtml = escapeHtml(block.code);
      const html = `${open}${codeHtml}${close}`;
      if (htmlFits(html, limit)) return [html];
      return splitInlineForLimit(codeHtml, limit, open, close);
    }
    case 'table':
      return buildTablePieces(block, limit);
    case 'hr': {
      const html = `<hr style="${HR_STYLE}">`;
      if (!htmlFits(html, limit)) {
        throw new Error('maxHtmlChars 太小，无法容纳分隔线。');
      }
      return [html];
    }
    default:
      return [];
  }
}

function buildPieces(blocks, limit) {
  const pieces = [];
  for (const block of blocks) {
    pieces.push(...buildBlockPieces(block, limit));
  }
  return pieces;
}

function decodeHtmlEntities(text) {
  return String(text)
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function htmlToPlainText(html) {
  return decodeHtmlEntities(
    String(html)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|li|h[1-6]|tr|blockquote|pre)>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function charLength(value) {
  return Array.from(String(value)).length;
}

/** Truncate without splitting a surrogate pair; both UTF-16 and code-point lengths fit. */
function truncateForWechat(value, maxLength) {
  let chars = Array.from(String(value ?? ''));
  if (chars.length > maxLength) chars = chars.slice(0, maxLength);
  let result = chars.join('');
  while (result.length > maxLength) {
    chars.pop();
    result = chars.join('');
  }
  return result;
}

function isValidDateString(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function todayInShanghai(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function defaultReportUrl(date, repository = DEFAULT_REPOSITORY) {
  return `https://github.com/${repository}/blob/${DEFAULT_BRANCH}/reports/${date.slice(0, 7)}/${date.replaceAll('-', '_')}.md`;
}

function validateReportUrl(reportUrl) {
  if (typeof reportUrl !== 'string' || !reportUrl.trim()) {
    throw new TypeError('reportUrl 必须是非空的 GitHub 报告链接。');
  }
  let parsed;
  try {
    parsed = new URL(reportUrl);
  } catch {
    throw new TypeError(`reportUrl 不是合法 URL：${reportUrl}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new TypeError('reportUrl 必须使用 http 或 https。');
  }
  if (Buffer.byteLength(reportUrl, 'utf8') > 1024) {
    throw new RangeError('reportUrl 超过微信 content_source_url 的 1KB 限制。');
  }
  return reportUrl;
}

function normalizeAuthor(author) {
  const value = typeof author === 'string' ? author.trim() : '';
  return truncateForWechat(value || DEFAULT_AUTHOR, 16);
}

function buildPartTitle(date, index, total) {
  const base = `AI 每日简报｜${date}`;
  if (total <= 1) return truncateForWechat(base, 32);
  const suffix = `（${index}/${total}）`;
  const roomForBase = Math.max(1, 32 - charLength(suffix));
  return truncateForWechat(`${truncateForWechat(base, roomForBase)}${suffix}`, 32);
}

function buildDigest({ date, index, total, plainText }) {
  const prefix =
    total <= 1 ? `AI 每日简报 ${date}：` : `AI 每日简报 ${date}（${index}/${total}）：`;
  const fallback = '每日 AI 新闻、开源项目、论文与漏洞情报摘要';
  const body = (plainText || fallback).replace(/^AI 每日简报[｜|]?\s*\d{4}-\d{2}-\d{2}\s*/, '').trim();
  const source = body || fallback;
  let prefixSafe = truncateForWechat(prefix, 120);
  const available = 120 - charLength(prefixSafe);
  if (available <= 0) return prefixSafe;

  const needEllipsis = charLength(source) > available;
  const take = Math.max(1, available - (needEllipsis ? 1 : 0));
  const excerpt = truncateForWechat(source, take);
  const ellipsis = needEllipsis && charLength(prefixSafe) + charLength(excerpt) < 120 ? '…' : '';
  return truncateForWechat(`${prefixSafe}${excerpt}${ellipsis}`, 120);
}

function assertTextLength(value, maxLength, label) {
  if (charLength(value) > maxLength || value.length > maxLength) {
    throw new RangeError(`${label} 超过微信 ${maxLength} 字限制（实际 ${charLength(value)} 字）。`);
  }
}

function validateArticle(article, index) {
  const prefix = `第 ${index + 1} 篇文章`;
  if (!article || typeof article !== 'object') throw new TypeError(`${prefix}不是对象。`);
  if (typeof article.title !== 'string' || !article.title.trim()) {
    throw new TypeError(`${prefix}缺少 title。`);
  }
  assertTextLength(article.title, 32, `${prefix} title`);
  if (typeof article.author !== 'string' || !article.author.trim()) {
    throw new TypeError(`${prefix}缺少 author。`);
  }
  assertTextLength(article.author, 16, `${prefix} author`);
  if (typeof article.digest !== 'string') {
    throw new TypeError(`${prefix}缺少 digest。`);
  }
  assertTextLength(article.digest, 120, `${prefix} digest`);
  if (typeof article.content !== 'string' || !article.content) {
    throw new TypeError(`${prefix}缺少 content。`);
  }
  if (article.content.length >= MAX_CONTENT_CHARS || charLength(article.content) >= MAX_CONTENT_CHARS) {
    throw new RangeError(
      `${prefix} content 必须少于 ${MAX_CONTENT_CHARS} 字符（实际 ${article.content.length} 字符）。`,
    );
  }
  if (Buffer.byteLength(article.content, 'utf8') >= 1_000_000) {
    throw new RangeError(`${prefix} content 超过 1MB 限制。`);
  }
  try {
    validateReportUrl(article.content_source_url);
  } catch (error) {
    throw new Error(`${prefix} content_source_url 无效：${error instanceof Error ? error.message : String(error)}`);
  }
}

function validateArticles(articles) {
  if (!Array.isArray(articles) || articles.length === 0) {
    throw new TypeError('articles 必须是非空数组。');
  }
  articles.forEach((article, index) => validateArticle(article, index));
}

/**
 * Build WeChat article objects from a Markdown report.
 *
 * @param {string} markdown
 * @param {{date: string, reportUrl?: string, author?: string, maxHtmlChars?: number}} options
 * @returns {Array<{title: string, author: string, digest: string, content: string, content_source_url: string}>}
 */
export function buildWechatArticles(markdown, options = {}) {
  if (typeof markdown !== 'string') {
    throw new TypeError('markdown 必须是字符串。');
  }
  const {
    date,
    reportUrl = isValidDateString(date) ? defaultReportUrl(date) : undefined,
    author = DEFAULT_AUTHOR,
    maxHtmlChars = DEFAULT_MAX_HTML_CHARS,
  } = options;

  if (!isValidDateString(date)) {
    throw new TypeError('date 必须是有效的 YYYY-MM-DD 日期字符串。');
  }
  validateReportUrl(reportUrl);
  if (!Number.isInteger(maxHtmlChars) || maxHtmlChars < 200 || maxHtmlChars >= MAX_CONTENT_CHARS) {
    throw new RangeError(
      `maxHtmlChars 必须是 200–19999 之间的整数（微信要求单篇正文少于 ${MAX_CONTENT_CHARS} 字符）。`,
    );
  }

  const lines = markdown
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(expandLeadingTabs);
  const blocks = parseBlocks(lines);
  if (blocks.length === 0) {
    throw new Error('报告为空，无法生成公众号文章。');
  }

  const pieces = buildPieces(blocks, maxHtmlChars);
  if (pieces.length === 0) {
    throw new Error('报告没有可发布的内容。');
  }

  const chunks = [];
  let current = [];
  for (const piece of pieces) {
    if (!htmlFits(piece, maxHtmlChars)) {
      throw new Error('内部错误：单个内容块超过单篇上限，已中止。');
    }
    const candidate = wrapRoot([...current, piece].join(''));
    if (candidate.length < maxHtmlChars) {
      current.push(piece);
    } else {
      if (current.length > 0) {
        chunks.push(wrapRoot(current.join('')));
      }
      current = [piece];
    }
  }
  if (current.length > 0) chunks.push(wrapRoot(current.join('')));

  const normalizedAuthor = normalizeAuthor(author);
  const articles = chunks.map((content, chunkIndex) => {
    if (content.length >= maxHtmlChars || content.length >= MAX_CONTENT_CHARS) {
      throw new Error('内部错误：拆分后单篇 HTML 字符数仍超过上限。');
    }
    const plainText = htmlToPlainText(content);
    const title = buildPartTitle(date, chunkIndex + 1, chunks.length);
    const digest = buildDigest({
      date,
      index: chunkIndex + 1,
      total: chunks.length,
      plainText,
    });
    return {
      title,
      author: normalizedAuthor,
      digest: truncateForWechat(digest, 120),
      content,
      content_source_url: reportUrl,
    };
  });

  validateArticles(articles);
  return articles;
}

function splitReportMarkdownIntoUnits(markdown) {
  const lines = String(markdown)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const units = [];
  let current = [];
  let inFence = false;
  const flush = () => {
    const value = current.join('\n').trim();
    if (value) units.push(value);
    current = [];
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const isTopLevelUnit = !inFence && TOP_LEVEL_UNIT_RE.test(line);
    if (isTopLevelUnit && current.some((item) => item.trim())) flush();
    current.push(line);
  }
  flush();
  return units;
}

function escapeTopLevelNumberedMarkers(markdown) {
  // The third-party renderer drops ordered-list start numbers. Escaping only
  // top-level report item markers keeps literal numbering across article splits
  // while leaving nested GitHub/list formatting untouched.
  return markdown.replace(/^(\d+)\.\s+\[/gm, '$1\\. [');
}

function splitOversizedUnit(unit, maxPieceChars = 1400) {
  const lines = String(unit).split('\n');
  if (lines.length <= 1) return [];
  const pieces = [];
  let current = [];
  let size = 0;
  for (const line of lines) {
    const lineSize = line.length + 1;
    if (current.length > 0 && size + lineSize > maxPieceChars) {
      pieces.push(current.join('\n'));
      current = [];
      size = 0;
    }
    current.push(line);
    size += lineSize;
  }
  if (current.length > 0) pieces.push(current.join('\n'));
  return pieces.length > 1 ? pieces : [];
}

/**
 * Build WeChat article objects using the third-party Markdown-to-WeChat
 * renderer. Rendering happens per report unit so long reports can be split
 * without dropping content or resetting visible top-level numbering.
 */
export async function buildWechatArticlesWithRenderer(markdown, options = {}) {
  if (typeof markdown !== 'string') throw new TypeError('markdown 必须是字符串。');
  const {
    date,
    reportUrl = isValidDateString(date) ? defaultReportUrl(date) : undefined,
    author = DEFAULT_AUTHOR,
    maxHtmlChars = DEFAULT_MAX_HTML_CHARS,
  } = options;
  if (!isValidDateString(date)) {
    throw new TypeError('date 必须是有效的 YYYY-MM-DD 日期字符串。');
  }
  validateReportUrl(reportUrl);
  if (!Number.isInteger(maxHtmlChars) || maxHtmlChars < 200 || maxHtmlChars >= MAX_CONTENT_CHARS) {
    throw new RangeError(
      `maxHtmlChars 必须是 200–19999 之间的整数（微信要求单篇正文少于 ${MAX_CONTENT_CHARS} 字符）。`,
    );
  }
  const units = splitReportMarkdownIntoUnits(markdown);
  if (units.length === 0) throw new Error('报告为空，无法生成公众号文章。');

  const renderUnits = async (unitList) => {
    const combined = unitList.map(escapeTopLevelNumberedMarkers).join('\n\n');
    const rendered = await renderMarkdownToWechat(combined, WECHAT_RENDER_OPTIONS);
    if (!rendered || typeof rendered.html !== 'string' || !rendered.html.trim()) {
      throw new Error('第三方 Markdown 排版库未返回有效 HTML。');
    }
    return wrapRoot(rendered.html);
  };
  const chunks = [];
  let current = [];
  const appendUnit = async (unit) => {
    const candidate = [...current, unit];
    const candidateHtml = await renderUnits(candidate);
    if (candidateHtml.length < maxHtmlChars && candidateHtml.length < MAX_CONTENT_CHARS) {
      current.push(unit);
      return;
    }
    if (current.length > 0) {
      chunks.push(await renderUnits(current));
      current = [];
    }
    const singleHtml = await renderUnits([unit]);
    if (singleHtml.length < maxHtmlChars && singleHtml.length < MAX_CONTENT_CHARS) {
      current = [unit];
      return;
    }
    const pieces = splitOversizedUnit(unit);
    if (pieces.length === 0) {
      throw new Error('单个内容块过大，无法在保持 Markdown 结构的情况下拆入微信单篇上限。');
    }
    for (const piece of pieces) await appendUnit(piece);
  };
  for (const unit of units) await appendUnit(unit);
  if (current.length > 0) chunks.push(await renderUnits(current));

  const normalizedAuthor = normalizeAuthor(author);
  const articles = chunks.map((content, chunkIndex) => {
    if (content.length >= maxHtmlChars || content.length >= MAX_CONTENT_CHARS) {
      throw new Error('内部错误：拆分后单篇 HTML 字符数仍超过上限。');
    }
    const plainText = htmlToPlainText(content);
    return {
      title: buildPartTitle(date, chunkIndex + 1, chunks.length),
      author: normalizedAuthor,
      digest: truncateForWechat(
        buildDigest({
          date,
          index: chunkIndex + 1,
          total: chunks.length,
          plainText,
        }),
        120,
      ),
      content,
      content_source_url: reportUrl,
    };
  });
  validateArticles(articles);
  return articles;
}

/** Split articles into WeChat draft batches (each batch has at most 8 articles). */
export function batchArticles(articles, maxPerDraft = MAX_ARTICLES_PER_DRAFT) {
  if (!Array.isArray(articles)) throw new TypeError('articles 必须是数组。');
  if (!Number.isInteger(maxPerDraft) || maxPerDraft < 1 || maxPerDraft > MAX_ARTICLES_PER_DRAFT) {
    throw new RangeError(`maxPerDraft 必须是 1–${MAX_ARTICLES_PER_DRAFT} 的整数。`);
  }
  const batches = [];
  for (let index = 0; index < articles.length; index += maxPerDraft) {
    batches.push(articles.slice(index, index + maxPerDraft));
  }
  return batches;
}

/** Build the exact draft/add request payload for one batch. */
export function buildDraftPayload(articles, { thumbMediaId } = {}) {
  if (Array.isArray(articles) && articles.length > MAX_ARTICLES_PER_DRAFT) {
    throw new RangeError(
      `单次 draft/add 最多 ${MAX_ARTICLES_PER_DRAFT} 篇；请先用 batchArticles() 分批。`,
    );
  }
  validateArticles(articles);
  if (typeof thumbMediaId !== 'string' || !thumbMediaId.trim()) {
    throw new Error('缺少封面素材 thumbMediaId；请先上传封面图片。');
  }
  return {
    articles: articles.map((article) => ({
      article_type: 'news',
      title: article.title,
      author: article.author,
      digest: article.digest,
      content: article.content,
      content_source_url: article.content_source_url,
      thumb_media_id: thumbMediaId,
    })),
  };
}

/** Remove known secrets and common token-bearing patterns from logs/errors. */
export function redactSensitive(input, secrets = []) {
  let output = String(input ?? '');
  const known = [...new Set((secrets ?? []).filter((value) => typeof value === 'string' && value.length >= 4))]
    .sort((a, b) => b.length - a.length);
  for (const secret of known) output = output.split(secret).join('[REDACTED]');
  output = output.replace(
    /([?&](?:access_token|secret|appid)=)[^&\s"'<>]+/gi,
    '$1[REDACTED]',
  );
  output = output.replace(/(access_token\s*[:=]\s*)[^\s,&;"'<>]+/gi, '$1[REDACTED]');
  output = output.replace(/("(?:access_token|secret|appid)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2');
  output = output.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{10,}/gi, 'Bearer [REDACTED]');
  output = output.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g, '[REDACTED]');
  output = output.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED]');
  return output;
}

class WechatError extends Error {
  constructor(message, { code = null, transient = false } = {}) {
    super(message);
    this.name = 'WechatError';
    this.code = code;
    this.transient = transient;
  }
}

const ERROR_HINTS = {
  '-1': '微信系统繁忙，请稍后重试。',
  40001: 'access_token 无效或已过期；请重新运行脚本以获取新 token，并确认 AppID 与 AppSecret 属于同一个公众号。',
  40002: '请求参数无效，请检查请求字段。',
  40013: 'AppID 无效，请检查 Actions Secret 中的 WECHAT_APP_ID。',
  40125: 'AppSecret 无效，请检查 Actions Secret 中的 WECHAT_APP_SECRET。',
  40164:
    '当前出口 IP 不在公众号 IP 白名单中。默认经已部署的 Cloudflare Worker 代理转发，出口 IP 由该 Worker 侧控制：请在公众平台后台 → 设置与开发 → 基本配置 → IP 白名单补充该代理的出口公网 IP；若显式设置 WECHAT_DIRECT=1 直连，则需添加 runner 的固定出口 IP（GitHub 托管 runner 的出口 IP 会变化）。',
  42001: 'access_token 已过期，请重新运行脚本获取新 token。',
  43002: '该接口要求使用 POST 请求；请检查调用方式。',
  45009: '接口调用已达频率或每日额度上限；请查看官方配额，改日重试或人工处理。',
  45011: '接口调用过于频繁，请降低调用频率后重试。',
  48001:
    '接口未授权。请确认账号是企业主体已认证的公众号（或服务号），并在公众平台后台 → 开发者中心确认草稿/发布/素材接口权限；2025 年 7 月起个人主体及未认证账号会被回收发布权限。',
  89503: '本次获取 token 需要公众号管理员在微信内确认；请管理员在 1 小时内确认后重新运行。',
  89506: '管理员已拒绝本次 IP 获取 token；请核对 IP 白名单，24 小时后再试。',
  89507: '管理员已拒绝本次 IP 获取 token；请核对 IP 白名单，1 小时后再试。',
  53503: '草稿未通过发布检查；请到公众号后台检查草稿内容或手动保存后再试。',
  53504: '该草稿需前往公众平台官网使用；请登录公众号后台处理该草稿。',
  53505: '请前往公众平台官网手动保存成功后再发表。',
  53404: '账号已被限制带货能力，请删除商品信息后重试。',
  53405: '插入的商品信息有误，请检查参数及商品状态。',
  53406: '请先开通带货能力。',
};

const PUBLISH_STATUS_TEXT = {
  0: '成功',
  1: '发布中',
  2: '原创失败',
  3: '常规失败',
  4: '平台审核不通过',
  5: '成功后用户删除所有文章',
  6: '成功后系统封禁所有文章',
};

function createApiError(step, data, secrets) {
  const errcode = Number(data?.errcode);
  const rawMessage = String(data?.errmsg ?? '未知错误');
  const safeMessage = truncateForWechat(redactSensitive(rawMessage, secrets), 300);
  const numericCode = Number.isFinite(errcode) ? errcode : null;
  const hint =
    numericCode !== null && ERROR_HINTS[numericCode]
      ? ERROR_HINTS[numericCode]
      : '请根据微信返回信息检查请求；如持续失败，请到公众号后台查看接口权限与调用记录。';
  return new WechatError(
    `${step}失败（errcode=${numericCode ?? String(data?.errcode ?? 'unknown')}）：${safeMessage}。${hint}`,
    { code: numericCode, transient: [-1, 45009, 45011].includes(numericCode) },
  );
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

function normalizeProxyUrl(proxyUrl) {
  if (typeof proxyUrl !== 'string' || !proxyUrl.trim()) {
    throw new WechatError(
      '缺少微信代理地址：请设置环境变量 WECHAT_PROXY_URL（可省略以使用默认已部署 Worker），或仅在明确需要时设置 WECHAT_DIRECT=1 / direct:true 直连。',
    );
  }
  let parsed;
  try {
    parsed = new URL(proxyUrl.trim());
  } catch {
    throw new WechatError('WECHAT_PROXY_URL 不是合法的 URL；请填写 https:// 开头的 Worker 地址。');
  }
  if (parsed.protocol !== 'https:') {
    throw new WechatError('WECHAT_PROXY_URL 必须使用 https://，避免 AppSecret、access_token 和封面在明文链路中传输。');
  }
  if (parsed.username || parsed.password) {
    throw new WechatError('WECHAT_PROXY_URL 不应包含用户名或密码。');
  }
  if (parsed.search || parsed.hash) {
    throw new WechatError('WECHAT_PROXY_URL 不应包含查询参数或片段；Worker 地址只需到路径为止。');
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

function validateWechatTargetUrl(url) {
  if (typeof url !== 'string' || !url.trim()) {
    throw new WechatError('微信接口 URL 不能为空。');
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new WechatError('微信接口 URL 不合法。');
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== WECHAT_API_HOST || parsed.port) {
    throw new WechatError('只允许请求 https://api.weixin.qq.com/ 下的微信接口。');
  }
  if (parsed.username || parsed.password) {
    throw new WechatError('微信接口 URL 不应包含用户名或密码。');
  }
}

/**
 * Forward one WeChat API request through the deployed Cloudflare Worker by
 * default, or directly when `direct: true` is explicitly passed.
 *
 * The proxy protocol is JSON:
 *   { url, method: 'GET' | 'POST' | 'UPLOAD', data?, fileData?, fileName?, mimeType? }
 * The Worker returns the upstream JSON body (HTTP status may be passed through).
 * Never log the target URL, request body, AppSecret or access_token.
 */
export async function forwardWechatRequest({
  step = '请求微信接口',
  url,
  method = 'POST',
  data,
  upload = null,
  proxyUrl = DEFAULT_WECHAT_PROXY_URL,
  direct = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30000,
  secrets = [],
  log = () => {},
}) {
  const useDirect = direct === true;
  const requestMethod = String(method ?? 'POST').toUpperCase();
  if (!['GET', 'POST', 'UPLOAD'].includes(requestMethod)) {
    throw new WechatError(`不支持的微信请求方法：${requestMethod}。`);
  }
  validateWechatTargetUrl(url);
  if (typeof fetchImpl !== 'function') {
    throw new WechatError('当前运行环境没有可用的 fetch，请使用 Node.js 18 或更高版本。');
  }
  const normalizedProxyUrl = useDirect ? null : normalizeProxyUrl(proxyUrl);
  if (requestMethod === 'GET' && data !== undefined) {
    throw new WechatError('GET 请求不应携带 data。');
  }
  if (requestMethod === 'UPLOAD') {
    if (!upload || !Buffer.isBuffer(upload.buffer) || upload.buffer.length === 0) {
      throw new WechatError('UPLOAD 请求缺少封面图片数据。');
    }
    if (typeof upload.mimeType !== 'string' || !/^image\//i.test(upload.mimeType)) {
      throw new WechatError('UPLOAD 请求的 mimeType 必须是 image/*。');
    }
  }

  let requestUrl;
  let init;
  if (useDirect) {
    requestUrl = url;
    init = {
      method: requestMethod === 'UPLOAD' ? 'POST' : requestMethod,
      signal: timeoutSignal(timeoutMs),
    };
    if (requestMethod === 'POST') {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(data ?? {});
    } else if (requestMethod === 'UPLOAD') {
      if (typeof FormData === 'undefined' || typeof Blob === 'undefined') {
        throw new WechatError('当前 Node.js 不支持全局 FormData/Blob，请使用 Node.js 18 或更高版本。');
      }
      const form = new FormData();
      form.append('media', new Blob([upload.buffer], { type: upload.mimeType }), upload.fileName || 'cover.jpg');
      init.body = form;
    }
  } else {
    const proxyPayload = { url, method: requestMethod };
    if (requestMethod === 'POST') proxyPayload.data = data ?? {};
    if (requestMethod === 'UPLOAD') {
      proxyPayload.fileData = upload.buffer.toString('base64');
      proxyPayload.fileName = upload.fileName || 'cover.jpg';
      proxyPayload.mimeType = upload.mimeType;
    }
    requestUrl = normalizedProxyUrl;
    init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(proxyPayload),
      signal: timeoutSignal(timeoutMs),
    };
  }

  let response;
  try {
    response = await fetchImpl(requestUrl, init);
  } catch (error) {
    const reason = redactSensitive(
      error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      secrets,
    );
    const modeHint = useDirect
      ? '请检查网络或代理后重试'
      : '请检查 WECHAT_PROXY_URL 指向的 Worker 是否可用、网络是否正常，或稍后重试';
    throw new WechatError(
      `${step}失败：${useDirect ? '网络请求异常' : '无法通过微信代理完成请求'}（${reason}）。${modeHint}；若请求可能已被微信接收，请先到公众号后台核对，避免重复操作。`,
      { transient: true },
    );
  }

  let responseData;
  let rawText = null;
  if (typeof response?.text === 'function') {
    try {
      rawText = await response.text();
    } catch (error) {
      const reason = redactSensitive(error instanceof Error ? error.message : String(error), secrets);
      throw new WechatError(`${step}失败：读取${useDirect ? '微信' : '代理'}响应异常（${reason}）。`, {
        transient: true,
      });
    }
    try {
      responseData = JSON.parse(rawText);
    } catch {
      throw new WechatError(
        `${step}失败：${useDirect ? '微信' : '微信代理'}返回了非 JSON 响应（HTTP ${response?.status ?? 'unknown'}），响应内容已隐藏。${
          useDirect ? '请检查出口网络或稍后重试。' : '请检查 Worker 是否可用、WECHAT_PROXY_URL 是否正确，或稍后重试。'
        }`,
        { transient: Boolean(response?.status >= 500 || response?.status === 429) },
      );
    }
  } else if (typeof response?.json === 'function') {
    try {
      responseData = await response.json();
    } catch {
      throw new WechatError(
        `${step}失败：无法解析${useDirect ? '微信' : '代理'}响应（HTTP ${response?.status ?? 'unknown'}），响应内容已隐藏。`,
        { transient: Boolean(response?.status >= 500 || response?.status === 429) },
      );
    }
  } else {
    throw new WechatError(`${step}失败：${useDirect ? '微信' : '代理'}响应格式异常。`, {
      transient: true,
    });
  }

  if (!responseData || typeof responseData !== 'object' || Array.isArray(responseData)) {
    throw new WechatError(`${step}失败：${useDirect ? '微信' : '代理'}响应不是有效的 JSON 对象。`, {
      transient: false,
    });
  }

  const errcode =
    responseData.errcode === undefined || responseData.errcode === null ? 0 : Number(responseData.errcode);
  if (errcode !== 0) {
    throw createApiError(step, responseData, secrets);
  }
  if (!useDirect && typeof responseData.error === 'string' && responseData.error.trim()) {
    const safeProxyError = truncateForWechat(redactSensitive(responseData.error, secrets), 300);
    throw new WechatError(
      `${step}失败：微信代理返回错误（HTTP ${response?.status ?? 'unknown'}）：${safeProxyError}。请检查 Worker 是否可用、WECHAT_PROXY_URL 是否正确，或稍后重试；脚本不会自动回退直连。`,
      { transient: Boolean(response?.status >= 500 || response?.status === 429) },
    );
  }
  if (response && response.ok === false) {
    throw new WechatError(
      `${step}失败：HTTP ${response.status ?? 'unknown'}，响应内容已隐藏。${
        useDirect ? '请检查出口网络或稍后重试。' : '请检查 Worker 是否可用或稍后重试。'
      }`,
      { transient: Boolean(response.status >= 500 || response.status === 429) },
    );
  }
  return responseData;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function coverMimeType(filename) {
  const extension = path.extname(filename).toLowerCase();
  if (extension === '.png') return 'image/png';
  if (extension === '.gif') return 'image/gif';
  if (extension === '.bmp') return 'image/bmp';
  return 'image/jpeg';
}

async function fetchStableToken({
  appId,
  appSecret,
  direct,
  proxyUrl,
  fetchImpl,
  timeoutMs,
  secrets,
  log,
}) {
  log('正在获取稳定版 access_token…');
  const data = await forwardWechatRequest({
    step: '获取稳定版 access_token（stable_token）',
    url: `${WECHAT_API_BASE}/cgi-bin/stable_token`,
    method: 'POST',
    data: {
      grant_type: 'client_credential',
      appid: appId,
      secret: appSecret,
    },
    direct,
    proxyUrl,
    fetchImpl,
    timeoutMs,
    secrets,
  });
  if (typeof data.access_token !== 'string' || !data.access_token) {
    throw new WechatError('获取稳定版 access_token 失败：响应中缺少 access_token。');
  }
  log('稳定版 access_token 获取成功。');
  return data.access_token;
}

async function uploadCover({
  coverBuffer,
  coverPath,
  token,
  direct,
  proxyUrl,
  fetchImpl,
  timeoutMs,
  secrets,
  log,
}) {
  log('正在上传封面素材（material/add_material，type=image）…');
  const filename = path.basename(coverPath) || 'wechat-cover.jpg';
  const data = await forwardWechatRequest({
    step: '上传封面素材（material/add_material）',
    url: `${WECHAT_API_BASE}/cgi-bin/material/add_material?access_token=${encodeURIComponent(token)}&type=image`,
    method: 'UPLOAD',
    upload: {
      buffer: coverBuffer,
      fileName: filename,
      mimeType: coverMimeType(filename),
    },
    direct,
    proxyUrl,
    fetchImpl,
    timeoutMs,
    secrets,
  });
  if (typeof data.media_id !== 'string' || !data.media_id) {
    throw new WechatError('上传封面素材失败：响应中缺少 media_id。');
  }
  log('封面素材上传成功。');
  return data.media_id;
}

async function waitForPublish({
  publishId,
  token,
  direct,
  proxyUrl,
  fetchImpl,
  pollAttempts,
  pollIntervalMs,
  sleepImpl,
  timeoutMs,
  secrets,
  log,
}) {
  let lastStatus = null;
  for (let attempt = 1; attempt <= pollAttempts; attempt += 1) {
    let data;
    try {
      data = await forwardWechatRequest({
        step: '查询发布状态（freepublish/get）',
        url: `${WECHAT_API_BASE}/cgi-bin/freepublish/get?access_token=${encodeURIComponent(token)}`,
        method: 'POST',
        data: { publish_id: publishId },
        direct,
        proxyUrl,
        fetchImpl,
        timeoutMs,
        secrets,
      });
    } catch (error) {
      if (!(error instanceof WechatError) || !error.transient || attempt >= pollAttempts) throw error;
      log(
        `查询发布状态遇到临时错误（第 ${attempt}/${pollAttempts} 次），${pollIntervalMs}ms 后重试：${redactSensitive(error.message, secrets)}`,
      );
      await sleepImpl(pollIntervalMs);
      continue;
    }

    const status = Number(data.publish_status);
    lastStatus = Number.isFinite(status) ? status : null;
    if (status === 0) {
      log('微信发布成功（publish_status=0）。');
      return data;
    }
    if (status === 1) {
      log(`发布处理中（publish_status=1，第 ${attempt}/${pollAttempts} 次查询）…`);
      if (attempt < pollAttempts) await sleepImpl(pollIntervalMs);
      continue;
    }

    const failIndexes =
      Array.isArray(data.fail_idx) && data.fail_idx.length > 0
        ? `，失败文章编号：${data.fail_idx.join(', ')}`
        : '';
    const hints = {
      2: '原创声明未通过。本脚本不会自动设置原创声明，请到公众号后台检查并手动处理。',
      3: '常规失败，请到公众号后台检查草稿箱和发表记录后处理。',
      4: '平台审核不通过，请到公众号后台查看审核原因并修改内容。',
      5: '发布成功后文章被删除，请到公众号后台核对。',
      6: '发布成功后文章被系统封禁，请到公众号后台查看违规提示并处理。',
    };
    throw new WechatError(
      `发布失败：publish_status=${Number.isFinite(status) ? status : String(data.publish_status)}（${
        PUBLISH_STATUS_TEXT[status] ?? '未知状态'
      }，publish_id=${publishId}${failIndexes}）。${
        hints[status] ?? '请到公众号后台核对发布记录。'
      }`,
      { code: Number.isFinite(status) ? status : null },
    );
  }

  throw new WechatError(
    `等待发布结果超时：已查询 ${pollAttempts} 次，publish_status=${lastStatus ?? '未知'}（publish_id=${publishId}）。任务可能仍在处理，请先到公众号后台核对，不要直接重复运行以免产生重复内容。`,
    { code: lastStatus, transient: true },
  );
}

function normalizePollOptions(pollAttempts, pollIntervalMs) {
  const attempts = pollAttempts ?? DEFAULT_POLL_ATTEMPTS;
  const interval = pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError('pollAttempts 必须是大于等于 1 的整数。');
  }
  if (!Number.isInteger(interval) || interval < 0) {
    throw new RangeError('pollIntervalMs 必须是大于等于 0 的整数。');
  }
  return { pollAttempts: attempts, pollIntervalMs: interval };
}

/**
 * Run the complete WeChat publishing flow with injectable fetch/sleep for tests.
 * No token, AppSecret, or token-bearing URL is ever logged.
 */
export async function publishWechatArticles(options = {}) {
  const {
    articles,
    appId,
    appSecret,
    coverPath,
    direct = false,
    proxyUrl = DEFAULT_WECHAT_PROXY_URL,
    fetchImpl = globalThis.fetch,
    sleepImpl = defaultSleep,
    log = () => {},
    timeoutMs = 30000,
    lexiconEntries,
    publishGateLabel = AI_PUBLISH_LABEL,
    chineseWordBoundary = false,
  } = options;

  validateArticles(articles);
  const gateEntries = Array.isArray(lexiconEntries)
    ? lexiconEntries
    : (await loadAiPublishLexicon()).entries;
  const publishGate = assertPublishArticlesClean(articles, gateEntries, {
    label: publishGateLabel,
    chineseWordBoundary,
  });
  if (typeof appId !== 'string' || !appId.trim()) {
    throw new WechatError('缺少环境变量 WECHAT_APP_ID（请配置 GitHub Actions Secret）。');
  }
  if (typeof appSecret !== 'string' || !appSecret.trim()) {
    throw new WechatError('缺少环境变量 WECHAT_APP_SECRET（请配置 GitHub Actions Secret）。');
  }
  if (typeof coverPath !== 'string' || !coverPath.trim()) {
    throw new WechatError('缺少封面图片路径（默认应为 assets/wechat-cover.jpg）。');
  }
  if (typeof fetchImpl !== 'function') {
    throw new WechatError('当前运行环境没有可用的 fetch，请使用 Node.js 18 或更高版本。');
  }
  const useDirect = direct === true;
  const normalizedProxyUrl = useDirect ? null : normalizeProxyUrl(proxyUrl);
  const { pollAttempts, pollIntervalMs } = normalizePollOptions(
    options.pollAttempts,
    options.pollIntervalMs,
  );

  const normalizedAppId = appId.trim();
  const normalizedAppSecret = appSecret.trim();
  const secrets = [normalizedAppId, normalizedAppSecret].filter(Boolean);
  const safeLog = (message) => {
    if (typeof log === 'function') log(redactSensitive(message, secrets));
  };
  safeLog(formatPublishGatePass(publishGate));
  safeLog(
    useDirect
      ? '使用直连微信 API 模式（已显式设置 WECHAT_DIRECT=1 或 direct:true，绕过代理）。'
      : '使用微信代理转发模式（WECHAT_PROXY_URL 或默认已部署 Worker）。',
  );

  let coverBuffer;
  try {
    const coverStat = await fs.stat(coverPath);
    if (!coverStat.isFile()) throw new Error('不是普通文件');
    if (coverStat.size <= 0) throw new Error('文件为空');
    if (coverStat.size >= 2 * 1024 * 1024) throw new Error('文件达到或超过 2MB');
    coverBuffer = await fs.readFile(coverPath);
  } catch (error) {
    throw new WechatError(
      `无法读取封面图片 ${coverPath}：${error instanceof Error ? error.message : String(error)}。请确认 assets/wechat-cover.jpg 存在且小于 2MB。`,
    );
  }

  const batches = batchArticles(articles, MAX_ARTICLES_PER_DRAFT);
  const results = [];
  let token = '';
  try {
    token = await fetchStableToken({
      appId: normalizedAppId,
      appSecret: normalizedAppSecret,
      direct: useDirect,
      proxyUrl: normalizedProxyUrl,
      fetchImpl,
      timeoutMs,
      secrets,
      log: safeLog,
    });
    secrets.push(token);

    const coverMediaId = await uploadCover({
      coverBuffer,
      coverPath,
      token,
      direct: useDirect,
      proxyUrl: normalizedProxyUrl,
      fetchImpl,
      timeoutMs,
      secrets,
      log: safeLog,
    });

    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      const batch = batches[batchIndex];
      const batchNumber = batchIndex + 1;
      const payload = buildDraftPayload(batch, { thumbMediaId: coverMediaId });

      safeLog(`正在创建草稿（第 ${batchNumber}/${batches.length} 批，共 ${batch.length} 篇）…`);
      const draftData = await forwardWechatRequest({
        step: `创建草稿（draft/add，第 ${batchNumber} 批）`,
        url: `${WECHAT_API_BASE}/cgi-bin/draft/add?access_token=${encodeURIComponent(token)}`,
        method: 'POST',
        data: payload,
        direct: useDirect,
        proxyUrl: normalizedProxyUrl,
        fetchImpl,
        timeoutMs,
        secrets,
      });
      if (typeof draftData.media_id !== 'string' || !draftData.media_id) {
        throw new WechatError(`创建草稿失败：第 ${batchNumber} 批响应缺少 media_id。`);
      }
      safeLog(`草稿创建成功（media_id=${draftData.media_id}）。`);

      safeLog(`正在提交发布（第 ${batchNumber}/${batches.length} 批）…`);
      const submitData = await forwardWechatRequest({
        step: `提交发布（freepublish/submit，第 ${batchNumber} 批）`,
        url: `${WECHAT_API_BASE}/cgi-bin/freepublish/submit?access_token=${encodeURIComponent(token)}`,
        method: 'POST',
        data: { media_id: draftData.media_id },
        direct: useDirect,
        proxyUrl: normalizedProxyUrl,
        fetchImpl,
        timeoutMs,
        secrets,
      });
      const publishId =
        submitData.publish_id === undefined || submitData.publish_id === null
          ? ''
          : String(submitData.publish_id);
      if (!publishId) {
        throw new WechatError(`提交发布失败：第 ${batchNumber} 批响应缺少 publish_id。`);
      }
      safeLog(`发布任务已提交（publish_id=${publishId}），开始轮询结果…`);

      const publishData = await waitForPublish({
        publishId,
        token,
        direct: useDirect,
        proxyUrl: normalizedProxyUrl,
        fetchImpl,
        pollAttempts,
        pollIntervalMs,
        sleepImpl,
        timeoutMs,
        secrets,
        log: safeLog,
      });

      const articleUrls = Array.isArray(publishData.article_detail?.item)
        ? publishData.article_detail.item
            .map((item) => (typeof item?.article_url === 'string' ? item.article_url : null))
            .filter(Boolean)
        : [];
      results.push({
        batchIndex: batchNumber,
        articleCount: batch.length,
        draftMediaId: draftData.media_id,
        publishId,
        publishStatus: 0,
        articleId: typeof publishData.article_id === 'string' ? publishData.article_id : null,
        articleUrls,
      });
    }
  } catch (error) {
    let message = redactSensitive(error instanceof Error ? error.message : String(error), secrets);
    if (results.length > 0) {
      message = `前 ${results.length}/${batches.length} 批已发布成功，后续批次失败。${message}`;
    }
    const wrapped = new WechatError(message, {
      code: error instanceof WechatError ? error.code : null,
      transient: error instanceof WechatError ? error.transient : false,
    });
    if (results.length > 0) wrapped.partialResults = results;
    throw wrapped;
  }

  safeLog(`全部发布完成：共 ${articles.length} 篇，${batches.length} 个批次。`);
  return {
    articleCount: articles.length,
    batchCount: batches.length,
    results,
  };
}

/**
 * Save articles to the WeChat Official Account draft box only. This flow never
 * calls freepublish/submit and never publishes anything; the account owner
 * reviews and publishes the drafts manually.
 */
export async function publishWechatDrafts(options = {}) {
  const {
    articles,
    appId,
    appSecret,
    coverPath,
    direct = false,
    proxyUrl = DEFAULT_WECHAT_PROXY_URL,
    fetchImpl = globalThis.fetch,
    log = () => {},
    timeoutMs = 30000,
    lexiconEntries,
    publishGateLabel = AI_PUBLISH_LABEL,
    chineseWordBoundary = false,
  } = options;
  validateArticles(articles);
  const gateEntries = Array.isArray(lexiconEntries)
    ? lexiconEntries
    : (await loadAiPublishLexicon()).entries;
  const publishGate = assertPublishArticlesClean(articles, gateEntries, {
    label: publishGateLabel,
    chineseWordBoundary,
  });
  if (typeof appId !== 'string' || !appId.trim()) {
    throw new WechatError('缺少环境变量 WECHAT_APP_ID（请配置 GitHub Actions Secret）。');
  }
  if (typeof appSecret !== 'string' || !appSecret.trim()) {
    throw new WechatError('缺少环境变量 WECHAT_APP_SECRET（请配置 GitHub Actions Secret）。');
  }
  if (typeof coverPath !== 'string' || !coverPath.trim()) {
    throw new WechatError('缺少封面图片路径（默认应为 assets/wechat-cover.jpg）。');
  }
  if (typeof fetchImpl !== 'function') {
    throw new WechatError('当前运行环境没有可用的 fetch，请使用 Node.js 18 或更高版本。');
  }
  const useDirect = direct === true;
  const normalizedProxyUrl = useDirect ? null : normalizeProxyUrl(proxyUrl);
  const normalizedAppId = appId.trim();
  const normalizedAppSecret = appSecret.trim();
  const secrets = [normalizedAppId, normalizedAppSecret].filter(Boolean);
  const safeLog = (message) => {
    if (typeof log === 'function') log(redactSensitive(message, secrets));
  };
  safeLog(formatPublishGatePass(publishGate));
  safeLog(
    useDirect
      ? '使用直连微信 API 模式（已显式设置 WECHAT_DIRECT=1 或 direct:true，绕过代理）。'
      : '使用微信代理转发模式（WECHAT_PROXY_URL 或默认已部署 Worker）。',
  );
  let coverBuffer;
  try {
    const coverStat = await fs.stat(coverPath);
    if (!coverStat.isFile()) throw new Error('不是普通文件');
    if (coverStat.size <= 0) throw new Error('文件为空');
    if (coverStat.size >= 2 * 1024 * 1024) throw new Error('文件达到或超过 2MB');
    coverBuffer = await fs.readFile(coverPath);
  } catch (error) {
    throw new WechatError(
      `无法读取封面图片 ${coverPath}：${error instanceof Error ? error.message : String(error)}。请确认 assets/wechat-cover.jpg 存在且小于 2MB。`,
    );
  }

  const batches = batchArticles(articles, MAX_ARTICLES_PER_DRAFT);
  const results = [];
  let token = '';
  try {
    token = await fetchStableToken({
      appId: normalizedAppId,
      appSecret: normalizedAppSecret,
      direct: useDirect,
      proxyUrl: normalizedProxyUrl,
      fetchImpl,
      timeoutMs,
      secrets,
      log: safeLog,
    });
    secrets.push(token);
    const coverMediaId = await uploadCover({
      coverBuffer,
      coverPath,
      token,
      direct: useDirect,
      proxyUrl: normalizedProxyUrl,
      fetchImpl,
      timeoutMs,
      secrets,
      log: safeLog,
    });
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      const batch = batches[batchIndex];
      const batchNumber = batchIndex + 1;
      const payload = buildDraftPayload(batch, { thumbMediaId: coverMediaId });
      safeLog(`正在保存草稿（第 ${batchNumber}/${batches.length} 批，共 ${batch.length} 篇）…`);
      const draftData = await forwardWechatRequest({
        step: `创建草稿（draft/add，第 ${batchNumber} 批）`,
        url: `${WECHAT_API_BASE}/cgi-bin/draft/add?access_token=${encodeURIComponent(token)}`,
        method: 'POST',
        data: payload,
        direct: useDirect,
        proxyUrl: normalizedProxyUrl,
        fetchImpl,
        timeoutMs,
        secrets,
      });
      if (typeof draftData.media_id !== 'string' || !draftData.media_id) {
        throw new WechatError(`创建草稿失败：第 ${batchNumber} 批响应缺少 media_id。`);
      }
      safeLog(`草稿已保存（media_id=${draftData.media_id}）。`);
      results.push({
        batchIndex: batchNumber,
        articleCount: batch.length,
        draftMediaId: draftData.media_id,
        articleTitles: batch.map((article) => article.title),
      });
    }
  } catch (error) {
    let message = redactSensitive(error instanceof Error ? error.message : String(error), secrets);
    if (results.length > 0) {
      message = `前 ${results.length}/${batches.length} 批草稿已保存，后续批次失败。${message}`;
    }
    const wrapped = new WechatError(message, {
      code: error instanceof WechatError ? error.code : null,
      transient: error instanceof WechatError ? error.transient : false,
    });
    if (results.length > 0) wrapped.partialResults = results;
    throw wrapped;
  }
  safeLog(`草稿保存完成：共 ${articles.length} 篇，${batches.length} 个批次；未执行发布。`);
  return { articleCount: articles.length, batchCount: batches.length, results };
}

function normalizeDraftMediaIds(input) {
  const chunks = Array.isArray(input) ? input : [input];
  const values = chunks
    .flatMap((chunk) => (typeof chunk === 'string' ? chunk.split(/[\s,，;；]+/) : []))
    .map((value) => value.trim())
    .filter(Boolean);
  const ids = [...new Set(values)];
  if (ids.some((id) => !/^[A-Za-z0-9_=-]{8,512}$/.test(id))) {
    throw new WechatError('草稿 media_id 格式不合法；只接受字母、数字、下划线、连字符和等号。');
  }
  return ids;
}

/**
 * Delete existing WeChat drafts by media_id. Used by the resend workflow to
 * replace drafts created before the publish gate existed. Only calls
 * stable_token and draft/delete.
 */
export async function deleteWechatDrafts(options = {}) {
  const {
    mediaIds,
    appId,
    appSecret,
    direct = false,
    proxyUrl = DEFAULT_WECHAT_PROXY_URL,
    fetchImpl = globalThis.fetch,
    log = () => {},
    timeoutMs = 30000,
  } = options;
  const ids = normalizeDraftMediaIds(mediaIds);
  if (ids.length === 0) return { deletedCount: 0, results: [] };
  if (typeof appId !== 'string' || !appId.trim()) {
    throw new WechatError('缺少环境变量 WECHAT_APP_ID（请配置 GitHub Actions Secret）。');
  }
  if (typeof appSecret !== 'string' || !appSecret.trim()) {
    throw new WechatError('缺少环境变量 WECHAT_APP_SECRET（请配置 GitHub Actions Secret）。');
  }
  if (typeof fetchImpl !== 'function') {
    throw new WechatError('当前运行环境没有可用的 fetch，请使用 Node.js 18 或更高版本。');
  }
  const useDirect = direct === true;
  const normalizedProxyUrl = useDirect ? null : normalizeProxyUrl(proxyUrl);
  const normalizedAppId = appId.trim();
  const normalizedAppSecret = appSecret.trim();
  const secrets = [normalizedAppId, normalizedAppSecret].filter(Boolean);
  const safeLog = (message) => {
    if (typeof log === 'function') log(redactSensitive(message, secrets));
  };
  const results = [];
  let token = '';
  try {
    token = await fetchStableToken({
      appId: normalizedAppId,
      appSecret: normalizedAppSecret,
      direct: useDirect,
      proxyUrl: normalizedProxyUrl,
      fetchImpl,
      timeoutMs,
      secrets,
      log: safeLog,
    });
    secrets.push(token);
    for (const mediaId of ids) {
      safeLog(`正在删除旧草稿（media_id=${mediaId}）…`);
      await forwardWechatRequest({
        step: '删除旧草稿（draft/delete）',
        url: `${WECHAT_API_BASE}/cgi-bin/draft/delete?access_token=${encodeURIComponent(token)}`,
        method: 'POST',
        data: { media_id: mediaId },
        direct: useDirect,
        proxyUrl: normalizedProxyUrl,
        fetchImpl,
        timeoutMs,
        secrets,
      });
      results.push({ mediaId, deleted: true });
      safeLog(`旧草稿已删除（media_id=${mediaId}）。`);
    }
  } catch (error) {
    const safeMessage = redactSensitive(error instanceof Error ? error.message : String(error), secrets);
    const wrapped = new WechatError(
      results.length > 0
        ? `前 ${results.length}/${ids.length} 个旧草稿已删除，后续删除失败：${safeMessage}`
        : safeMessage,
      {
        code: error instanceof WechatError ? error.code : null,
        transient: error instanceof WechatError ? error.transient : false,
      },
    );
    if (results.length > 0) wrapped.partialResults = results;
    throw wrapped;
  }
  safeLog(`旧草稿删除完成：共 ${results.length} 个。`);
  return { deletedCount: results.length, results };
}

const CLI_USAGE = `用法：node scripts/wechat-publish.mjs [选项]

选项：
  --report <path>            指定已审计的 Markdown 报告；默认按 REPORT_DATE（或当天北京时间）
                             读取 reports/YYYY-MM/YYYY_MM_DD.md
  --dry-run                  不上传、不调用任何微信接口；把拆分后的 HTML 写入 .tmp/wechat-dry-run/
  --draft-only               只保存到公众号草稿箱，由人工检查后在后台发布（默认）
  --publish                  显式执行完整发布流程（提交发布并轮询结果，不推荐）
  --poll-attempts <n>        发布状态最多轮询次数（默认 ${DEFAULT_POLL_ATTEMPTS}）
  --poll-interval-ms <ms>    轮询间隔毫秒（默认 ${DEFAULT_POLL_INTERVAL_MS}）
  --author <name>            作者署名（默认 ${DEFAULT_AUTHOR}，最多 16 字）
  --date <YYYY-MM-DD>        报告日期（默认优先 REPORT_DATE，其次报告文件名，最后北京时间当天）
  --report-url <url>         覆盖“阅读原文”链接（默认 GitHub 仓库中的报告链接）
  --cover <path>             封面图片（默认 assets/wechat-cover.jpg）
  -h, --help                 显示帮助

默认只把已审计报告排版后保存到公众号草稿箱，不自动发布；确实需要自动发布时请显式加 --publish。
环境变量（仅真实上传需要，不要把值写入日志或提交到仓库）：
  WECHAT_APP_ID
  WECHAT_APP_SECRET
  WECHAT_PROXY_URL           微信代理地址（默认 ${DEFAULT_WECHAT_PROXY_URL}；可在
                             workflow 的 env 或本地环境中覆盖）
  WECHAT_DIRECT              设为 1 时显式绕过代理直连微信 API（不推荐；GitHub
                             托管 runner 没有固定出口 IP，可能触发 40164）
`;

function parseCliArgs(argv) {
  const options = {
    dryRun: false,
    publish: false,
    help: false,
    report: null,
    date: null,
    reportUrl: null,
    author: DEFAULT_AUTHOR,
    cover: null,
    pollAttempts: DEFAULT_POLL_ATTEMPTS,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  };

  const readValue = (flag, index, inlineValue) => {
    if (inlineValue !== undefined) {
      if (!inlineValue) throw new Error(`选项 ${flag} 需要一个值。`);
      return inlineValue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`选项 ${flag} 需要一个值。`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (raw === '--draft-only') {
      options.publish = false;
      continue;
    }
    if (raw === '--publish') {
      options.publish = true;
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      options.help = true;
      continue;
    }
    const equals = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = equals === -1 ? raw : raw.slice(0, equals);
    const inlineValue = equals === -1 ? undefined : raw.slice(equals + 1);
    if (!['--report', '--date', '--report-url', '--author', '--cover', '--poll-attempts', '--poll-interval-ms'].includes(flag)) {
      throw new Error(`未知参数：${raw}。使用 --help 查看用法。`);
    }
    const value = readValue(flag, i, inlineValue);
    if (equals === -1) i += 1;
    if (flag === '--report') options.report = value;
    else if (flag === '--date') options.date = value;
    else if (flag === '--report-url') options.reportUrl = value;
    else if (flag === '--author') options.author = value;
    else if (flag === '--cover') options.cover = value;
    else if (flag === '--poll-attempts') {
      if (!/^\d+$/.test(value)) throw new Error('--poll-attempts 必须是正整数。');
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error('--poll-attempts 必须是正整数。');
      options.pollAttempts = parsed;
    } else if (flag === '--poll-interval-ms') {
      if (!/^\d+$/.test(value)) throw new Error('--poll-interval-ms 必须是非负整数。');
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) throw new Error('--poll-interval-ms 必须是非负整数。');
      options.pollIntervalMs = parsed;
    }
  }
  return options;
}

function inferDateFromReportPath(reportPath) {
  const match = /^(\d{4})_(\d{2})_(\d{2})\.md$/i.exec(path.basename(reportPath));
  if (!match) return null;
  const candidate = `${match[1]}-${match[2]}-${match[3]}`;
  return isValidDateString(candidate) ? candidate : null;
}

function resolveCliDate(options, env, reportPath) {
  if (options.date) {
    if (!isValidDateString(options.date)) throw new Error('--date 必须是有效的 YYYY-MM-DD 日期。');
    return options.date;
  }
  const envDate = typeof env.REPORT_DATE === 'string' ? env.REPORT_DATE.trim() : '';
  if (envDate) {
    if (!isValidDateString(envDate)) {
      throw new Error('REPORT_DATE 必须是有效的 YYYY-MM-DD 日期（只输出格式错误，不输出其他环境变量值）。');
    }
    return envDate;
  }
  const inferred = inferDateFromReportPath(reportPath);
  if (inferred) return inferred;
  return todayInShanghai();
}

function dryRunManifest({ articles, date, author, reportUrl, maxHtmlChars, batches, files }) {
  return {
    date,
    author,
    reportUrl,
    maxHtmlChars,
    articleCount: articles.length,
    batchCount: batches.length,
    batches: batches.map((batch, index) => ({
      batchIndex: index + 1,
      articleIndexes: batch.map((article) => articles.indexOf(article) + 1),
      titles: batch.map((article) => article.title),
    })),
    articles: articles.map((article, index) => ({
      index: index + 1,
      file: files[index],
      title: article.title,
      author: article.author,
      digest: article.digest,
      htmlChars: article.content.length,
      contentSourceUrl: article.content_source_url,
    })),
  };
}

/**
 * CLI runner with injectable runtime for tests. Never calls fetch in dry-run mode.
 */
export async function runCli(argv = process.argv.slice(2), runtime = {}) {
  const env = runtime.env ?? process.env;
  const cwd = runtime.cwd ?? process.cwd();
  const stdout = runtime.stdout ?? process.stdout;
  const stderr = runtime.stderr ?? process.stderr;
  const writeOut = (text) => stdout.write(`${text}\n`);
  const writeErr = (text) => stderr.write(`${text}\n`);

  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    writeErr(`参数错误：${error instanceof Error ? error.message : String(error)}`);
    writeErr(CLI_USAGE.trimEnd());
    return 1;
  }

  if (options.help) {
    writeOut(CLI_USAGE.trimEnd());
    return 0;
  }

  let reportPath = null;
  let appId = '';
  let appSecret = '';
  let proxyUrl = DEFAULT_WECHAT_PROXY_URL;
  let direct = false;
  try {
    appId = typeof env.WECHAT_APP_ID === 'string' ? env.WECHAT_APP_ID.trim() : '';
    appSecret = typeof env.WECHAT_APP_SECRET === 'string' ? env.WECHAT_APP_SECRET.trim() : '';
    proxyUrl =
      typeof env.WECHAT_PROXY_URL === 'string' && env.WECHAT_PROXY_URL.trim()
        ? env.WECHAT_PROXY_URL.trim()
        : DEFAULT_WECHAT_PROXY_URL;
    direct = String(env.WECHAT_DIRECT ?? '').trim() === '1';

    if (!options.dryRun && (!appId || !appSecret)) {
      const missing = [];
      if (!appId) missing.push('WECHAT_APP_ID');
      if (!appSecret) missing.push('WECHAT_APP_SECRET');
      throw new Error(
        `缺少环境变量：${missing.join('、')}。请在 GitHub 仓库 Settings → Secrets and variables → Actions 中配置；脚本不会输出任何 Secret 值。`,
      );
    }

    // Report path is resolved before date so the filename can supply the date.
    const preliminaryDate = (() => {
      if (options.date && !isValidDateString(options.date)) {
        throw new Error('--date 必须是有效的 YYYY-MM-DD 日期。');
      }
      if (options.report) return null;
      if (env.REPORT_DATE !== undefined && String(env.REPORT_DATE).trim() && !isValidDateString(String(env.REPORT_DATE).trim())) {
        throw new Error('REPORT_DATE 必须是有效的 YYYY-MM-DD 日期（只输出格式错误，不输出其他环境变量值）。');
      }
      return options.date || (env.REPORT_DATE ? String(env.REPORT_DATE).trim() : null);
    })();

    if (options.report) {
      reportPath = path.resolve(cwd, options.report);
    } else {
      const dateForPath = preliminaryDate || todayInShanghai();
      reportPath = path.join(
        cwd,
        'reports',
        dateForPath.slice(0, 7),
        `${dateForPath.replaceAll('-', '_')}.md`,
      );
    }

    const date = resolveCliDate(options, env, reportPath);
    const repository = typeof env.GITHUB_REPOSITORY === 'string' && env.GITHUB_REPOSITORY.trim()
      ? env.GITHUB_REPOSITORY.trim()
      : DEFAULT_REPOSITORY;
    const reportUrl = options.reportUrl ?? defaultReportUrl(date, repository);

    let markdown;
    try {
      markdown = await fs.readFile(reportPath, 'utf8');
    } catch (error) {
      throw new Error(
        `找不到或无法读取日报：${reportPath}（${error instanceof Error ? error.message : String(error)}）。请先完成日报生成与审计，或用 --report 指定路径。`,
      );
    }

    const articles = await buildWechatArticlesWithRenderer(markdown, {
      date,
      reportUrl,
      author: options.author,
      maxHtmlChars: DEFAULT_MAX_HTML_CHARS,
    });
    const batches = batchArticles(articles, MAX_ARTICLES_PER_DRAFT);
    const publishLexicon = await loadAiPublishLexicon();
    const publishGate = assertPublishArticlesClean(articles, publishLexicon.entries, {
      label: AI_PUBLISH_LABEL,
    });
    writeOut(formatPublishGatePass(publishGate));

    if (options.dryRun) {
      const outputDir = path.join(cwd, '.tmp', 'wechat-dry-run');
      await fs.rm(outputDir, { recursive: true, force: true });
      await fs.mkdir(outputDir, { recursive: true });
      const width = Math.max(2, String(articles.length).length);
      const files = articles.map(
        (_, index) => `article-${String(index + 1).padStart(width, '0')}.html`,
      );
      for (let index = 0; index < articles.length; index += 1) {
        await fs.writeFile(path.join(outputDir, files[index]), articles[index].content, 'utf8');
      }
      await fs.writeFile(
        path.join(outputDir, 'manifest.json'),
        `${JSON.stringify(
          dryRunManifest({
            articles,
            date,
            author: articles[0].author,
            reportUrl,
            maxHtmlChars: DEFAULT_MAX_HTML_CHARS,
            batches,
            files,
          }),
          null,
          2,
        )}\n`,
        'utf8',
      );

      writeOut(`公众号发布演练（dry-run）：共拆分为 ${articles.length} 篇，${batches.length} 个草稿批次（每批最多 ${MAX_ARTICLES_PER_DRAFT} 篇）。`);
      writeOut(`输出目录：${outputDir}`);
      for (let index = 0; index < articles.length; index += 1) {
        writeOut(
          `${index + 1}. ${articles[index].title}｜HTML 字符数：${articles[index].content.length}｜摘要字数：${charLength(articles[index].digest)}｜文件：${files[index]}`,
        );
      }
      writeOut('未调用任何微信接口，未上传封面；请检查 .tmp/wechat-dry-run/ 后再移除 --dry-run 正式保存到草稿箱。');
      return 0;
    }

    const coverPath = options.cover
      ? path.resolve(cwd, options.cover)
      : path.join(REPO_ROOT, 'assets', 'wechat-cover.jpg');
    if (options.publish) {
      const result = await publishWechatArticles({
        articles,
        appId,
        appSecret,
        coverPath,
        direct,
        proxyUrl,
        fetchImpl: runtime.fetchImpl ?? globalThis.fetch,
        sleepImpl: runtime.sleepImpl ?? defaultSleep,
        pollAttempts: options.pollAttempts,
        pollIntervalMs: options.pollIntervalMs,
        log: (line) => writeOut(`[wechat] ${line}`),
        lexiconEntries: publishLexicon.entries,
        publishGateLabel: AI_PUBLISH_LABEL,
      });
      writeOut(`发布完成：共 ${result.articleCount} 篇，${result.batchCount} 个批次。`);
      for (const item of result.results) {
        writeOut(
          `批次 ${item.batchIndex}：${item.articleCount} 篇，publish_id=${item.publishId}${
            item.articleId ? `，article_id=${item.articleId}` : ''
          }`,
        );
        for (const url of item.articleUrls) writeOut(`  ${url}`);
      }
    } else {
      const result = await publishWechatDrafts({
        articles,
        appId,
        appSecret,
        coverPath,
        direct,
        proxyUrl,
        fetchImpl: runtime.fetchImpl ?? globalThis.fetch,
        log: (line) => writeOut(`[wechat] ${line}`),
        lexiconEntries: publishLexicon.entries,
        publishGateLabel: AI_PUBLISH_LABEL,
      });
      writeOut(`草稿已保存到公众号草稿箱：共 ${result.articleCount} 篇，${result.batchCount} 个批次；未自动发布，请在后台检查后手动发布。`);
      for (const item of result.results) {
        writeOut(
          `批次 ${item.batchIndex}：${item.articleCount} 篇，草稿 media_id=${item.draftMediaId}，标题：${item.articleTitles.join(' / ')}`,
        );
      }
    }
    return 0;
  } catch (error) {
    const safeMessage = redactSensitive(
      error instanceof Error ? error.message : String(error),
      [appId, appSecret].filter(Boolean),
    );
    writeErr(`✗ ${safeMessage}`);
    return 1;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const invoked = fsSync.realpathSync(process.argv[1]);
    const self = fsSync.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? invoked.toLowerCase() === self.toLowerCase()
      : invoked === self;
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2))
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stderr.write(`✗ ${redactSensitive(error instanceof Error ? error.message : String(error))}\n`);
      process.exitCode = 1;
    });
}
