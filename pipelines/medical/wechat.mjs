import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { renderMarkdownToWechat } from '@rbbtsn0w/wechat-markdown';
import { publishWechatDrafts } from '../../scripts/wechat-publish.mjs';
import {
  MEDICAL_PUBLISH_LABEL,
  assertPublishArticlesClean,
  formatPublishGatePass,
} from '../../scripts/lib/publish-gate.mjs';
import {
  CHANNEL,
  ROOT,
  STATE_PREFIX,
  TITLE_BASE,
  buildSafeEnv,
  isValidDateString,
  oneLine,
  readJsonFile,
  reportRelPath,
  sha256,
  todayInShanghai,
  writeJsonFile,
  writeTextFile,
} from './lib/common.mjs';
import { verifyPublishedReport } from './validate.mjs';
import { loadMedicalLexicon } from './lib/policy.mjs';

const MAX_HTML_CHARS = 18000;
const MAX_ARTICLES_PER_DRAFT = 8;
const AUTHOR = '小崔';
const REPOSITORY = 'devcui/news';
const BRANCH = 'main';
const RENDER_OPTIONS = Object.freeze({
  theme: 'grace',
  footnoteLinks: true,
  macCodeBlock: false,
  tableScroller: true,
});

export function reportUrlFor(date) {
  return `https://github.com/${REPOSITORY}/blob/${BRANCH}/${reportRelPath(date)}`;
}

export function draftLedgerRelPath(date) {
  return `${STATE_PREFIX}/drafts/${date}.json`;
}

function gitSync(root, env, args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      env: buildSafeEnv(env, { GIT_TERMINAL_PROMPT: '0' }),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const raw = `${error?.stderr || ''}\n${error?.message || ''}`.replaceAll(env.GITHUB_TOKEN || '', '[REDACTED]');
    throw new Error(`保存草稿记录时 Git 操作失败：${oneLine(raw).slice(0, 500)}`);
  }
}

async function commitLedger(root, relPath, env, message) {
  if (env.GITHUB_ACTIONS !== 'true') return;
  const repo = env.GITHUB_REPOSITORY;
  if (!repo || !env.GITHUB_TOKEN) throw new Error('缺少 GITHUB_TOKEN，无法持久化草稿记录；未调用微信接口。');
  const clean = `https://github.com/${repo}.git`;
  const authed = `https://x-access-token:${env.GITHUB_TOKEN}@github.com/${repo}.git`;
  gitSync(root, env, ['add', '--', relPath]);
  if (!gitSync(root, env, ['status', '--porcelain', '--', relPath]).trim()) return;
  gitSync(root, env, ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'commit', '-m', message]);
  gitSync(root, env, ['remote', 'set-url', 'origin', authed]);
  try {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        gitSync(root, env, ['pull', '--rebase', 'origin', 'main']);
        gitSync(root, env, ['push', 'origin', 'HEAD:main']);
        return;
      } catch (error) {
        lastError = error;
        try { gitSync(root, env, ['rebase', '--abort']); } catch { /* no rebase in progress */ }
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
    throw lastError;
  } finally {
    try { gitSync(root, env, ['remote', 'set-url', 'origin', clean]); } catch { /* best effort */ }
  }
}

async function persistDraftLedger(root, ledger, env, label) {
  const relPath = draftLedgerRelPath(ledger.date);
  await writeJsonFile(path.join(root, relPath), ledger);
  await commitLedger(root, relPath, env, `chore: record ${CHANNEL} draft ${ledger.date} ${label}`);
  return relPath;
}

export function splitMarkdownUnits(markdown) {
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  const units = [];
  let current = [];
  let inFence = false;
  const flush = () => {
    const unit = current.join('\n').trim();
    if (unit) units.push(unit);
    current = [];
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const isItemHeading = !inFence && /^###\s+\d+\.\s+\[/.test(line);
    if (isItemHeading) flush();
    current.push(line);
  }
  flush();
  return units;
}

function splitLongUnit(unit, maxChars = 2400) {
  const lines = String(unit).split('\n');
  const chunks = [];
  let current = [];
  let size = 0;
  for (const line of lines) {
    if (current.length && size + line.length + 1 > maxChars) {
      chunks.push(current.join('\n'));
      current = [];
      size = 0;
    }
    current.push(line);
    size += line.length + 1;
  }
  if (current.length) chunks.push(current.join('\n'));
  return chunks;
}

async function renderGroup(units) {
  const markdown = units.join('\n\n');
  const rendered = await renderMarkdownToWechat(markdown, RENDER_OPTIONS);
  if (!rendered?.html?.trim()) throw new Error('排版库没有返回有效 HTML。');
  return rendered.html.trim();
}

