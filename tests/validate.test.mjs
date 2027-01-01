import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateReport, urlMatchKey } from '../scripts/validate.mjs';
import { filterReportAfterLexiconHits, scanReportForLexicon } from '../scripts/audit.mjs';

const DATE = '2026-12-30';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PAPER_BODY =
  '论文提出一种新的训练目标与数据筛选方法，在多个公开基准上报告了稳定提升，适合关注高效训练与评测方法的研究者。';
const FRONTIER_BODY =
  '研究团队公布开放模型评测结果，在推理与代码任务上提供了可复现的对比数据，值得关注其在真实业务中的适用边界。';
const GH_DESC =
  '这是一个面向本地文档检索的开源工具，可离线构建知识库并支持中文问答，适合个人开发者快速验证想法。';

const SEVERITY_LABEL = { HIGH: '高', CRITICAL: '严重', MEDIUM: '中', LOW: '低', null: '未标注' };
const EXPLOITED_LABEL = { true: '是', false: '否', null: '未知' };

function buildScenario(options = {}) {
  const targetN = options.targetN ?? 5;
  const mainCount = options.mainCount ?? targetN;
  const frontierCount = options.frontierCount ?? 3;
  const paperCount = options.paperCount ?? 2;
  const githubCount = options.githubCount ?? 2;
  const vulnCount = options.vulnCount ?? 0;
  const targetM = options.targetM ?? vulnCount;

  const frontier = Array.from({ length: frontierCount }, (_, i) => ({
    title: `开放模型发布第 ${i + 1} 项进展`,
    url: `https://news.example.com/articles/${i + 1}`,
    discussionUrl: `https://news.example.com/discuss/${i + 1}`,
    sourceName: '测试来源',
    summary: `Raw English summary for item ${i + 1}.`,
  }));

  const papers = Array.from({ length: paperCount }, (_, i) => ({
    title: `Paper ${i + 1}`,
    url: `https://arxiv.org/abs/2612.${10000 + i + 1}`,
    summary: `Raw English abstract for paper ${i + 1}.`,
    authors: [`Author ${i + 1}`],
  }));

  const githubItems = Array.from({ length: githubCount }, (_, i) => ({
    fullName: `acme/tool-${i + 1}`,
    url: `https://github.com/acme/tool-${i + 1}`,
    summary: `Raw English repository description for tool ${i + 1}.`,
    stars: 1000 + i,
  }));

  const githubTop20 =
    githubCount > 0
      ? [
          {
            title: `GitHub 当日 AI 项目 Top ${githubCount}`,
            url: 'https://github.com/trending',
            summary: 'Daily trending AI repositories.',
            items: githubItems,
          },
        ]
      : [];

  const levelCycle = ['HIGH', 'CRITICAL', 'MEDIUM', 'LOW', null];
  const exploitedCycle = [true, false, null];
  const vulns = Array.from({ length: vulnCount }, (_, i) => {
    const cveId = `CVE-2026-${1000 + i}`;
    const ghsaId = `GHSA-2026-${String(i + 1).padStart(4, '0')}`;
    return {
      cveId,
      ghsaId,
      title: `测试产品第 ${i + 1} 个远程代码执行漏洞`,
      url: `https://nvd.nist.gov/vuln/detail/${cveId}`,
      advisoryUrl: `https://advisories.example.com/${ghsaId}`,
      summary: `Raw vulnerability summary ${i + 1}.`,
      knownExploited: exploitedCycle[i % 3],
      severity: { level: levelCycle[i % 5], score: 8.1 },
      remediation: '升级到 2.0 版本，或关闭公开接口作为临时缓解。',
    };
  });

  const raw = {
    schemaVersion: 2,
    meta: { reportDate: DATE, targetN },
    frontier,
    papers,
    githubTop20,
  };
  const vulnsObj = {
    meta: { reportDate: DATE, targetN: targetM },
    vulns,
  };

  const papersPicked = Number.isInteger(options.papersPicked)
    ? options.papersPicked
    : Math.min(paperCount, targetN, mainCount);
  assert.ok(
    papersPicked >= 0 && papersPicked <= paperCount && papersPicked <= mainCount,
    `fixture 参数不自洽：papersPicked=${papersPicked}, paperCount=${paperCount}, mainCount=${mainCount}`,
  );
  assert.ok(mainCount >= 0 && mainCount <= targetN, `fixture 参数不自洽：mainCount=${mainCount}, targetN=${targetN}`);
  const bundlePicked = githubCount > 0 && papersPicked + 1 <= mainCount ? 1 : 0;
  const frontierPicked = mainCount - papersPicked - bundlePicked;
  assert.ok(
    frontierPicked >= 0 && frontierPicked <= frontierCount,
    `fixture 参数不自洽：mainCount=${mainCount}, papers=${paperCount}, github=${githubCount}, frontier=${frontierCount}`,
  );

  const mainBlocks = [];
  let n = 0;
  for (let i = 0; i < papersPicked; i += 1) {
    n += 1;
    mainBlocks.push(`${n}. [论文第 ${i + 1} 篇提出新的训练方法](${papers[i].url})\n${PAPER_BODY}`);
  }
  if (bundlePicked) {
    n += 1;
    const gh = githubTop20[0];
    const lines = [`${n}. [${gh.title}](${gh.url})`];
    gh.items.forEach((it, j) => {
      lines.push(`   ${j + 1}) [${it.fullName}](${it.url})：${GH_DESC}`);
    });
    mainBlocks.push(lines.join('\n'));
  }
  for (let i = 0; i < frontierPicked; i += 1) {
    n += 1;
    mainBlocks.push(`${n}. [研究团队发布开放模型评测结果](${frontier[i].url})\n${FRONTIER_BODY}`);
  }

  const breakdownParts = [];
  if (papersPicked > 0) breakdownParts.push(`论文 ${papersPicked} 条`);
  if (bundlePicked > 0) breakdownParts.push(`GitHub 项目合集 1 条（含 ${githubCount} 个项目）`);
  if (frontierPicked > 0) breakdownParts.push(`其他重要动态 ${frontierPicked} 条`);
  const breakdown = breakdownParts.length ? `（${breakdownParts.join('、')}）` : '';
  let mainNote = `> 数据说明：${DATE}；主清单共精选 ${mainCount} 条${breakdown}；来源为当日采集的新候选，已完成跨天与同轮去重，同一材料只计一次。`;
  if (mainCount < 100) {
    mainNote = mainNote.replace('。', `；候选不足 100 条，按实际收录 ${mainCount} 条，未凑数。`);
  }

  const vulnBlocks = vulns.map((v, i) => {
    const sev = SEVERITY_LABEL[v.severity.level] ?? '未标注';
    const exp = v.knownExploited === true ? '是' : v.knownExploited === false ? '否' : '未知';
    return [
      `V${i + 1}. [${v.cveId} ${v.title}](${v.advisoryUrl})`,
      '- 是什么：攻击者可构造恶意请求触发远程代码执行，影响默认配置下运行的服务进程。',
      '- 影响谁：使用受影响版本并开放默认网络监听的部署环境。',
      `- 严重度：${sev}`,
      `- 在野利用：${exp}`,
      '- 修复：升级到 2.0 版本，或关闭公开接口作为临时缓解。',
    ].join('\n');
  });
  const vulnSegment =
    vulnCount === 0
      ? [
          '## 漏洞情报',
          '',
          '没有合格且未读的漏洞候选。',
          '',
          `> 数据说明：${DATE}；本日漏洞情报 0 条，合格候选不足，未凑数。`,
        ].join('\n')
      : [
          '## 漏洞情报',
          '',
          vulnBlocks.join('\n\n'),
          '',
          `> 数据说明：${DATE}；本日漏洞情报 ${vulnCount} 条${vulnCount < 50 ? '（合格候选不足 50 条，未凑数）' : ''}；来源为当日三方公告并完成去重。`,
        ].join('\n');

  let report = `# AI 每日简报｜${DATE}`;
  if (mainBlocks.length) report += `\n\n${mainBlocks.join('\n\n')}`;
  report += `\n\n${mainNote}\n\n${vulnSegment}\n`;

  return { raw, vulns: vulnsObj, report };
}

