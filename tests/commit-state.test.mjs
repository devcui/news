import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STATE_VERSION,
  commitRawReport,
  commitSeenItems,
  createEmptyState,
  hashKey,
  itemHashes,
  loadSeenState,
  markItemsSeen,
  parseSeenState,
  resolveStatePath,
  saveSeenState,
  serializeSeenState,
} from '../scripts/dedupe.mjs';
import {
  createEmptyVulnState,
  loadVulnState,
  serializeVulnState,
  vulnHashes,
} from '../scripts/vuln-dedupe.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EPOCH = '2026-01-01T00:00:00.000Z';

let sequence = 0;
function makeItem(url, title, sourceId = 'test-source') {
  sequence += 1;
  return {
    sourceId,
    source: sourceId,
    lang: 'en',
    kind: 'article',
    title: title ?? `Distinct Candidate Story Number ${sequence}`,
    url,
    summary: '',
    publishedAt: null,
    heat: '',
  };
}

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'news-dedupe-state-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('state serialization is deterministic, hash-only and strictly validated', async (t) => {
  const dir = await makeTempDir(t);
  const a = hashKey('url:https://example.com/a');
  const b = hashKey('title:a sufficiently informative title');
  const c = hashKey('github:owner/repo');
  const unsorted = {
    version: STATE_VERSION,
    updatedAt: '2026-01-02T03:04:05.000Z',
    seen: {
      [c]: '2026-01-03',
      [a]: '2026-01-01',
      [b]: '2026-01-02',
    },
  };
  const text = serializeSeenState(unsorted);
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed, {
    version: 1,
    updatedAt: '2026-01-02T03:04:05.000Z',
    seen: {
      [a]: '2026-01-01',
      [b]: '2026-01-02',
      [c]: '2026-01-03',
    },
  });
  assert.deepEqual(Object.keys(parsed.seen), [a, b, c].sort());
  assert.equal(serializeSeenState(unsorted), text);
  assert.ok(text.endsWith('\n'));
  assert.ok(!text.includes('example.com'), 'state must not contain URLs');
  assert.ok(!text.includes('informative'), 'state must not contain titles');

  // Round trip through nested directories.
  const statePath = path.join(dir, 'nested', 'state', 'seen.json');
  await saveSeenState(statePath, unsorted);
  assert.equal(await fs.readFile(statePath, 'utf8'), text);
  const loaded = await loadSeenState(statePath);
  assert.deepEqual(loaded, parsed);

  // Offset timestamps are valid ISO input and canonicalize to the same state object.
  const offsetState = parseSeenState(
    JSON.stringify({ version: 1, updatedAt: '2026-01-01T08:00:00+08:00', seen: {} }),
  );
  assert.equal(offsetState.updatedAt, '2026-01-01T08:00:00+08:00');
  assert.deepEqual(offsetState.seen, {});

  const invalidCases = [
    ['not json', /Invalid seen state JSON/],
    ['null', /expected a JSON object/],
    ['[]', /expected a JSON object/],
    [JSON.stringify({ version: 2, updatedAt: EPOCH, seen: {} }), /unsupported version/],
    [JSON.stringify({ version: 1, updatedAt: EPOCH }), /seen must be an object/],
    [JSON.stringify({ version: 1, updatedAt: EPOCH, seen: [] }), /seen must be an object/],
    [JSON.stringify({ version: 1, updatedAt: '1', seen: {} }), /updatedAt must be a valid ISO timestamp/],
    [JSON.stringify({ version: 1, updatedAt: '2026-01-01', seen: {} }), /updatedAt must be a valid ISO timestamp/],
    [
      JSON.stringify({ version: 1, updatedAt: '2026-02-30T00:00:00.000Z', seen: {} }),
      /updatedAt must be a valid ISO timestamp/,
    ],
    [
      JSON.stringify({ version: 1, updatedAt: '2026-01-01T25:00:00.000Z', seen: {} }),
      /updatedAt must be a valid ISO timestamp/,
    ],
    [JSON.stringify({ version: 1, updatedAt: EPOCH, seen: { abc: '2026-01-01' } }), /malformed hash key/],
    [
      JSON.stringify({ version: 1, updatedAt: EPOCH, seen: { [a.toUpperCase()]: '2026-01-01' } }),
      /malformed hash key/,
    ],
    [
      JSON.stringify({ version: 1, updatedAt: EPOCH, seen: { [a]: '2026-02-30' } }),
      /invalid first-seen date/,
    ],
    [
      JSON.stringify({ version: 1, updatedAt: EPOCH, seen: { [a]: '2026-1-2' } }),
      /invalid first-seen date/,
    ],
  ];
  for (const [payload, pattern] of invalidCases) {
    assert.throws(() => parseSeenState(payload), pattern, payload);
  }

  // Missing state fails clearly and is not created. Corrupt state fails and is left untouched.
  const missingPath = path.join(dir, 'missing.json');
  await assert.rejects(() => loadSeenState(missingPath), /Seen state file not found/);
  await assert.rejects(() => fs.access(missingPath));

  const corruptPath = path.join(dir, 'corrupt.json');
  const corruptText = '{"version": 1, "updatedAt": EPOCH, "seen": {';
  await fs.writeFile(corruptPath, corruptText, 'utf8');
  await assert.rejects(() => loadSeenState(corruptPath), /Invalid seen state JSON/);
  assert.equal(await fs.readFile(corruptPath, 'utf8'), corruptText);

  const invalidVersionPath = path.join(dir, 'invalid-version.json');
  const invalidVersionText = JSON.stringify({ version: 2, updatedAt: EPOCH, seen: {} });
  await fs.writeFile(invalidVersionPath, invalidVersionText, 'utf8');
  await assert.rejects(() => loadSeenState(invalidVersionPath), /unsupported version/);
  assert.equal(await fs.readFile(invalidVersionPath, 'utf8'), invalidVersionText);

  // Default resolution used by scripts/commit-state.mjs maps to the checked-in state file.
  assert.equal(resolveStatePath({ env: {}, root: REPO_ROOT }), path.join(REPO_ROOT, 'state', 'seen.json'));
});

