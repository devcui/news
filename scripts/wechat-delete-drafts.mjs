#!/usr/bin/env node
/**
 * Delete specific WeChat drafts by media_id. Used when replacing drafts that
 * were created before the publish-time lexicon gate existed.
 *
 * Credentials are read from WECHAT_APP_ID / WECHAT_APP_SECRET and optionally
 * WECHAT_PROXY_URL. Only stable_token and draft/delete are called.
 */

import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { deleteWechatDrafts } from './wechat-publish.mjs';

const USAGE = `用法：node scripts/wechat-delete-drafts.mjs --media-ids "ID1,ID2" [--dry-run]

选项：
  --media-ids <ids>   要删除的草稿 media_id，逗号/空白分隔（仅接受字母、数字、_、-、=）
  --dry-run           只校验并打印数量，不调用微信接口
  -h, --help          显示帮助

环境变量：WECHAT_APP_ID、WECHAT_APP_SECRET、可选 WECHAT_PROXY_URL / WECHAT_DIRECT。
`;

function normalizeIds(input) {
  const chunks = Array.isArray(input) ? input : [input];
  return [...new Set(chunks
    .flatMap((chunk) => (typeof chunk === 'string' ? chunk.split(/[\s,，;；]+/) : []))
    .map((value) => value.trim())
    .filter(Boolean))];
}

function parseArgs(argv) {
  const options = { mediaIds: '', dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--media-ids' || arg === '--media-ids=') {
      if (arg === '--media-ids=') {
        const inline = argv[i].slice('--media-ids='.length);
        if (inline) options.mediaIds = inline;
        else throw new Error('选项 --media-ids 需要一个值。');
      } else {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) throw new Error('选项 --media-ids 需要一个值。');
        options.mediaIds = value;
        i += 1;
      }
    } else if (arg.startsWith('--media-ids=')) {
      const value = arg.slice('--media-ids='.length);
      if (!value) throw new Error('选项 --media-ids 需要一个值。');
      options.mediaIds = value;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

export async function runCli(argv = process.argv.slice(2), runtime = {}) {
  const env = runtime.env ?? process.env;
  const logger = runtime.logger ?? ((line) => process.stdout.write(`${line}\n`));
  const errorLogger = runtime.errorLogger ?? ((line) => process.stderr.write(`${line}\n`));
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    errorLogger(`参数错误：${error instanceof Error ? error.message : String(error)}`);
    errorLogger(USAGE.trimEnd());
    return 1;
  }
  if (options.help) {
    logger(USAGE.trimEnd());
    return 0;
  }
  const ids = normalizeIds(options.mediaIds);
  if (ids.length === 0) {
    errorLogger('参数错误：必须通过 --media-ids 提供至少一个草稿 media_id。');
    errorLogger(USAGE.trimEnd());
    return 1;
  }
  if (options.dryRun) {
    logger(`dry-run：准备删除 ${ids.length} 个旧草稿：${ids.join(', ')}；未调用微信接口。`);
    return 0;
  }
  try {
    const result = await deleteWechatDrafts({
      mediaIds: ids,
      appId: env.WECHAT_APP_ID,
      appSecret: env.WECHAT_APP_SECRET,
      proxyUrl: env.WECHAT_PROXY_URL || undefined,
      direct: env.WECHAT_DIRECT === '1',
      fetchImpl: runtime.fetchImpl ?? globalThis.fetch,
      log: logger,
    });
    logger(`旧草稿删除完成：${result.deletedCount} 个。`);
    return 0;
  } catch (error) {
    errorLogger(`✗ ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exitCode = await runCli();
  process.exitCode = exitCode;
}
