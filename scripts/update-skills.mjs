#!/usr/bin/env node
// Sync third-party skills listed in skills.lock.json from their upstream repos.
//
// Only Node built-ins and git are used. The configured repos are public, so no
// token is needed and GITHUB_TOKEN is intentionally neither read nor logged.
// Only an allowlisted process environment (plus git's terminal-prompt switch)
// is handed to git, so repository tokens never reach sync child processes.
// Set STRICT_SKILL_SYNC=1 to turn sync failures into a non-zero exit; otherwise
// failures warn and keep the committed pinned files.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildSafeEnv } from './lib/child-env.mjs';

const execFileAsync = promisify(execFile);

export const LOCK_FILE_NAME = 'skills.lock.json';
export const LOCK_VERSION = 2;
const LEGACY_LOCK_VERSION = 1;
export const TOOL_NAME = 'update-skills';
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

const SHA_RE = /^[0-9a-f]{40}$/;
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LS_REMOTE_TIMEOUT_MS = 45_000;
const CLONE_TIMEOUT_MS = 180_000;
const REV_PARSE_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

function redactSecrets(value) {
  return String(value)
    .replace(/(https?:\/\/)([^/\s@]+)@/gi, '$1***@')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '***');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function lockError(message) {
  return new Error(`skills.lock.json 无效：${message}`);
}

function validateRelPath(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw lockError(`${label} 必须是非空字符串`);
  }
  if (value.includes('\\') || value.includes(':') || /[\x00-\x1f]/.test(value) || path.posix.isAbsolute(value)) {
    throw lockError(`${label} 必须是使用 / 分隔的仓库内相对路径：${value}`);
  }
  const parts = value.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw lockError(`${label} 必须是规范的仓库内相对路径：${value}`);
  }
  return value;
}

