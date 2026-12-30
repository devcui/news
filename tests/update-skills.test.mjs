import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOCK_FILE_NAME,
  LOCK_VERSION,
  MAX_FILE_BYTES,
  TOOL_NAME,
  isStrictEnv,
  loadLock,
  parseRemoteHead,
  syncSkill,
  validateLock,
} from '../scripts/update-skills.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UPDATE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'update-skills.mjs');
const SKILL_NAME = 'news-aggregator-skill';
const INSTALL_DIR = '.dsh/skills/news-aggregator-skill';
const PROVENANCE_RELPATH = 'PROVENANCE.md';
const DEFAULT_INCLUDE = [
  '.gitignore',
  'README.md',
  'SKILL.md',
  'instructions',
  'requirements.txt',
  'scripts',
  'templates.md',
  'user_sources.opml.example',
];
const DEFAULT_EXCLUDE = ['.agent', '.git', '.github', 'MISTAKES.md', 'implementation_plan.md'];

const V1_FILES = {
  '.gitignore': '__pycache__/\nreports/\n',
  'README.md': '# Demo Skill\n\nA local test fixture.\n\n📝 **License**: MIT License\n',
  'SKILL.md': '---\nname: demo-skill\n---\n\n# Demo v1\n',
  'templates.md': 'template v1\n',
  'requirements.txt': 'requests\n',
  'user_sources.opml.example': '<opml version="2.0" />\n',
  'instructions/briefing_ai_daily.md': 'instruction v1\n',
  'scripts/fetch_news.py': 'print("v1")\n',
  'scripts/old_only.py': 'print("removed in v2")\n',
  '.agent/workflows/daily_briefing.md': 'agent notes\n',
  '.github/workflows/ci.yml': 'name: ci\n',
  'MISTAKES.md': 'mistakes\n',
  'implementation_plan.md': 'plan\n',
};
const V2_CHANGED = {
  'SKILL.md': '---\nname: demo-skill\n---\n\n# Demo v2\n',
  'templates.md': 'template v2\n',
  'scripts/fetch_news.py': 'print("v2")\n',
};
const V2_ADDED = {
  'instructions/briefing_tech.md': 'instruction tech v2\n',
  'scripts/new_fetch.py': 'print("new in v2")\n',
};
const V2_DELETED = ['scripts/old_only.py'];

function managedFrom(files) {
  const result = {};
  for (const [rel, content] of Object.entries(files)) {
    if (DEFAULT_INCLUDE.some((inc) => rel === inc || rel.startsWith(`${inc}/`))) result[rel] = content;
  }
  return result;
}

function expectedV2ManagedFiles() {
  const source = { ...V1_FILES, ...V2_CHANGED, ...V2_ADDED };
  for (const rel of V2_DELETED) delete source[rel];
  return managedFrom(source);
}

const V1_INSTALLED = managedFrom(V1_FILES);

function provenanceText(commit) {
  return `# 来源说明\n\n- 上游提交：\`${commit}\`\n- 版权许可：MIT License（见 README.md）。\n`;
}

async function makeTempDir(t, prefix = 'update-skills-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return dir;
}

function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, ...rel.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }
}

async function createUpstreamRepo(tmp) {
  const work = path.join(tmp, 'upstream-work');
  await fs.mkdir(work, { recursive: true });
  git(work, ['init', '-b', 'main']);
  git(work, ['config', 'user.name', 'Skill Sync Test']);
  git(work, ['config', 'user.email', 'skill-sync@example.invalid']);
  await writeFiles(work, V1_FILES);
  git(work, ['add', '-A']);
  git(work, ['commit', '-m', 'fixture v1']);
  const commit1 = git(work, ['rev-parse', 'HEAD']);
  return {
    work,
    commit1,
    async commitV2() {
      await writeFiles(work, V2_CHANGED);
      await writeFiles(work, V2_ADDED);
      for (const rel of V2_DELETED) await fs.rm(path.join(work, ...rel.split('/')));
      git(work, ['add', '-A']);
      git(work, ['commit', '-m', 'fixture v2']);
      return git(work, ['rev-parse', 'HEAD']);
    },
  };
}

function buildLock({ repo, commit, include = DEFAULT_INCLUDE, version = LOCK_VERSION }) {
  return {
    version,
    tool: TOOL_NAME,
    skills: [
      {
        name: SKILL_NAME,
        repo,
        branch: 'main',
        commit,
        installDir: INSTALL_DIR,
        include: [...include],
        exclude: [...DEFAULT_EXCLUDE],
        preserve: [{ path: PROVENANCE_RELPATH, replaceCommit: true }],
        license: {
          spdx: 'MIT',
          name: 'MIT License',
          declaredIn: 'README.md',
          licenseFile: null,
          note: 'fixture',
        },
      },
    ],
  };
}