test('markItemsSeen records hash keys only, preserves first-seen dates and counts unkeyed items', () => {
  const empty = createEmptyState({ updatedAt: EPOCH });
  assert.deepEqual(empty, { version: 1, updatedAt: EPOCH, seen: {} });

  const f1 = makeItem('https://example.com/f1', 'First Frontier Headline');
  const g1 = makeItem('https://github.com/acme/tool', 'Acme/Tool', 'github-trending');
  const p1 = makeItem('https://arxiv.org/abs/2501.12345v2', 'A Paper Title For Testing', 'arxiv');
  const unkeyed = { url: 'mailto:test@example.com', title: 'tiny' };

  const marked = markItemsSeen(empty, [f1, g1, p1, unkeyed], '2026-01-05');
  const expected = new Set([...itemHashes(f1), ...itemHashes(g1), ...itemHashes(p1)]);
  assert.equal(marked.addedCount, expected.size);
  assert.equal(marked.itemCount, 4);
  assert.equal(marked.unkeyed, 1);
  assert.deepEqual(new Set(Object.keys(marked.state.seen)), expected);
  assert.deepEqual(new Set(marked.addedHashes), expected);
  for (const date of Object.values(marked.state.seen)) assert.equal(date, '2026-01-05');
  assert.deepEqual(empty.seen, {}, 'input state must not be mutated');

  // Same items on a later day add nothing and keep original dates.
  const again = markItemsSeen(marked.state, [f1, g1, p1], '2026-01-06');
  assert.equal(again.addedCount, 0);
  assert.deepEqual(again.state.seen, marked.state.seen);
  assert.equal(again.state.updatedAt, EPOCH);

  // A repost with a new URL but the same informative title only adds the new URL hash.
  const reposted = makeItem('https://mirror.example.net/f1-reprint', 'First Frontier Headline!');
  const later = markItemsSeen(marked.state, [reposted], '2026-01-06');
  const newUrlHash = hashKey('url:https://mirror.example.net/f1-reprint');
  const titleHash = hashKey('title:first frontier headline');
  assert.equal(later.addedCount, 1);
  assert.deepEqual(later.addedHashes, [newUrlHash]);
  assert.equal(later.state.seen[newUrlHash], '2026-01-06');
  assert.equal(later.state.seen[titleHash], '2026-01-05', 'first-seen date must be preserved');
  assert.equal(later.state.updatedAt, EPOCH);

  assert.throws(() => markItemsSeen(empty, [f1], '2026-02-30'), /reportDate must be a valid YYYY-MM-DD date/);
  assert.throws(() => markItemsSeen(empty, [f1], 'not-a-date'), /reportDate must be a valid YYYY-MM-DD date/);
  assert.throws(() => markItemsSeen(empty, 'not-an-array', '2026-01-01'), /items to be an array/);
});

