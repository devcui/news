import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateReport,
  reportDateIn,
  REQUIRED_H2,
  LANGUAGE_HEADINGS,
  TOTAL_SELECTION_LIMIT,
  GLANCE_MIN_ENTRIES,
  GLANCE_MAX_ENTRIES,
  FRONTIER_MIN_CHINESE,
  PAPER_MIN_CHINESE,
  COMMUNITY_ENTRY_MIN_CHINESE,
  OBSERVATION_MIN_CHINESE,
  GITHUB_DESCRIPTION_MIN_CHINESE,
  LENGTH_TARGET_MIN,
  LENGTH_TARGET_MAX,
  LENGTH_HARD_MIN,
  LENGTH_HARD_MAX,
  FRONTIER_LABELS,
  PAPER_LABELS,
  PAPER_OPTIONAL_LABELS,
} from '../scripts/validate.mjs';

const DATE = '2026-12-30';
const LANG_ORDER = ['zh', 'en', 'ja', 'ko'];
const LANG_INFO = {
  zh: { label: '中文社区', source: '机器之心' },
  en: { label: '英语社区', source: 'Hacker News' },
  ja: { label: '日语社区', source: 'Zenn' },
  ko: { label: '韩语社区', source: 'GeekNews' },
};
const OBSERVATION =
  '今日多条材料共同指向推理效率与部署成本这一主线，开源工具更新与论文评测从不同侧面回应了同一问题。' +
  '与此同时，社区讨论更关注可复现基准、失败案例和真实运维开销，而不是发布时的峰值数字，这构成了效率叙事与落地验证之间的落差。' +
  '对产品与研究团队而言，短期更值得跟踪的是独立复现、跨硬件表现以及成本曲线是否经得起真实负载检验。' +
  '接下来应观察这些方法是否出现清晰边界说明和可复用评测，而不只是新一轮指标竞赛。';

function range(start, endInclusive) {
  return Array.from({ length: endInclusive - start + 1 }, (_, index) => start + index);
}

function makeRaw({ counts, githubCount, paperCount, date = DATE }) {
  const raw = {
    date,
    meta: {
      counts: {
        frontier: Object.values(counts).reduce((sum, value) => sum + value, 0),
        githubTop: githubCount,
        papers: paperCount,
        langs: { ...counts },
      },
    },
    frontier: [],
    githubTop20: [],
    papers: [],
  };
  for (const lang of LANG_ORDER) {
    for (let index = 0; index < (counts[lang] || 0); index += 1) {
      raw.frontier.push({
        sourceId: `source-${lang}`,
        source: LANG_INFO[lang].source,
        lang,
        kind: 'news',
        title: `Story ${lang}-${index + 1} on model tooling`,
        url: `https://news.example/frontier/${lang}/${index + 1}`,
        summary:
          'The team released an update covering model capability, inference efficiency or developer tooling, with usage notes and partial performance details; developers tested it locally.',
        publishedAt: date,
        heat: `${100 - (index % 50)} points`,
        discussionUrl: `https://forum.example/thread/${lang}/${index + 1}`,
      });
    }
  }
  for (let index = 0; index < githubCount; index += 1) {
    const starsNumber = 12034 + index * 137;
    raw.githubTop20.push({
      rank: index + 1,
      sourceId: 'github',
      source: 'GitHub Trending',
      lang: 'en',
      kind: 'repo',
      title: `example/project-${index + 1}`,
      url: `https://github.com/example/project-${index + 1}`,
      summary: 'A project for inference, tooling or engineering efficiency.',
      publishedAt: date,
      heat: `Trending #${index + 1}`,
      stars: starsNumber.toLocaleString('en-US'),
      starsToday: 100 + index,
      language: ['Python', 'TypeScript', 'Rust', 'Go'][index % 4],
      basis: `Trending #${index + 1} · +${100 + index} stars today`,
      topics: ['ai', 'llm'],
    });
  }
  for (let index = 0; index < paperCount; index += 1) {
    raw.papers.push({
      sourceId: 'arxiv',
      source: 'arXiv',
      lang: 'en',
      kind: 'paper',
      title: `Paper ${index + 1}: Efficient Model Reasoning`,
      url: `https://arxiv.org/abs/2612.${String(10000 + index).padStart(5, '0')}`,
      summary:
        'The paper studies inference efficiency and reliability under limited compute, compares several baselines on public benchmarks and reports partial improvements and limitations.',
      publishedAt: date,
      heat: `#${index + 1}`,
      organization: 'Fixture Lab',
    });
  }
  return raw;
}