function smallFixture() {
  return buildScenario({ targetN: 5, frontierCount: 3, paperCount: 2, githubCount: 2, vulnCount: 3 });
}

function validateFixture(fixture, report = fixture.report, extra = {}) {
  return validateReport(report, { ...fixture, ...extra });
}

function assertValid(fixture) {
  const result = validateFixture(fixture);
  assert.deepEqual(result.errors, [], `期望通过，但报错：\n${result.errors.join('\n')}`);
  return result;
}

function expectError(fixture, report, pattern) {
  const result = validateFixture(fixture, report);
  assert.ok(result.errors.length > 0, '期望报错，但校验通过');
  if (pattern) {
    assert.ok(
      result.errors.some((message) => pattern.test(message)),
      `未找到预期错误 ${pattern}；实际错误：\n${result.errors.join('\n')}`,
    );
  }
  return result;
}

test('合法：100 条主清单 + 50 条漏洞通过，统计口径正确', () => {
  const fixture = buildScenario({
    targetN: 100,
    frontierCount: 59,
    paperCount: 40,
    githubCount: 20,
    vulnCount: 50,
  });
  const result = assertValid(fixture);
  assert.equal(result.stats.targetN, 100);
  assert.equal(result.stats.mainEntries, 100);
  assert.equal(result.stats.paperEntries, 40);
  assert.equal(result.stats.paperAvailable, 40);
  assert.equal(result.stats.papersAvailable, 40);
  assert.equal(result.stats.paperMinimum, undefined);
  assert.equal(result.stats.githubExpected, 20);
  assert.equal(result.stats.githubItems, 20);
  assert.equal(result.stats.vulnEntries, 50);
  assert.equal(result.stats.vulnTarget, 50);
  assert.equal(result.warnings.length, 0);
});

test('合法：候选不足时按实际条数通过，论文无固定篇数、漏洞不足 50 也通过', () => {
  const fixture = buildScenario({
    targetN: 5,
    frontierCount: 3,
    paperCount: 2,
    githubCount: 2,
    vulnCount: 3,
  });
  const result = assertValid(fixture);
  assert.equal(result.stats.mainEntries, 5);
  assert.equal(result.stats.paperEntries, 2);
  assert.equal(result.stats.paperAvailable, 2);
  assert.equal(result.stats.paperMinimum, undefined);
  assert.equal(result.stats.githubItems, 2);
  assert.equal(result.stats.vulnEntries, 3);
  assert.equal(result.stats.vulnTarget, 3);
});

