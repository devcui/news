import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowText = await fs.readFile(path.join(ROOT, '.github', 'workflows', 'daily.yml'), 'utf8');
const resendWorkflowText = await fs.readFile(path.join(ROOT, '.github', 'workflows', 'wechat-resend.yml'), 'utf8');

function jobs() {
  const buildStart = workflowText.indexOf('\n  build:\n');
  const publishStart = workflowText.indexOf('\n  publish:\n');
  const wechatStart = workflowText.indexOf('\n  wechat:\n');
  assert.ok(buildStart > 0 && publishStart > buildStart && wechatStart > publishStart, 'workflow 应包含 build、publish 与 wechat 三个 job');
  return {
    build: workflowText.slice(buildStart, publishStart),
    publish: workflowText.slice(publishStart, wechatStart),
    wechat: workflowText.slice(wechatStart),
  };
}

function step(jobText, name) {
  const marker = `      - name: ${name}\n`;
  const start = jobText.indexOf(marker);
  assert.ok(start >= 0, `找不到步骤：${name}`);
  const rest = jobText.slice(start + marker.length);
  const next = rest.search(/\n      - name: /);
  return next < 0 ? rest : rest.slice(0, next);
}

test('workflow 拆分只读构建、只写发布与只读的公众号发布三个 job', () => {
  const { build, publish, wechat } = jobs();
  assert.match(workflowText, /^permissions:\n  contents: read$/m);
  assert.match(build, /permissions:\n      contents: read/);
  assert.match(publish, /permissions:\n      contents: write/);
  assert.match(publish, /needs: build/);
  assert.match(publish, /needs\.build\.result == 'success' && needs\.build\.outputs\.exists != 'true'/);
  assert.match(wechat, /permissions:\n      contents: read/);
  assert.equal((workflowText.match(/persist-credentials: false/g) || []).length, 3);
  assert.equal((workflowText.match(/persist-credentials: true/g) || []).length, 0);
  const syncStep = step(build, 'Sync latest third-party skills');
  assert.doesNotMatch(syncStep, /GITHUB_TOKEN|DSH_TOKEN|NVD_API_KEY/);
});

test('workflow 审计步骤位于最终校验之前、索引和发布之前，且失败时阻断提交', () => {
  const { build, publish } = jobs();
  const order = ['Audit report content', 'Validate report', 'Update README report index', 'Update dedupe state', 'Upload publish bundle'];
  const positions = order.map((name) => build.indexOf(`      - name: ${name}\n`));
  assert.ok(positions.every((value) => value > 0), '步骤缺失');
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, '审计应先捕获并整改结构校验错误，再做最终校验');
  const audit = step(build, 'Audit report content');
  assert.match(audit, /run: npm run audit/);
  assert.match(audit, /DEEPSEEK_API_KEY: \$\{\{ secrets\.DSH_TOKEN \}\}/);
  assert.doesNotMatch(audit, /GITHUB_TOKEN|NVD_API_KEY/);
  assert.match(publish, /if: \$\{\{ needs\.build\.result == 'success' && needs\.build\.outputs\.exists != 'true' \}\}/);
  assert.doesNotMatch(publish, /npm |node scripts\/|update-skills/);
});