function frontierOf(raw, lang) {
  return raw.frontier.filter((item) => item.lang === lang);
}

function pick(raw, lang, indexes) {
  const items = frontierOf(raw, lang);
  return indexes.map((index) => {
    assert.ok(items[index], `fixture missing frontier ${lang}[${index}]`);
    return items[index];
  });
}

function buildFrontierEntry(item, ordinal) {
  const title = `AI 前沿观察第${ordinal}条：${item.source}报道的模型与工具更新`;
  const core =
    `据${item.source}摘要，这项更新涉及模型能力、推理效率或开发工具链，材料给出发布内容、使用方式以及部分性能描述，并提到已有开发者在本地或在线任务中试用。`;
  const why =
    '这可能影响需要自建推理服务、评估模型工具或控制调用成本的团队，但实际收益与适用边界仍需在真实负载与多硬件条件下复核。';
  const heat = ordinal % 4 === 0 ? ` ｜ 热度：${item.heat}` : '';
  return `${ordinal}. [${title}](${item.url})\n来源：${item.source} ｜ 时间：${item.publishedAt}${heat}\n核心内容：${core}\n为什么值得看：${why}`;
}

function buildPaperEntry(paper, ordinal) {
  const title = `论文速读第${ordinal}篇：模型推理效率与可靠性研究`;
  const question =
    '这篇论文关注模型在长上下文任务中的推理效率与结果可靠性问题，尝试在计算成本受限的条件下改善表现。';
  const method =
    '作者提出一种把分阶段推理与缓存机制结合的方法，并在多个公开基准上与既有基线比较，同时报告不同规模模型下的实验结果。';
  const conclusion =
    '摘要报告该方法在部分基准上取得更好效果并降低推理开销，但具体提升幅度和适用条件仍需结合原文实验设置判断。';
  const limitation =
    ordinal % 2 === 0
      ? '摘要未说明，需查阅原文验证。'
      : '实验主要在英文基准上完成，跨语言与真实生产负载上的表现仍需进一步验证。';
  const optional =
    ordinal % 5 === 0 ? '\n值得关注：适合关注推理成本与评测可靠性的研究者参考（基于材料的判断）。' : '';
  return `${ordinal}. [${title}](${paper.url})\n来源：arXiv ｜ 时间：${paper.publishedAt}\n研究问题：${question}\n方法核心：${method}\n主要结论：${conclusion}\n局限与注意：${limitation}${optional}`;
}

function buildGithubTable(items) {
  const header = '| # | 项目 | Stars | 语言 | 是什么 / 为什么值得看 | 榜单依据 |';
  const separator = '| --- | --- | --- | --- | --- | --- |';
  const rows = items.map((item, index) => {
    const description =
      `该项目聚焦模型推理、开发工具或工程效率，材料显示其获得较多关注，适合关注 ${item.language} 生态与落地成本的开发者评估。`;
    return `| ${index + 1} | [${item.title}](${item.url}) | ${item.stars} | ${item.language} | ${description} | ${item.basis} |`;
  });
  return [header, separator, ...rows].join('\n');
}

function buildCommunity(selections) {
  const blocks = [];
  for (const lang of LANG_ORDER) {
    const selected = selections.find((entry) => entry.lang === lang)?.items || [];
    const lines =
      selected.length === 0
        ? ['本次抓取暂无可用条目。']
        : selected.map((item, index) => {
            const title = `${LANG_INFO[lang].label}讨论第${index + 1}条：模型工具与工程实践`;
            const point =
              '开发者讨论集中在可复现基准、部署成本与失败案例，强调不要只看单一分数；这对准备选型和自建服务的工程团队有参考价值。';
            return `- [${title}](${item.url})：${point}`;
          });
    blocks.push(`### ${LANG_INFO[lang].label}\n${lines.join('\n')}`);
  }
  return blocks.join('\n\n');
}

