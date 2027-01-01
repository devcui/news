import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEXICON_REL_DIR, loadLexiconEntries, scanReportForLexicon } from './sensitive-lexicon.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const PUBLISH_GATE_ERROR_CODE = 'PUBLISH_LEXICON_GATE_FAILED';
export const PUBLISH_LEXICON_CONFIG_ERROR = 'PUBLISH_LEXICON_CONFIG_ERROR';
export const AI_PUBLISH_LABEL = 'AI 每日简报';
export const MEDICAL_PUBLISH_LABEL = '医学每日简报';

/**
 * Load the full synchronized lexicon for the main AI briefing. Publication
 * callers must scan the rendered WeChat article payload before any API call.
 */
export async function loadAiPublishLexicon(root = REPO_ROOT) {
  const lexicon = await loadLexiconEntries(path.join(root, LEXICON_REL_DIR));
  return {
    entries: lexicon.entries,
    files: lexicon.files,
    reviewScope: 'all',
  };
}

/** Text that actually reaches WeChat: title, digest, HTML body and source link. */
export function publishArticleText(article) {
  return [article?.title, article?.digest, article?.content, article?.content_source_url]
    .filter((value) => typeof value === 'string')
    .join('\n');
}

export function scanPublishArticles(articles, entries, options = {}) {
  const label = typeof options.label === 'string' && options.label ? options.label : '日报';
  if (!Array.isArray(entries) || entries.length === 0) {
    const error = new Error('发布前词库门禁配置错误：没有加载到任何词库词条，已阻止上传。');
    error.code = PUBLISH_LEXICON_CONFIG_ERROR;
    error.publishGate = {
      label,
      uniqueTerms: null,
      totalOccurrences: null,
      files: [],
      reason: 'empty-lexicon',
    };
    throw error;
  }
  const list = Array.isArray(articles) ? articles : [];
  const payload = list.map(publishArticleText).join('\n');
  const scan = scanReportForLexicon(payload, entries, {
    maxHitTerms: 200,
    maxHitLines: 1,
    chineseWordBoundary: options.chineseWordBoundary === true,
  });
  return {
    label,
    articleCount: list.length,
    termsScanned: scan.termsScanned,
    uniqueTerms: scan.uniqueTerms,
    totalOccurrences: scan.totalOccurrences,
    files: [...new Set(scan.allHits.flatMap((hit) => hit.files))].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')),
  };
}

/**
 * Last-mile hard gate for WeChat publication. It never logs or throws matched
 * words, only counts and vocabulary file names, and must run before any token,
 * upload or draft API call.
 */
export function assertPublishArticlesClean(articles, entries, options = {}) {
  const summary = scanPublishArticles(articles, entries, options);
  if (summary.uniqueTerms > 0) {
    const fileText = summary.files.length ? `；涉及词库文件：${summary.files.join('、')}` : '';
    const error = new Error(
      `发布前词库复核未通过（${summary.label}）：发现 ${summary.uniqueTerms} 个词、共 ${summary.totalOccurrences} 次命中${fileText}。已阻止上传，未调用微信接口。`,
    );
    error.code = PUBLISH_GATE_ERROR_CODE;
    error.publishGate = {
      label: summary.label,
      uniqueTerms: summary.uniqueTerms,
      totalOccurrences: summary.totalOccurrences,
      files: summary.files,
    };
    throw error;
  }
  return summary;
}

export function formatPublishGatePass(summary) {
  return `发布前词库复核通过（${summary.label}）：扫描 ${summary.termsScanned} 个词条、${summary.articleCount} 篇文章，0 命中。`;
}