test('合法：raw.vulns 为空时 M=0 空漏洞段通过', () => {
  const fixture = buildScenario({ targetN: 3, frontierCount: 2, paperCount: 1, githubCount: 1, vulnCount: 0 });
  const result = assertValid(fixture);
  assert.equal(result.stats.mainEntries, 3);
  assert.equal(result.stats.vulnEntries, 0);
  assert.equal(result.stats.vulnTarget, 0);
  assert.match(fixture.report, /## 漏洞情报[\s\S]*没有合格且未读的漏洞候选/);
});

test('合法：N=0 的空日报结构通过（只有标题、数据说明与空漏洞段）', () => {
  const fixture = buildScenario({ targetN: 0, frontierCount: 0, paperCount: 0, githubCount: 0, vulnCount: 0 });
  const result = assertValid(fixture);
  assert.equal(result.stats.mainEntries, 0);
  assert.equal(result.stats.targetN, 0);
  assert.equal(result.stats.paperAvailable, 0);
  assert.equal(result.stats.paperMinimum, undefined);
  assert.equal(result.stats.githubExpected, 0);
  assert.equal(result.stats.vulnEntries, 0);
});

test('合法：GitHub G=13 与 G=0 均可；G=0 时不出现 GitHub 合集', () => {
  const withGithub = buildScenario({
    targetN: 30,
    frontierCount: 20,
    paperCount: 20,
    githubCount: 13,
    vulnCount: 1,
  });
  const r1 = assertValid(withGithub);
  assert.equal(r1.stats.githubExpected, 13);
  assert.equal(r1.stats.githubItems, 13);
  assert.equal(r1.stats.paperEntries, 20);

  const noGithub = buildScenario({ targetN: 4, frontierCount: 2, paperCount: 2, githubCount: 0, vulnCount: 0 });
  const r0 = assertValid(noGithub);
  assert.equal(r0.stats.githubExpected, 0);
  assert.equal(r0.stats.githubItems, 0);
  assert.equal(r0.stats.mainEntries, 4);
});

test('主清单：必须写满 raw.meta.targetN（受可用容量限制），不得多写或少写', () => {
  const fewer = buildScenario({
    targetN: 5,
    mainCount: 4,
    frontierCount: 3,
    paperCount: 2,
    githubCount: 2,
    vulnCount: 3,
  });
  expectError(fewer, fewer.report, /主清单必须写满程序按权重预选的全部 5 条.*当前实际为 4 条/);

  const tooMany = smallFixture();
  tooMany.raw.meta.targetN = 4;
  expectError(
    tooMany,
    tooMany.report,
    /主清单条目数不得超过 raw\.meta\.targetN=4 条，当前实际为 5 条/,
  );

  const overLimit = smallFixture();
  overLimit.raw.meta.targetN = 101;
  const r = expectError(overLimit, overLimit.report, /targetN=101 超过主清单上限 100/);
  assert.ok(r.errors.some((e) => /targetN=101 超过主清单上限 100/.test(e)));

  const exact = buildScenario({ targetN: 5, frontierCount: 3, paperCount: 2, githubCount: 2, vulnCount: 3 });
  assertValid(exact);
});

test('主清单：编号跳号、重复或断号时报错', () => {
  const fixture = smallFixture();
  const duplicate = fixture.report.replace('\n3. [', '\n4. [');
  expectError(fixture, duplicate, /主清单编号必须从 1 开始连续递增：第 3 条实际编号为 4（应为 3）/);
  expectError(fixture, fixture.report.replace('\n2. [', '\n7. ['), /主清单编号必须从 1 开始连续递增/);
});

test('论文：不设固定篇数下限，但主清单总数必须写满 targetN', () => {
  const fixture = buildScenario({
    targetN: 100,
    mainCount: 99,
    frontierCount: 70,
    paperCount: 40,
    papersPicked: 30,
    githubCount: 20,
    vulnCount: 1,
  });
  expectError(fixture, fixture.report, /主清单必须写满程序按权重预选的全部 100 条.*当前实际为 99 条/);

  const withFewerPapers = buildScenario({
    targetN: 20,
    mainCount: 20,
    frontierCount: 18,
    paperCount: 5,
    papersPicked: 2,
    githubCount: 0,
    vulnCount: 1,
  });
  const result = assertValid(withFewerPapers);
  assert.equal(result.stats.paperEntries, 2);
  assert.equal(result.stats.paperAvailable, 5);
  assert.equal(result.stats.paperMinimum, undefined);
});

test('论文：实际论文条目数不能超过 raw.papers 候选数（防止同篇材料重复计数）', () => {
  const fixture = buildScenario({
    targetN: 2,
    mainCount: 2,
    frontierCount: 1,
    paperCount: 1,
    papersPicked: 1,
    githubCount: 0,
    vulnCount: 0,
  });
  fixture.raw.papers[0].discussionUrl = 'https://arxiv.org/abs/2612.10001v2';
  const duplicatedPaperUrl = fixture.report.replace(
    fixture.raw.frontier[0].url,
    fixture.raw.papers[0].discussionUrl,
  );
  assert.notEqual(duplicatedPaperUrl, fixture.report);
  const r = expectError(
    fixture,
    duplicatedPaperUrl,
    /主清单论文条目数 2 超过 raw\.papers 候选数 1，不得重复使用同一材料或把非论文写成论文/,
  );
  assert.equal(r.stats.paperEntries, 2);
  assert.equal(r.stats.paperAvailable, 1);
});

test('GitHub 合集：顺序/名称、子项数量、中文说明、复制 raw、重复合集都会被拦截', () => {
  const fixture = smallFixture();
  const bundleBlock = (() => {
    const gh = fixture.raw.githubTop20[0];
    return [
      `3. [${gh.title}](${gh.url})`,
      ...gh.items.map((it, j) => `   ${j + 1}) [${it.fullName}](${it.url})：${GH_DESC}`),
    ].join('\n');
  })();

  const swapped = fixture.report
    .replace(
      '   1) [acme/tool-1](https://github.com/acme/tool-1)：',
      '   1) [acme/tool-2](https://github.com/acme/tool-2)：',
    )
    .replace(
      '   2) [acme/tool-2](https://github.com/acme/tool-2)：',
      '   2) [acme/tool-1](https://github.com/acme/tool-1)：',
    );
  expectError(fixture, swapped, /名称与 raw 不一致/);

  const missingSub = fixture.report.replace(/\n   2\) \[acme\/tool-2\][^\n]*/, '');
  expectError(fixture, missingSub, /GitHub 合集子项数量应为 2 个/);

  const shortDesc = fixture.report.replace(
    /(   1\) \[acme\/tool-1\]\(https:\/\/github\.com\/acme\/tool-1\)：)[^\n]+/,
    '$1太短',
  );
  expectError(fixture, shortDesc, /中文说明不足/);

  const midDesc = fixture.report.replace(
    /(   1\) \[acme\/tool-1\]\(https:\/\/github\.com\/acme\/tool-1\)：)[^\n]+/,
    '$1这是一个开源文档检索工具，可离线构建知识库并回答中文问题，适合个人开发者。',
  );
  const rMid = expectError(fixture, midDesc, /中文说明不足：至少 40 个汉字/);
  assert.ok(rMid.errors.some((e) => /至少 40 个汉字.*当前 34 个/.test(e)), rMid.errors.join('\n'));

  const copied = smallFixture();
  copied.raw.githubTop20[0].items[0].summary = GH_DESC;
  expectError(copied, copied.report, /直接复制了 raw 描述/);

  const duplicated = fixture.report.replace('\n\n> 数据说明：', `\n\n${bundleBlock}\n\n> 数据说明：`);
  const r = validateFixture(fixture, duplicated);
  assert.ok(r.errors.some((e) => /GitHub 项目合集应恰好 1 条/.test(e)), r.errors.join('\n'));

  const noGithub = buildScenario({ targetN: 4, frontierCount: 2, paperCount: 2, githubCount: 0, vulnCount: 0 });
  const fake = noGithub.report.replace('1. [论文第 1 篇提出新的训练方法]', '1. [GitHub 当日 AI 项目 Top 5]');
  expectError(noGithub, fake, /疑似 GitHub 项目合集，但 raw\.githubTop20 为空/);
});