async function createProject(tmp, { lock, installFiles, provenanceCommit }) {
  const projectRoot = path.join(tmp, 'project');
  await fs.mkdir(path.join(projectRoot, 'scripts'), { recursive: true });
  await fs.copyFile(UPDATE_SCRIPT, path.join(projectRoot, 'scripts', 'update-skills.mjs'));
  await fs.writeFile(path.join(projectRoot, LOCK_FILE_NAME), `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  const installDir = path.join(projectRoot, ...INSTALL_DIR.split('/'));
  await fs.mkdir(installDir, { recursive: true });
  await writeFiles(installDir, installFiles);
  await fs.writeFile(
    path.join(installDir, PROVENANCE_RELPATH),
    provenanceText(provenanceCommit ?? lock.skills[0].commit),
    'utf8',
  );
  return { projectRoot, installDir };
}

function runCli(projectRoot, { strict = false, childTmp, extraEnv = {} } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };
    delete env.STRICT_SKILL_SYNC;
    if (strict) env.STRICT_SKILL_SYNC = '1';
    if (childTmp) {
      env.TMPDIR = childTmp;
      env.TEMP = childTmp;
      env.TMP = childTmp;
    }
    const child = spawn(process.execPath, [path.join(projectRoot, 'scripts', 'update-skills.mjs')], {
      cwd: projectRoot,
      env,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function snapshot(root) {
  const entries = [];
  async function walk(dir, rel = '') {
    const items = await fs.readdir(dir, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      const childRel = rel ? `${rel}/${item.name}` : item.name;
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) {
        await walk(abs, childRel);
      } else if (item.isFile()) {
        const [content, stat] = await Promise.all([fs.readFile(abs), fs.stat(abs)]);
        entries.push({
          path: childRel,
          sha256: createHash('sha256').update(content).digest('hex'),
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }
  await walk(root);
  return entries;
}

async function assertNoTempArtifacts(projectRoot, childTmp, expectedSkills = [SKILL_NAME]) {
  assert.deepEqual(await fs.readdir(childTmp), []);
  const skillsParent = path.join(projectRoot, '.dsh', 'skills');
  assert.deepEqual((await fs.readdir(skillsParent)).sort(), [...expectedSkills].sort());
  const rootNames = await fs.readdir(projectRoot);
  assert.ok(
    !rootNames.some(
      (name) => name.includes('.staging-') || name.includes('.backup-') || name.includes('.tmp-'),
    ),
    `项目根目录残留临时项：${rootNames.join(', ')}`,
  );
}

test('已提交的 lock 为多技能 v2 格式，三个安装目录均包含归属与许可信息', async () => {
  const lock = await loadLock(path.join(REPO_ROOT, LOCK_FILE_NAME));
  assert.equal(lock.tool, TOOL_NAME);
  assert.equal(lock.version, LOCK_VERSION);
  assert.equal(LOCK_VERSION, 2);
  assert.deepEqual(
    lock.skills.map((skill) => skill.name),
    ['news-aggregator-skill', 'dailypaper-skills', 'sepia'],
  );

  const [news, daily, sepia] = lock.skills;
  assert.equal(news.repo, 'https://github.com/cclank/news-aggregator-skill');
  assert.equal(news.commit, 'ab8735b017f3676efe65c34d3c50cb852c37e477');
  assert.equal(news.installDir, '.dsh/skills/news-aggregator-skill');
  for (const item of ['SKILL.md', 'scripts', 'instructions', 'README.md', '.gitignore']) {
    assert.ok(news.include.includes(item), `news include 缺少 ${item}`);
  }
  for (const excluded of DEFAULT_EXCLUDE) {
    assert.ok(!news.include.includes(excluded));
    assert.ok(news.exclude.includes(excluded));
  }
  assert.equal(news.license.spdx, 'MIT');
  assert.equal(news.license.declaredIn, 'README.md');
  assert.equal(news.license.licenseFile, null);

  assert.equal(daily.repo, 'https://github.com/huangkiki/dailypaper-skills');
  assert.equal(daily.commit, 'cf19b4e935947ac83447fa8b4b09264e4bf269f6');
  assert.equal(daily.installDir, '.dsh/skills/dailypaper-skills');
  assert.deepEqual(
    [...daily.include].sort(),
    ['LICENSE', 'README.md', 'skills/_shared', 'skills/daily-papers', 'skills/github-trending'].sort(),
  );
  assert.equal(daily.license.spdx, 'Apache-2.0');
  assert.equal(daily.license.licenseFile, 'LICENSE');
  assert.ok(
    daily.preserve.some((item) => item.path === '.gitignore' && !item.replaceCommit),
    'dailypaper 应保留本地 .gitignore',
  );

  assert.equal(sepia.repo, 'https://github.com/Nanako0129/sepia');
  assert.equal(sepia.commit, 'c2d7c3d47bd5e4ab6bde0bcf78edd8a02526ef37');
  assert.equal(sepia.installDir, '.dsh/skills/sepia');
  assert.deepEqual([...sepia.include].sort(), ['LICENSE', 'README.md', 'skills/sepia'].sort());
  assert.equal(sepia.license.spdx, 'MIT');
  assert.equal(sepia.license.licenseFile, 'LICENSE');

  for (const skill of lock.skills) {
    assert.equal(skill.branch, 'main');
    assert.match(skill.commit, /^[0-9a-f]{40}$/);
    assert.ok(skill.purpose && skill.purpose.length > 0, `${skill.name} 缺少用途说明`);
    assert.ok(
      skill.preserve.some((item) => item.path === PROVENANCE_RELPATH && item.replaceCommit === true),
      `${skill.name} 未保留 PROVENANCE`,
    );
    const installDir = path.join(REPO_ROOT, ...skill.installDir.split('/'));
    const provenance = await fs.readFile(path.join(installDir, PROVENANCE_RELPATH), 'utf8');
    assert.ok(provenance.includes(skill.commit), `${skill.name} PROVENANCE 未记录提交`);
    assert.ok(provenance.includes(skill.repo), `${skill.name} PROVENANCE 未记录仓库`);
    assert.match(provenance, /上游|upstream/i);
    assert.match(provenance, /用途|用法/);
    assert.match(provenance, /许可|License/i);
  }

  const newsDir = path.join(REPO_ROOT, ...news.installDir.split('/'));
  assert.match(await fs.readFile(path.join(newsDir, 'README.md'), 'utf8'), /MIT License/);
  for (const rel of ['SKILL.md', 'scripts/fetch_news.py', 'instructions/briefing_ai_daily.md', 'README.md']) {
    assert.ok((await fs.stat(path.join(newsDir, ...rel.split('/')))).isFile(), `news 缺少 ${rel}`);
  }
  for (const rel of ['.git', '.github', '.agent', 'MISTAKES.md', 'implementation_plan.md']) {
    await assert.rejects(fs.stat(path.join(newsDir, ...rel.split('/'))), { code: 'ENOENT' });
  }

  const dailyDir = path.join(REPO_ROOT, ...daily.installDir.split('/'));
  assert.match(await fs.readFile(path.join(dailyDir, 'LICENSE'), 'utf8'), /Apache License/);
  const dailyIgnore = await fs.readFile(path.join(dailyDir, '.gitignore'), 'utf8');
  assert.match(dailyIgnore, /^__pycache__\/$/m);
  assert.match(dailyIgnore, /^\*\.pyc$/m);
  for (const rel of [
    'skills/daily-papers/fetch_and_score.py',
    'skills/github-trending/fetch_trending.py',
    'skills/_shared/agent_ranker.py',
    'README.md',
    'LICENSE',
  ]) {
    assert.ok((await fs.stat(path.join(dailyDir, ...rel.split('/')))).isFile(), `dailypaper 缺少 ${rel}`);
  }
  for (const rel of ['.github', 'tests', 'docs', 'web-viewer', 'scripts', 'skills/paper-reader', 'skills/daily-papers-review']) {
    await assert.rejects(fs.stat(path.join(dailyDir, ...rel.split('/'))), { code: 'ENOENT' });
  }

  const sepiaDir = path.join(REPO_ROOT, ...sepia.installDir.split('/'));
  assert.match(await fs.readFile(path.join(sepiaDir, 'LICENSE'), 'utf8'), /MIT License/);
  for (const rel of ['skills/sepia/SKILL.md', 'skills/sepia/references/style-pass.md', 'README.md', 'LICENSE']) {
    assert.ok((await fs.stat(path.join(sepiaDir, ...rel.split('/')))).isFile(), `sepia 缺少 ${rel}`);
  }
  for (const rel of ['.github', '.agents', '.claude-plugin', 'research', 'evals', 'tests', 'scripts', 'skills/sepia-write']) {
    await assert.rejects(fs.stat(path.join(sepiaDir, ...rel.split('/'))), { code: 'ENOENT' });
  }
});

test('validateLock 拒绝越界路径与重叠配置，parseRemoteHead 只接受唯一目标分支', () => {
  const base = buildLock({ repo: 'https://example.invalid/repo', commit: 'a'.repeat(40) });
  assert.equal(validateLock(base), base);
  const legacy = { ...base, version: 1 };
  assert.equal(validateLock(legacy), legacy);
  assert.throws(() => validateLock({ ...base, version: 3 }), /version/);
  assert.throws(() => validateLock({ ...base, version: '2' }), /version/);

  for (const badPath of ['../outside', '..', '/absolute', 'C:/absolute', 'scripts\\file.py', 'scripts/../x', 'scripts//x', './scripts', '']) {
    assert.throws(
      () => validateLock({ ...base, skills: [{ ...base.skills[0], installDir: badPath }] }),
      /skills\.lock\.json 无效/,
    );
    assert.throws(
      () => validateLock({ ...base, skills: [{ ...base.skills[0], include: [badPath] }] }),
      /skills\.lock\.json 无效/,
    );
  }
  assert.throws(() => validateLock({ ...base, tool: 'other' }), /tool/);
  assert.throws(() => validateLock({ ...base, skills: [] }), /skills/);
  assert.throws(() => validateLock({ ...base, skills: [{ ...base.skills[0], commit: 'abc123' }] }), /commit/);
  assert.throws(
    () => validateLock({ ...base, skills: [{ ...base.skills[0], repo: '--upload-pack=evil' }] }),
    /repo/,
  );
  assert.throws(
    () =>
      validateLock({
        ...base,
        skills: [{ ...base.skills[0], include: ['scripts', 'scripts/fetch_news.py'] }],
      }),
    /重叠/,
  );
  assert.throws(
    () => validateLock({ ...base, skills: [{ ...base.skills[0], include: ['.agent'] }] }),
    /exclude/,
  );
  assert.throws(
    () => validateLock({ ...base, skills: [{ ...base.skills[0], preserve: [{ path: 'SKILL.md' }] }] }),
    /preserve/,
  );
  assert.throws(
    () => validateLock({ ...base, skills: [{ ...base.skills[0], preserve: [{ path: '../PROVENANCE.md' }] }] }),
    /无效/,
  );
  assert.throws(
    () => validateLock({ ...base, skills: [{ ...base.skills[0], license: { spdx: '', name: 'MIT' } }] }),
    /license/,
  );
  assert.throws(
    () => validateLock({ ...base, skills: [{ ...base.skills[0], purpose: '   ' }] }),
    /purpose/,
  );

  // 多 entry：安装目录不能重复、嵌套或仅大小写不同；不同目录可以共存。
  const second = { ...base.skills[0], name: 'second-skill', installDir: '.dsh/skills/second-skill' };
  assert.equal(validateLock({ ...base, skills: [base.skills[0], second] }).skills.length, 2);
  for (const installDir of [
    INSTALL_DIR,
    `${INSTALL_DIR}/nested`,
    '.dsh/skills',
    '.DSH/SKILLS/NEWS-AGGREGATOR-SKILL',
  ]) {
    assert.throws(
      () => validateLock({ ...base, skills: [base.skills[0], { ...second, installDir }] }),
      /安装目录重叠/,
    );
  }
  assert.throws(
    () => validateLock({ ...base, skills: [base.skills[0], { ...second, name: SKILL_NAME }] }),
    /重复/,
  );

  const sha = 'b'.repeat(40);
  assert.equal(parseRemoteHead(`${sha}\trefs/heads/main\n`, 'main'), sha);
  assert.equal(parseRemoteHead(`\r\n${sha}\trefs/heads/main\r\n`, 'main'), sha);
  assert.throws(() => parseRemoteHead('', 'main'), /唯一/);
  assert.throws(() => parseRemoteHead(`${sha}\trefs/heads/other\n`, 'main'), /唯一/);
  assert.throws(() => parseRemoteHead('not-a-sha\trefs/heads/main\n', 'main'), /唯一/);
  assert.throws(
    () => parseRemoteHead(`${sha}\trefs/heads/main\n${'c'.repeat(40)}\trefs/heads/main\n`, 'main'),
    /唯一/,
  );
  assert.equal(isStrictEnv({ STRICT_SKILL_SYNC: '1' }), true);
  assert.equal(isStrictEnv({ STRICT_SKILL_SYNC: 'true' }), true);
  assert.equal(isStrictEnv({ STRICT_SKILL_SYNC: '0' }), false);
  assert.equal(isStrictEnv({}), false);
  assert.equal(isStrictEnv({ STRICT_SYNC: '1' }), true);
  assert.equal(isStrictEnv({ STRICT_SYNC: 'true' }), true);
  assert.equal(isStrictEnv({ STRICT_SYNC: '0' }), false);
  assert.equal(isStrictEnv({ STRICT_SKILL_SYNC: '0', STRICT_SYNC: '1' }), true);
});

test('从上游更新：旧提交→新提交、只复制 skill 文件、保留 PROVENANCE、二次运行幂等', async (t) => {
  const tmp = await makeTempDir(t);
  const childTmp = path.join(tmp, 'child-tmp');
  await fs.mkdir(childTmp);
  const upstream = await createUpstreamRepo(tmp);
  const { projectRoot, installDir } = await createProject(tmp, {
    lock: buildLock({ repo: upstream.work, commit: upstream.commit1 }),
    installFiles: V1_INSTALLED,
    provenanceCommit: upstream.commit1,
  });
  const commit2 = await upstream.commitV2();
  const expectedManaged = expectedV2ManagedFiles();
  const expectedCount = Object.keys(expectedManaged).length;

  const first = await runCli(projectRoot, { childTmp });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stderr.trim(), '');
  assert.ok(first.stdout.includes('已更新'));
  assert.ok(first.stdout.includes(upstream.commit1));
  assert.ok(first.stdout.includes(commit2));
  assert.ok(first.stdout.includes(`文件数：${expectedCount + 1}（上游文件 ${expectedCount}，保留 1）`));

  const updatedLock = await loadLock(path.join(projectRoot, LOCK_FILE_NAME));
  const updatedSkill = updatedLock.skills[0];
  assert.equal(updatedSkill.commit, commit2);
  assert.equal(updatedSkill.repo, upstream.work);
  assert.equal(updatedSkill.branch, 'main');
  assert.equal(updatedSkill.installDir, INSTALL_DIR);
  assert.deepEqual(updatedSkill.include, DEFAULT_INCLUDE);
  assert.ok(!Number.isNaN(Date.parse(updatedSkill.syncedAt)));
  assert.equal(new Date(updatedSkill.syncedAt).toISOString(), updatedSkill.syncedAt);

  const installed = await snapshot(installDir);
  const installedPaths = installed.map((entry) => entry.path);
  const expectedPaths = [...Object.keys(expectedManaged), PROVENANCE_RELPATH].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  assert.deepEqual(installedPaths, expectedPaths);
  for (const [rel, content] of Object.entries(expectedManaged)) {
    assert.equal(await fs.readFile(path.join(installDir, ...rel.split('/')), 'utf8'), content, rel);
  }
  const provenance = await fs.readFile(path.join(installDir, PROVENANCE_RELPATH), 'utf8');
  assert.ok(provenance.includes(commit2));
  assert.ok(!provenance.includes(upstream.commit1));
  assert.equal(provenance, provenanceText(commit2));
  await assertNoTempArtifacts(projectRoot, childTmp);

  // 第二次运行：远端与 lock 相同，不重写任何文件、不改 lock，也不留下临时目录
  const lockBefore = await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME));
  const lockStatBefore = await fs.stat(path.join(projectRoot, LOCK_FILE_NAME));
  await new Promise((resolve) => setTimeout(resolve, 60));
  const second = await runCli(projectRoot, { childTmp });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.stderr.trim(), '');
  assert.ok(second.stdout.includes('已是最新'));
  assert.ok(second.stdout.includes(commit2));
  assert.ok(second.stdout.includes(`文件数：${expectedCount + 1}（上游文件 ${expectedCount}，保留 1）`));
  assert.deepEqual(await snapshot(installDir), installed);
  assert.deepEqual(await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME)), lockBefore);
  assert.equal((await fs.stat(path.join(projectRoot, LOCK_FILE_NAME))).mtimeMs, lockStatBefore.mtimeMs);
  await assertNoTempArtifacts(projectRoot, childTmp);
});

test('本地安装目录不存在时从锁定版本更新为最新并创建目录', async (t) => {
  const tmp = await makeTempDir(t);
  const childTmp = path.join(tmp, 'child-tmp');
  await fs.mkdir(childTmp);
  const upstream = await createUpstreamRepo(tmp);
  const lock = buildLock({ repo: upstream.work, commit: upstream.commit1 });
  const projectRoot = path.join(tmp, 'project');
  await fs.mkdir(path.join(projectRoot, 'scripts'), { recursive: true });
  await fs.copyFile(UPDATE_SCRIPT, path.join(projectRoot, 'scripts', 'update-skills.mjs'));
  await fs.writeFile(path.join(projectRoot, LOCK_FILE_NAME), `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  const commit2 = await upstream.commitV2();
  const expectedCount = Object.keys(expectedV2ManagedFiles()).length;

  const result = await runCli(projectRoot, { childTmp });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr.trim(), '');
  assert.ok(result.stdout.includes('已更新'));
  assert.ok(result.stdout.includes(`文件数：${expectedCount}（上游文件 ${expectedCount}，保留 0）`));

  const installDir = path.join(projectRoot, ...INSTALL_DIR.split('/'));
  const installed = await snapshot(installDir);
  assert.deepEqual(
    installed.map((entry) => entry.path),
    Object.keys(expectedV2ManagedFiles()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  assert.equal((await loadLock(path.join(projectRoot, LOCK_FILE_NAME))).skills[0].commit, commit2);
  await assertNoTempArtifacts(projectRoot, childTmp);
});

test('同步失败默认回退到已提交版本并退出 0；STRICT_SKILL_SYNC=1 时退出非 0', async (t) => {
  const tmp = await makeTempDir(t);
  const childTmp = path.join(tmp, 'child-tmp');
  await fs.mkdir(childTmp);
  const pinned = 'a'.repeat(40);
  const lock = buildLock({ repo: path.join(tmp, 'missing-upstream-repo'), commit: pinned });
  const { projectRoot, installDir } = await createProject(tmp, {
    lock,
    installFiles: V1_INSTALLED,
    provenanceCommit: pinned,
  });
  const before = await snapshot(installDir);
  const lockBefore = await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME));
  const token = 'ghp_thisIsASentinelTokenValue1234567890';

  const fallback = await runCli(projectRoot, { childTmp, extraEnv: { GITHUB_TOKEN: token } });
  assert.equal(fallback.code, 0, fallback.stderr);
  assert.match(fallback.stderr, /警告/);
  assert.match(fallback.stderr, /继续使用已提交的本地版本/);
  assert.ok(fallback.stderr.includes(pinned));
  assert.ok(fallback.stderr.includes(INSTALL_DIR));
  assert.ok(!`${fallback.stdout}${fallback.stderr}`.includes(token));
  assert.deepEqual(await snapshot(installDir), before);
  assert.deepEqual(await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME)), lockBefore);
  await assertNoTempArtifacts(projectRoot, childTmp);

  const strict = await runCli(projectRoot, { childTmp, strict: true, extraEnv: { GITHUB_TOKEN: token } });
  assert.notEqual(strict.code, 0);
  assert.match(strict.stderr, /STRICT_SKILL_SYNC=1/);
  assert.match(strict.stderr, /错误/);
  assert.ok(!`${strict.stdout}${strict.stderr}`.includes(token));
  assert.deepEqual(await snapshot(installDir), before);
  assert.deepEqual(await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME)), lockBefore);
  await assertNoTempArtifacts(projectRoot, childTmp);

  const strictAlias = await runCli(projectRoot, {
    childTmp,
    extraEnv: { STRICT_SYNC: '1', GITHUB_TOKEN: token },
  });
  assert.notEqual(strictAlias.code, 0);
  assert.match(strictAlias.stderr, /STRICT_SYNC/);
  assert.match(strictAlias.stderr, /错误/);
  assert.ok(!`${strictAlias.stdout}${strictAlias.stderr}`.includes(token));
  assert.deepEqual(await snapshot(installDir), before);
  assert.deepEqual(await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME)), lockBefore);
  await assertNoTempArtifacts(projectRoot, childTmp);
});