test('commitRawReport marks exactly frontier, githubTop20 and papers, and repeated runs are idempotent', async (t) => {
  const dir = await makeTempDir(t);
  const statePath = path.join(dir, 'state', 'seen.json');
  const rawPath = path.join(dir, 'raw', '2026-01-15', 'raw.json');
  await saveSeenState(statePath, createEmptyState({ updatedAt: EPOCH }));

  const f1 = makeItem('https://example.com/f1', 'First Frontier Headline');
  const f2 = makeItem('https://example.com/f2', 'Second Frontier Headline');
  const g1 = makeItem('https://github.com/acme/one', 'Acme/One', 'github-trending');
  const g2 = makeItem('https://github.com/beta/two', 'Beta/Two', 'github-search');
  const p1 = makeItem('https://huggingface.co/papers/2501.12345', 'A Hugging Face Paper Title', 'hf-papers');
  const droppedByLimit = makeItem('https://example.com/dropped-by-cap', 'Dropped By Cap Headline');
  const filteredSameRun = makeItem('https://example.com/filtered-copy', 'Second Frontier Headline!');
  const filteredSeen = makeItem('https://example.com/already-seen', 'Already Seen Last Week Headline');
  const ignoredCandidate = makeItem('https://example.com/ignored-candidate', 'Ignored Candidate Headline');

  const raw = {
    meta: { reportDate: '2026-01-15', counts: { frontier: 2, githubTop: 2, papers: 1 } },
    sources: [{ sourceId: 'test', ok: true, count: 1 }],
    frontier: [f1, f2],
    githubTop20: [g1, g2],
    papers: [p1],
    // Non-final collections exist in raw.json too; commit-state must ignore them.
    droppedByLimit: [droppedByLimit],
    candidates: [droppedByLimit, filteredSameRun, filteredSeen, ignoredCandidate, f1],
  };
  await fs.mkdir(path.dirname(rawPath), { recursive: true });
  await fs.writeFile(rawPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');

  const finalItems = [f1, f2, g1, g2, p1];
  const expected = new Set(finalItems.flatMap((item) => itemHashes(item)));
  const now = new Date('2026-01-15T06:00:00.000Z');
  const result = await commitRawReport({ rawPath, statePath, reportDate: '2026-01-15', now });

  assert.equal(result.changed, true);
  assert.equal(result.addedCount, expected.size);
  assert.equal(result.totalCount, expected.size);
  assert.equal(result.itemCount, 5);
  assert.equal(result.unkeyed, 0);
  assert.deepEqual(result.counts, { frontier: 2, githubTop20: 2, papers: 1 });
  assert.equal(result.updatedAt, now.toISOString());
  assert.deepEqual(new Set(result.addedHashes), expected);

  const loaded = await loadSeenState(statePath);
  assert.equal(loaded.version, 1);
  assert.equal(loaded.updatedAt, now.toISOString());
  assert.deepEqual(new Set(Object.keys(loaded.seen)), expected);
  for (const date of Object.values(loaded.seen)) assert.equal(date, '2026-01-15');
  for (const item of [droppedByLimit, filteredSeen, ignoredCandidate]) {
    for (const hash of itemHashes(item)) {
      assert.equal(Object.hasOwn(loaded.seen, hash), false, `non-final item was marked: ${item.url}`);
    }
  }
  // A filtered same-run copy shares its title hash with final item f2; only its own
  // unique URL hash must stay unmarked.
  const f2Hashes = new Set(itemHashes(f2));
  for (const hash of itemHashes(filteredSameRun)) {
    if (!f2Hashes.has(hash)) {
      assert.equal(Object.hasOwn(loaded.seen, hash), false, 'non-final URL hash was marked');
    }
  }
  const stateText = await fs.readFile(statePath, 'utf8');
  for (const forbidden of ['https://', 'Frontier', 'GitHub', 'Paper Title']) {
    assert.equal(stateText.includes(forbidden), false, `state leaked text: ${forbidden}`);
  }

  // Second run on the same day: zero new keys, identical bytes including updatedAt.
  const second = await commitRawReport({
    rawPath,
    statePath,
    reportDate: '2026-01-15',
    now: new Date('2026-01-15T09:30:00.000Z'),
  });
  assert.equal(second.changed, false);
  assert.equal(second.addedCount, 0);
  assert.equal(second.totalCount, expected.size);
  assert.equal(second.updatedAt, now.toISOString());
  assert.deepEqual(second.addedHashes, []);
  assert.equal(await fs.readFile(statePath, 'utf8'), stateText);

  // Re-running on a later day with the same raw report is also a no-op.
  const third = await commitRawReport({
    rawPath,
    statePath,
    reportDate: '2026-01-16',
    now: new Date('2026-01-16T00:00:00.000Z'),
  });
  assert.equal(third.changed, false);
  assert.equal(third.addedCount, 0);
  assert.equal(await fs.readFile(statePath, 'utf8'), stateText);

  // A genuinely new final item on the next day is added with the new date; old dates stay.
  const f3 = makeItem('https://example.com/f3', 'Third Frontier Headline', 'feed');
  const nextRaw = { ...raw, frontier: [f1, f2, f3] };
  await fs.writeFile(rawPath, `${JSON.stringify(nextRaw, null, 2)}\n`, 'utf8');
  const day2Now = new Date('2026-01-16T07:00:00.000Z');
  const day2 = await commitRawReport({ rawPath, statePath, reportDate: '2026-01-16', now: day2Now });
  const f3Hashes = itemHashes(f3);
  assert.equal(day2.changed, true);
  assert.equal(day2.addedCount, f3Hashes.length);
  assert.equal(day2.totalCount, expected.size + f3Hashes.length);
  assert.deepEqual(day2.counts, { frontier: 3, githubTop20: 2, papers: 1 });
  const loaded2 = await loadSeenState(statePath);
  assert.equal(loaded2.updatedAt, day2Now.toISOString());
  for (const hash of expected) assert.equal(loaded2.seen[hash], '2026-01-15');
  for (const hash of f3Hashes) assert.equal(loaded2.seen[hash], '2026-01-16');
  const day2StateText = await fs.readFile(statePath, 'utf8');

  // Failure paths must not modify or recreate the state.
  const missingRaw = path.join(dir, 'raw', 'missing', 'raw.json');
  await assert.rejects(
    () => commitRawReport({ rawPath: missingRaw, statePath, reportDate: '2026-01-17', now }),
    /Raw report not found/,
  );
  assert.equal(await fs.readFile(statePath, 'utf8'), day2StateText);

  const invalidRaw = path.join(dir, 'raw', 'invalid', 'raw.json');
  await fs.mkdir(path.dirname(invalidRaw), { recursive: true });
  await fs.writeFile(invalidRaw, JSON.stringify({ frontier: [], githubTop20: [] }), 'utf8');
  await assert.rejects(
    () => commitRawReport({ rawPath: invalidRaw, statePath, reportDate: '2026-01-17', now }),
    /"papers" must be an array/,
  );
  assert.equal(await fs.readFile(statePath, 'utf8'), day2StateText);

  const missingState = path.join(dir, 'state', 'does-not-exist.json');
  await assert.rejects(
    () => commitRawReport({ rawPath, statePath: missingState, reportDate: '2026-01-17', now }),
    /Seen state file not found/,
  );
  await assert.rejects(() => fs.access(missingState), 'commit must never silently create an empty state');

  await assert.rejects(
    () => commitRawReport({ rawPath, statePath, reportDate: '2026-02-30', now }),
    /reportDate must be a valid YYYY-MM-DD date/,
  );
  assert.equal(await fs.readFile(statePath, 'utf8'), day2StateText);
});

test('commitSeenItems counts duplicate items once and reports unkeyed items', async (t) => {
  const dir = await makeTempDir(t);
  const statePath = path.join(dir, 'state.json');
  await saveSeenState(statePath, createEmptyState({ updatedAt: EPOCH }));
  const f1 = makeItem('https://example.com/dup-item', 'A Duplicated Final Item Headline');
  const unkeyed = { url: 'not-a-url', title: 'tiny' };
  const now = new Date('2026-01-20T01:02:03.000Z');
  const result = await commitSeenItems({
    statePath,
    items: [f1, { ...f1 }, unkeyed],
    reportDate: '2026-01-20',
    now,
  });
  const f1Hashes = itemHashes(f1);
  assert.equal(result.changed, true);
  assert.equal(result.itemCount, 3);
  assert.equal(result.unkeyed, 1);
  assert.equal(result.addedCount, f1Hashes.length);
  assert.equal(result.totalCount, f1Hashes.length);
  assert.equal(result.updatedAt, now.toISOString());

  // Another identical call reports no new keys and leaves bytes unchanged.
  const bytes = await fs.readFile(statePath, 'utf8');
  const repeat = await commitSeenItems({ statePath, items: [f1], reportDate: '2026-01-21', now });
  assert.equal(repeat.changed, false);
  assert.equal(repeat.addedCount, 0);
  assert.equal(repeat.totalCount, f1Hashes.length);
  assert.equal(await fs.readFile(statePath, 'utf8'), bytes);
});

test('commit-state CLI marks final raw and vuln items, is idempotent and fails clearly on bad state/date/inputs', async (t) => {
  const dir = await makeTempDir(t);
  const tempRoot = path.join(dir, 'repo');
  const scriptsDir = path.join(tempRoot, 'scripts');
  await fs.mkdir(scriptsDir, { recursive: true });
  await fs.copyFile(path.join(REPO_ROOT, 'scripts', 'dedupe.mjs'), path.join(scriptsDir, 'dedupe.mjs'));
  await fs.copyFile(
    path.join(REPO_ROOT, 'scripts', 'vuln-dedupe.mjs'),
    path.join(scriptsDir, 'vuln-dedupe.mjs'),
  );
  await fs.copyFile(
    path.join(REPO_ROOT, 'scripts', 'commit-state.mjs'),
    path.join(scriptsDir, 'commit-state.mjs'),
  );

  const reportDate = '2026-02-01';
  const rawPath = path.join(tempRoot, 'raw', reportDate, 'raw.json');
  const vulnRawPath = path.join(tempRoot, 'raw', reportDate, 'vulns.json');
  const statePath = path.join(tempRoot, 'state', 'seen.json');
  const vulnStatePath = path.join(tempRoot, 'state', 'vuln-seen.json');
  await fs.mkdir(path.dirname(rawPath), { recursive: true });
  await saveSeenState(statePath, createEmptyState({ updatedAt: EPOCH }));
  await fs.writeFile(vulnStatePath, serializeVulnState(createEmptyVulnState()), 'utf8');

  const f1 = makeItem('https://example.com/cli-f1', 'CLI Frontier Story One');
  const f2 = makeItem('https://example.com/cli-f2', 'CLI Frontier Story Two');
  const g1 = makeItem('https://github.com/cli-org/repo-one', 'CLI/Repo-One', 'github-trending');
  const g2 = makeItem('https://github.com/cli-org/repo-two', 'CLI/Repo-Two', 'github-search');
  const p1 = makeItem('https://arxiv.org/abs/2502.00001', 'CLI Paper Story One', 'arxiv');
  const dropped = makeItem('https://example.com/cli-dropped', 'CLI Dropped By Limit Story');
  const v1 = {
    id: 'v1',
    cveId: 'CVE-2026-10001',
    ghsaId: 'GHSA-aaaa-bbbb-cccc',
    title: 'Critical CLI Vulnerability One',
    advisoryUrl: 'https://example.com/advisory/cli-one',
  };
  const v2 = {
    id: 'v2',
    cveId: 'CVE-2026-10002',
    title: 'High CLI Vulnerability Two',
    advisoryUrl: 'https://example.com/advisory/cli-two',
  };
  const vDropped = {
    id: 'v-drop',
    cveId: 'CVE-2026-19999',
    title: 'Dropped Vulnerability Item Never Sent',
    advisoryUrl: 'https://example.com/advisory/cli-dropped',
  };
  await fs.writeFile(
    rawPath,
    JSON.stringify({
      meta: { reportDate },
      frontier: [f1, f2],
      githubTop20: [g1, g2],
      papers: [p1],
      droppedByLimit: [dropped],
    }),
    'utf8',
  );
  await fs.writeFile(
    vulnRawPath,
    JSON.stringify({
      meta: { reportDate, targetN: 2, counts: { vulns: 2, candidates: 3, kev: 1, nvd: 2, ghsa: 0 } },
      vulns: [v1, v2],
      candidates: [vDropped],
    }),
    'utf8',
  );

  const expected = new Set([f1, f2, g1, g2, p1].flatMap((item) => itemHashes(item)));
  const expectedVuln = new Set([...vulnHashes(v1), ...vulnHashes(v2)]);
  const script = path.join(scriptsDir, 'commit-state.mjs');
  const runCli = (overrides = {}) =>
    spawnSync(process.execPath, [script], {
      cwd: tempRoot,
      env: {
        ...process.env,
        REPORT_DATE: reportDate,
        NEWS_STATE_FILE: '',
        NEWS_VULN_STATE_FILE: '',
        ...overrides,
      },
      encoding: 'utf8',
      timeout: 30000,
    });
  const env = { REPORT_DATE: reportDate, NEWS_STATE_FILE: statePath, NEWS_VULN_STATE_FILE: vulnStatePath };

  const first = runCli(env);
  assert.equal(first.status, 0, `stderr: ${first.stderr}\nstdout: ${first.stdout}`);
  assert.match(first.stdout, new RegExp(`\\[commit-state\\] ${reportDate}: addedKeys=${expected.size} totalKeys=${expected.size} `));
  assert.match(first.stdout, /items=5 unkeyed=0 counts=frontier:2,githubTop20:2,papers:1 /);
  assert.ok(first.stdout.includes(`state=${statePath}`));
  assert.ok(!first.stdout.includes('unchanged'));
  assert.ok(
    first.stdout.includes(
      `[commit-state] vulns ${reportDate}: addedKeys=${expectedVuln.size} totalKeys=${expectedVuln.size} items=2 state=${vulnStatePath}`,
    ),
    first.stdout,
  );
  assert.equal(first.stdout.trim().split(/\r?\n/).length, 2, 'main and vuln results are logged as two lines');
  const firstState = await loadSeenState(statePath);
  assert.deepEqual(new Set(Object.keys(firstState.seen)), expected);
  for (const date of Object.values(firstState.seen)) assert.equal(date, reportDate);
  for (const hash of itemHashes(dropped)) assert.equal(Object.hasOwn(firstState.seen, hash), false);
  const stateBytes = await fs.readFile(statePath, 'utf8');
  const firstVulnState = await loadVulnState(vulnStatePath);
  assert.deepEqual(new Set(Object.keys(firstVulnState.seen)), expectedVuln);
  for (const date of Object.values(firstVulnState.seen)) assert.equal(date, reportDate);
  for (const hash of vulnHashes(vDropped)) {
    assert.equal(Object.hasOwn(firstVulnState.seen, hash), false, 'candidate dropped from vuln raw must not be marked');
  }
  const vulnStateBytes = await fs.readFile(vulnStatePath, 'utf8');

  // Second identical CLI run: no new keys in either state, no rewrites, both report "unchanged".
  const second = runCli(env);
  assert.equal(second.status, 0, `stderr: ${second.stderr}\nstdout: ${second.stdout}`);
  assert.match(second.stdout, new RegExp(`\\[commit-state\\] ${reportDate}: addedKeys=0 totalKeys=${expected.size} `));
  assert.match(second.stdout, / unchanged /);
  assert.ok(
    second.stdout.includes(
      `[commit-state] vulns ${reportDate}: addedKeys=0 totalKeys=${expectedVuln.size} items=2 unchanged state=${vulnStatePath}`,
    ),
    second.stdout,
  );
  assert.equal(await fs.readFile(statePath, 'utf8'), stateBytes);
  assert.equal(await fs.readFile(vulnStatePath, 'utf8'), vulnStateBytes);

  // Empty env overrides fall back to state/seen.json and state/vuln-seen.json under the repo root.
  const defaultRun = runCli({});
  assert.equal(defaultRun.status, 0, `stderr: ${defaultRun.stderr}\nstdout: ${defaultRun.stdout}`);
  assert.match(defaultRun.stdout, /addedKeys=0 /);
  assert.ok(defaultRun.stdout.includes(`state=${statePath}`));
  assert.ok(defaultRun.stdout.includes(`state=${vulnStatePath}`));
  assert.match(defaultRun.stdout, new RegExp(`vulns ${reportDate}: addedKeys=0 totalKeys=${expectedVuln.size} items=2 unchanged `));

  // Relative env overrides resolve from cwd for both states.
  const altMain = path.join(tempRoot, 'alt', 'main.json');
  const altVuln = path.join(tempRoot, 'alt', 'vuln.json');
  await fs.mkdir(path.dirname(altMain), { recursive: true });
  await fs.copyFile(statePath, altMain);
  await fs.copyFile(vulnStatePath, altVuln);
  const relativeRun = runCli({ NEWS_STATE_FILE: 'alt/main.json', NEWS_VULN_STATE_FILE: 'alt/vuln.json' });
  assert.equal(relativeRun.status, 0, `stderr: ${relativeRun.stderr}\nstdout: ${relativeRun.stdout}`);
  assert.ok(
    relativeRun.stdout.includes(
      `[commit-state] ${reportDate}: addedKeys=0 totalKeys=${expected.size} items=5 unkeyed=0 unchanged counts=frontier:2,githubTop20:2,papers:1 state=${altMain}`,
    ),
    relativeRun.stdout,
  );
  assert.ok(
    relativeRun.stdout.includes(
      `[commit-state] vulns ${reportDate}: addedKeys=0 totalKeys=${expectedVuln.size} items=2 unchanged state=${altVuln}`,
    ),
    relativeRun.stdout,
  );
  assert.equal(await fs.readFile(altMain, 'utf8'), stateBytes);
  assert.equal(await fs.readFile(altVuln, 'utf8'), vulnStateBytes);

  // Missing main state: fatal, file is not created, neither state is modified.
  const missingStatePath = path.join(tempRoot, 'state', 'missing.json');
  const missingState = runCli({ NEWS_STATE_FILE: missingStatePath, NEWS_VULN_STATE_FILE: vulnStatePath });
  assert.equal(missingState.status, 1);
  assert.match(missingState.stderr, /\[commit-state\] fatal: Seen state file not found/);
  await assert.rejects(() => fs.access(missingStatePath));
  assert.equal(await fs.readFile(statePath, 'utf8'), stateBytes);
  assert.equal(await fs.readFile(vulnStatePath, 'utf8'), vulnStateBytes);

  // Invalid calendar date: fatal before touching either state.
  const badDate = runCli({ REPORT_DATE: '2026-02-30', NEWS_STATE_FILE: statePath, NEWS_VULN_STATE_FILE: vulnStatePath });
  assert.equal(badDate.status, 1);
  assert.match(badDate.stderr, /\[commit-state\] fatal: REPORT_DATE is not a valid calendar date: 2026-02-30/);
  assert.equal(await fs.readFile(statePath, 'utf8'), stateBytes);
  assert.equal(await fs.readFile(vulnStatePath, 'utf8'), vulnStateBytes);

  // Day 2: a broken/missing vulnerability state must stop the run during preflight,
  // before the main state is committed for the new main raw items.
  const day2Date = '2026-02-02';
  const day2RawPath = path.join(tempRoot, 'raw', day2Date, 'raw.json');
  const day2VulnRawPath = path.join(tempRoot, 'raw', day2Date, 'vulns.json');
  await fs.mkdir(path.dirname(day2RawPath), { recursive: true });
  const fNew = makeItem('https://example.com/cli-day2-new', 'CLI Day Two New Frontier Story');
  const vNew = {
    id: 'v-new',
    cveId: 'CVE-2026-10003',
    title: 'New Day Two Vulnerability Item',
    advisoryUrl: 'https://example.com/advisory/day2-new',
  };
  await fs.writeFile(
    day2RawPath,
    JSON.stringify({ meta: { reportDate: day2Date }, frontier: [fNew], githubTop20: [], papers: [] }),
    'utf8',
  );
  await fs.writeFile(
    day2VulnRawPath,
    JSON.stringify({ meta: { reportDate: day2Date, targetN: 1, counts: { vulns: 1 } }, vulns: [vNew] }),
    'utf8',
  );
  const missingVulnStatePath = path.join(tempRoot, 'state', 'missing-vuln.json');
  const missingVulnState = runCli({
    REPORT_DATE: day2Date,
    NEWS_STATE_FILE: statePath,
    NEWS_VULN_STATE_FILE: missingVulnStatePath,
  });
  assert.equal(missingVulnState.status, 1);
  assert.match(missingVulnState.stderr, /\[commit-state\] fatal: Vuln state file not found/);
  await assert.rejects(() => fs.access(missingVulnStatePath));
  assert.equal(await fs.readFile(statePath, 'utf8'), stateBytes, 'main state must not be committed when vuln preflight fails');
  assert.equal(await fs.readFile(vulnStatePath, 'utf8'), vulnStateBytes);

  // Day 2 succeeds once the vulnerability state is valid: both states add only the new keys.
  const day2 = runCli({ REPORT_DATE: day2Date, NEWS_STATE_FILE: statePath, NEWS_VULN_STATE_FILE: vulnStatePath });
  assert.equal(day2.status, 0, `stderr: ${day2.stderr}\nstdout: ${day2.stdout}`);
  const fNewHashes = itemHashes(fNew);
  const vNewHashes = vulnHashes(vNew);
  assert.ok(
    day2.stdout.includes(
      `[commit-state] ${day2Date}: addedKeys=${fNewHashes.length} totalKeys=${expected.size + fNewHashes.length} items=1 unkeyed=0 counts=frontier:1,githubTop20:0,papers:0 state=${statePath}`,
    ),
    day2.stdout,
  );
  assert.ok(
    day2.stdout.includes(
      `[commit-state] vulns ${day2Date}: addedKeys=${vNewHashes.length} totalKeys=${expectedVuln.size + vNewHashes.length} items=1 state=${vulnStatePath}`,
    ),
    day2.stdout,
  );
  const day2Main = await loadSeenState(statePath);
  for (const hash of expected) assert.equal(day2Main.seen[hash], reportDate);
  for (const hash of fNewHashes) assert.equal(day2Main.seen[hash], day2Date);
  const day2Vuln = await loadVulnState(vulnStatePath);
  for (const hash of expectedVuln) assert.equal(day2Vuln.seen[hash], reportDate);
  for (const hash of vNewHashes) assert.equal(day2Vuln.seen[hash], day2Date);
  const day2StateBytes = await fs.readFile(statePath, 'utf8');
  const day2VulnBytes = await fs.readFile(vulnStatePath, 'utf8');

  // Day 3 raw main exists but vulns.json is missing: preflight fails and neither state changes.
  const day3Date = '2026-02-03';
  const day3RawPath = path.join(tempRoot, 'raw', day3Date, 'raw.json');
  await fs.mkdir(path.dirname(day3RawPath), { recursive: true });
  await fs.writeFile(
    day3RawPath,
    JSON.stringify({
      meta: { reportDate: day3Date },
      frontier: [makeItem('https://example.com/cli-day3-new', 'CLI Day Three New Frontier Story')],
      githubTop20: [],
      papers: [],
    }),
    'utf8',
  );
  const missingVulnRaw = runCli({
    REPORT_DATE: day3Date,
    NEWS_STATE_FILE: statePath,
    NEWS_VULN_STATE_FILE: vulnStatePath,
  });
  assert.equal(missingVulnRaw.status, 1);
  assert.match(missingVulnRaw.stderr, /\[commit-state\] fatal: Vulnerability raw report not found/);
  assert.equal(await fs.readFile(statePath, 'utf8'), day2StateBytes);
  assert.equal(await fs.readFile(vulnStatePath, 'utf8'), day2VulnBytes);
});