function pathsOverlap(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Validate the lock structure and reject paths that could escape the repo. */
export function validateLock(lock) {
  if (!isPlainObject(lock)) throw lockError('根节点必须是 JSON 对象');
  if (lock.version !== LOCK_VERSION && lock.version !== LEGACY_LOCK_VERSION) {
    throw lockError(`version 必须为 ${LEGACY_LOCK_VERSION}（旧单技能格式）或 ${LOCK_VERSION}`);
  }
  if (lock.tool !== TOOL_NAME) throw lockError(`tool 必须为 "${TOOL_NAME}"`);
  if (!Array.isArray(lock.skills) || lock.skills.length === 0) {
    throw lockError('skills 必须是非空数组');
  }

  const names = new Set();
  const installDirs = [];
  lock.skills.forEach((skill, index) => {
    const at = `skills[${index}]`;
    if (!isPlainObject(skill)) throw lockError(`${at} 必须是对象`);
    if (typeof skill.name !== 'string' || !NAME_RE.test(skill.name)) {
      throw lockError(`${at}.name 只能包含小写字母、数字和连字符`);
    }
    if (names.has(skill.name)) throw lockError(`技能名称重复：${skill.name}`);
    names.add(skill.name);

    if (
      typeof skill.repo !== 'string' ||
      skill.repo.trim() === '' ||
      /[\r\n\0]/.test(skill.repo) ||
      skill.repo.startsWith('-')
    ) {
      throw lockError(`${at}.repo 无效`);
    }
    if (
      typeof skill.branch !== 'string' ||
      !BRANCH_RE.test(skill.branch) ||
      skill.branch.startsWith('-') ||
      skill.branch.includes('..') ||
      skill.branch.includes('//')
    ) {
      throw lockError(`${at}.branch 无效`);
    }
    if (typeof skill.commit !== 'string' || !SHA_RE.test(skill.commit)) {
      throw lockError(`${at}.commit 必须是 40 位小写十六进制提交号`);
    }
    validateRelPath(skill.installDir, `${at}.installDir`);
    const installKey = skill.installDir.toLowerCase();
    for (const previous of installDirs) {
      if (pathsOverlap(previous.key, installKey)) {
        throw lockError(`安装目录重叠：${previous.dir} 与 ${skill.installDir}`);
      }
    }
    installDirs.push({ key: installKey, dir: skill.installDir });

    if (!Array.isArray(skill.include) || skill.include.length === 0) {
      throw lockError(`${at}.include 必须是非空数组`);
    }
    const include = skill.include.map((item, i) => validateRelPath(item, `${at}.include[${i}]`));
    for (let i = 0; i < include.length; i += 1) {
      for (let j = i + 1; j < include.length; j += 1) {
        if (pathsOverlap(include[i], include[j])) {
          throw lockError(`${at}.include 存在重叠项：${include[i]} 与 ${include[j]}`);
        }
      }
    }

    let exclude = [];
    if (skill.exclude !== undefined) {
      if (!Array.isArray(skill.exclude)) throw lockError(`${at}.exclude 必须是数组`);
      exclude = skill.exclude.map((item, i) => validateRelPath(item, `${at}.exclude[${i}]`));
    }
    for (const inc of include) {
      for (const exc of exclude) {
        if (pathsOverlap(inc, exc)) {
          throw lockError(`${at}.include 与 exclude 冲突：${inc} 被 ${exc} 排除`);
        }
      }
    }

    const preserve = skill.preserve === undefined ? [] : skill.preserve;
    if (!Array.isArray(preserve)) throw lockError(`${at}.preserve 必须是数组`);
    const preservePaths = new Set();
    preserve.forEach((item, i) => {
      if (!isPlainObject(item)) throw lockError(`${at}.preserve[${i}] 必须是对象`);
      const preservedPath = validateRelPath(item.path, `${at}.preserve[${i}].path`);
      if (item.replaceCommit !== undefined && typeof item.replaceCommit !== 'boolean') {
        throw lockError(`${at}.preserve[${i}].replaceCommit 必须是布尔值`);
      }
      if (preservePaths.has(preservedPath)) {
        throw lockError(`${at}.preserve 存在重复路径：${preservedPath}`);
      }
      preservePaths.add(preservedPath);
      for (const inc of include) {
        if (pathsOverlap(preservedPath, inc)) {
          throw lockError(`${at}.preserve 与 include 冲突：${preservedPath}`);
        }
      }
    });

    if (!isPlainObject(skill.license)) throw lockError(`${at}.license 必须是对象`);
    if (typeof skill.license.spdx !== 'string' || skill.license.spdx.trim() === '') {
      throw lockError(`${at}.license.spdx 不能为空`);
    }
    if (typeof skill.license.name !== 'string' || skill.license.name.trim() === '') {
      throw lockError(`${at}.license.name 不能为空`);
    }
    if (
      skill.license.licenseFile !== undefined &&
      skill.license.licenseFile !== null &&
      typeof skill.license.licenseFile !== 'string'
    ) {
      throw lockError(`${at}.license.licenseFile 必须是字符串或 null`);
    }
    if (skill.license.declaredIn !== undefined && typeof skill.license.declaredIn !== 'string') {
      throw lockError(`${at}.license.declaredIn 必须是字符串`);
    }
    if (skill.license.note !== undefined && typeof skill.license.note !== 'string') {
      throw lockError(`${at}.license.note 必须是字符串`);
    }
    if (skill.purpose !== undefined && (typeof skill.purpose !== 'string' || skill.purpose.trim() === '')) {
      throw lockError(`${at}.purpose 必须是非空字符串`);
    }
    if (skill.syncedAt !== undefined && skill.syncedAt !== null) {
      if (typeof skill.syncedAt !== 'string' || Number.isNaN(Date.parse(skill.syncedAt))) {
        throw lockError(`${at}.syncedAt 必须是 ISO 时间字符串`);
      }
    }
  });

  return lock;
}

export async function loadLock(lockPath) {
  let text;
  try {
    text = await fs.readFile(lockPath, 'utf8');
  } catch (err) {
    throw new Error(`无法读取 ${path.basename(lockPath)}：${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`${path.basename(lockPath)} 不是合法 JSON：${err.message}`);
  }
  const validated = validateLock(parsed);
  // Version 1 (single-skill) locks stay readable; an update writes them as v2.
  return validated.version === LOCK_VERSION ? validated : { ...validated, version: LOCK_VERSION };
}

/** Parse `git ls-remote <repo> refs/heads/<branch>` output. */
export function parseRemoteHead(stdout, branch) {
  const ref = `refs/heads/${branch}`;
  const matches = [];
  for (const rawLine of String(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{40})\s+(\S+)$/.exec(line);
    if (match && match[2] === ref) matches.push(match[1]);
  }
  if (matches.length !== 1) {
    throw new Error(`git ls-remote 未返回唯一的 ${ref}（得到 ${matches.length} 条）`);
  }
  return matches[0];
}

export function isStrictEnv(env = process.env) {
  return ['STRICT_SKILL_SYNC', 'STRICT_SYNC'].some((key) =>
    /^(1|true)$/i.test(String(env?.[key] ?? '').trim()),
  );
}

/** Run git without a shell, with prompts disabled and errors redacted. */
export async function runGitCommand(args, { cwd = os.tmpdir(), timeoutMs = CLONE_TIMEOUT_MS, env = process.env } = {}) {
  try {
    const gitEnv = buildSafeEnv(env, { GIT_TERMINAL_PROMPT: '0' });
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      env: gitEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
    });
    return stdout;
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error('找不到 git 命令，请确认已安装 Git 并在 PATH 中');
    }
    const timedOut = err?.killed === true || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT';
    const stderr = redactSecrets(String(err?.stderr ?? '').trim());
    const stdout = redactSecrets(String(err?.stdout ?? '').trim());
    let detail = stderr || stdout || redactSecrets(String(err?.message ?? err));
    if (detail.length > 1_200) detail = detail.slice(-1_200);
    const subcommand =
      args.find((arg) => arg === 'ls-remote' || arg === 'clone' || arg === 'rev-parse') ?? 'git';
    throw new Error(`git ${subcommand} ${timedOut ? '超时' : '失败'}：${detail}`);
  }
}

function resolveInside(root, rel, label = '路径') {
  const base = path.resolve(root);
  const target = path.resolve(base, ...rel.split('/'));
  const relative = path.relative(base, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label} 越出允许的目录：${rel}`);
  }
  return target;
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function removeDir(dir) {
  if (!dir) return null;
  try {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    return null;
  } catch (err) {
    return err;
  }
}

async function walkIncluded(cloneDir, rel, out) {
  const dir = resolveInside(cloneDir, rel, '上游文件');
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const childRel = `${rel}/${entry.name}`;
    if (entry.isSymbolicLink()) throw new Error(`上游包含符号链接，拒绝复制：${childRel}`);
    if (entry.isDirectory()) {
      await walkIncluded(cloneDir, childRel, out);
    } else if (entry.isFile()) {
      const abs = path.join(dir, entry.name);
      const stat = await fs.stat(abs);
      if (!stat.isFile()) throw new Error(`上游包含不支持的文件类型：${childRel}`);
      out.push({ rel: childRel, abs, size: stat.size });
    } else {
      throw new Error(`上游包含不支持的文件类型：${childRel}`);
    }
  }
}

async function collectIncludedFiles(cloneDir, include, exclude) {
  const collected = [];
  for (const item of include) {
    if (exclude.some((exc) => pathsOverlap(item, exc))) {
      throw new Error(`同步项 ${item} 与 exclude 冲突`);
    }
    const abs = resolveInside(cloneDir, item, '上游同步项');
    let stat;
    try {
      stat = await fs.lstat(abs);
    } catch (err) {
      if (err?.code === 'ENOENT') throw new Error(`上游缺少同步项：${item}`);
      throw err;
    }
    if (stat.isSymbolicLink()) throw new Error(`上游同步项是符号链接，拒绝复制：${item}`);
    if (stat.isDirectory()) {
      await walkIncluded(cloneDir, item, collected);
    } else if (stat.isFile()) {
      collected.push({ rel: item, abs, size: stat.size });
    } else {
      throw new Error(`上游同步项类型不受支持：${item}`);
    }
  }

  const seen = new Set();
  const files = [];
  let totalBytes = 0;
  for (const file of collected) {
    if (exclude.some((exc) => pathsOverlap(file.rel, exc))) {
      throw new Error(`上游文件 ${file.rel} 命中 exclude，配置冲突`);
    }
    if (file.size > MAX_FILE_BYTES) {
      throw new Error(`上游文件超过单文件大小限制（${MAX_FILE_BYTES} 字节）：${file.rel}`);
    }
    totalBytes += file.size;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error(`上游同步文件总大小超过限制（${MAX_TOTAL_BYTES} 字节）`);
    }
    if (seen.has(file.rel)) throw new Error(`上游同步项产出重复文件：${file.rel}`);
    seen.add(file.rel);
    files.push(file);
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return files;
}

async function stageManagedFiles(files, stagingDir) {
  for (const file of files) {
    const dest = resolveInside(stagingDir, file.rel, '暂存文件');
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(file.abs, dest);
  }
}

async function stagePreservedFiles({ installDir, stagingDir, preserve, previousCommit, newCommit }) {
  let count = 0;
  for (const item of preserve) {
    const src = resolveInside(installDir, item.path, '保留文件');
    let stat;
    try {
      stat = await fs.lstat(src);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`保留项不是普通文件：${item.path}`);
    }
    const dest = resolveInside(stagingDir, item.path, '保留文件');
    await fs.mkdir(path.dirname(dest), { recursive: true });
    if (item.replaceCommit && previousCommit !== newCommit) {
      const original = await fs.readFile(src, 'utf8');
      const updated = original.split(previousCommit).join(newCommit);
      await fs.writeFile(dest, updated, 'utf8');
    } else {
      await fs.copyFile(src, dest);
    }
    count += 1;
  }
  return count;
}