test('ls-remote 后 clone 失败：本地目录与 lock 不变且临时克隆被清理', async (t) => {
  const tmp = await makeTempDir(t);
  const childTmp = path.join(tmp, 'child-tmp');
  await fs.mkdir(childTmp);
  const pinned = 'a'.repeat(40);
  const latest = 'b'.repeat(40);
  const lock = buildLock({ repo: 'https://example.invalid/repo', commit: pinned });
  const { projectRoot, installDir } = await createProject(tmp, {
    lock,
    installFiles: V1_INSTALLED,
    provenanceCommit: pinned,
  });
  const before = await snapshot(installDir);
  let persistCalled = false;
  const runGit = async (args, options) => {
    assert.ok(options.timeoutMs > 0);
    if (args.includes('ls-remote')) return `${latest}\trefs/heads/main\n`;
    if (args.includes('clone')) {
      const clonedDir = args[args.length - 1];
      await fs.mkdir(clonedDir, { recursive: true });
      await fs.writeFile(path.join(clonedDir, 'partial-file'), 'partial');
      throw new Error('simulated clone failure');
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };

  await assert.rejects(
    () =>
      syncSkill({
        projectRoot,
        skill: lock.skills[0],
        runGit,
        tmpRoot: childTmp,
        persistCommit: async () => {
          persistCalled = true;
        },
      }),
    /simulated clone failure/,
  );
  assert.equal(persistCalled, false);
  assert.deepEqual(await snapshot(installDir), before);
  assert.equal(await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME), 'utf8').then((text) => JSON.parse(text).skills[0].commit), pinned);
  await assertNoTempArtifacts(projectRoot, childTmp);
});