function buildReport({ raw, frontierItems, communitySelections, dataNote, date = DATE }) {
  const preferredGlance = [
    raw.papers[0],
    raw.papers[1],
    raw.papers[2],
    raw.githubTop20[0],
    raw.githubTop20[1],
  ].filter(Boolean);
  const glanceItems = (preferredGlance.length >= 3
    ? preferredGlance
    : [...preferredGlance, ...raw.frontier.slice(0, 4)]
  ).slice(0, 5);
  const sections = [
    `# AI 每日简报｜${date}`,
    '## 今日速览',
    glanceItems
      .map(
        (item, index) =>
          `- 材料索引${index + 1}显示当日模型、论文与工程实践多条线索并进，具体事实与影响见后文。[来源](${item.url})`,
      )
      .join('\n'),
    '## AI 前沿动态',
    frontierItems.map((item, index) => buildFrontierEntry(item, index + 1)).join('\n\n'),
    '## GitHub AI 项目 Top 20',
    buildGithubTable(raw.githubTop20),
    '## AI 论文精选',
    raw.papers.map((paper, index) => buildPaperEntry(paper, index + 1)).join('\n\n'),
    '## 多语言技术社区观察',
    buildCommunity(communitySelections),
    '## 今日观察',
    OBSERVATION,
    dataNote,
  ];
  return `${sections.join('\n\n')}\n`;
}

function mainDataNote() {
  return (
    `> 数据说明：今日共精选 100 条（AI 前沿动态 47 条、GitHub AI 项目 13 条、AI 论文 20 篇、多语言技术社区 20 条），` +
    `同一条目只计一次；材料来自 ${DATE} 抓取；已过滤历史已见与同轮重复内容，候选不足100条时按实际数量收录。`
  );
}

function shortDataNote() {
  return (
    `> 数据说明：今日共精选 90 条（AI 前沿动态 59 条、GitHub AI 项目 10 条、AI 论文 15 篇、多语言技术社区 6 条），` +
    `同一条目只计一次；材料来自 ${DATE} 抓取；已过滤历史已见与同轮重复内容；候选不足100条，实际收录 90 条（raw 可用 90 条，已全部收录，未凑数）。`
  );
}

function buildMainFixture() {
  const raw = makeRaw({ counts: { zh: 17, en: 43, ja: 17, ko: 10 }, githubCount: 13, paperCount: 20 });
  const frontierItems = [
    ...pick(raw, 'zh', range(0, 7)),
    ...pick(raw, 'en', range(0, 25)),
    ...pick(raw, 'ja', range(0, 7)),
    ...pick(raw, 'ko', range(0, 4)),
  ];
  const communitySelections = [
    { lang: 'zh', items: pick(raw, 'zh', range(12, 16)) },
    { lang: 'en', items: pick(raw, 'en', range(38, 42)) },
    { lang: 'ja', items: pick(raw, 'ja', range(12, 16)) },
    { lang: 'ko', items: pick(raw, 'ko', range(5, 9)) },
  ];
  const report = buildReport({ raw, frontierItems, communitySelections, dataNote: mainDataNote() });
  return { raw, frontierItems, communitySelections, report };
}

function buildShortageFixture() {
  const raw = makeRaw({ counts: { zh: 20, en: 25, ja: 20, ko: 0 }, githubCount: 10, paperCount: 15 });
  const frontierItems = [
    ...pick(raw, 'zh', range(0, 17)),
    ...pick(raw, 'en', range(0, 22)),
    ...pick(raw, 'ja', range(0, 17)),
  ];
  const communitySelections = [
    { lang: 'zh', items: pick(raw, 'zh', [18, 19]) },
    { lang: 'en', items: pick(raw, 'en', [23, 24]) },
    { lang: 'ja', items: pick(raw, 'ja', [18, 19]) },
    { lang: 'ko', items: [] },
  ];
  const report = buildReport({ raw, frontierItems, communitySelections, dataNote: shortDataNote() });
  return { raw, frontierItems, communitySelections, report };
}

const mainFixture = buildMainFixture();
const shortageFixture = buildShortageFixture();

function replaceInSection(report, heading, from, to) {
  const start = report.indexOf(heading);
  assert.notEqual(start, -1, `missing heading ${heading}`);
  const next = report.indexOf('\n## ', start + heading.length);
  const end = next === -1 ? report.length : next;
  const block = report.slice(start, end);
  assert.ok(block.includes(from), `missing "${from}" in ${heading}`);
  return `${report.slice(0, start)}${block.replace(from, to)}${report.slice(end)}`;
}