test('正文质量启发式：过短、缺正文、无句末标点、英文标题、占位/标签都会报错', () => {
  const fixture = smallFixture();
  const short = fixture.report.replace(/(1\. \[[^\n]+\]\([^)]+\)\n)[^\n]+/, '$1太短。');
  expectError(fixture, short, /正文过短/);

  const midShort = fixture.report.replace(
    /(1\. \[[^\n]+\]\([^)]+\)\n)[^\n]+/,
    '$1这是一个超过十二个汉字但不足四十个汉字的正文例子，用来验证新阈值。',
  );
  const rMid = expectError(fixture, midShort, /正文过短：至少需要 40 个汉字（当前 31 个）/);
  assert.ok(rMid.errors.some((e) => /至少需要 40 个汉字（当前 31 个）/.test(e)), rMid.errors.join('\n'));

  const missing = fixture.report.replace(/(1\. \[[^\n]+\]\([^)]+\)\n)[^\n]+/, '$1');
  expectError(fixture, missing, /缺少正文/);

  const noStop = fixture.report.replace(
    PAPER_BODY,
    '论文提出一种新的训练目标与数据筛选方法，在多个公开基准上报告了稳定提升没有句号',
  );
  expectError(fixture, noStop, /句末标点/);

  const englishTitle = fixture.report.replace(
    '1. [论文第 1 篇提出新的训练方法]',
    '1. [OpenAI releases a new training method]',
  );
  expectError(fixture, englishTitle, /标题必须为中文标题/);

  const placeholder = fixture.report.replace(FRONTIER_BODY, `${FRONTIER_BODY}材料未说明更多细节。`);
  expectError(fixture, placeholder, /占位或元话语/);

  const oldLabel = fixture.report.replace(
    /(1\. \[[^\n]+\]\([^)]+\)\n)/,
    '$1核心事实：这是一条被放回旧模板的固定字段行。\n',
  );
  expectError(fixture, oldLabel, /固定字段标签/);

  const taggedTitle = fixture.report.replace('1. [论文第 1 篇提出新的训练方法]', '1. [【论文】论文第 1 篇提出新的训练方法]');
  expectError(fixture, taggedTitle, /标题不得带分类\/话题标签/);
});

test('占位文本仍失败：正文“信息不足/待核实/需查原文”等不能替代跳过候选', () => {
  const fixture = smallFixture();
  for (const phrase of [
    '这一进展信息不足，需查原文后待核实。',
    '具体细节材料未说明，暂不展开。',
    '相关参数待核实。',
  ]) {
    const report = fixture.report.replace(FRONTIER_BODY, `${FRONTIER_BODY}${phrase}`);
    assert.notEqual(report, fixture.report);
    expectError(fixture, report, /占位或元话语/);
  }
});

test('正文以井号话题标签开头（如 #DeClaude）仍按正文解析', () => {
  const fixture = smallFixture();
  const hashTagBody =
    '#DeClaude 话题在周末持续升温，开发者围绕桌面端设备检查与订阅迁移展开讨论，相关帖子在技术社区获得大量关注。';
  fixture.report = fixture.report.replace(PAPER_BODY, hashTagBody);
  assertValid(fixture);
});