test('提交新目录后写 lock 失败：回滚到原目录且不残留 staging/backup/克隆', async (t) => {
  const tmp = await makeTempDir(t);
  const childTmp = path.join(tmp, 'child-tmp');
  await fs.mkdir(childTmp);
  const upstream = await createUpstreamRepo(tmp);
  const { projectRoot, installDir } = await createProject(tmp, {
    lock: buildLock({ repo: upstream.work, commit: upstream.commit1 }),
    installFiles: V1_INSTALLED,
    provenanceCommit: upstream.commit1,
  });
  const before = await snapshot(installDir);
  const lockPath = path.join(projectRoot, LOCK_FILE_NAME);
  const lockBefore = await fs.readFile(lockPath);
  const commit2 = await upstream.commitV2();
  const warnings = [];

  await assert.rejects(
    () =>
      syncSkill({
        projectRoot,
        skill: buildLock({ repo: upstream.work, commit: upstream.commit1 }).skills[0],
        tmpRoot: childTmp,
        warn: (message) => warnings.push(message),
        persistCommit: async ({ commit }) => {
          assert.equal(commit, commit2);
          throw new Error('simulated lock write failure');
        },
      }),
    /simulated lock write failure/,
  );
  assert.deepEqual(await snapshot(installDir), before);
  assert.deepEqual(await fs.readFile(lockPath), lockBefore);
  assert.deepEqual(warnings, []);
  await assertNoTempArtifacts(projectRoot, childTmp);
});