function replaceGithubRow(report, rowNumber, transform) {
  const lines = report.split('\n');
  const index = lines.findIndex((line) => line.startsWith(`| ${rowNumber} |`));
  assert.notEqual(index, -1, `missing GitHub row ${rowNumber}`);
  lines[index] = transform(lines[index]);
  return lines.join('\n');
}

function expectError(report, raw, pattern, date = DATE) {
  const result = validateReport(report, { date, raw });
  const matched = result.errors.some((error) => pattern.test(error));
  assert.ok(
    matched,
    `expected error matching ${pattern}; got:\n${result.errors.join('\n') || '(none)'}`,
  );
  return result;
}

test('导出新契约常量与唯一模板标题', () => {
  assert.deepEqual(REQUIRED_H2, [
    '今日速览',
    'AI 前沿动态',
    'GitHub AI 项目 Top 20',
    'AI 论文精选',
    '多语言技术社区观察',
    '今日观察',
  ]);
  assert.deepEqual(
    LANGUAGE_HEADINGS.map((entry) => entry.title),
    ['中文社区', '英语社区', '日语社区', '韩语社区'],
  );
  assert.equal(TOTAL_SELECTION_LIMIT, 100);
  assert.equal(GLANCE_MIN_ENTRIES, 3);
  assert.equal(GLANCE_MAX_ENTRIES, 8);
  assert.equal(FRONTIER_MIN_CHINESE, 60);
  assert.equal(PAPER_MIN_CHINESE, 85);
  assert.equal(COMMUNITY_ENTRY_MIN_CHINESE, 30);
  assert.equal(OBSERVATION_MIN_CHINESE, 60);
  assert.equal(GITHUB_DESCRIPTION_MIN_CHINESE, 20);
  assert.deepEqual([LENGTH_HARD_MIN, LENGTH_HARD_MAX], [5500, 22000]);
  assert.deepEqual([LENGTH_TARGET_MIN, LENGTH_TARGET_MAX], [8000, 16000]);
  assert.deepEqual(FRONTIER_LABELS, ['核心内容：', '为什么值得看：']);
  assert.deepEqual(PAPER_LABELS, ['研究问题：', '方法核心：', '主要结论：', '局限与注意：']);
  assert.deepEqual(PAPER_OPTIONAL_LABELS, ['值得关注：']);
});

test('reportDateIn 按指定时区计算日期', () => {
  const instant = new Date('2026-12-29T16:30:00Z');
  assert.equal(reportDateIn('Asia/Shanghai', instant), '2026-12-30');
  assert.equal(reportDateIn('UTC', instant), '2026-12-29');
});

test('合法报告：raw 120 条、精选恰好 100 条，全部校验通过', () => {
  const result = validateReport(mainFixture.report, { date: DATE, raw: mainFixture.raw });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.stats.h2Titles, REQUIRED_H2);
  assert.equal(result.stats.glanceEntries, 5);
  assert.ok(result.stats.glanceLinks >= 3);
  assert.equal(result.stats.frontierEntries, 47);
  assert.equal(result.stats.frontierLinks, 47);
  assert.equal(result.stats.githubRows, 13);
  assert.equal(result.stats.githubExpected, 13);
  assert.equal(result.stats.paperEntries, 20);
  assert.equal(result.stats.paperLinks, 20);
  assert.deepEqual(result.stats.languageEntries, { zh: 5, en: 5, ja: 5, ko: 5 });
  assert.deepEqual(result.stats.languageLinks, { zh: 5, en: 5, ja: 5, ko: 5 });
  assert.equal(result.stats.communityEntries, 20);
  assert.equal(result.stats.rawTotal, 120);
  assert.equal(result.stats.targetTotal, 100);
  assert.equal(result.stats.totalSelected, 100);
  assert.equal(result.stats.coveredRawItems, 100);
  assert.equal(result.stats.unknownUrlCount, 0);
  assert.equal(result.stats.observationSentences, 4);
  assert.ok(
    result.stats.chineseChars >= LENGTH_TARGET_MIN &&
      result.stats.chineseChars <= LENGTH_TARGET_MAX,
    `fixture 中文字符 ${result.stats.chineseChars} 应落在建议区间`,
  );
});

