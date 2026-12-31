import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildSafeEnv, redactSecrets, ROOT } from './common.mjs';

export class DshRefusalError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DshRefusalError';
  }
}

export class DshIncompleteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DshIncompleteError';
  }
}

export function isDshRefusal(text) {
  return /CONTENT_REFUSED/i.test(String(text ?? ''));
}

export function runDshProcess(prompt, options = {}) {
  const {
    apiKey = process.env.DEEPSEEK_API_KEY || process.env.DSH_TOKEN,
    timeoutMs = Number.parseInt(process.env.DSH_TIMEOUT_MS || '', 10) || 600000,
    label = 'DSH',
    bin = process.env.DSH_BIN || path.join(ROOT, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  } = options;
  if (!apiKey) return Promise.reject(new Error('缺少 DEEPSEEK_API_KEY（或 DSH_TOKEN），无法调用 DSH。'));
  const args = [bin, '--profile', 'headless', '--approval-policy', 'never'];
  const env = buildSafeEnv(process.env, { DEEPSEEK_API_KEY: apiKey });
  return new Promise((resolve, reject) => {
    let settled = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 5000).unref();
      finish(new DshIncompleteError(`${label} 超过 ${Math.round(timeoutMs / 1000)} 秒未完成。`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.on('error', (error) => finish(error));
    child.on('close', (code, signal) => {
      finish(null, {
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') finish(error);
    });
    child.stdin.end(prompt, 'utf8');
  });
}

export async function callDsh(prompt, options = {}) {
  const label = options.label || 'DSH';
  const result = await runDshProcess(prompt, options);
  const secrets = [options.apiKey || process.env.DEEPSEEK_API_KEY, process.env.DSH_TOKEN].filter(Boolean);
  if (isDshRefusal(`${result.stderr}\n${result.stdout}`)) {
    throw new DshRefusalError(`${label} 被模型安全审查拒绝（CONTENT_REFUSED），本次审计或生成未完成。`);
  }
  if (result.code !== 0) {
    const detail = redactSecrets(String(result.stderr || result.stdout || '').trim(), secrets).slice(0, 500);
    throw new DshIncompleteError(`${label} 进程退出码 ${result.code ?? 'unknown'}${detail ? `：${detail}` : ''}`);
  }
  if (!String(result.stdout || '').trim()) {
    throw new DshIncompleteError(`${label} 没有返回内容。`);
  }
  return result.stdout;
}