test('结构：表格、额外 H2/H3、分组小标题、旧板块名、代码块都不被容忍', () => {
  const fixture = smallFixture();
  const table = fixture.report.replace(
    `# AI 每日简报｜${DATE}`,
    `# AI 每日简报｜${DATE}\n\n| 栏目 | 内容 |\n| --- | --- |`,
  );
  expectError(fixture, table, /表格/);

  const extraH2 = fixture.report.replace('\n\n1. [', '\n\n## 今日速览\n\n1. [');
  const rH2 = expectError(fixture, extraH2, /额外标题/);
  assert.ok(rH2.errors.some((e) => /旧板块/.test(e)));

  const h3 = fixture.report.replace('\n\n1. [', '\n\n### 中文社区\n\n1. [');
  expectError(fixture, h3, /三级及以下标题/);

  const groupLabel = fixture.report.replace('\n\n1. [', '\n\nAI 前沿动态\n\n1. [');
  expectError(fixture, groupLabel, /分组小标题|旧板块/);

  const oldBlock = fixture.report.replace('\n\n1. [', '\n\n> 今日观察：今天很重要。\n\n1. [');
  expectError(fixture, oldBlock, /旧板块|引用块/);

  const code = fixture.report.replace('\n\n1. [', '\n\n```text\nhello\n```\n\n1. [');
  expectError(fixture, code, /代码块/);
});

test('引用：主条目链接必须来自 raw；允许 raw 中的第二链接；禁止裸 URL', () => {
  const fixture = smallFixture();
  const unknown = fixture.report.replace(/(1\. \[[^\]]+\])\([^)]+\)/, '$1(https://evil.example.com/bad)');
  expectError(fixture, unknown, /raw 之外的链接/);

  const bare = fixture.report.replace(
    FRONTIER_BODY,
    `${FRONTIER_BODY} 详情见 https://evil.example.com/bare。`,
  );
  expectError(fixture, bare, /裸 URL/);

  const withSecondLink = fixture.report.replace(
    `\n\n5. [`,
    `\n相关讨论见[原始讨论](${fixture.raw.frontier[0].discussionUrl})。\n\n5. [`,
  );
  assertValid({ ...fixture, report: withSecondLink });

  const badVulnLink = fixture.report.replace(
    `https://advisories.example.com/${fixture.vulns.vulns[0].ghsaId}`,
    'https://evil.example.com/v',
  );
  const rV = expectError(fixture, badVulnLink, /漏洞情报第 \d+ 行含 raw 之外的链接/);
  assert.ok(rV.errors.some((e) => /至少需要一个指向 raw\.vulns 原始公告的链接/.test(e)));
});