test('合法短缺报告：raw 仅 90 条时全部收录，无该语种材料明确说明', () => {
  const result = validateReport(shortageFixture.report, { date: DATE, raw: shortageFixture.raw });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.stats.frontierEntries, 59);
  assert.equal(result.stats.githubRows, 10);
  assert.equal(result.stats.paperEntries, 15);
  assert.equal(result.stats.communityEntries, 6);
  assert.deepEqual(result.stats.languageEntries, { zh: 2, en: 2, ja: 2, ko: 0 });
  assert.deepEqual(result.stats.languageLinks, { zh: 2, en: 2, ja: 2, ko: 0 });
  assert.equal(result.stats.rawTotal, 90);
  assert.equal(result.stats.targetTotal, 90);
  assert.equal(result.stats.totalSelected, 90);
  assert.equal(result.stats.coveredRawItems, 90);
  assert.ok(
    result.stats.chineseChars >= LENGTH_TARGET_MIN &&
      result.stats.chineseChars <= LENGTH_TARGET_MAX,
    `fixture 中文字符 ${result.stats.chineseChars} 应落在建议区间`,
  );
});

test('总数不符：少一条条目会报目标数与实际数', () => {
  // 直接删除最后一个前沿条目的标题与正文，保持其他结构完整。
  const withoutLast = mainFixture.report.replace(
    /\n\n47\. \[[\s\S]*?(?=\n\n## GitHub AI 项目 Top 20)/,
    '',
  );
  const result = validateReport(withoutLast, { date: DATE, raw: mainFixture.raw });
  assert.ok(result.errors.some((error) => /精选条目总数必须严格等于目标 100 条/.test(error)));
  assert.ok(result.errors.some((error) => /当前合计 99 条/.test(error)));
});

test('总数超出：多一条编号条目会失败（不被链接数掩盖）', () => {
  const extra = `\n\n48. [额外条目](${mainFixture.raw.frontier[0].url})\n来源：测试 ｜ 时间：${DATE}\n核心内容：这是一条用于验证数量上限的额外内容，包含足够多的中文事实描述与背景说明，方便测试条目计数。\n为什么值得看：这条额外条目用于验证总量不超过一百条，并检查校验器按编号条目而不是按链接数量计算。`;
  const report = mainFixture.report.replace(/(\n\n## GitHub AI 项目 Top 20)/, `${extra}$1`);
  const result = validateReport(report, { date: DATE, raw: mainFixture.raw });
  assert.ok(result.errors.some((error) => /当前合计 101 条/.test(error)));
});

test('候选不足 100 条时漏收 raw 条目与重复 raw 条目都失败', () => {
  const first = shortageFixture.frontierItems[0];
  const second = shortageFixture.frontierItems[1];
  // 用第二项的 discussionUrl 替换第一项的主链接：页面链接不同，但 raw item 相同。
  const report = replaceInSection(
    shortageFixture.report,
    '## AI 前沿动态',
    first.url,
    second.discussionUrl,
  );
  const result = validateReport(report, { date: DATE, raw: shortageFixture.raw });
  assert.equal(result.stats.totalSelected, 90);
  assert.ok(
    result.errors.some((error) => /同一条 raw 条目被多个选中条目重复计数/.test(error)),
    `expected duplicate raw error, got:\n${result.errors.join('\n')}`,
  );
  assert.ok(
    result.errors.some((error) => /当日候选不足 100 条（raw 共 90 条），必须全部收录/.test(error)),
    `expected shortfall coverage error, got:\n${result.errors.join('\n')}`,
  );
  assert.ok(result.errors.some((error) => /当前遗漏/.test(error)));
});

test('跨条目重复主链接（同一 URL）被拒绝', () => {
  const [first, second] = mainFixture.frontierItems;
  const report = replaceInSection(mainFixture.report, '## AI 前沿动态', first.url, second.url);
  const result = validateReport(report, { date: DATE, raw: mainFixture.raw });
  assert.ok(result.errors.some((error) => /跨条目重复使用主链接/.test(error)));
  assert.ok(result.errors.some((error) => /同一条 raw 条目被多个选中条目重复计数/.test(error)));
});

test('候选超过 100 条时支持同事件多来源合并，仍只计 1 条并保留补充来源链接', () => {
  const supplement = pick(mainFixture.raw, 'en', [26])[0];
  const report = replaceInSection(
    mainFixture.report,
    '## AI 前沿动态',
    `来源：机器之心 ｜ 时间：${DATE}`,
    `来源：机器之心 ｜ 时间：${DATE} ｜ 补充来源：[补充报道](${supplement.url})`,
  );
  const result = validateReport(report, { date: DATE, raw: mainFixture.raw });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.stats.frontierEntries, 47);
  assert.equal(result.stats.totalSelected, 100);
  assert.equal(result.stats.coveredRawItems, 101);
});

test('缺少二级标题或额外二级标题均被拒绝', () => {
  const missing = mainFixture.report.replace('## 今日观察', '## 补充观察');
  const missingResult = validateReport(missing, { date: DATE, raw: mainFixture.raw });
  assert.ok(missingResult.errors.some((error) => /二级标题必须依次为/.test(error)));
  assert.ok(missingResult.errors.some((error) => /缺少二级标题：## 今日观察/.test(error)));

  const extra = mainFixture.report.replace(
    '## 今日观察\n\n',
    '## 额外板块\n\n这里是不允许出现的额外章节内容。\n\n## 今日观察\n\n',
  );
  const extraResult = validateReport(extra, { date: DATE, raw: mainFixture.raw });
  assert.ok(extraResult.errors.some((error) => /二级标题必须依次为/.test(error)));
});

test('社区以外不允许三级标题，任何位置不允许四级及以上标题', () => {
  const badH3 = mainFixture.report.replace(
    '## AI 前沿动态\n\n',
    '## AI 前沿动态\n\n### 额外小节\n\n这是不在多语言社区下的三级标题内容。\n\n',
  );
  const h3Result = validateReport(badH3, { date: DATE, raw: mainFixture.raw });
  assert.ok(h3Result.errors.some((error) => /三级标题只能用于/.test(error)));

  const badH4 = mainFixture.report.replace(
    '## 今日观察\n\n',
    '## 今日观察\n\n#### 四级标题\n\n',
  );
  const h4Result = validateReport(badH4, { date: DATE, raw: mainFixture.raw });
  assert.ok(h4Result.errors.some((error) => /不允许四级及以上标题/.test(error)));
});

test('AI 前沿动态缺少必填标签、标签不独立成行会被拒绝', () => {
  const missing = replaceInSection(
    mainFixture.report,
    '## AI 前沿动态',
    '为什么值得看：',
    '补充说明：',
  );
  expectError(missing, mainFixture.raw, /缺少必填标签“为什么值得看：”/);

  const missingCore = replaceInSection(mainFixture.report, '## AI 前沿动态', '核心内容：', '内容：');
  expectError(missingCore, mainFixture.raw, /缺少必填标签“核心内容：”/);

  const inlineBroken = mainFixture.report.replace(
    /核心内容：据([^\n]+)/,
    '前缀文字 核心内容：据$1',
  );
  expectError(inlineBroken, mainFixture.raw, /必须独立成行/);
});

test('AI 前沿动态来源行缺少时间标签被拒绝', () => {
  const report = mainFixture.report.replace(/(来源：[^｜\n]+) ｜ 时间：[^｜\n]+/, '$1');
  expectError(report, mainFixture.raw, /来源行缺少时间标签/);
});

test('AI 前沿动态深度不足（汉字数低于 60）被拒绝', () => {
  const report = mainFixture.report.replace(
    /(核心内容：)[^\n]+(\n为什么值得看：)[^\n]+/,
    '$1太短。$2也短。',
  );
  const result = expectError(report, mainFixture.raw, /核心字段过短/);
  assert.ok(result.errors.some((error) => /至少 60/.test(error)));
});

test('AI 前沿动态标题必须为规定格式且编号连续递增', () => {
  const bold = mainFixture.report.replace(
    /^1\. \[([^\]]+)\]\(([^)]+)\)$/m,
    '1. **[$1]($2)**',
  );
  expectError(bold, mainFixture.raw, /标题行必须为“数字\. \[中文标题\]\(原文链接\)”格式/);

  const numbering = replaceInSection(
    mainFixture.report,
    '## AI 前沿动态',
    '1. [AI 前沿观察第1条',
    '2. [AI 前沿观察第1条',
  );
  expectError(numbering, mainFixture.raw, /编号必须从 1 开始依次递增/);
});

test('AI 前沿动态中的非 raw 链接被拒绝', () => {
  const report = replaceInSection(
    mainFixture.report,
    '## AI 前沿动态',
    mainFixture.frontierItems[0].url,
    'https://fake.example/ghost-story',
  );
  const result = expectError(report, mainFixture.raw, /报告含材料之外的链接/);
  assert.ok(result.errors.some((error) => /没有引用任何当日 raw 条目链接/.test(error)));
});

test('AI 论文精选缺少必填标签、非 raw.papers 主链接、深度不足均被拒绝', () => {
  const missing = replaceInSection(
    mainFixture.report,
    '## AI 论文精选',
    '研究问题：',
    '问题背景：',
  );
  expectError(missing, mainFixture.raw, /缺少必填标签“研究问题：”/);

  const wrongSource = replaceInSection(
    mainFixture.report,
    '## AI 论文精选',
    mainFixture.raw.papers[0].url,
    mainFixture.frontierItems[0].url,
  );
  expectError(wrongSource, mainFixture.raw, /主链接必须来自当日 raw\.papers 材料/);

  const short = mainFixture.report.replace(
    /(研究问题：)[^\n]+\n(方法核心：)[^\n]+\n(主要结论：)[^\n]+\n(局限与注意：)[^\n]+/,
    '$1短。$2短。$3短。$4短。',
  );
  const result = expectError(short, mainFixture.raw, /四个必填字段内容过短/);
  assert.ok(result.errors.some((error) => /至少 85/.test(error)));
});

test('AI 论文精选缺少来源时间、标题行格式错误被拒绝', () => {
  const noTime = replaceInSection(
    mainFixture.report,
    '## AI 论文精选',
    '来源：arXiv ｜ 时间：',
    '来源：arXiv ｜ ',
  );
  expectError(noTime, mainFixture.raw, /来源行缺少时间标签/);

  const badFormat = mainFixture.report.replace(
    /^20\. \[([^\]]+)\]\(([^)]+)\)$/m,
    '20. [$1]($2) 直接跟了额外文字',
  );
  expectError(badFormat, mainFixture.raw, /标题行必须为“数字\. \[中文标题\]\(原文链接\)”格式/);
});

test('GitHub 表格删行、改 Stars、描述过短均被拒绝', () => {
  const lastRow = `| ${mainFixture.raw.githubTop20.length} |`;
  const removed = mainFixture.report
    .split('\n')
    .filter((line) => !line.startsWith(lastRow))
    .join('\n');
  expectError(
    removed,
    mainFixture.raw,
    /GitHub 表格必须恰好覆盖材料中的 13 个项目，当前 12 行/,
  );

  const wrongStars = replaceGithubRow(mainFixture.report, 1, (line) =>
    line.replace(/(\) \| )[\d,]+( \|)/, (match, left, right) => `${left}999${right}`),
  );
  expectError(wrongStars, mainFixture.raw, /Stars 应为/);

  const shallowDescription = replaceGithubRow(mainFixture.report, 1, (line) => {
    const cells = line.split('|');
    cells[5] = ' 很好 ';
    return cells.join('|');
  });
  const result = expectError(shallowDescription, mainFixture.raw, /描述过短/);
  assert.ok(result.errors.some((error) => /至少 20/.test(error)));
});