test('多 entry：单个技能失败回退 pinned，其余技能继续更新；二次运行幂等，STRICT_SYNC 失败退出非 0', async (t) => {
  const tmp = await makeTempDir(t);
  const childTmp = path.join(tmp, 'child-tmp');
  await fs.mkdir(childTmp);
  const upstream = await createUpstreamRepo(tmp);
  const pinnedFailing = 'a'.repeat(40);
  const specs = [
    { name: 'failing-skill', installDir: '.dsh/skills/failing-skill', repo: path.join(tmp, 'missing-repo'), commit: pinnedFailing },
    { name: 'news-aggregator-skill', installDir: '.dsh/skills/news-aggregator-skill', repo: upstream.work, commit: upstream.commit1 },
    { name: 'dailypaper-skills', installDir: '.dsh/skills/dailypaper-skills', repo: upstream.work, commit: upstream.commit1 },
  ];
  const skills = specs.map((spec) => ({
    name: spec.name,
    repo: spec.repo,
    branch: 'main',
    commit: spec.commit,
    installDir: spec.installDir,
    include: [...DEFAULT_INCLUDE],
    exclude: [...DEFAULT_EXCLUDE],
    preserve: [{ path: PROVENANCE_RELPATH, replaceCommit: true }],
    license: { spdx: 'MIT', name: 'MIT License', declaredIn: 'README.md', licenseFile: null },
    purpose: '多技能同步测试',
  }));
  const projectRoot = path.join(tmp, 'project');
  await fs.mkdir(path.join(projectRoot, 'scripts'), { recursive: true });
  await fs.copyFile(UPDATE_SCRIPT, path.join(projectRoot, 'scripts', 'update-skills.mjs'));
  await fs.writeFile(
    path.join(projectRoot, LOCK_FILE_NAME),
    `${JSON.stringify({ version: LOCK_VERSION, tool: TOOL_NAME, skills }, null, 2)}\n`,
    'utf8',
  );
  const dirs = {};
  for (const spec of specs) {
    const dir = path.join(projectRoot, ...spec.installDir.split('/'));
    await fs.mkdir(dir, { recursive: true });
    await writeFiles(dir, V1_INSTALLED);
    await fs.writeFile(path.join(dir, PROVENANCE_RELPATH), provenanceText(spec.commit), 'utf8');
    dirs[spec.name] = dir;
  }
  const failingBefore = await snapshot(dirs['failing-skill']);
  const commit2 = await upstream.commitV2();
  const expectedManaged = expectedV2ManagedFiles();
  const expectedPaths = [...Object.keys(expectedManaged), PROVENANCE_RELPATH].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const expectedNames = specs.map((spec) => spec.name);

  const first = await runCli(projectRoot, { childTmp });
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, /警告：同步 failing-skill 失败/);
  assert.match(first.stderr, /继续使用已提交的本地版本/);
  assert.match(first.stderr, /failing-skill/);
  assert.equal((first.stdout.match(/已更新/g) || []).length, 2);
  assert.ok(first.stdout.includes(upstream.commit1));
  assert.ok(first.stdout.includes(commit2));

  const updatedLock = await loadLock(path.join(projectRoot, LOCK_FILE_NAME));
  assert.equal(updatedLock.version, 2);
  assert.deepEqual(updatedLock.skills.map((skill) => skill.name), expectedNames);
  assert.equal(updatedLock.skills[0].commit, pinnedFailing);
  assert.equal(updatedLock.skills[0].syncedAt, undefined);
  for (const skill of updatedLock.skills.slice(1)) {
    assert.equal(skill.commit, commit2);
    assert.ok(!Number.isNaN(Date.parse(skill.syncedAt)));
    const installed = await snapshot(dirs[skill.name]);
    assert.deepEqual(installed.map((entry) => entry.path), expectedPaths);
    for (const [rel, content] of Object.entries(expectedManaged)) {
      assert.equal(await fs.readFile(path.join(dirs[skill.name], ...rel.split('/')), 'utf8'), content, `${skill.name}:${rel}`);
    }
    assert.ok((await fs.readFile(path.join(dirs[skill.name], PROVENANCE_RELPATH), 'utf8')).includes(commit2));
  }
  assert.deepEqual(await snapshot(dirs['failing-skill']), failingBefore);
  await assertNoTempArtifacts(projectRoot, childTmp, expectedNames);

  // 第二次运行：能更新的两个技能保持“已是最新”，失败项继续回退，不重写文件或 lock。
  const lockBefore = await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME));
  const lockStatBefore = await fs.stat(path.join(projectRoot, LOCK_FILE_NAME));
  const snapshotsBefore = {};
  for (const name of expectedNames) snapshotsBefore[name] = await snapshot(dirs[name]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  const second = await runCli(projectRoot, { childTmp });
  assert.equal(second.code, 0, second.stderr);
  assert.equal((second.stdout.match(/已是最新/g) || []).length, 2);
  assert.match(second.stderr, /failing-skill/);
  for (const name of expectedNames) assert.deepEqual(await snapshot(dirs[name]), snapshotsBefore[name]);
  assert.deepEqual(await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME)), lockBefore);
  assert.equal((await fs.stat(path.join(projectRoot, LOCK_FILE_NAME))).mtimeMs, lockStatBefore.mtimeMs);

  // STRICT_SYNC=1：失败项使退出码非 0，但其他技能与本地版本保持不变。
  const strict = await runCli(projectRoot, { childTmp, extraEnv: { STRICT_SYNC: '1' } });
  assert.notEqual(strict.code, 0);
  assert.match(strict.stderr, /错误：同步 failing-skill 失败/);
  assert.match(strict.stderr, /STRICT_SYNC=1/);
  for (const name of expectedNames) assert.deepEqual(await snapshot(dirs[name]), snapshotsBefore[name]);
  assert.deepEqual(await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME)), lockBefore);
  await assertNoTempArtifacts(projectRoot, childTmp, expectedNames);
});