test('数据说明：位置/缺失被检查；主清单必须写满 targetN；M<100 须有不足说明', () => {
  const fixture = smallFixture();
  const noMainNote = fixture.report.replace(/\n\n> 数据说明：[^\n]*\n\n## 漏洞情报/, '\n\n## 漏洞情报');
  expectError(fixture, noMainNote, /主清单末尾缺少数据说明/);

  const noVulnNote = fixture.report.replace(/\n\n> 数据说明：[^\n]*\n?$/, '\n');
  expectError(fixture, noVulnNote, /漏洞情报末尾缺少数据说明/);

  const silentShortage = fixture.report.replace(/；候选不足 100 条[^。]*。/, '。');
  expectError(fixture, silentShortage, /须用一句平实说明交代候选不足/);

  const openingShortage = silentShortage.replace(
    /(# AI 每日简报｜[^\n]+\n\n)/,
    `$1今日合格候选不足 100 条，按实际收录 5 条，未凑数。\n\n`,
  );
  const routed = validateFixture(fixture, openingShortage);
  assert.deepEqual(routed.errors, [], routed.errors.join('\n'));

  const openingInfoShortage = silentShortage.replace(
    /(# AI 每日简报｜[^\n]+\n\n)/,
    `$1今日部分材料信息不足，按实际收录 5 条，未凑数。\n\n`,
  );
  const routedInfo = validateFixture(fixture, openingInfoShortage);
  assert.deepEqual(routedInfo.errors, [], routedInfo.errors.join('\n'));

  const inlineShortage = fixture.report.replace(
    /；候选不足 100 条[^。]*。/,
    '；今日合格候选只有 5 条，已全部收录，不凑数。',
  );
  assert.deepEqual(validateFixture(fixture, inlineShortage).errors, []);

  const targetN100 = buildScenario({
    targetN: 100,
    frontierCount: 70,
    paperCount: 30,
    githubCount: 20,
    vulnCount: 1,
  });
  assertValid(targetN100);

  const short100 = buildScenario({
    targetN: 100,
    mainCount: 99,
    frontierCount: 70,
    paperCount: 30,
    papersPicked: 30,
    githubCount: 20,
    vulnCount: 1,
  });
  expectError(short100, short100.report, /主清单必须写满程序按权重预选的全部 100 条.*当前实际为 99 条/);

  const targetN50Fixture = buildScenario({
    targetN: 50,
    mainCount: 50,
    frontierCount: 50,
    paperCount: 0,
    githubCount: 0,
    vulnCount: 0,
  });
  assertValid(targetN50Fixture);
});

test('漏洞：缺字段、非法枚举、缺 CVE、编号与数量错误、编造空 raw 都会报错', () => {
  const fixture = smallFixture();

  const noFix = fixture.report.replace('- 修复：升级到 2.0 版本，或关闭公开接口作为临时缓解。\n', '');
  expectError(fixture, noFix, /缺少固定字段标签/);

  const badSeverity = fixture.report.replace('- 严重度：高', '- 严重度：紧急');
  expectError(fixture, badSeverity, /“严重度”取值非法/);

  const badExploit = fixture.report.replace('- 在野利用：是', '- 在野利用：疑似');
  expectError(fixture, badExploit, /“在野利用”取值非法/);

  const shortWhat = fixture.report.replace(
    '- 是什么：攻击者可构造恶意请求触发远程代码执行，影响默认配置下运行的服务进程。',
    '- 是什么：攻击者可触发远程代码执行。影响服务进程。',
  );
  assert.notEqual(shortWhat, fixture.report);
  expectError(fixture, shortWhat, /“是什么：”须至少 20 个汉字，写清漏洞成因、机制与影响（当前 18 个/);

  const noCve = fixture.report.replace('V1. [CVE-2026-1000 测试产品第 1 个远程代码执行漏洞]', 'V1. [测试产品第 1 个远程代码执行漏洞]');
  expectError(fixture, noCve, /标题中缺少 raw 漏洞编号/);

  const badNumber = fixture.report.replace('\nV2. [', '\nV1. [');
  expectError(fixture, badNumber, /漏洞情报编号必须从 V1 开始连续递增/);

  const dropped = fixture.report.replace(/\n\nV3\. [\s\S]*?(?=\n\n> 数据说明：)/, '');
  expectError(fixture, dropped, /漏洞情报条目数必须精确等于 vulns\.meta\.targetN=3 条，当前实际为 2 条/);

  const wrongTarget = smallFixture();
  wrongTarget.vulns.meta.targetN = 2;
  expectError(wrongTarget, wrongTarget.report, /漏洞情报条目数必须精确等于 vulns\.meta\.targetN=2 条，当前实际为 3 条/);

  const empty = buildScenario({ targetN: 3, frontierCount: 2, paperCount: 1, githubCount: 1, vulnCount: 0 });
  const fabricated = empty.report.replace(
    '没有合格且未读的漏洞候选。',
    'V1. [CVE-2026-9999 测试产品漏洞](https://advisories.example.com/GHSA-2026-9999)\n- 是什么：攻击者可以构造恶意请求触发远程代码执行，影响默认配置下运行的服务进程。\n- 影响谁：使用默认配置的部署环境。\n- 严重度：高\n- 在野利用：是\n- 修复：升级到 2.0 版本。',
  );
  expectError(empty, fabricated, /raw\.vulns 为空，不得编造漏洞条目/);
});

test('深度阈值回归：正文<40汉字、GitHub子项<40汉字、漏洞是什么<20汉字都报错', () => {
  const bodyFixture = smallFixture();
  const shortBody = bodyFixture.report.replace(
    /(1\. \[[^\n]+\]\([^)]+\)\n)[^\n]+/,
    '$1这里用一段超过十二个汉字但不足四十个汉字的正文说明深度阈值已经提高。',
  );
  expectError(bodyFixture, shortBody, /正文过短：至少需要 40 个汉字/);

  const githubFixture = smallFixture();
  const shortGithub = githubFixture.report.replace(
    /(   1\) \[acme\/tool-1\]\(https:\/\/github\.com\/acme\/tool-1\)：)[^\n]+/,
    '$1这是开源文档检索工具，可离线构建知识库，适合个人开发者使用。',
  );
  expectError(githubFixture, shortGithub, /中文说明不足：至少 40 个汉字/);

  const vulnFixture = smallFixture();
  const shortWhat = vulnFixture.report.replace(
    '- 是什么：攻击者可构造恶意请求触发远程代码执行，影响默认配置下运行的服务进程。',
    '- 是什么：攻击者可触发远程代码执行。影响服务进程。',
  );
  expectError(vulnFixture, shortWhat, /“是什么：”须至少 20 个汉字/);
});

test('兼容：BOM 与 CRLF 换行不影响解析', () => {
  const fixture = smallFixture();
  const windowsReport = `\uFEFF${fixture.report.replace(/\n/g, '\r\n')}`;
  const result = validateFixture(fixture, windowsReport);
  assert.deepEqual(result.errors, [], result.errors.join('\n'));
  assert.equal(result.stats.mainEntries, 5);
});

function setupTempRepo(fixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-news-validate-'));
  fs.mkdirSync(path.join(dir, 'raw', DATE), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'raw', DATE, 'raw.json'), JSON.stringify(fixture.raw, null, 2));
  fs.writeFileSync(path.join(dir, 'raw', DATE, 'vulns.json'), JSON.stringify(fixture.vulns, null, 2));
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'validate.mjs'), path.join(dir, 'scripts', 'validate.mjs'));
  const reportRel = path.join('reports', DATE.slice(0, 7), `${DATE.replaceAll('-', '_')}.md`);
  fs.mkdirSync(path.dirname(path.join(dir, reportRel)), { recursive: true });
  fs.writeFileSync(path.join(dir, reportRel), fixture.report);
  return { dir, reportRel };
}

function runCli(dir, args = [], envOverrides = {}) {
  const env = { ...process.env, REPORT_DATE: DATE };
  delete env.REPORT_FILE;
  Object.assign(env, envOverrides);
  return spawnSync(process.execPath, [path.join(dir, 'scripts', 'validate.mjs'), ...args], {
    cwd: dir,
    env,
    encoding: 'utf8',
  });
}