export async function buildArticles(markdown, { date, reportUrl = reportUrlFor(date), titleBase = TITLE_BASE, author = AUTHOR } = {}) {
  const units = splitMarkdownUnits(markdown);
  if (!units.length) throw new Error('报告为空，无法生成公众号文章。');
  const groups = [];
  let current = [];
  const appendUnit = async (unit) => {
    if (!unit.trim()) return;
    let html = await renderGroup([...current, unit]);
    if (html.length < MAX_HTML_CHARS) {
      current.push(unit);
      return;
    }
    if (current.length) {
      groups.push(current);
      current = [];
    }
    html = await renderGroup([unit]);
    if (html.length < MAX_HTML_CHARS) {
      current = [unit];
      return;
    }
    const pieces = splitLongUnit(unit);
    if (pieces.length <= 1) throw new Error('单个条目渲染后超过单篇微信正文上限，无法继续拆分。');
    for (const piece of pieces) await appendUnit(piece);
  };
  for (const unit of units) await appendUnit(unit);
  if (current.length) groups.push(current);
  const articles = [];
  for (let index = 0; index < groups.length; index += 1) {
    const html = await renderGroup(groups[index]);
    if (html.length >= 20000) throw new Error(`第 ${index + 1} 篇 HTML ${html.length} 字符，超过微信上限。`);
    const plain = oneLine(cheerio.load(html).text());
    const suffix = groups.length > 1 ? `（${index + 1}/${groups.length}）` : '';
    const title = `${titleBase}｜${date}${suffix}`;
    const article = {
      title,
      author,
      digest: plain.slice(0, 100),
      content: html,
      content_source_url: reportUrl,
    };
    if (article.title.length > 32) throw new Error(`公众号标题超过 32 字符：${article.title}`);
    articles.push(article);
  }
  return articles;
}

export async function publishWithLedger({
  date,
  reportSha256,
  articles,
  root,
  env,
  coverPath,
  publishImpl = publishWechatDrafts,
  saveLedgerImpl = persistDraftLedger,
  fetchImpl = globalThis.fetch,
  lexiconEntries,
  publishGateLabel = MEDICAL_PUBLISH_LABEL,
  chineseWordBoundary = true,
  logger = (line) => process.stdout.write(`${line}\n`),
}) {
  if (!Array.isArray(articles) || articles.length === 0) throw new Error('没有可保存的文章。');
  const gateEntries = Array.isArray(lexiconEntries)
    ? lexiconEntries
    : (await loadMedicalLexicon(root)).entries;
  assertPublishArticlesClean(articles, gateEntries, {
    label: publishGateLabel,
    chineseWordBoundary,
  });
  const plan = articles.map((article, index) => ({
    index: index + 1,
    title: article.title,
    htmlSha256: sha256(article.content),
    htmlChars: article.content.length,
    contentSourceUrl: article.content_source_url,
  }));
  const batches = [];
  for (let start = 0; start < articles.length; start += MAX_ARTICLES_PER_DRAFT) {
    batches.push(Array.from({ length: Math.min(MAX_ARTICLES_PER_DRAFT, articles.length - start) }, (_, offset) => start + offset + 1));
  }
  const ledgerPath = path.join(root, draftLedgerRelPath(date));
  let ledger = await readJsonFile(ledgerPath, null);
  if (ledger) {
    if (ledger.version !== 1 || ledger.channel !== CHANNEL || ledger.date !== date
      || ledger.reportSha256 !== reportSha256 || JSON.stringify(ledger.articles) !== JSON.stringify(plan)) {
      throw new Error('已有草稿记录与当前报告或文章内容不一致；请人工检查，不能自动重发。');
    }
    const pending = ledger.batches.filter((batch) => batch.status !== 'done');
    if (pending.length) {
      throw new Error(`草稿记录显示此前保存未完成（批次 ${pending.map((batch) => `${batch.index}:${batch.status}`).join('，')}）；为避免重复，不自动重试。请到公众号后台核对并人工处理草稿记录 ${draftLedgerRelPath(date)}。`);
    }
    logger(`[${CHANNEL}] ${date} 的 ${articles.length} 篇文章已有完成记录，跳过重复创建草稿。`);
    return { articleCount: articles.length, batchCount: batches.length, results: ledger.batches, skipped: true };
  }
  ledger = {
    version: 1,
    channel: CHANNEL,
    date,
    reportSha256,
    articleCount: articles.length,
    articles: plan,
    batches: batches.map((articleIndexes) => ({
      index: batches.findIndex((entry) => entry === articleIndexes) + 1,
      articleIndexes,
      status: 'planned',
      draftMediaId: null,
    })),
  };
  await saveLedgerImpl(root, ledger, env, 'planned');
  const results = [];
  for (const batch of ledger.batches) {
    const batchArticles = batch.articleIndexes.map((index) => articles[index - 1]);
    batch.status = 'in_flight';
    batch.startedAt = new Date().toISOString();
    await saveLedgerImpl(root, ledger, env, `batch-${batch.index}-start`);
    let result;
    try {
      result = await publishImpl({
        articles: batchArticles,
        appId: env.WECHAT_APP_ID,
        appSecret: env.WECHAT_APP_SECRET,
        coverPath,
        direct: String(env.WECHAT_DIRECT ?? '').trim() === '1',
        proxyUrl: env.WECHAT_PROXY_URL || undefined,
        fetchImpl,
        log: logger,
        lexiconEntries: gateEntries,
        publishGateLabel,
        chineseWordBoundary,
      });
    } catch (error) {
      throw new Error(`第 ${batch.index}/${ledger.batches.length} 批草稿结果不确定，记录已保持 in_flight，不自动重试：${error.message}`);
    }
    const draftMediaId = result?.results?.[0]?.draftMediaId;
    if (typeof draftMediaId !== 'string' || !draftMediaId) {
      throw new Error(`第 ${batch.index}/${ledger.batches.length} 批没有返回草稿 media_id，记录已保持 in_flight，不自动重试。`);
    }
    batch.status = 'done';
    batch.draftMediaId = draftMediaId;
    batch.finishedAt = new Date().toISOString();
    await saveLedgerImpl(root, ledger, env, `batch-${batch.index}-done`);
    results.push({
      batchIndex: batch.index,
      articleCount: batchArticles.length,
      draftMediaId,
      articleTitles: batchArticles.map((article) => article.title),
    });
  }
  return { articleCount: articles.length, batchCount: batches.length, results };
}