test('旧版 v1 单技能 lock 可读取，更新后迁移为 v2 并保留同步行为', async (t) => {
  const tmp = await makeTempDir(t);
  const childTmp = path.join(tmp, 'child-tmp');
  await fs.mkdir(childTmp);
  const upstream = await createUpstreamRepo(tmp);
  const { projectRoot, installDir } = await createProject(tmp, {
    lock: buildLock({ repo: upstream.work, commit: upstream.commit1, version: 1 }),
    installFiles: V1_INSTALLED,
    provenanceCommit: upstream.commit1,
  });
  const lockPath = path.join(projectRoot, LOCK_FILE_NAME);
  assert.equal(JSON.parse(await fs.readFile(lockPath, 'utf8')).version, 1);
  const loaded = await loadLock(lockPath);
  assert.equal(loaded.version, 2);
  assert.equal(loaded.skills.length, 1);

  const commit2 = await upstream.commitV2();
  const result = await runCli(projectRoot, { childTmp });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes('已更新'));
  const migrated = JSON.parse(await fs.readFile(lockPath, 'utf8'));
  assert.equal(migrated.version, 2);
  assert.equal(migrated.skills.length, 1);
  assert.equal(migrated.skills[0].name, SKILL_NAME);
  assert.equal(migrated.skills[0].commit, commit2);
  assert.ok((await fs.readFile(path.join(installDir, PROVENANCE_RELPATH), 'utf8')).includes(commit2));
  await assertNoTempArtifacts(projectRoot, childTmp);
});