test('社区链接跨语种被拒绝，且不能只贴标题', () => {
  const zhItem = mainFixture.communitySelections.find((entry) => entry.lang === 'zh').items[0];
  const omittedEnItem = pick(mainFixture.raw, 'en', [26])[0];
  const crossLang = replaceInSection(
    mainFixture.report,
    '## 多语言技术社区观察',
    zhItem.url,
    omittedEnItem.url,
  );
  expectError(
    crossLang,
    mainFixture.raw,
    /不属于本语种 raw\.frontier 材料（中文社区只能使用 lang=zh 的 raw\.frontier URL）/,
  );

  const titleOnly = mainFixture.report.replace(
    /(- \[[^\]]+\]\([^)]+\)：)[^\n]+/,
    '$1太短。',
  );
  const result = expectError(titleOnly, mainFixture.raw, /内容过短/);
  assert.ok(result.errors.some((error) => /至少 30/.test(error)));
});

test('raw 有该语种材料时社区不能用“暂无”占位', () => {
  const report = mainFixture.report.replace(
    /### 韩语社区\n[\s\S]*?(?=\n\n## 今日观察)/,
    '### 韩语社区\n本次抓取暂无可用条目。',
  );
  const result = expectError(report, mainFixture.raw, /韩语社区至少应有 1 条列表条目/);
  assert.ok(result.errors.some((error) => /材料有 10 条该语种 raw\.frontier 条目/.test(error)));
});