export async function publishMedicalDrafts({
  date = todayInShanghai(),
  root = ROOT,
  env = process.env,
  dryRun = false,
  fetchImpl = globalThis.fetch,
  publishImpl = publishWechatDrafts,
  logger = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  if (!isValidDateString(date)) throw new Error(`日期非法：${date}`);
  const { report, record } = await verifyPublishedReport({ date, root });
  if (record.itemIds.length === 0) {
    logger(`[${CHANNEL}] ${date} 报告为 0 条，跳过公众号草稿。`);
    return { skipped: true, articleCount: 0 };
  }
  const articles = await buildArticles(report, { date });
  const { entries: publishLexiconEntries } = await loadMedicalLexicon(root);
  const publishGate = assertPublishArticlesClean(articles, publishLexiconEntries, {
    label: MEDICAL_PUBLISH_LABEL,
    chineseWordBoundary: true,
  });
  logger(formatPublishGatePass(publishGate));
  if (dryRun) {
    const outDir = path.join(root, '.tmp', `wechat-${CHANNEL}`, date);
    await fs.mkdir(outDir, { recursive: true });
    for (let index = 0; index < articles.length; index += 1) {
      await writeTextFile(path.join(outDir, `article-${String(index + 1).padStart(2, '0')}.html`), articles[index].content);
    }
    await writeJsonFile(path.join(outDir, 'manifest.json'), {
      channel: CHANNEL,
      date,
      articleCount: articles.length,
      articles: articles.map((article) => ({ title: article.title, author: article.author, digest: article.digest, htmlChars: article.content.length, content_source_url: article.content_source_url })),
    });
    logger(`[${CHANNEL}] dry-run 已生成 ${articles.length} 篇，目录 ${path.relative(root, outDir)}。`);
    return { skipped: false, articleCount: articles.length, articles: articles.map((article) => ({ title: article.title, htmlChars: article.content.length })) };
  }
  const coverPath = path.join(root, 'pipelines', CHANNEL, 'assets', 'wechat-cover.png');
  if (!env.WECHAT_APP_ID || !env.WECHAT_APP_SECRET) {
    throw new Error('缺少环境变量 WECHAT_APP_ID / WECHAT_APP_SECRET（请配置 GitHub Actions Secret）；未创建草稿记录。');
  }
  const result = await publishWithLedger({
    date,
    reportSha256: sha256(report),
    articles,
    root,
    env,
    coverPath,
    publishImpl,
    fetchImpl,
    lexiconEntries: publishLexiconEntries,
    publishGateLabel: MEDICAL_PUBLISH_LABEL,
    chineseWordBoundary: true,
    logger,
  });
  await writeJsonFile(path.join(root, 'raw', CHANNEL, date, 'wechat-result.json'), {
    date,
    channel: CHANNEL,
    articleCount: result.articleCount,
    batchCount: result.batchCount,
    results: result.results,
  });
  logger(`[${CHANNEL}] 已保存 ${result.articleCount} 篇文章到 ${result.batchCount} 个草稿，未执行发布。`);
  return result;
}

export function parseArgs(argv) {
  const args = { date: todayInShanghai(), dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--draft-only') continue;
    else if (arg === '--date') {
      args.date = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--date=')) args.date = arg.slice('--date='.length);
    else throw new Error(`不认识的参数：${arg}`);
  }
  if (!isValidDateString(args.date)) throw new Error(`--date 必须是有效的 YYYY-MM-DD：${args.date}`);
  return args;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  await publishMedicalDrafts({ date: args.date, dryRun: args.dryRun });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`[${CHANNEL}] 公众号草稿失败：${error.message}\n`);
    process.exitCode = 1;
  });
}
