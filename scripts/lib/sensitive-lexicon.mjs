import fs from 'node:fs/promises';
import path from 'node:path';
import { redactSecrets } from './child-env.mjs';

export const LEXICON_REL_DIR = '.dsh/skills/sensitive-lexicon/Vocabulary';
export const LEXICON_MASK = '【词库命中已遮蔽】';

export function isPureAscii(value) {
  return /^[\x00-\x7F]+$/.test(value);
}

function normalizeLine(value) {
  return String(value ?? '').replace(/^\uFEFF/, '').trim().normalize('NFC');
}

/**
 * Resolve vocabulary files. With no explicit list, every .txt file in the
 * synced vocabulary directory is used, so the lexicon itself decides what is
 * checked. No term is filtered by length or character class.
 */
export async function resolveLexiconFiles(lexiconDir, fileNames) {
  const dir = path.resolve(lexiconDir);
  if (Array.isArray(fileNames) && fileNames.length) return [...fileNames];
  const names = await fs.readdir(dir);
  return names.filter((name) => name.toLowerCase().endsWith('.txt')).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
}

/**
 * Load every non-empty line from the selected vocabulary files and return
 * de-duplicated term entries. ASCII terms are matched case-insensitively.
 */
export async function loadLexiconEntries(lexiconDir, fileNames) {
  const dir = path.resolve(lexiconDir);
  const files = await resolveLexiconFiles(dir, fileNames);
  const entries = new Map();
  let rawLineCount = 0;
  for (const fileName of files) {
    const filePath = path.join(dir, fileName);
    const text = await fs.readFile(filePath, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const term = normalizeLine(rawLine);
      if (!term) continue;
      rawLineCount += 1;
      const ascii = isPureAscii(term);
      const key = term.toLowerCase();
      if (!entries.has(key)) {
        entries.set(key, { term, normalized: key, ascii, files: [] });
      }
      const entry = entries.get(key);
      if (!entry.files.includes(fileName)) entry.files.push(fileName);
    }
  }
  return { entries: [...entries.values()], rawLineCount, files };
}

function isAsciiWordChar(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

let zhWordSegmenter = null;

function wordSegments(line) {
  if (typeof Intl?.Segmenter !== 'function') return null;
  if (!zhWordSegmenter) zhWordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
  return [...zhWordSegmenter.segment(line)].map(({ index, segment }) => ({ start: index, end: index + segment.length }));
}

function isInsideLongerWord(segments, start, end) {
  if (!segments) return false;
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const segment = segments[mid];
    if (segment.end <= start) {
      low = mid + 1;
    } else if (segment.start > start) {
      high = mid - 1;
    } else {
      return segment.start <= start && segment.end >= end && segment.end - segment.start > end - start;
    }
  }
  return false;
}

function countAsciiOccurrences(lineLower, termLower) {
  let count = 0;
  let from = 0;
  while (from <= lineLower.length - termLower.length) {
    const index = lineLower.indexOf(termLower, from);
    if (index < 0) break;
    const before = index === 0 ? NaN : lineLower.charCodeAt(index - 1);
    const afterIndex = index + termLower.length;
    const after = afterIndex >= lineLower.length ? NaN : lineLower.charCodeAt(afterIndex);
    if (!isAsciiWordChar(before) && !isAsciiWordChar(after)) count += 1;
    from = index + Math.max(1, termLower.length);
  }
  return count;
}