test('安装目录缺失时按 pinned 提交引导安装且不改写 lock，第二次运行幂等', async (t) => {
  const tmp = await makeTempDir(t);
  const childTmp = path.join(tmp, 'child-tmp');
  await fs.mkdir(childTmp);
  const upstream = await createUpstreamRepo(tmp);
  const projectRoot = path.join(tmp, 'project');
  await fs.mkdir(path.join(projectRoot, 'scripts'), { recursive: true });
  await fs.copyFile(UPDATE_SCRIPT, path.join(projectRoot, 'scripts', 'update-skills.mjs'));
  const lock = buildLock({ repo: upstream.work, commit: upstream.commit1 });
  const lockPath = path.join(projectRoot, LOCK_FILE_NAME);
  await fs.writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  const lockBefore = await fs.readFile(lockPath);
  const lockStatBefore = await fs.stat(lockPath);
  const managedCount = Object.keys(V1_INSTALLED).length;
  const installDir = path.join(projectRoot, ...INSTALL_DIR.split('/'));

  const first = await runCli(projectRoot, { childTmp });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stderr.trim(), '');
  assert.ok(first.stdout.includes(`已安装 ${SKILL_NAME} @ ${upstream.commit1}`));
  assert.ok(first.stdout.includes(`文件数：${managedCount}（上游文件 ${managedCount}，保留 0）`));
  const installed = await snapshot(installDir);
  assert.deepEqual(installed.map((entry) => entry.path), Object.keys(V1_INSTALLED).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.deepEqual(await fs.readFile(lockPath), lockBefore);
  assert.equal((await fs.stat(lockPath)).mtimeMs, lockStatBefore.mtimeMs);
  await assertNoTempArtifacts(projectRoot, childTmp);

  await new Promise((resolve) => setTimeout(resolve, 60));
  const second = await runCli(projectRoot, { childTmp });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.stderr.trim(), '');
  assert.ok(second.stdout.includes('已是最新'));
  assert.ok(second.stdout.includes(`文件数：${managedCount}（上游文件 ${managedCount}，保留 0）`));
  assert.deepEqual(await snapshot(installDir), installed);
  assert.deepEqual(await fs.readFile(lockPath), lockBefore);
  assert.equal((await fs.stat(lockPath)).mtimeMs, lockStatBefore.mtimeMs);
  await assertNoTempArtifacts(projectRoot, childTmp);
});