test('发布 artifact 不携带 raw 调试材料，写 token 只出现在最终发布步骤', () => {
  const { build, publish } = jobs();
  const bundle = step(build, 'Upload publish bundle');
  assert.match(bundle, /include-hidden-files: true/);
  assert.match(bundle, /\.dsh\/skills/);
  assert.match(bundle, /state\/seen\.json/);
  assert.match(bundle, /state\/vuln-seen\.json/);
  assert.doesNotMatch(bundle, /raw\//);
  const diagnostics = step(build, 'Upload failure diagnostics');
  assert.match(diagnostics, /audit\.json/);
  assert.doesNotMatch(diagnostics, /audit-prompt|prompt-main|prompt-vulns|model-output|stderr/);
  const publishStep = step(publish, 'Commit and push report, README, state, lockfile, and synced skills');
  assert.equal((publish.match(/secrets\.GITHUB_TOKEN/g) || []).length, 1);
  assert.match(publishStep, /trap 'git remote set-url origin/);
  assert.match(publishStep, /x-access-token:\$\{GITHUB_TOKEN\}/);
  const allSecrets = [...workflowText.matchAll(/secrets\.(GITHUB_TOKEN|DSH_TOKEN|NVD_API_KEY)/g)].map((match) => match[1]);
  assert.deepEqual(allSecrets.sort(), ['DSH_TOKEN', 'DSH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_TOKEN', 'GITHUB_TOKEN', 'NVD_API_KEY'].sort());
});

test('公众号草稿步骤只在审计通过的构建成功且发布后运行，密钥只注入该步骤', () => {
  const { build, wechat } = jobs();
  assert.match(wechat, /needs: \[build, publish\]/);
  assert.match(wechat, /needs\.build\.result == 'success' && needs\.publish\.result == 'success' && needs\.build\.outputs\.exists != 'true'/);
  assert.match(wechat, /name: publish-bundle/);
  const installStep = step(wechat, 'Install Node dependencies');
  assert.match(installStep, /run: npm ci/);
  assert.ok(wechat.indexOf('      - name: Install Node dependencies\n') < wechat.indexOf('      - name: Save audited report to WeChat draft box\n'), '公众号任务须先安装排版依赖再调用发布脚本');
  const publishStep = step(wechat, 'Save audited report to WeChat draft box');
  assert.match(publishStep, /WECHAT_APP_ID: \$\{\{ secrets\.APPID \}\}/);
  assert.match(publishStep, /WECHAT_APP_SECRET: \$\{\{ secrets\.APPSECRET \}\}/);
  assert.match(publishStep, /node scripts\/wechat-publish\.mjs --draft-only --report "\$REPORT_FILE"/);
  assert.doesNotMatch(publishStep, /GITHUB_TOKEN|DSH_TOKEN|NVD_API_KEY/);
  const runPart = publishStep.slice(publishStep.indexOf('        run:'));
  assert.doesNotMatch(runPart, /\$\{\{\s*secrets\./);
  assert.doesNotMatch(build, /secrets\.APPID|secrets\.APPSECRET/);
  const wechatSecrets = [...wechat.matchAll(/secrets\.(APPID|APPSECRET)/g)].map((match) => match[1]);
  assert.deepEqual(wechatSecrets.sort(), ['APPID', 'APPSECRET']);
});

test('手动重发先清洗并提交干净报告，再按最小权限删除旧草稿和保存新草稿', () => {
  assert.match(resendWorkflowText, /^permissions:\n  contents: write$/m);
  const order = [
    'Check out main',
    'Resolve report path',
    'Clean lexical hits from report and rescan',
    'Commit and push cleaned report',
    'Delete superseded WeChat drafts',
    'Save cleaned report to WeChat drafts',
  ];
  const positions = order.map((name) => resendWorkflowText.indexOf(`      - name: ${name}\n`));
  assert.ok(positions.every((value) => value > 0), '重发工作流步骤缺失');
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, '重发必须先清洗并提交报告，再删除旧草稿和保存新草稿');

  const checkout = step(resendWorkflowText, 'Check out main');
  assert.match(checkout, /persist-credentials: false/);

  const clean = step(resendWorkflowText, 'Clean lexical hits from report and rescan');
  assert.match(clean, /node scripts\/clean-report\.mjs --report "\$REPORT_PATH" --date "\$REPORT_DATE"/);
  assert.doesNotMatch(clean, /secrets\./);

  const commit = step(resendWorkflowText, 'Commit and push cleaned report');
  assert.match(commit, /GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(commit, /git add -- "\$REPORT_PATH"/);
  assert.match(commit, /git push origin HEAD:main/);
  assert.match(commit, /trap 'git remote set-url origin/);
  assert.doesNotMatch(commit, /secrets\.(APPID|APPSECRET|DSH_TOKEN|NVD_API_KEY)/);

  const remove = step(resendWorkflowText, 'Delete superseded WeChat drafts');
  assert.match(remove, /if: \$\{\{ inputs\.delete_media_ids != '' \}\}/);
  assert.match(remove, /node scripts\/wechat-delete-drafts\.mjs --media-ids "\$DELETE_MEDIA_IDS"/);
  assert.match(remove, /WECHAT_APP_ID: \$\{\{ secrets\.APPID \}\}/);
  assert.match(remove, /WECHAT_APP_SECRET: \$\{\{ secrets\.APPSECRET \}\}/);
  assert.doesNotMatch(remove, /GITHUB_TOKEN|DSH_TOKEN|NVD_API_KEY/);

  const save = step(resendWorkflowText, 'Save cleaned report to WeChat drafts');
  assert.match(save, /node scripts\/wechat-publish\.mjs --draft-only --report "\$REPORT_PATH"/);
  assert.match(save, /WECHAT_APP_ID: \$\{\{ secrets\.APPID \}\}/);
  assert.match(save, /WECHAT_APP_SECRET: \$\{\{ secrets\.APPSECRET \}\}/);
  assert.doesNotMatch(save, /GITHUB_TOKEN|DSH_TOKEN|NVD_API_KEY/);

  const allSecrets = [...resendWorkflowText.matchAll(/secrets\.(GITHUB_TOKEN|APPID|APPSECRET|DSH_TOKEN|NVD_API_KEY)/g)].map((match) => match[1]);
  assert.deepEqual(allSecrets.sort(), ['APPID', 'APPID', 'APPSECRET', 'APPSECRET', 'GITHUB_TOKEN'].sort());
  assert.doesNotMatch(resendWorkflowText, /run:.*\$\{\{\s*secrets\./);
});
