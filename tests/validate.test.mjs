import test from 'node:test';
import assert from 'node:assert/strict';
import { validateReport, REQUIRED_H2 } from '../scripts/validate.mjs';

const date = '2026-12-31';

function makeRaw() {
  const langs = ['zh', 'en', 'ja', 'ko'];
  const frontier = [];
  for (const lang of langs) {
    for (let index = 0; index < 2; index += 1) {
      const number = frontier.length + 1;
      frontier.push({
        lang,
        source: '测试来源',
        kind: 'forum',
        title: `测试条目 ${number}`,
        url: `https://example.com/news/${number}`,
        publishedAt: '2026-12-31T00:00:00.000Z',
        heat: '10 赞',
        summary: '摘要',
      });
    }
  }
  const githubTop20 = Array.from({ length: 20 }, (_, index) => ({
    rank: index + 1,
    title: `demo-org/ai-project-${index + 1}`,
    url: `https://github.com/demo-org/ai-project-${index + 1}`,
    stars: 1000 + index,
    language: index % 2 ? 'Python' : 'TypeScript',
    basis: '今日 GitHub 趋势榜',
    summary: '一个用于 AI 应用的开源项目',
  }));
  const papers = Array.from({ length: 8 }, (_, index) => ({
    title: `测试论文 ${index + 1}`,
    url: `https://huggingface.co/papers/2612.${1000 + index}`,
    source: 'Hugging Face Daily Papers',
  }));
  return { frontier, githubTop20, papers };
}

function makeReport(raw) {
  const [zh1, zh2, en1, en2, ja1, ja2, ko1, ko2] = raw.frontier;
  const lines = [];
  lines.push(`# AI 每日简报｜${date}`, '');
  lines.push('## 今日速览', '');
  lines.push(`- 今日要闻一。[来源](${zh1.url})`);
  lines.push(`- 今日要闻二。[来源](${en1.url})`);
  lines.push(`- 今日要闻三。[来源](${ja1.url})`, '');
  lines.push('## AI 前沿动态', '');
  raw.frontier.forEach((item, index) => {
    lines.push(`${index + 1}. [${item.title}](${item.url})`);
    lines.push(`   来源：${item.source} ｜ 时间：${item.publishedAt}`);
    lines.push('   发生了什么：材料中记录了这一条测试内容。');
    lines.push('   为什么重要：这是基于材料的测试判断。');
  });
  lines.push('', '## GitHub AI 项目 Top 20', '');
  lines.push('| # | 项目 | Stars | 语言 | 是什么 / 为什么值得看 | 榜单依据 |');
  lines.push('|---:|---|---:|---|---|---|');
  raw.githubTop20.forEach((repo, index) => {
    lines.push(
      `| ${index + 1} | [${repo.title}](${repo.url}) | ${repo.stars} | ${repo.language} | 面向 AI 应用的开源工具，适合开发者了解与试用 | ${repo.basis} |`,
    );
  });
  lines.push('', '## AI 论文精选', '');
  raw.papers.forEach((paper, index) => {
    lines.push(`${index + 1}. [${paper.title}](${paper.url})`);
    lines.push('   - 研究问题：测试问题。');
    lines.push('   - 方法核心：测试方法。');
    lines.push('   - 主要结论：测试结论。');
    lines.push('   - 局限与注意：摘要未说明，需查阅原文验证。');
  });
  lines.push('', '## 多语言技术社区观察', '');
  lines.push('### 中文社区', '', `- 中文要点。[原文](${zh1.url})`, `- 中文要点二。[原文](${zh2.url})`, '');
  lines.push('### 英语社区', '', `- 英语要点。[原文](${en1.url})`, `- 英语要点二。[原文](${en2.url})`, '');
  lines.push('### 日语社区', '', `- 日语要点。[原文](${ja1.url})`, `- 日语要点二。[原文](${ja2.url})`, '');
  lines.push('### 韩语社区', '', `- 韩语要点。[原文](${ko1.url})`, `- 韩语要点二。[原文](${ko2.url})`, '');
  lines.push('', '## 今日观察', '');
  lines.push('综合来看，今天的开源模型、智能体工具与推理研究继续相互推动，值得继续观察。'.repeat(110));
  lines.push('', `> 数据说明：报告日期 ${date}；全部配置来源抓取成功；GitHub 20 项；论文 8 篇。`);
  return lines.join('\n');
}

test('valid synthetic report passes', () => {
  const raw = makeRaw();
  const report = makeReport(raw);
  const result = validateReport(report, { date, raw });
  assert.deepEqual(result.errors, []);
  assert.ok(result.stats.chineseChars >= 3500);
  assert.equal(result.stats.githubRows, 20);
  assert.deepEqual(result.stats.h2Titles, REQUIRED_H2);
});

test('missing GitHub row is rejected', () => {
  const raw = makeRaw();
  const report = makeReport(raw).replace(/^\| 20 \|.*\n/m, '');
  const result = validateReport(report, { date, raw });
  assert.ok(result.errors.some((error) => error.includes(`GitHub 表格必须恰好覆盖材料中的 20 个项目`)));
});

test('fabricated link is rejected', () => {
  const raw = makeRaw();
  const report = makeReport(raw).replace('值得继续观察。', '值得继续观察，另见 [未知来源](https://evil.example/fake)。');
  const result = validateReport(report, { date, raw });
  assert.ok(result.errors.some((error) => error.includes('材料之外的链接')));
});

test('wrong date and code fences are rejected', () => {
  const raw = makeRaw();
  const report = `\`\`\`markdown\n${makeReport(raw).replace(`# AI 每日简报｜${date}`, '# AI 每日简报｜2020-01-01')}\n\`\`\``;
  const result = validateReport(report, { date, raw });
  assert.ok(result.errors.some((error) => error.includes('代码围栏')));
  assert.ok(result.errors.some((error) => error.includes('首行必须是')));
});
