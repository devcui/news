import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSafeEnv, findTokenLikeStrings, redactSecrets } from '../scripts/lib/child-env.mjs';

test('buildSafeEnv 只保留白名单变量和显式 additions，不带入任何令牌', () => {
  const env = buildSafeEnv(
    {
      PATH: '/usr/bin',
      HOME: '/home/runner',
      GITHUB_TOKEN: 'fake-github-token-value',
      NVD_API_KEY: 'fake-nvd-key-value',
      DSH_TOKEN: 'fake-dsh-token-value',
      DEEPSEEK_API_KEY: 'fake-deepseek-key',
      SOME_RANDOM_SECRET: 'must-not-leak',
      PYTHONIOENCODING: 'utf-8',
    },
    { DEEPSEEK_API_KEY: 'only-this-key', PYTHONIOENCODING: 'utf-8' },
  );
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/runner');
  assert.equal(env.DEEPSEEK_API_KEY, 'only-this-key');
  assert.equal(env.PYTHONIOENCODING, 'utf-8');
  assert.equal('GITHUB_TOKEN' in env, false);
  assert.equal('NVD_API_KEY' in env, false);
  assert.equal('DSH_TOKEN' in env, false);
  assert.equal('SOME_RANDOM_SECRET' in env, false);
});

test('redactSecrets 同时替换已知密钥字面量和 token 形态', () => {
  const ghToken = `ghp_${'A'.repeat(24)}`;
  const skToken = `sk-${'b'.repeat(24)}`;
  const text = `token=${ghToken} key=${skToken} Bearer ${'c'.repeat(24)} known=my-known-secret`;
  const redacted = redactSecrets(text, ['my-known-secret']);
  assert.equal(redacted.includes(ghToken), false);
  assert.equal(redacted.includes(skToken), false);
  assert.equal(redacted.includes('my-known-secret'), false);
  assert.match(redacted, /\[REDACTED\]/);
});

test('findTokenLikeStrings 发现疑似凭据（截断展示）', () => {
  const ghToken = `ghp_${'D'.repeat(24)}`;
  const found = findTokenLikeStrings(`before ${ghToken} after`);
  assert.equal(found.length, 1);
  assert.equal(found[0], ghToken.slice(0, 24));
  assert.equal(findTokenLikeStrings('普通文本 task-123456789012345678901234567890').length, 0);
});