test('CLI：默认读取 reports/YYYY-MM/YYYY_MM_DD.md，缺失时报错退出', () => {
  const fixture = smallFixture();
  const { dir, reportRel } = setupTempRepo(fixture);
  try {
    const ok = runCli(dir);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.match(ok.stdout, /reports\/2026-12\/2026_12_30\.md/);
    assert.match(ok.stdout, /校验通过/);
    assert.match(ok.stdout, /主清单=5\/5 条（上限）/);
    assert.match(ok.stdout, /论文入选=2 篇\/候选 2 篇/);
    assert.doesNotMatch(ok.stdout, /下限|paperMinimum/);

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-news-validate-empty-'));
    try {
      fs.mkdirSync(path.join(emptyDir, 'scripts'));
      fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'validate.mjs'), path.join(emptyDir, 'scripts', 'validate.mjs'));
      const missing = runCli(emptyDir);
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /找不到报告文件/);
      assert.equal(fs.existsSync(path.join(emptyDir, reportRel)), false);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI：第一个参数覆盖报告路径（相对仓库根），且优先于 REPORT_FILE', () => {
  const fixture = smallFixture();
  const { dir, reportRel } = setupTempRepo(fixture);
  try {
    fs.writeFileSync(path.join(dir, 'override.md'), fixture.report);
    fs.writeFileSync(path.join(dir, 'bad.md'), '# AI 每日简报｜2026-12-30\n\n坏文件\n');
    fs.writeFileSync(path.join(dir, reportRel), '# 坏掉的默认报告\n');

    const byArg = runCli(dir, ['override.md']);
    assert.equal(byArg.status, 0, `${byArg.stdout}\n${byArg.stderr}`);
    assert.match(byArg.stdout, /override\.md/);
    assert.match(byArg.stdout, /校验通过/);

    const precedence = runCli(dir, ['override.md'], { REPORT_FILE: 'bad.md' });
    assert.equal(precedence.status, 0, `${precedence.stdout}\n${precedence.stderr}`);
    assert.match(precedence.stdout, /override\.md/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI：REPORT_FILE 环境变量可覆盖默认路径', () => {
  const fixture = smallFixture();
  const { dir, reportRel } = setupTempRepo(fixture);
  try {
    fs.writeFileSync(path.join(dir, 'env-report.md'), fixture.report);
    fs.writeFileSync(path.join(dir, reportRel), '# 坏掉的默认报告\n');
    const result = runCli(dir, [], { REPORT_FILE: 'env-report.md' });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /env-report\.md/);
    assert.match(result.stdout, /校验通过/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SKILL 契约：必须写满预选 T 条、不设固定篇数、深度要求、G 动态、无旧模板', () => {
  const skillPath = path.join(REPO_ROOT, '.dsh', 'skills', 'ai-news-daily', 'SKILL.md');
  const skill = fs.readFileSync(skillPath, 'utf8');
  assert.ok(skill.split(/\r?\n/).length <= 180, 'SKILL.md 应不超过 180 行');
  assert.match(skill, /reports\/YYYY-MM\/YYYY_MM_DD\.md/);
  assert.match(skill, /必须恰好 `T` 条/);
  assert.match(skill, /候选池供应够时采集层会选出 100 条/);
  assert.match(skill, /T\s*<\s*100/);
  assert.match(skill, /候选不足/);
  assert.match(skill, /部分材料信息不足/);
  assert.match(skill, /不设固定篇数/);
  assert.doesNotMatch(skill, /直接跳过|条数上限|M\s*≤\s*T/);
  assert.match(skill, /不设板块配额/);
  assert.match(skill, /GitHub 当日 AI 项目 Top \$?\{?G\}?/);
  assert.match(skill, /## 漏洞情报/);
  assert.match(skill, /参考资料/);
  assert.match(skill, /2\s*[–-]\s*5\s*句/);
  assert.match(skill, /40 个汉字/);
  assert.match(skill, /20 个汉字/);
  assert.match(skill, /核心设计\/技术路线或差异/);
  assert.match(skill, /适合谁/);
  assert.match(skill, /CSV/);
  assert.match(skill, /不生成任何单独文件/);
  assert.doesNotMatch(skill, /今日速览|重点深读|AI 前沿动态/);
  assert.doesNotMatch(
    skill,
    /REQUIRED_H2|90\s*[–-]?\s*120\s*字|min\(20,\s*P\)|min\(40|至少保留|不得低于|占比提高到|下限|必须输出\*\*恰好/,
  );
});

test('urlMatchKey 忽略 http/https 与 arXiv 版本号差异', () => {
  assert.equal(
    urlMatchKey('http://arxiv.org/abs/2612.29558'),
    urlMatchKey('https://arxiv.org/abs/2612.29558v3'),
  );
  assert.notEqual(
    urlMatchKey('https://arxiv.org/abs/2612.29558'),
    urlMatchKey('https://arxiv.org/abs/2612.29559'),
  );
});

test('词库过滤后发布：按实际剩余条数校验，缺少过滤许可时仍按写满要求报错', () => {
  const fixture = smallFixture();
  const entries = [{ term: '测试复核词', normalized: '测试复核词', ascii: false, files: ['x.txt'] }];
  let marked = fixture.report.replace(
    `(https://news.example.com/articles/1)\n${FRONTIER_BODY}`,
    `(https://news.example.com/articles/1)\n${FRONTIER_BODY} 测试复核词`,
  );
  marked = marked.replace(
    `1) [acme/tool-1](https://github.com/acme/tool-1)：${GH_DESC}`,
    `1) [acme/tool-1](https://github.com/acme/tool-1)：${GH_DESC}测试复核词`,
  );
  marked = marked.replace(
    'V1. [CVE-2026-1000 测试产品第 1 个远程代码执行漏洞]',
    'V1. [CVE-2026-1000 测试复核词 测试产品第 1 个远程代码执行漏洞]',
  );
  assert.equal((marked.match(/测试复核词/g) || []).length, 3);
  const result = filterReportAfterLexiconHits(marked, entries, {
    date: DATE,
    raw: fixture.raw,
    vulns: fixture.vulns,
  });
  assert.equal(result.filtered.mainDropped, 2);
  assert.equal(result.filtered.mainAfter, 3);
  assert.equal(result.filtered.vulnDropped, 1);
  assert.equal(result.filtered.vulnAfter, 2);
  assert.equal(result.filtered.githubBundleDropped, true);
  assert.doesNotMatch(result.report, /测试复核词/);

  const strict = validateFixture(fixture, result.report);
  assert.ok(strict.errors.some((message) => /主清单必须写满程序按权重预选的全部 5 条/.test(message)));
  assert.ok(strict.errors.some((message) => /GitHub 项目合集/.test(message)));
  assert.ok(strict.errors.some((message) => /当前实际为 2 条/.test(message) && /漏洞情报条目数/.test(message)));

  const allowance = {
    ...result.filtered,
    mainShortfall: 2,
    vulnShortfall: 1,
    githubBundleDropped: true,
  };
  const accepted = validateFixture(fixture, result.report, { filtered: allowance });
  assert.deepEqual(accepted.errors, [], accepted.errors.join('\n'));
  assert.equal(accepted.stats.mainEntries, 3);
  assert.equal(accepted.stats.paperEntries, 2);
  assert.equal(accepted.stats.vulnEntries, 2);
  assert.equal(accepted.stats.githubBundleEntries, 0);

  const bundleRequired = validateFixture(fixture, result.report, {
    filtered: { ...allowance, githubBundleDropped: false },
  });
  assert.ok(bundleRequired.errors.some((message) => /GitHub 项目合集/.test(message)));
});

test('词库过滤后发布：全部主清单与漏洞条目都被过滤时按 0 条通过', () => {
  const fixture = smallFixture();
  const entries = [{ term: '测试复核词', normalized: '测试复核词', ascii: false, files: ['x.txt'] }];
  let marked = fixture.report.replace(/^(\d+\.\s+\[[^\]]+\]\([^)]+\))$/gm, '$1 测试复核词');
  marked = marked.replace(/^(V\d+\.\s+\[[^\]]+\]\([^)]+\))$/gm, '$1 测试复核词');
  assert.equal((marked.match(/测试复核词/g) || []).length, 8);
  const result = filterReportAfterLexiconHits(marked, entries, {
    date: DATE,
    raw: fixture.raw,
    vulns: fixture.vulns,
  });
  assert.equal(result.filtered.mainDropped, 5);
  assert.equal(result.filtered.mainAfter, 0);
  assert.equal(result.filtered.vulnDropped, 3);
  assert.equal(result.filtered.vulnAfter, 0);
  assert.equal(result.filtered.githubBundleDropped, true);
  assert.doesNotMatch(result.report, /测试复核词/);
  assert.match(result.report, /主清单按实际收录 0 条；词库复核后过滤 5 条，未凑数/);
  assert.match(result.report, /本日漏洞情报按实际发布 0 条；词库复核后过滤 3 条/);
  assert.equal(scanReportForLexicon(result.report, entries).uniqueTerms, 0);

  const allowance = {
    ...result.filtered,
    mainShortfall: 5,
    vulnShortfall: 3,
    githubBundleDropped: true,
  };
  const accepted = validateFixture(fixture, result.report, { filtered: allowance });
  assert.deepEqual(accepted.errors, [], accepted.errors.join('\n'));
  assert.equal(accepted.stats.mainEntries, 0);
  assert.equal(accepted.stats.vulnEntries, 0);
});

