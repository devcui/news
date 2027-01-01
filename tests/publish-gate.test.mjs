import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWechatArticles } from '../scripts/wechat-publish.mjs';
import {
  AI_PUBLISH_LABEL,
  MEDICAL_PUBLISH_LABEL,
  PUBLISH_GATE_ERROR_CODE,
  PUBLISH_LEXICON_CONFIG_ERROR,
  assertPublishArticlesClean,
  formatPublishGatePass,
  loadAiPublishLexicon,
  publishArticleText,
  scanPublishArticles,
} from '../scripts/lib/publish-gate.mjs';

const FORBIDDEN = '测试禁词';
const ENTRY = { term: FORBIDDEN, normalized: FORBIDDEN, ascii: false, files: ['测试词库.txt'] };

function cleanArticle() {
  return buildWechatArticles(
    '# AI 每日简报｜2026-12-31\n\n## 今日要点\n\n- 普通测试正文，用于检查发布门禁。\n',
    {
      date: '2026-12-31',
      reportUrl: 'https://github.com/devcui/news/blob/main/reports/2026-12/2026_12_31.md',
    },
  )[0];
}

test('loadAiPublishLexicon 加载全部 12 个词库文件，缺词库时发布门禁失败关闭', async () => {
  const lexicon = await loadAiPublishLexicon();
  assert.equal(lexicon.files.length, 12);
  assert.equal(lexicon.reviewScope, 'all');
  assert.ok(lexicon.entries.length > 3000);
  assert.throws(
    () => assertPublishArticlesClean([cleanArticle()], [], { label: AI_PUBLISH_LABEL }),
    (error) => {
      assert.equal(error.code, PUBLISH_LEXICON_CONFIG_ERROR);
      assert.equal(error.publishGate.reason, 'empty-lexicon');
      return true;
    },
  );
});

test('词库门禁同时扫描标题、摘要、正文 HTML 和原文链接', () => {
  const article = cleanArticle();
  const summary = scanPublishArticles([article], [ENTRY]);
  assert.equal(summary.uniqueTerms, 0);
  assert.equal(summary.totalOccurrences, 0);
  assert.equal(summary.articleCount, 1);

  const fields = {
    title: `标题包含${FORBIDDEN}`,
    digest: `摘要包含${FORBIDDEN}`,
    content: `<section>正文包含${FORBIDDEN}</section>`,
    content_source_url: `https://example.test/${FORBIDDEN}`,
  };
  for (const [field, value] of Object.entries(fields)) {
    const mutated = { ...article, [field]: value };
    assert.ok(publishArticleText(mutated).includes(FORBIDDEN), `应扫描字段 ${field}`);
    assert.throws(
      () => assertPublishArticlesClean([mutated], [ENTRY], { label: AI_PUBLISH_LABEL }),
      (error) => {
        assert.equal(error.code, PUBLISH_GATE_ERROR_CODE);
        assert.equal(error.publishGate.uniqueTerms, 1);
        assert.equal(error.publishGate.totalOccurrences, 1);
        assert.deepEqual(error.publishGate.files, ['测试词库.txt']);
        assert.match(error.message, /发布前词库复核未通过/);
        assert.ok(!error.message.includes(FORBIDDEN), '错误消息不得泄露命中词');
        return true;
      },
      `字段 ${field} 中的命中词必须被门禁拦截`,
    );
  }
});

test('同一命中词跨字段重复出现时计数准确，通过摘要不输出命中词', () => {
  const article = cleanArticle();
  const mutated = {
    ...article,
    title: `${FORBIDDEN}标题`,
    digest: `${FORBIDDEN}摘要`,
    content: `<section>${FORBIDDEN}正文</section>`,
  };
  const summary = scanPublishArticles([mutated], [ENTRY]);
  assert.equal(summary.uniqueTerms, 1);
  assert.equal(summary.totalOccurrences, 3);
  assert.throws(() => assertPublishArticlesClean([mutated], [ENTRY], { label: MEDICAL_PUBLISH_LABEL }), (error) => {
    assert.match(error.message, /（医学每日简报）/);
    assert.ok(!error.message.includes(FORBIDDEN));
    return true;
  });

  const passed = assertPublishArticlesClean([article], [ENTRY], { label: '测试栏目' });
  assert.deepEqual(passed, {
    label: '测试栏目',
    articleCount: 1,
    termsScanned: 1,
    uniqueTerms: 0,
    totalOccurrences: 0,
    files: [],
  });
  assert.equal(
    formatPublishGatePass(passed),
    '发布前词库复核通过（测试栏目）：扫描 1 个词条、1 篇文章，0 命中。',
  );
});

test('真实全量词库对普通文本渲染出的文章零命中', async () => {
  const lexicon = await loadAiPublishLexicon();
  const summary = assertPublishArticlesClean([cleanArticle()], lexicon.entries, { label: AI_PUBLISH_LABEL });
  assert.equal(summary.uniqueTerms, 0);
  assert.equal(summary.totalOccurrences, 0);
  assert.equal(summary.termsScanned, lexicon.entries.length);
  assert.ok(formatPublishGatePass(summary).includes(`（AI 每日简报）：扫描 ${lexicon.entries.length} 个词条、1 篇文章，0 命中。`));
});