function excerptAround(line, index, length, span = 34) {
  if (index < 0) return line.slice(0, 80);
  const start = Math.max(0, index - span);
  const end = Math.min(line.length, index + length + span);
  return `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
}

/**
 * Term hits from the lexicon. Any hit is a hard violation: `allHits` carries
 * every matched term for blocking, while `hits` is the bounded preview.
 */
export function scanReportForLexicon(reportText, entries, options = {}) {
  const maxHitTerms = Number.isInteger(options.maxHitTerms) ? options.maxHitTerms : 200;
  const maxHitLines = Number.isInteger(options.maxHitLines) ? options.maxHitLines : 5;
  const chineseWordBoundary = options.chineseWordBoundary === true;
  const lines = String(reportText ?? '').split(/\r?\n/);
  const stats = new Map();
  for (const entry of entries) stats.set(entry.normalized, { entry, occurrences: 0, lines: [] });
  const secrets = [process.env.DSH_TOKEN, process.env.DEEPSEEK_API_KEY, process.env.GITHUB_TOKEN].filter(Boolean);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].normalize('NFC');
    if (!line.trim()) continue;
    const lineLower = line.toLowerCase();
    for (const entry of entries) {
      const item = stats.get(entry.normalized);
      let count = 0;
      let firstIndex = -1;
      if (entry.ascii) {
        count = countAsciiOccurrences(lineLower, entry.normalized);
        if (count > 0) firstIndex = lineLower.indexOf(entry.normalized);
      } else {
        const segments = chineseWordBoundary ? wordSegments(lineLower) : null;
        let from = 0;
        while (from <= lineLower.length - entry.normalized.length) {
          const index = lineLower.indexOf(entry.normalized, from);
          if (index < 0) break;
          const end = index + entry.normalized.length;
          if (!isInsideLongerWord(segments, index, end)) {
            count += 1;
            if (firstIndex < 0) firstIndex = index;
          }
          from = index + Math.max(1, entry.normalized.length);
        }
      }
      if (count === 0) continue;
      item.occurrences += count;
      if (item.lines.length < maxHitLines) {
        item.lines.push({
          line: i + 1,
          excerpt: redactSecrets(excerptAround(line, firstIndex, entry.normalized.length), secrets),
        });
      }
    }
  }
  const hits = [...stats.values()]
    .filter((item) => item.occurrences > 0)
    .sort((a, b) => b.occurrences - a.occurrences || a.entry.term.localeCompare(b.entry.term, 'zh-Hans-CN'));
  const totalOccurrences = hits.reduce((sum, item) => sum + item.occurrences, 0);
  const limited = hits.slice(0, maxHitTerms);
  const toHit = (item) => ({
    term: item.entry.term,
    files: item.entry.files,
    occurrences: item.occurrences,
    lines: item.lines,
  });
  return {
    uniqueTerms: hits.length,
    totalOccurrences,
    termsScanned: entries.length,
    truncated: hits.length > maxHitTerms,
    hits: limited.map(toHit),
    allHits: hits.map(toHit),
  };
}

/**
 * Check whether any line contains a lexicon term. Used to keep hits out of
 * reserve candidates offered during automatic repair.
 */
export function textHitsLexicon(value, entries, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  const chineseWordBoundary = options.chineseWordBoundary === true;
  const lines = String(value ?? '').split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    const normalizedLine = line.normalize('NFC');
    const lineLower = normalizedLine.toLowerCase();
    const segments = chineseWordBoundary ? wordSegments(lineLower) : null;
    for (const entry of entries) {
      if (entry.ascii) {
        if (countAsciiOccurrences(lineLower, entry.normalized) > 0) return true;
      } else {
        let from = 0;
        while (from <= lineLower.length - entry.normalized.length) {
          const index = lineLower.indexOf(entry.normalized, from);
          if (index < 0) break;
          if (!isInsideLongerWord(segments, index, index + entry.normalized.length)) return true;
          from = index + Math.max(1, entry.normalized.length);
        }
      }
    }
  }
  return false;
}

/**
 * Replace every lexicon hit in `value` with a fixed placeholder before the
 * text is handed to a model. Spans are merged so overlapping terms are hidden
 * together, and ASCII boundary handling matches scanReportForLexicon.
 */
export function maskLexiconHits(value, entries, placeholder = LEXICON_MASK, options = {}) {
  const source = String(value ?? '');
  if (!Array.isArray(entries) || entries.length === 0) return source;
  const chineseWordBoundary = options.chineseWordBoundary === true;
  const lines = source.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (!line.trim()) continue;
    const normalized = line.normalize('NFC');
    const lower = normalized.toLowerCase();
    const segments = chineseWordBoundary ? wordSegments(lower) : null;
    const spans = [];
    for (const entry of entries) {
      const term = entry.normalized;
      if (!term) continue;
      let from = 0;
      while (from <= lower.length - term.length) {
        const index = lower.indexOf(term, from);
        if (index < 0) break;
        const before = index === 0 ? NaN : lower.charCodeAt(index - 1);
        const afterIndex = index + term.length;
        const after = afterIndex >= lower.length ? NaN : lower.charCodeAt(afterIndex);
        const valid = entry.ascii
          ? (!isAsciiWordChar(before) && !isAsciiWordChar(after))
          : !isInsideLongerWord(segments, index, afterIndex);
        if (valid) spans.push([index, afterIndex]);
        from = index + Math.max(1, term.length);
      }
    }
    if (!spans.length) continue;
    spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [];
    for (const span of spans) {
      const last = merged[merged.length - 1];
      if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
      else merged.push([...span]);
    }
    let result = '';
    let cursor = 0;
    for (const [start, end] of merged) {
      result += normalized.slice(cursor, start);
      result += placeholder;
      cursor = end;
    }
    result += normalized.slice(cursor);
    lines[lineIndex] = result;
  }
  return lines.join('\n');
}
