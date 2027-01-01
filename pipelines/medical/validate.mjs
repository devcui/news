import fs from 'node:fs/promises';
import path from 'node:path';
import {
  CHANNEL,
  ROOT,
  TITLE_BASE,
  auditRelPath,
  findCredentialLikeStrings,
  isMostlyChinese,
  isHttpUrl,
  oneLine,
  readJsonFile,
  reportRelPath,
  sha256,
} from './lib/common.mjs';
import { loadMedicalLexicon, scanMedicalLexicon } from './lib/policy.mjs';
import {
  LEXICON_MASK,
} from '../../scripts/lib/sensitive-lexicon.mjs';

export const SUMMARY_LIMITS = {
  title: [4, 90],
  summary: [35, 800],
  why: [12, 400],
};

const PLACEHOLDER_RE = /(?:材料(?:未|没有|并未)(?:说明|提及|提供)|信息不足|无法总结|无法判断|无法确认|待核实|待补充|占位|这里填写|此处省略)/i;
const URL_RE = /https?:\/\/|www\./i;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function charLength(value) {
  return [...String(value ?? '')].length;
}

function validateText(value, field, [min, max], errors, id) {
  if (typeof value !== 'string') {
    errors.push(`${id}.${field} 必须是字符串`);
    return '';
  }
  const text = oneLine(value);
  if (!text) {
    errors.push(`${id}.${field} 不能为空`);
  } else if (charLength(text) < min || charLength(text) > max) {
    errors.push(`${id}.${field} 长度须在 ${min} 到 ${max} 个字符之间（当前 ${charLength(text)}）`);
  }
  if (PLACEHOLDER_RE.test(text)) errors.push(`${id}.${field} 含占位或自我说明文字`);
  if (text.includes(LEXICON_MASK)) errors.push(`${id}.${field} 仍含被遮蔽占位符，必须用中性事实改写`);
  if (URL_RE.test(text)) errors.push(`${id}.${field} 不得自带链接，链接由程序生成`);
  if (CONTROL_RE.test(text)) errors.push(`${id}.${field} 含控制字符`);
  return text;
}

export function validateSummary(summary, candidates, { limit = 50 } = {}) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    throw new Error('总结结果必须是 JSON 对象。');
  }
  if (!Array.isArray(summary.items)) throw new Error('总结结果缺少 items 数组。');
  const candidatesById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const errors = [];
  if (summary.items.length > limit) errors.push(`条目数量 ${summary.items.length} 超过上限 ${limit}，不得为凑数超发。`);
  const seen = new Set();
  const items = [];
  for (const raw of summary.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push('items 中有非对象条目');
      continue;
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) {
      errors.push('有条目缺少 id');
      continue;
    }
    if (seen.has(id)) errors.push(`${id} 重复出现`);
    if (!candidatesById.has(id)) errors.push(`${id} 不是给定候选`);
    seen.add(id);
    const candidate = candidatesById.get(id);
    if (candidate && !isHttpUrl(candidate.url)) errors.push(`${id} 的候选链接不是 http/https`);
    const item = { id };
    if (candidate?.kind === 'news' || candidate?.kind === 'paper') {
      item.title = validateText(raw.title, 'title', SUMMARY_LIMITS.title, errors, id);
      item.summary = validateText(raw.summary, 'summary', SUMMARY_LIMITS.summary, errors, id);
      item.why = validateText(raw.why, 'why', SUMMARY_LIMITS.why, errors, id);
    } else if (candidate) {
      item.title = validateText(raw.title, 'title', SUMMARY_LIMITS.title, errors, id);
      item.summary = validateText(raw.summary, 'summary', SUMMARY_LIMITS.summary, errors, id);
      item.why = validateText(raw.why, 'why', SUMMARY_LIMITS.why, errors, id);
    }
    if (candidate && !isMostlyChinese(`${item.title || ''} ${item.summary || ''} ${item.why || ''}`)) {
      errors.push(`${id} 的内容不是以中文为主`);
    }
    items.push(item);
  }
  const missing = candidates.filter((candidate) => !seen.has(candidate.id)).map((candidate) => candidate.id);
  if (missing.length) errors.push(`必须写完给定候选，缺少：${missing.join('、')}`);
  if (errors.length) {
    throw new Error(`总结格式校验未通过：\n- ${[...new Set(errors)].join('\n- ')}`);
  }
  return { items: candidates.map((candidate) => items.find((item) => item.id === candidate.id)) };
}

export function salvageSummary(summary, candidates, { limit = 50 } = {}) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary) || !Array.isArray(summary.items)) {
    return { items: [], issues: ['总结输出不是合法 JSON 对象或缺少 items 数组'], missing: candidates.map((candidate) => candidate.id) };
  }
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const issues = [];
  const accepted = new Map();
  for (const raw of summary.items) {
    if (accepted.size >= limit) {
      issues.push(`条目数量超过上限 ${limit}，多余部分已忽略`);
      break;
    }
    const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
    if (!id) {
      issues.push('忽略缺少 id 的条目');
      continue;
    }
    if (accepted.has(id)) {
      issues.push(`忽略重复条目 ${id}`);
      continue;
    }
    const candidate = byId.get(id);
    if (!candidate) {
      issues.push(`忽略给定候选之外的条目 ${id}`);
      continue;
    }
    try {
      const validated = validateSummary({ items: [raw] }, [candidate]);
      accepted.set(candidate.id, validated.items[0]);
    } catch (error) {
      issues.push(`${id}: ${String(error?.message || error).split('\n')[0]}`);
    }
  }
  const items = candidates.filter((candidate) => accepted.has(candidate.id)).map((candidate) => accepted.get(candidate.id));
  return {
    items,
    issues,
    missing: candidates.filter((candidate) => !accepted.has(candidate.id)).map((candidate) => candidate.id),
  };
}

