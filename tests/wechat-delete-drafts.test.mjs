import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_WECHAT_PROXY_URL } from '../scripts/wechat-publish.mjs';
import { runCli } from '../scripts/wechat-delete-drafts.mjs';

const APP_ID = 'wx-delete-test-appid';
const APP_SECRET = 'delete-test-secret-xyz';
const TOKEN = 'delete-test-token-ABC123';

function makeStream() {
  return {
    chunks: [],
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    },
    text() {
      return this.chunks.join('');
    },
  };
}

function jsonResponse(data) {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createDeleteFetch({ failId = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    assert.equal(String(url), DEFAULT_WECHAT_PROXY_URL, '应通过默认微信代理发送');
    assert.equal(init.method, 'POST');
    const body = JSON.parse(init.body);
    const target = new URL(body.url);
    calls.push({
      path: target.pathname,
      method: body.method,
      data: body.data,
    });
    if (target.pathname === '/cgi-bin/stable_token') {
      return jsonResponse({ access_token: TOKEN, expires_in: 7200 });
    }
    if (target.pathname === '/cgi-bin/draft/delete') {
      if (body.data?.media_id === failId) {
        return jsonResponse({ errcode: 40007, errmsg: 'invalid media_id' });
      }
      return jsonResponse({ errcode: 0, errmsg: 'ok' });
    }
    throw new Error(`Unexpected path: ${target.pathname}`);
  };
  return { fetchImpl, calls };
}

test('delete-drafts CLI dry-run 只校验与打印数量，不调用 fetch，也不要求 Secrets', async () => {
  const stdout = makeStream();
  const stderr = makeStream();
  let fetchCalls = 0;
  const exitCode = await runCli(['--media-ids', 'draft-old-1,draft-old-2', '--dry-run'], {
    env: {},
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('dry-run 不应调用 fetch');
    },
    logger: (line) => stdout.write(line),
    errorLogger: (line) => stderr.write(line),
  });
  assert.equal(exitCode, 0);
  assert.equal(fetchCalls, 0);
  assert.equal(stderr.text(), '');
  assert.match(stdout.text(), /dry-run：准备删除 2 个旧草稿/);
  assert.match(stdout.text(), /draft-old-1/);
  assert.match(stdout.text(), /draft-old-2/);
});

test('delete-drafts CLI 逐条调用 draft/delete，并避免输出 Secrets 与 token', async () => {
  const stdout = makeStream();
  const stderr = makeStream();
  const mock = createDeleteFetch();
  const exitCode = await runCli(['--media-ids', 'draft-old-1，draft-old-2'], {
    env: {
      WECHAT_APP_ID: APP_ID,
      WECHAT_APP_SECRET: APP_SECRET,
    },
    fetchImpl: mock.fetchImpl,
    logger: (line) => stdout.write(line),
    errorLogger: (line) => stderr.write(line),
  });
  assert.equal(exitCode, 0, stderr.text());
  assert.equal(stderr.text(), '');
  assert.deepEqual(
    mock.calls.map((call) => call.path),
    ['/cgi-bin/stable_token', '/cgi-bin/draft/delete', '/cgi-bin/draft/delete'],
  );
  assert.deepEqual(
    mock.calls.slice(1).map((call) => call.data),
    [{ media_id: 'draft-old-1' }, { media_id: 'draft-old-2' }],
  );
  assert.match(stdout.text(), /旧草稿删除完成：2 个/);
  for (const secret of [APP_ID, APP_SECRET, TOKEN]) {
    assert.ok(!stdout.text().includes(secret));
    assert.ok(!stderr.text().includes(secret));
  }
  assert.ok(!/access_token=/i.test(stdout.text()));
});

test('delete-drafts CLI 部分失败返回 1，错误只报告进度且不泄露凭据', async () => {
  const stdout = makeStream();
  const stderr = makeStream();
  const mock = createDeleteFetch({ failId: 'draft-old-2' });
  const exitCode = await runCli(['--media-ids', 'draft-old-1,draft-old-2'], {
    env: {
      WECHAT_APP_ID: APP_ID,
      WECHAT_APP_SECRET: APP_SECRET,
    },
    fetchImpl: mock.fetchImpl,
    logger: (line) => stdout.write(line),
    errorLogger: (line) => stderr.write(line),
  });
  assert.equal(exitCode, 1);
  assert.match(stderr.text(), /前 1\/2 个旧草稿已删除，后续删除失败/);
  for (const secret of [APP_ID, APP_SECRET, TOKEN]) {
    assert.ok(!stdout.text().includes(secret));
    assert.ok(!stderr.text().includes(secret));
  }
});

test('delete-drafts CLI 缺少 media_id 或参数非法时返回 1 且不调用 fetch', async () => {
  let fetchCalls = 0;
  const stdout = makeStream();
  const stderr = makeStream();
  const exitCode = await runCli([], {
    env: {},
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('缺少参数不应调用 fetch');
    },
    logger: (line) => stdout.write(line),
    errorLogger: (line) => stderr.write(line),
  });
  assert.equal(exitCode, 1);
  assert.equal(fetchCalls, 0);
  assert.match(stderr.text(), /必须通过 --media-ids 提供至少一个草稿 media_id/);
});