test('今日速览少于 3 条或链接不足时失败', () => {
  const report = mainFixture.report.replace(
    /(## 今日速览\n\n)[\s\S]*?(\n\n## AI 前沿动态)/,
    `$1- 只有一条索引要点。[来源](${mainFixture.raw.papers[0].url})$2`,
  );
  const result = validateReport(report, { date: DATE, raw: mainFixture.raw });
  assert.ok(result.errors.some((error) => /今日速览必须有 3–8 条索引式要点/.test(error)));
  assert.ok(result.errors.some((error) => /今日速览的原文链接过少（至少 3 个/.test(error)));
});

test('今日观察必须 3–5 句且不少于 60 个汉字', () => {
  const report = mainFixture.report.replace(
    /(## 今日观察\n\n)[\s\S]*?(\n\n> 数据说明：)/,
    '$1太短。$2',
  );
  const result = validateReport(report, { date: DATE, raw: mainFixture.raw });
  assert.ok(result.errors.some((error) => /今日观察过短/.test(error)));
  assert.ok(result.errors.some((error) => /今日观察必须为 3–5 句分析/.test(error)));
});

test('数据说明的精选总数、日期与末行位置会被校验', () => {
  const wrongCount = mainFixture.report.replace('共精选 100 条', '共精选 99 条');
  expectError(wrongCount, mainFixture.raw, /数据说明写“共精选 99 条”，但实际统计选中 100 条/);

  const wrongDate = mainFixture.report.replace(`材料来自 ${DATE} 抓取`, '材料来自 2026-12-29 抓取');
  const result = expectError(wrongDate, mainFixture.raw, /数据说明未写明报告日期/);

  const trailing = `${mainFixture.report}\n这里多了一段结语，导致数据说明不再是最后一行。\n`;
  expectError(trailing, mainFixture.raw, /最后一行必须是以“> 数据说明：”开头的数据说明/);
  assert.ok(result.errors.length > 0);
});

test('空报告、日期错误、占位日期、代码围栏被拒绝', () => {
  const empty = validateReport('', { date: DATE, raw: mainFixture.raw });
  assert.deepEqual(empty.errors, ['报告内容为空']);

  const wrongTitleDate = mainFixture.report.replace(`# AI 每日简报｜${DATE}`, '# AI 每日简报｜2026-12-29');
  expectError(wrongTitleDate, mainFixture.raw, /日报日期与目标日期 2026-12-30 不一致/);

  const placeholder = mainFixture.report.replace(`# AI 每日简报｜${DATE}`, '# AI 每日简报｜YYYY-MM-DD');
  expectError(placeholder, mainFixture.raw, /占位日期 YYYY-MM-DD/);

  const fenced = `${mainFixture.report.replace('## 今日速览\n\n', '## 今日速览\n\n```text\n')}\n`;
  expectError(fenced, mainFixture.raw, /代码围栏/);
});

test('长度硬限下界 5,500 生效（常量区间 5,500–22,000）', () => {
  // 构造一份仅含 2 条 raw 的极短报告，确认给出硬下限错误而不是悄悄放过。
  const tinyRaw = makeRaw({ counts: { zh: 1, en: 1, ja: 0, ko: 0 }, githubCount: 0, paperCount: 0 });
  const report = buildReport({
    raw: tinyRaw,
    frontierItems: [tinyRaw.frontier[0]],
    communitySelections: [
      { lang: 'zh', items: [] },
      { lang: 'en', items: [tinyRaw.frontier[1]] },
      { lang: 'ja', items: [] },
      { lang: 'ko', items: [] },
    ],
    dataNote: `> 数据说明：今日共精选 2 条（AI 前沿动态 1 条、GitHub AI 项目 0 条、AI 论文 0 篇、多语言技术社区 1 条），材料来自 ${DATE} 抓取；候选不足100条，实际收录 2 条（已全部收录）。`,
  });
  const result = validateReport(report, { date: DATE, raw: tinyRaw });
  assert.ok(result.errors.some((error) => /报告正文过短/.test(error)));
  assert.ok(result.errors.some((error) => /硬下限 5500/.test(error)));
});