test('CLI：只接受哈希匹配的审计过滤记录；报告被改动后回退严格校验', () => {
  const fixture = smallFixture();
  const entries = [{ term: '测试复核词', normalized: '测试复核词', ascii: false, files: ['x.txt'] }];
  const marked = fixture.report.replace(
    `(https://news.example.com/articles/1)\n${FRONTIER_BODY}`,
    `(https://news.example.com/articles/1)\n${FRONTIER_BODY} 测试复核词`,
  );
  const result = filterReportAfterLexiconHits(marked, entries, {
    date: DATE,
    raw: fixture.raw,
    vulns: fixture.vulns,
  });
  const { dir, reportRel } = setupTempRepo(fixture);
  try {
    fs.writeFileSync(path.join(dir, reportRel), result.report);
    const allowance = {
      ...result.filtered,
      mainShortfall: 1,
      vulnShortfall: 0,
      githubBundleDropped: false,
    };
    const hash = createHash('sha256').update(result.report, 'utf8').digest('hex');
    const auditPath = path.join(dir, 'raw', DATE, 'audit.json');
    fs.writeFileSync(
      auditPath,
      JSON.stringify({ verdict: 'pass', reportSha256: hash, filtered: allowance }),
      'utf8',
    );
    const ok = runCli(dir);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.match(ok.stdout, /按词库过滤后的实收条数校验/);
    assert.match(ok.stdout, /主清单=4\/5 条/);

    fs.appendFileSync(path.join(dir, reportRel), '\n被改动的报告\n');
    const tampered = runCli(dir);
    assert.equal(tampered.status, 1);
    assert.match(tampered.stderr, /主清单必须写满程序按权重预选的全部 5 条/);
    assert.doesNotMatch(tampered.stdout, /按词库过滤后的实收条数校验/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
