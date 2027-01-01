import {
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

export function buildReport({ date, items, candidates, dataNote = '' }) {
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
    `${items.length} 篇`,
    newsCount ? `新闻 ${newsCount} 条` : '',
    paperCount ? `论文 ${paperCount} 篇（白名单顶级期刊）` : '',
  ].filter(Boolean);
  const sourceNote = newsCount && paperCount
    ? '论文来自 Europe PMC 与 PubMed 的白名单期刊，医疗科技新闻来自公开来源；按发布时间从近到远排列，不凑数。'
    : newsCount
      ? '内容来自公开医疗科技新闻，按发布时间从近到远排列，不凑数。'
      : '来源为 Europe PMC 与 PubMed 的公开文献信息，仅保留白名单期刊中有摘要的研究，按发布时间从近到远排列，不凑数。';
  lines.push(dataNote || `> 数据说明：本期共 ${details.join('，')}；${sourceNote}`);
  lines.push('');
  lines.push('## 本期清单', '');
  if (selected.length === 0) lines.push('本期没有符合条件的新条目。', '');
  for (const { item, candidate, number } of selected) {
    lines.push(`### ${number}. ${markdownLink(item.title, candidate.url)}`, '');
    lines.push(`- **来源**：${oneLine(candidate.sourceName)}`);
    if (candidate.journal) lines.push(`- **期刊**：${oneLine(candidate.journal)}`);
    lines.push(`- **类型**：${oneLine(candidate.kindLabel || (candidate.kind === 'news' ? '新闻报道' : '期刊论文'))}`);
    lines.push(`- **发布时间**：${dateOnly(candidate.publishedAt || candidate.published)}`);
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