export function parseReportHeadings(report) {
  const headings = [...String(report).matchAll(/^### (\d+)\. \[(.+)\]\((https?:\/\/[^\s)]+)\)\s*$/gm)];
  return headings.map((match) => ({ number: Number(match[1]), title: match[2].replace(/\\([\[\]\\])/g, '$1'), url: match[3] }));
}

export function validateReportStructure(report, { date, itemIds }) {
  const errors = [];
  const text = String(report);
  const lines = text.split('\n');
  if (lines[0] !== `# ${TITLE_BASE}｜${date}`) errors.push(`标题行不是 # ${TITLE_BASE}｜${date}`);
  if (!lines.some((line) => line.startsWith('> 数据说明：'))) errors.push('缺少数据说明');
  if (!lines.includes('## 本期清单')) errors.push('缺少“## 本期清单”');
  const headings = parseReportHeadings(text);
  if (headings.length !== itemIds.length) errors.push(`条目标题 ${headings.length} 个，与审计记录的 ${itemIds.length} 个不一致`);
  for (let index = 0; index < headings.length; index += 1) {
    if (headings[index].number !== index + 1) errors.push(`条目编号不连续：第 ${index + 1} 个标题编号为 ${headings[index].number}`);
  }
  const safeIds = new Set(itemIds);
  if (headings.length !== safeIds.size && itemIds.length) errors.push('审计记录的条目 id 有重复');
  if (itemIds.length === 0 && !text.includes('本期没有符合条件的新条目。')) errors.push('空清单缺少明确说明');
  if (errors.length) throw new Error(`报告结构校验未通过：\n- ${errors.join('\n- ')}`);
  return headings;
}

export async function verifyPublishedReport({ date, root = ROOT, expectedAuditRelPath = auditRelPath(date), expectedReportRelPath = reportRelPath(date) }) {
  const reportPath = path.join(root, expectedReportRelPath);
  const auditPath = path.join(root, expectedAuditRelPath);
  let report;
  let record;
  try {
    report = await fs.readFile(reportPath, 'utf8');
  } catch (error) {
    throw new Error(`报告尚未生成或不可读：${expectedReportRelPath}（${error.code || error.message}）`);
  }
  try {
    record = await readJsonFile(auditPath);
  } catch (error) {
    throw new Error(`审计记录尚未生成或不可读：${expectedAuditRelPath}（${error.code || error.message}）`);
  }
  const errors = [];
  if (record.channel !== CHANNEL) errors.push('审计记录的 channel 不匹配');
  if (record.date !== date) errors.push('审计记录的日期不匹配');
  if (record.complete !== true) errors.push('审计未完成');
  if (record.verdict !== 'pass') errors.push('审计结论不是 pass');
  if (typeof record.reportSha256 !== 'string') errors.push('审计记录缺少 reportSha256');
  if (!Array.isArray(record.auditedItemIds) || !Array.isArray(record.itemIds)) errors.push('审计记录缺少完整条目清单');
  if (record.reportSha256 && record.reportSha256 !== sha256(report)) errors.push('报告内容与审计通过的哈希不一致');
  if (record.reportPath && record.reportPath !== expectedReportRelPath) errors.push('审计记录中的报告路径不匹配');
  if (Array.isArray(record.auditedItemIds) && Array.isArray(record.itemIds)) {
    const deterministicFallback = record.auditMode === 'deterministic-fallback';
    if (deterministicFallback) {
      if (record.auditedItemIds.length !== 0) errors.push('确定性兜底记录的 auditedItemIds 必须为空');
      if (record.itemIds.length !== new Set(record.itemIds).size) errors.push('审计记录的条目 id 有重复');
    } else {
      const audited = [...new Set(record.auditedItemIds)].sort();
      const expected = [...new Set(record.itemIds)].sort();
      if (record.auditedItemIds.length !== record.itemIds.length) errors.push('审计的条目列表有遗漏或重复');
      if (record.itemIds.length !== expected.length || audited.length !== expected.length || audited.some((value, index) => value !== expected[index])) {
        errors.push('auditedItemIds 未覆盖全部 itemIds');
      }
    }
    try {
      validateReportStructure(report, { date, itemIds: record.itemIds });
    } catch (error) {
      errors.push(error.message);
    }
  }
  try {
    const { entries, policy } = await loadMedicalLexicon(root);
    if (record.reviewScope && record.reviewScope !== policy.reviewScope) {
      errors.push('审计记录的审查范围与当前医学策略不一致');
    }
    const lexicon = scanMedicalLexicon(report, entries, { maxHitTerms: 1, maxHitLines: 1 });
    if (lexicon.totalOccurrences > 0 || lexicon.allHits.length > 0) {
      errors.push('报告仍含涉政词库命中的内容，禁止发布');
    }
    if (findCredentialLikeStrings(report).length > 0) errors.push('报告含疑似凭据样式的字符串，禁止发布');
    if (report.includes(LEXICON_MASK)) errors.push('报告仍含被遮蔽占位符，禁止发布');
  } catch (error) {
    errors.push(`发布前医学审查策略或涉政词库加载失败：${error?.message || error}`);
  }
  if (errors.length) throw new Error(`发布前校验未通过：\n- ${[...new Set(errors)].join('\n- ')}`);
  return { report, record };
}
