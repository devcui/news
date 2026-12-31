import {
  CHANNEL,
  REPORT_PREFIX,
  TITLE_BASE,
  markdownLink,
  oneLine,
  REPORT_LIMIT,
} from './lib/common.mjs';

function byId(candidates) {
  return new Map(candidates.map((candidate) => [candidate.id, candidate]));
}

function dateOnly(value) {
  return value ? String(value).slice(0, 10) : '未提供';
}

export function buildReport({ date, items, candidates }) {
  if (items.length > REPORT_LIMIT) throw new Error(`报告条目 ${items.length} 超过上限 ${REPORT_LIMIT}。`);
  const candidatesById = byId(candidates);
  const selected = items.map((item, index) => {
    const candidate = candidatesById.get(item.id);
    if (!candidate) throw new Error(`报告条目 ${item.id} 找不到对应候选。`);
    return { item, candidate, number: index + 1 };
  });
  const newsCount = selected.filter(({ candidate }) => candidate.kind === 'news').length;
  const paperCount = selected.length - newsCount;
  const lines = [`# ${TITLE_BASE}｜${date}`, ''];
  const details = [
    `${items.length} 条`,
    newsCount ? `新闻 ${newsCount} 条` : '',
    paperCount ? `论文 ${paperCount} 篇（arXiv 预印本）` : '',
  ].filter(Boolean);
  lines.push(`> 数据说明：本期共 ${details.join('，')}；来源为公开 RSS/Atom 与 arXiv，按合格候选择优呈现，不凑数。`);
  lines.push('');
  lines.push('## 本期清单', '');
  if (selected.length === 0) lines.push('本期没有符合条件的新条目。', '');
  for (const { item, candidate, number } of selected) {
    lines.push(`### ${number}. ${markdownLink(item.title, candidate.url)}`, '');
    lines.push(`- **来源**：${oneLine(candidate.sourceName)}`);
    lines.push(`- **类型**：${candidate.kind === 'news' ? '新闻报道' : '论文（预印本）'}`);
    lines.push(`- **发布时间**：${dateOnly(candidate.publishedAt)}`);
    lines.push(`- **核心内容**：${oneLine(item.summary)}`);
    lines.push(`- **为什么值得关注**：${oneLine(item.why)}`);
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export function reportDataNote(report) {
  const firstQuote = String(report).split('\n').find((line) => line.startsWith('> 数据说明：'));
  return firstQuote || '';
}