async function listLocalFiles(dir, rel, out) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await listLocalFiles(abs, childRel, out);
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
}

async function countInstalledFiles(installDir, skill) {
  const counts = { managed: 0, preserved: 0, other: 0, total: 0 };
  let stat;
  try {
    stat = await fs.lstat(installDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return counts;
    throw err;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`本地安装路径不是目录：${skill.installDir}`);
  }
  const files = [];
  await listLocalFiles(installDir, '', files);
  const preservePaths = new Set((skill.preserve ?? []).map((item) => item.path));
  for (const rel of files) {
    if (skill.include.some((inc) => pathsOverlap(rel, inc))) counts.managed += 1;
    else if (preservePaths.has(rel)) counts.preserved += 1;
    else counts.other += 1;
    counts.total += 1;
  }
  return counts;
}

async function writeLockAtomic(lockPath, lock) {
  const tmpPath = path.join(
    path.dirname(lockPath),
    `.${path.basename(lockPath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  const contents = `${JSON.stringify(lock, null, 2)}\n`;
  try {
    await fs.writeFile(tmpPath, contents, { encoding: 'utf8', mode: 0o644 });
    await fs.rename(tmpPath, lockPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw new Error(`写入 ${LOCK_FILE_NAME} 失败：${err.message}`);
  }
}

/**
 * Sync one skill. The install directory is staged next to the real directory
 * (same filesystem) and swapped by rename; the previous directory is restored
 * if the lock cannot be written after the swap. The clone lives in the system
 * temp directory and is always removed.
 */
export async function syncSkill({
  projectRoot,
  skill,
  persistCommit,
  runGit = runGitCommand,
  tmpRoot = os.tmpdir(),
  now = () => new Date(),
  env = process.env,
  warn = () => {},
} = {}) {
  if (!projectRoot) throw new Error('syncSkill 缺少 projectRoot');
  if (!skill) throw new Error('syncSkill 缺少 skill');
  if (typeof persistCommit !== 'function') throw new Error('syncSkill 缺少 persistCommit 回调');

  const root = path.resolve(projectRoot);
  const installDir = resolveInside(root, skill.installDir, 'installDir');
  const pinned = skill.commit;
  const exclude = skill.exclude ?? [];

  const remoteStdout = await runGit(
    ['ls-remote', '--heads', '--', skill.repo, `refs/heads/${skill.branch}`],
    { cwd: tmpRoot, timeoutMs: LS_REMOTE_TIMEOUT_MS, env },
  );
  const latest = parseRemoteHead(remoteStdout, skill.branch);
  const localExists = await pathExists(installDir);
  if (latest === pinned && localExists) {
    const counts = await countInstalledFiles(installDir, skill);
    return {
      status: 'up-to-date',
      name: skill.name,
      previousCommit: pinned,
      commit: pinned,
      ...counts,
      cleanupWarnings: [],
    };
  }

  const cloneRoot = await fs.mkdtemp(path.join(tmpRoot, 'update-skills-'));
  const cleanupWarnings = [];
  let stagingDir = null;
  let backupDir = null;
  let keepBackupForRecovery = false;

  const warnCleanup = (message) => {
    cleanupWarnings.push(message);
    warn(message);
  };

  try {
    const cloneDir = path.join(cloneRoot, 'repo');
    await runGit(
      [
        '-c', 'core.autocrlf=false',
        '-c', 'core.safecrlf=false',
        'clone',
        '--depth', '1',
        '--branch', skill.branch,
        '--single-branch',
        '--no-tags',
        '--',
        skill.repo,
        cloneDir,
      ],
      { cwd: cloneRoot, timeoutMs: CLONE_TIMEOUT_MS, env },
    );

    const newCommit = (
      await runGit(['-C', cloneDir, 'rev-parse', 'HEAD'], {
        cwd: cloneRoot,
        timeoutMs: REV_PARSE_TIMEOUT_MS,
        env,
      })
    ).trim();
    if (!SHA_RE.test(newCommit)) {
      throw new Error(`无法识别上游提交号：${redactSecrets(newCommit)}`);
    }

    const commitChanged = newCommit !== pinned;
    if (!commitChanged && localExists) {
      const counts = await countInstalledFiles(installDir, skill);
      return {
        status: 'up-to-date',
        name: skill.name,
        previousCommit: pinned,
        commit: pinned,
        ...counts,
        cleanupWarnings,
      };
    }

    const managedFiles = await collectIncludedFiles(cloneDir, skill.include, exclude);
    const parent = path.dirname(installDir);
    await fs.mkdir(parent, { recursive: true });
    stagingDir = await fs.mkdtemp(path.join(parent, `.${path.basename(installDir)}.staging-`));
    await stageManagedFiles(managedFiles, stagingDir);

    const hadOld = await pathExists(installDir);
    let preservedCount = 0;
    if (hadOld) {
      const stat = await fs.lstat(installDir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`本地安装路径不是目录：${skill.installDir}`);
      }
      preservedCount = await stagePreservedFiles({
        installDir,
        stagingDir,
        preserve: skill.preserve ?? [],
        previousCommit: pinned,
        newCommit,
      });
    }

    let syncedAt = null;
    let oldMoved = false;
    let newPlaced = false;
    try {
      if (hadOld) {
        backupDir = path.join(
          parent,
          `.${path.basename(installDir)}.backup-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`,
        );
        await fs.rename(installDir, backupDir);
        oldMoved = true;
      }
      await fs.rename(stagingDir, installDir);
      newPlaced = true;
      stagingDir = null;

      syncedAt = now().toISOString();
      if (commitChanged) await persistCommit({ commit: newCommit, syncedAt });
    } catch (err) {
      let rollbackError = null;
      try {
        if (newPlaced) {
          await fs.rm(installDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
        if (oldMoved) {
          await fs.rename(backupDir, installDir);
          oldMoved = false;
          backupDir = null;
        }
      } catch (rollbackErr) {
        rollbackError = rollbackErr;
      }
      if (rollbackError) {
        keepBackupForRecovery = true;
        const backupNote = backupDir ? `；原目录备份保留在 ${backupDir}` : '';
        throw new Error(`${err.message}；回滚失败：${rollbackError.message}${backupNote}`);
      }
      throw err;
    }

    return {
      status: commitChanged ? 'updated' : 'installed',
      name: skill.name,
      previousCommit: pinned,
      commit: newCommit,
      syncedAt: commitChanged ? syncedAt : null,
      managed: managedFiles.length,
      preserved: preservedCount,
      other: 0,
      total: managedFiles.length + preservedCount,
      cleanupWarnings,
    };
  } finally {
    if (stagingDir) {
      const cleanupError = await removeDir(stagingDir);
      if (cleanupError) warnCleanup(`暂存目录清理失败（${stagingDir}）：${cleanupError.message}`);
    }
    if (backupDir && !keepBackupForRecovery) {
      const cleanupError = await removeDir(backupDir);
      if (cleanupError) warnCleanup(`旧版本备份清理失败（${backupDir}）：${cleanupError.message}`);
    }
    const cloneCleanupError = await removeDir(cloneRoot);
    if (cloneCleanupError) warnCleanup(`临时克隆目录清理失败（${cloneRoot}）：${cloneCleanupError.message}`);
  }
}

export function formatResult(result) {
  const extra = result.other > 0 ? `，其他 ${result.other}` : '';
  const counts = `文件数：${result.total}（上游文件 ${result.managed}，保留 ${result.preserved}${extra}）`;
  if (result.status === 'up-to-date') {
    return `已是最新：${result.name} @ ${result.commit}；${counts}`;
  }
  if (result.status === 'installed') {
    return `已安装 ${result.name} @ ${result.commit}；${counts}`;
  }
  return `已更新 ${result.name}：${result.previousCommit} → ${result.commit}；${counts}`;
}

export async function runSkillSync({
  projectRoot = SCRIPT_ROOT,
  lockPath,
  env = process.env,
  log = console.log,
  warn = console.warn,
  runGit = runGitCommand,
  tmpRoot = os.tmpdir(),
  now = () => new Date(),
} = {}) {
  const strict = isStrictEnv(env);
  const root = path.resolve(projectRoot);
  const resolvedLockPath = lockPath ? path.resolve(lockPath) : path.join(root, LOCK_FILE_NAME);

  let lock;
  try {
    lock = await loadLock(resolvedLockPath);
  } catch (err) {
    const message = redactSecrets(err?.message ?? String(err));
    if (strict) {
      warn(`[update-skills] 错误：无法加载技能锁定配置：${message}`);
      warn('[update-skills] STRICT_SKILL_SYNC=1（或 STRICT_SYNC=1）：技能同步失败，退出码 1。');
    } else {
      warn(`[update-skills] 警告：无法加载技能锁定配置：${message}`);
      warn('[update-skills] 继续使用仓库中已提交的本地技能版本；如需让同步失败中断流水线，请设置 STRICT_SKILL_SYNC=1（或 STRICT_SYNC=1）。');
    }
    return { ok: false, strict, results: [], failures: [{ skill: null, error: err }] };
  }

  const results = [];
  const failures = [];
  for (let index = 0; index < lock.skills.length; index += 1) {
    const skill = lock.skills[index];
    try {
      const result = await syncSkill({
        projectRoot: root,
        skill,
        runGit,
        tmpRoot,
        now,
        env,
        warn: (message) => warn(`[update-skills] 警告：${message}`),
        persistCommit: async ({ commit, syncedAt }) => {
          const nextLock = {
            ...lock,
            skills: lock.skills.map((entry, i) => (i === index ? { ...entry, commit, syncedAt } : entry)),
          };
          await writeLockAtomic(resolvedLockPath, nextLock);
          lock = nextLock;
        },
      });
      results.push(result);
      log(`[update-skills] ${formatResult(result)}`);
      if (result.status === 'up-to-date' && result.total === 0) {
        warn(
          `[update-skills] 警告：${result.name} 已锁定为最新提交（${result.commit}），但本地安装目录不存在或为空：${skill.installDir}`,
        );
      }
    } catch (err) {
      failures.push({ skill, error: err });
      const message = redactSecrets(err?.message ?? String(err));
      if (strict) {
        warn(`[update-skills] 错误：同步 ${skill.name} 失败：${message}`);
        warn(`[update-skills] 本地已提交版本保持不变：${skill.name} @ ${skill.commit}（${skill.installDir}）。`);
      } else {
        warn(`[update-skills] 警告：同步 ${skill.name} 失败：${message}`);
        warn(`[update-skills] 继续使用已提交的本地版本：${skill.name} @ ${skill.commit}（${skill.installDir}）。`);
      }
    }
  }

  if (failures.length > 0) {
    if (strict) {
      warn('[update-skills] STRICT_SKILL_SYNC=1（或 STRICT_SYNC=1）：技能同步失败，退出码 1。');
    } else {
      warn('[update-skills] 已跳过本次失败的技能更新；其他技能不受影响。如需让同步失败中断流水线，请设置 STRICT_SKILL_SYNC=1（或 STRICT_SYNC=1）。');
    }
  }
  return { ok: failures.length === 0, strict, results, failures };
}

async function main() {
  const result = await runSkillSync();
  return result.ok ? 0 : result.strict ? 1 : 0;
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const strict = isStrictEnv(process.env);
      const message = redactSecrets(err?.message ?? String(err));
      console.error(`[update-skills] ${strict ? '错误' : '警告'}：技能同步发生未预期错误：${message}`);
      if (!strict) {
        console.error(
          '[update-skills] 继续使用已提交的本地技能版本；如需让同步失败中断流水线，请设置 STRICT_SKILL_SYNC=1（或 STRICT_SYNC=1）。',
        );
      }
      process.exitCode = strict ? 1 : 0;
    });
}