test('上游文件超过大小限制时拒绝整次更新，保留原目录并清理临时克隆', async (t) => {
  const tmp = await makeTempDir(t);
  const childTmp = path.join(tmp, 'child-tmp');
  await fs.mkdir(childTmp);
  const upstream = await createUpstreamRepo(tmp);
  const { projectRoot, installDir } = await createProject(tmp, {
    lock: buildLock({ repo: upstream.work, commit: upstream.commit1 }),
    installFiles: V1_INSTALLED,
    provenanceCommit: upstream.commit1,
  });
  const before = await snapshot(installDir);
  const lockBefore = await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME));
  await writeFiles(upstream.work, { 'scripts/huge.py': 'x'.repeat(MAX_FILE_BYTES + 1) });
  git(upstream.work, ['add', '-A']);
  git(upstream.work, ['commit', '-m', 'add oversized fixture']);

  const result = await runCli(projectRoot, { childTmp });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /超过单文件大小限制/);
  assert.match(result.stderr, /继续使用已提交的本地版本/);
  assert.deepEqual(await snapshot(installDir), before);
  assert.deepEqual(await fs.readFile(path.join(projectRoot, LOCK_FILE_NAME)), lockBefore);
  await assertNoTempArtifacts(projectRoot, childTmp);
});
