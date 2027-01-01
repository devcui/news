import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_VULN_STATE_FILE,
  HASH_HEX_LENGTH,
  VULN_KEY_NAMESPACE,
  commitVulnReport,
  compareVulnPriority,
  createEmptyVulnState,
  filterNewVulns,
  hashVulnKey,
  loadVulnState,
  markVulnsSeen,
  normalizeVulnUrl,
  parse,
  parseVulnState,
  readVulnRawReport,
  resolveVulnStatePath,
  save,
  saveVulnState,
  serializeVulnState,
  validateVulnState,
  vulnHashes,
  vulnKeys,
} from '../scripts/vuln-dedupe.mjs';
import { hashKey } from '../scripts/dedupe.mjs';

const REPORT_DATE = '2026-12-30';

function vuln(overrides = {}) {
  return {
    id: 'CVE-2026-1000',
    cveId: 'CVE-2026-1000',
    ghsaId: '',
    aliases: [],
    title: 'Example Remote Code Execution',
    advisoryUrl: 'https://example.com/advisory/CVE-2026-1000',
    url: 'https://example.com/advisory/CVE-2026-1000',
    publishedAt: '2026-12-28T00:00:00.000Z',
    severity: { level: 'HIGH', score: 8.0, vector: '', source: 'nvd' },
    kev: null,
    knownExploited: null,
    affected: [{ vendor: 'acme', product: 'widget', ecosystem: '', versions: '1.0', patchedVersions: '' }],
    references: [],
    remediation: '',
    ...overrides,
  };
}

async function makeTemp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'news-vuln-dedupe-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function writeRaw(rawPath, raw) {
  await fs.mkdir(path.dirname(rawPath), { recursive: true });
  await fs.writeFile(rawPath, JSON.stringify(raw, null, 2), 'utf8');
}

function rawReport(vulns, extraMeta = {}) {
  const gate = new Set();
  const keys = [];
  for (const item of vulns) {
    for (const key of vulnHashes(item)) {
      if (!gate.has(key)) {
        gate.add(key);
        keys.push(key);
      }
    }
  }
  return {
    schemaVersion: 1,
    meta: {
      reportDate: REPORT_DATE,
      target: 50,
      targetN: vulns.length,
      counts: { vulns: vulns.length, candidates: 10, kev: 2, nvd: 5, ghsa: 3 },
      ...extraMeta,
    },
    vulns,
  };
}

// ---------------------------------------------------------------------------
// Fingerprints
// ---------------------------------------------------------------------------

test('constants: DEFAULT_VULN_STATE_FILE and hash namespace compatibility with main state', () => {
  assert.equal(DEFAULT_VULN_STATE_FILE, 'state/vuln-seen.json');
  assert.equal(VULN_KEY_NAMESPACE, 'vuln:');
  assert.equal(HASH_HEX_LENGTH, 32);
  const key = 'cve:CVE-2026-1234';
  const hash = hashVulnKey(key);
  assert.match(hash, /^[0-9a-f]{32}$/);
  assert.equal(hash, hashKey(`vuln:${key}`));
  assert.notEqual(hash, hashKey(key), 'vuln hashes must not collide with main-state hashes');
  assert.notEqual(hashVulnKey(key), hashVulnKey('cve:CVE-2026-1235'));
});

test('normalizeVulnUrl: canonical advisory URL strips tracking/fragments/credentials and sorts query params', () => {
  assert.equal(
    normalizeVulnUrl('HTTPS://WWW.Example.com:443/advisory//?utm_source=x&b=2&a=1&fbclid=z#section'),
    'https://example.com/advisory?a=1&b=2',
  );
  assert.equal(normalizeVulnUrl('https://user:pass@WWW.Example.com./path/?ref=news'), 'https://example.com/path');
  assert.equal(normalizeVulnUrl('https://example.com/'), 'https://example.com');
  assert.equal(normalizeVulnUrl('https://example.com/advisory?id=1&id=2'), 'https://example.com/advisory?id=1&id=2');
  assert.equal(normalizeVulnUrl('ftp://example.com/x'), '');
  assert.equal(normalizeVulnUrl('not a url'), '');
  assert.equal(normalizeVulnUrl(''), '');
  assert.equal(normalizeVulnUrl(null), '');
  assert.equal(normalizeVulnUrl(undefined), '');
  assert.equal(
    normalizeVulnUrl('https://github.com/advisories/GHSA-aaaa-bbbb-cccc?utm_medium=rss'),
    'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
  );
});

test('vulnKeys: fully lowercase normalized keys for CVE, GHSA, aliases, advisory URL and informative titles', () => {
  const item = vuln({
    cveId: 'cve-2026-1111',
    ghsaId: 'ghsa-abcd-efgh-ijkl',
    aliases: ['CVE-2026-2222', 'GHSA-1111-2222-3333', 'Custom Alias'],
    advisoryUrl: 'https://WWW.Example.com/advisory/?utm_medium=email&id=7',
    title: 'Remote Code Execution in Foo Server',
  });
  const keys = vulnKeys(item);
  for (const key of keys) assert.equal(key, key.toLowerCase(), `key must be lowercase: ${key}`);
  assert.ok(keys.includes('cve:CVE-2026-1111'.toLowerCase()));
  assert.ok(keys.includes('ghsa:GHSA-ABCD-EFGH-IJKL'.toLowerCase()));
  assert.ok(keys.includes('cve:CVE-2026-2222'.toLowerCase()));
  assert.ok(keys.includes('ghsa:GHSA-1111-2222-3333'.toLowerCase()));
  assert.ok(keys.includes('alias:custom alias'));
  assert.ok(keys.includes('url:https://example.com/advisory?id=7'));
  assert.ok(keys.includes('title:remote code execution in foo server'));
  assert.equal(new Set(keys).size, keys.length, 'keys must be unique');

  // Different input casing and tracking parameters produce identical keys.
  const reordered = vuln({
    cveId: 'CVE-2026-1111',
    ghsaId: 'GHSA-ABCD-EFGH-IJKL',
    aliases: ['cve-2026-2222', 'ghsa-1111-2222-3333', '  custom   alias '],
    advisoryUrl: 'https://example.com/advisory/?id=7&utm_source=other#frag',
    title: 'remote code execution in FOO server!',
  });
  assert.deepEqual(vulnKeys(reordered).sort(), keys.slice().sort());

  // Short titles are not informative enough to fingerprint.
  assert.ok(!vulnKeys({ cveId: 'CVE-2026-0001', title: 'RCE' }).some((key) => key.startsWith('title:')));
  // Explicit dedupeKeys are normalized and merged.
  assert.ok(vulnKeys({ dedupeKeys: ['CVE-2026-9999', 'https://Example.com/x/'] }).includes('cve:cve-2026-9999'));
  assert.ok(vulnKeys({ dedupeKeys: ['CVE-2026-9999', 'https://Example.com/x/'] }).includes('url:https://example.com/x'));
  // Title keys use the same idempotent normalization as the main dedupe path.
  const rawCombiningTitle = 'İ\u0327AΑΟi\u00a0 remote code execution';
  const normalizedCombiningTitle = 'i\u0327\u0307aαοi remote code execution';
  assert.deepEqual(vulnKeys({ title: rawCombiningTitle }), [`title:${normalizedCombiningTitle}`]);
  assert.deepEqual(vulnKeys({ title: rawCombiningTitle }), vulnKeys({ title: normalizedCombiningTitle }));
  // Alias tokens use the same idempotent path.
  const rawCombiningAlias = 'İ\u0327AΑΟi\u00a0X';
  const normalizedCombiningAlias = 'i\u0327\u0307aαοi x';
  assert.ok(vulnKeys({ aliases: [rawCombiningAlias] }).includes(`alias:${normalizedCombiningAlias}`));
  assert.deepEqual(vulnKeys({ aliases: [rawCombiningAlias] }), vulnKeys({ aliases: [normalizedCombiningAlias] }));
  assert.deepEqual(vulnKeys(null), []);
  assert.deepEqual(vulnKeys('not-an-object'), []);
  assert.deepEqual(vulnKeys({}), []);

  // An item with only cveId still gets a key; no bogus 'title:' for empty titles.
  assert.deepEqual(vulnKeys({ cveId: 'CVE-2026-3333', title: '' }), ['cve:cve-2026-3333']);
  // Alias-only items are still dedupable through the alias key.
  assert.deepEqual(vulnKeys({ aliases: ['Some-Alias'] }), ['alias:some-alias']);
  // Non-HTTP advisory URLs are ignored for the URL key.
  assert.ok(!vulnKeys({ advisoryUrl: 'javascript:alert(1)', cveId: 'CVE-2026-4444' }).some((key) => key.startsWith('url:')));
  // The `url` fallback is used only when advisoryUrl is absent/unusable.
  assert.ok(vulnKeys({ url: 'https://example.com/fallback' }).includes('url:https://example.com/fallback'));
});

test('vulnHashes: unique stable hashes of namespaced keys', () => {
  const item = vuln();
  const keys = vulnKeys(item);
  const hashes = vulnHashes(item);
  assert.equal(hashes.length, keys.length);
  assert.deepEqual(hashes, keys.map((key) => hashVulnKey(key)));
  assert.equal(new Set(hashes).size, hashes.length);
  assert.deepEqual(vulnHashes(item), hashes);
  assert.deepEqual(vulnHashes({}), []);
  assert.deepEqual(vulnHashes(null), []);
});

// ---------------------------------------------------------------------------
// State validation, loading, saving
// ---------------------------------------------------------------------------

test('createEmptyVulnState / validateVulnState: strict structural validation', () => {
  assert.deepEqual(createEmptyVulnState(), { version: 1, updatedAt: null, seen: {} });
  const stamp = '2026-12-30T16:00:00.000Z';
  assert.deepEqual(createEmptyVulnState({ updatedAt: stamp }), { version: 1, updatedAt: stamp, seen: {} });

  const valid = { version: 1, updatedAt: stamp, seen: { [hashVulnKey('cve:CVE-2026-0001')]: '2026-12-30' } };
  assert.deepEqual(validateVulnState(valid), valid);
  assert.deepEqual(validateVulnState({ ...valid, extra: 'dropped' }), valid, 'unknown top-level fields are dropped');
  // Offsets and fractional seconds are valid ISO timestamps.
  assert.doesNotThrow(() => validateVulnState({ version: 1, updatedAt: '2026-12-30T23:59:59+08:00', seen: {} }));
  assert.doesNotThrow(() => validateVulnState({ version: 1, updatedAt: '2026-12-30T23:59:59.123456Z', seen: {} }));

  const bad = [
    [null, /JSON object/],
    [[], /JSON object/],
    [{ version: 2, updatedAt: null, seen: {} }, /unsupported version/],
    [{ updatedAt: null, seen: {} }, /unsupported version/],
    [{ version: 1, updatedAt: null, seen: [] }, /seen must be an object/],
    [{ version: 1, updatedAt: null, seen: null }, /seen must be an object/],
    [{ version: 1, updatedAt: null, seen: { abc: '2026-12-30' } }, /malformed hash key/],
    [{ version: 1, updatedAt: null, seen: { [hashVulnKey('x')]: '2026-12-30' } }, /updatedAt may be null only when seen is empty/],
    [{ version: 1, updatedAt: null, seen: { [hashVulnKey('x')]: '2026-02-30' } }, /invalid first-seen date/],
    [{ version: 1, updatedAt: 'not-a-date', seen: {} }, /updatedAt must be a valid ISO timestamp/],
    [{ version: 1, updatedAt: '2026-12-30', seen: {} }, /updatedAt must be a valid ISO timestamp/],
    [{ version: 1, updatedAt: 123, seen: {} }, /updatedAt must be a valid ISO timestamp/],
    [{ version: 1, updatedAt: null, seen: { ZZZZ: '2026-12-30' } }, /malformed hash key/],
  ];
  for (const [value, pattern] of bad) {
    assert.throws(() => validateVulnState(value), pattern, JSON.stringify(value));
  }
});

test('parseVulnState / parse: parses valid JSON and rejects corrupt text with descriptive errors', () => {
  const state = { version: 1, updatedAt: null, seen: {} };
  assert.deepEqual(parseVulnState(JSON.stringify(state), 'fixture'), state);
  assert.deepEqual(parse(JSON.stringify(state)), state);
  assert.throws(() => parseVulnState('{broken', 'fixture'), /Invalid vuln state JSON in fixture:/);
  assert.throws(() => parseVulnState('[]', 'fixture'), /JSON object/);
  assert.throws(() => parseVulnState('null', 'fixture'), /JSON object/);
  assert.throws(() => parseVulnState('{"version":1,"updatedAt":null,"seen":{"1234":"2026-12-30"}}'), /malformed hash key/);
});

test('loadVulnState: missing is fatal by default, empty state only with allowMissing, corruption always fatal', async (t) => {
  const dir = await makeTemp(t);
  const statePath = path.join(dir, 'state', 'vuln-seen.json');

  await assert.rejects(() => loadVulnState(statePath), /Vuln state file not found/);
  assert.deepEqual(await loadVulnState(statePath, { allowMissing: true }), { version: 1, updatedAt: null, seen: {} });

  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const corrupt = '{"version":1,"updatedAt":null,"seen":';
  await fs.writeFile(statePath, corrupt, 'utf8');
  await assert.rejects(() => loadVulnState(statePath), /Invalid vuln state JSON/);
  await assert.rejects(() => loadVulnState(statePath, { allowMissing: true }), /Invalid vuln state JSON/);
  assert.equal(await fs.readFile(statePath, 'utf8'), corrupt, 'corrupt state must never be overwritten or reset');

  const hash = hashVulnKey('cve:CVE-2026-0001');
  const valid = { version: 1, updatedAt: '2026-12-30T16:00:00.000Z', seen: { [hash]: '2026-12-30' } };
  await fs.writeFile(statePath, JSON.stringify(valid), 'utf8');
  assert.deepEqual(await loadVulnState(statePath), valid);

  await assert.rejects(() => loadVulnState(''), /requires a state file path/);
  await assert.rejects(() => loadVulnState(null), /requires a state file path/);
});

test('saveVulnState / save: deterministic serialization, creates directories, auto-fills updatedAt, never writes invalid state', async (t) => {
  const dir = await makeTemp(t);
  const statePath = path.join(dir, 'nested', 'deep', 'vuln-seen.json');
  const a = hashVulnKey('cve:CVE-2026-0002');
  const b = hashVulnKey('cve:CVE-2026-0001');
  const state = { version: 1, updatedAt: '2026-12-30T16:00:00.000Z', seen: { [b]: '2026-12-29', [a]: '2026-12-30' } };
  await save(statePath, state);
  const text = await fs.readFile(statePath, 'utf8');
  assert.ok(text.endsWith('\n'));
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed.seen), [b, a].sort(), 'seen hashes are sorted');
  assert.deepEqual(parsed, state);
  assert.deepEqual((await fs.readdir(path.dirname(statePath))).filter((name) => name.includes('.tmp')), []);
  assert.deepEqual(parseVulnState(text), state);

  // Deterministic: serializing the same state twice yields identical text.
  assert.equal(serializeVulnState(state), serializeVulnState(state));
  assert.equal(serializeVulnState({ version: 1, updatedAt: null, seen: {} }), '{\n  "version": 1,\n  "updatedAt": null,\n  "seen": {}\n}\n');

  // updatedAt: null with entries is auto-filled rather than writing an invalid state.
  const autoPath = path.join(dir, 'auto.json');
  await saveVulnState(autoPath, { version: 1, updatedAt: null, seen: { [a]: '2026-12-30' } });
  const auto = await loadVulnState(autoPath);
  assert.equal(auto.seen[a], '2026-12-30');
  assert.match(auto.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  // An invalid state throws before touching an existing file.
  await fs.writeFile(autoPath, text, 'utf8');
  await assert.rejects(() => saveVulnState(autoPath, { version: 1, updatedAt: null, seen: { bad: '2026-12-30' } }), /malformed hash key/);
  await assert.rejects(() => saveVulnState(autoPath, { version: 2, updatedAt: null, seen: {} }), /unsupported version/);
  assert.equal(await fs.readFile(autoPath, 'utf8'), text);
  await assert.rejects(() => saveVulnState('', state), /requires a state file path/);
});

test('resolveVulnStatePath: env override relative to cwd, absolute values, and default relative to repo root', () => {
  assert.equal(resolveVulnStatePath({ env: {}, root: 'R', cwd: 'C' }), path.join('R', 'state', 'vuln-seen.json'));
  assert.equal(resolveVulnStatePath({ env: { NEWS_VULN_STATE_FILE: '' }, root: 'R', cwd: 'C' }), path.join('R', 'state', 'vuln-seen.json'));
  assert.equal(resolveVulnStatePath({ env: { NEWS_VULN_STATE_FILE: '  ' }, root: 'R', cwd: 'C' }), path.join('R', 'state', 'vuln-seen.json'));
  assert.equal(resolveVulnStatePath({ env: { NEWS_VULN_STATE_FILE: '.tmp/vuln.json' }, root: 'R', cwd: 'C' }), path.resolve('C', '.tmp/vuln.json'));
  const absolute = path.resolve('Z', 'abs-vuln.json');
  assert.equal(resolveVulnStatePath({ env: { NEWS_VULN_STATE_FILE: absolute }, root: 'R', cwd: 'C' }), path.normalize(absolute));
});

// ---------------------------------------------------------------------------
// Marking and filtering
// ---------------------------------------------------------------------------

test('markVulnsSeen: records all fingerprint hashes with reportDate, preserves existing dates, is pure and idempotent', () => {
  const empty = createEmptyVulnState();
  const first = vuln({ cveId: 'CVE-2026-1000', title: 'First vulnerability title' });
  const second = vuln({
    cveId: 'CVE-2026-2000',
    ghsaId: 'GHSA-aaaa-bbbb-cccc',
    aliases: ['CVE-2026-2001'],
    title: 'Second vulnerability title',
    advisoryUrl: 'https://example.com/advisory/second',
  });
  const marked = markVulnsSeen(empty, [first, second], '2026-12-29');
  assert.equal(marked.addedCount, 8, 'first has cve/url/title=3, second has cve/ghsa/alias/url/title=5');
  assert.equal(marked.itemCount, 2);
  assert.equal(marked.unkeyed, 0);
  assert.equal(marked.state.version, 1);
  assert.match(marked.state.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  for (const hash of vulnHashes(first)) assert.equal(marked.state.seen[hash], '2026-12-29');
  for (const hash of vulnHashes(second)) assert.equal(marked.state.seen[hash], '2026-12-29');
  assert.deepEqual(empty.seen, {}, 'input state must not be mutated');

  // Re-marking on a later date keeps the original first-seen dates and adds nothing.
  const again = markVulnsSeen(marked.state, [first, second], '2026-12-30');
  assert.equal(again.addedCount, 0);
  assert.deepEqual(again.state.seen, marked.state.seen);
  assert.equal(again.state.updatedAt, marked.state.updatedAt);

  // Existing entries are preserved when adding a new item.
  const third = vuln({ cveId: 'CVE-2026-3000', title: 'Third vulnerability title', advisoryUrl: 'https://example.com/advisory/third' });
  const extended = markVulnsSeen(marked.state, [third], '2026-12-30');
  for (const hash of vulnHashes(first)) assert.equal(extended.state.seen[hash], '2026-12-29');
  for (const hash of vulnHashes(third)) assert.equal(extended.state.seen[hash], '2026-12-30');
  assert.equal(extended.addedCount, vulnHashes(third).length);

  // Items that cannot be fingerprinted are counted, not fatal.
  const unkeyed = markVulnsSeen(marked.state, [{}, null, { title: 'short' }], '2026-12-30');
  assert.equal(unkeyed.unkeyed, 3);
  assert.equal(unkeyed.addedCount, 0);
  assert.deepEqual(unkeyed.state.seen, marked.state.seen);

  // Empty input on an empty state remains the pristine initial state.
  const noop = markVulnsSeen(empty, [], '2026-12-30');
  assert.deepEqual(noop.state, { version: 1, updatedAt: null, seen: {} });
  assert.equal(noop.addedCount, 0);

  assert.throws(() => markVulnsSeen(empty, [first], '2026-02-30'), /valid YYYY-MM-DD/);
  assert.throws(() => markVulnsSeen(empty, [first], '20261230'), /valid YYYY-MM-DD/);
  assert.throws(() => markVulnsSeen(empty, 'not-an-array', '2026-12-30'), /requires items to be an array/);
  assert.throws(() => markVulnsSeen({ version: 1, updatedAt: null, seen: { bad: '2026-12-30' } }, [], '2026-12-30'), /malformed hash key/);
});

test('markVulnsSeen: newly-built state with null updatedAt is accepted by saveVulnState', async (t) => {
  const dir = await makeTemp(t);
  const statePath = path.join(dir, 'state.json');
  const marked = markVulnsSeen(createEmptyVulnState(), [vuln()], REPORT_DATE);
  await saveVulnState(statePath, marked.state);
  const loaded = await loadVulnState(statePath);
  assert.equal(Object.keys(loaded.seen).length, vulnKeys(vuln()).length);
  assert.notEqual(loaded.updatedAt, null);
});

test('compareVulnPriority: KEV/ransomware > CVSS presence/score > fix info > recency > id', () => {
  const base = { id: 'A', severity: {}, references: [], affected: [] };
  const ranked = [
    vuln({ id: 'A', cveId: 'CVE-2026-0001', title: 'x'.repeat(20), severity: { score: null }, publishedAt: '2026-12-29T00:00:00Z', advisoryUrl: 'https://e.com/1' }),
    vuln({ id: 'B', cveId: 'CVE-2026-0002', title: 'y'.repeat(20), severity: { score: 7.0 }, publishedAt: '2026-12-29T00:00:00Z', advisoryUrl: 'https://e.com/2' }),
    vuln({ id: 'C', cveId: 'CVE-2026-0003', title: 'z'.repeat(20), severity: { score: 8.0 }, publishedAt: '2026-12-29T00:00:00Z', advisoryUrl: 'https://e.com/3', remediation: 'Fixed in 2.0' }),
    vuln({ id: 'D', cveId: 'CVE-2026-0004', title: 'w'.repeat(20), severity: { score: 8.0 }, publishedAt: '2026-12-29T00:00:00Z', advisoryUrl: 'https://e.com/4' }),
    vuln({ id: 'E', cveId: 'CVE-2026-0005', title: 'v'.repeat(20), severity: { score: null }, publishedAt: '2026-12-28T00:00:00Z', advisoryUrl: 'https://e.com/5', kev: { dateAdded: '2026-12-27', knownRansomwareCampaignUse: 'Unknown', requiredAction: 'upgrade' }, knownExploited: true }),
    vuln({ id: 'F', cveId: 'CVE-2026-0006', title: 'u'.repeat(20), severity: { score: 9.9 }, publishedAt: '2026-12-20T00:00:00Z', advisoryUrl: 'https://e.com/6', kev: { dateAdded: '2026-12-27', knownRansomwareCampaignUse: 'Known', requiredAction: 'upgrade' }, knownExploited: true }),
  ];
  const sorted = [...ranked].sort(compareVulnPriority).map((item) => item.id);
  assert.deepEqual(sorted, ['F', 'E', 'C', 'D', 'B', 'A']);

  assert.equal(compareVulnPriority({ id: '1' }, { id: '1' }), 0);
  assert.ok(compareVulnPriority(base, { ...base, id: 'B' }) < 0, 'id tiebreak is deterministic');
  // A fix reference counts as fix info even without a remediation string.
  const fixRef = vuln({ id: 'P', cveId: 'CVE-2026-0007', title: 'p'.repeat(20), references: [{ url: 'https://e.com/patch', type: 'patch' }], advisoryUrl: 'https://e.com/7' });
  const noFix = vuln({ id: 'Q', cveId: 'CVE-2026-0008', title: 'q'.repeat(20), advisoryUrl: 'https://e.com/8' });
  assert.ok(compareVulnPriority(fixRef, noFix) < 0);
  const patchedVersion = vuln({ id: 'R', cveId: 'CVE-2026-0009', title: 'r'.repeat(20), affected: [{ product: 'x', patchedVersions: '1.2.3' }], advisoryUrl: 'https://e.com/9' });
  assert.ok(compareVulnPriority(patchedVersion, noFix) < 0);
  // KEV requiredAction alone counts as fix information.
  const kevAction = vuln({ id: 'S', cveId: 'CVE-2026-0010', title: 's'.repeat(20), kev: { requiredAction: 'Apply updates', knownRansomwareCampaignUse: 'Unknown' }, severity: { score: 1 }, publishedAt: '2026-12-20T00:00:00Z', advisoryUrl: 'https://e.com/10' });
  assert.ok(compareVulnPriority(kevAction, vuln({ id: 'T', cveId: 'CVE-2026-0011', title: 't'.repeat(20), severity: { score: 9.9 }, publishedAt: '2026-12-30T00:00:00Z', advisoryUrl: 'https://e.com/11' })) < 0, 'KEV outranks higher CVSS');
});

test('filterNewVulns: filters seen hashes and same-run alias duplicates, preferring KEV > CVSS > fix > recency', () => {
  const oldLow = vuln({
    id: 'CVE-2026-1000',
    cveId: 'CVE-2026-1000',
    title: 'Low score item',
    severity: { score: 7.2 },
    publishedAt: '2026-12-27T00:00:00Z',
    advisoryUrl: 'https://example.com/advisory/low',
  });
  const best = vuln({
    id: 'CVE-2026-1000-best',
    cveId: 'CVE-2026-1000',
    ghsaId: 'GHSA-aaaa-bbbb-cccc',
    title: 'Best scoring item',
    severity: { score: 9.8 },
    publishedAt: '2026-12-28T00:00:00Z',
    advisoryUrl: 'https://example.com/advisory/best',
    remediation: 'Fixed in 1.2.3',
  });
  const aliasDup = vuln({
    id: 'GHSA-dddd-eeee-ffff',
    cveId: '',
    ghsaId: 'GHSA-dddd-eeee-ffff',
    aliases: ['CVE-2026-1000'],
    title: 'Alias duplicate via CVE alias',
    severity: { score: 8.0 },
    publishedAt: '2026-12-29T00:00:00Z',
    advisoryUrl: 'https://example.com/advisory/alias',
  });
  const fresh = vuln({
    id: 'GHSA-1111-2222-3333',
    cveId: '',
    ghsaId: 'GHSA-1111-2222-3333',
    title: 'Unrelated item',
    severity: { score: 8.5 },
    advisoryUrl: 'https://example.com/advisory/fresh',
  });
  const alreadySeen = vuln({
    id: 'CVE-2026-5000',
    cveId: 'CVE-2026-5000',
    title: 'Previously reported vulnerability',
    advisoryUrl: 'https://example.com/advisory/old',
  });
  const state = markVulnsSeen(createEmptyVulnState(), [alreadySeen], '2026-12-29').state;

  const result = filterNewVulns([oldLow, fresh, aliasDup, alreadySeen, best], state);
  assert.equal(result.filteredSeen, 1);
  assert.equal(result.filteredSameRun, 2);
  assert.equal(result.unkeyed, 0);
  assert.deepEqual(result.items.map((item) => item.id), ['CVE-2026-1000-best', 'GHSA-1111-2222-3333']);
  assert.ok(!result.items.includes(alreadySeen));

  // Same result when the state is passed as its seen map / Set / hash array.
  assert.deepEqual(filterNewVulns([best, alreadySeen], state.seen).items.map((item) => item.id), ['CVE-2026-1000-best']);
  assert.deepEqual(filterNewVulns([best, alreadySeen], new Set(Object.keys(state.seen))).items.map((item) => item.id), ['CVE-2026-1000-best']);
  assert.deepEqual(filterNewVulns([best, alreadySeen], Object.keys(state.seen)).items.map((item) => item.id), ['CVE-2026-1000-best']);
  assert.equal(filterNewVulns([best, alreadySeen], null).filteredSeen, 0);

  // KEV beats a higher CVSS on the same CVE.
  const kevItem = vuln({
    id: 'KEV-1',
    cveId: 'CVE-2026-2000',
    title: 'KEV exploitation item',
    advisoryUrl: 'https://example.com/advisory/kev',
    severity: { score: null },
    kev: { dateAdded: '2026-12-28', dueDate: '2027-01-18', knownRansomwareCampaignUse: 'Known', requiredAction: 'Apply updates.' },
    knownExploited: true,
  });
  const nvdHigh = vuln({
    id: 'NVD-1',
    cveId: 'CVE-2026-2000',
    title: 'Higher CVSS non-KEV item',
    advisoryUrl: 'https://example.com/advisory/nvd',
    severity: { score: 9.8 },
  });
  const kevResult = filterNewVulns([nvdHigh, kevItem], createEmptyVulnState());
  assert.deepEqual(kevResult.items.map((item) => item.id), ['KEV-1']);
  assert.equal(kevResult.filteredSameRun, 1);

  // Same CVSS: fix information wins; then recency wins.
  const fixItem = vuln({ id: 'FIX', cveId: 'CVE-2026-3000', title: 'Fix available item', advisoryUrl: 'https://example.com/advisory/fix', remediation: 'Upgrade to 2.0' });
  const noFixOlder = vuln({ id: 'NOFIX-OLD', cveId: 'CVE-2026-3000', title: 'No fix older item', advisoryUrl: 'https://example.com/advisory/nofix-old', publishedAt: '2026-12-27T00:00:00Z' });
  const noFixNewer = vuln({ id: 'NOFIX-NEW', cveId: 'CVE-2026-3000', title: 'No fix newer item', advisoryUrl: 'https://example.com/advisory/nofix-new', publishedAt: '2026-12-29T00:00:00Z' });
  assert.equal(filterNewVulns([noFixOlder, fixItem], createEmptyVulnState()).items[0].id, 'FIX');
  assert.equal(filterNewVulns([noFixOlder, noFixNewer], createEmptyVulnState()).items[0].id, 'NOFIX-NEW');

  // URL normalization also merges items whose identifiers differ.
  const urlOne = vuln({ id: 'URL-1', cveId: 'CVE-2026-4000', title: 'First URL item', advisoryUrl: 'https://www.example.com/advisory/shared/?utm_source=feed#top' });
  const urlTwo = vuln({ id: 'GHSA-url-2', cveId: '', ghsaId: 'GHSA-9999-8888-7777', title: 'Second URL item', advisoryUrl: 'https://example.com/advisory/shared' });
  const urlResult = filterNewVulns([urlTwo, urlOne], createEmptyVulnState());
  assert.equal(urlResult.items.length, 1);
  assert.equal(urlResult.filteredSameRun, 1);

  // Unkeyed items pass through and are counted.
  const unkeyedResult = filterNewVulns([{}, { id: 'CVE-2026-9000', cveId: 'CVE-2026-9000' }], createEmptyVulnState());
  assert.equal(unkeyedResult.unkeyed, 1);
  assert.equal(unkeyedResult.items.length, 2);

  assert.throws(() => filterNewVulns('nope', null), /requires items to be an array/);
  assert.throws(() => filterNewVulns([], null, { compare: 'nope' }), /compare must be a function/);
  assert.throws(() => filterNewVulns([], 'nope'), /state must be/);
});

test('filterNewVulns: custom compare controls preferred duplicate and output order', () => {
  const a = vuln({ id: 'A', cveId: 'CVE-2026-7777', title: 'First duplicate', advisoryUrl: 'https://example.com/a', rank: 2 });
  const b = vuln({ id: 'B', cveId: 'CVE-2026-7777', title: 'Second duplicate', advisoryUrl: 'https://example.com/b', rank: 1 });
  const c = vuln({ id: 'C', cveId: 'CVE-2026-7778', title: 'Other item', advisoryUrl: 'https://example.com/c', rank: 3 });
  const result = filterNewVulns([a, b, c], createEmptyVulnState(), { compare: (x, y) => x.rank - y.rank });
  assert.deepEqual(result.items.map((item) => item.id), ['B', 'C']);
  assert.equal(result.filteredSameRun, 1);
});

// ---------------------------------------------------------------------------
// Raw report validation and commit
// ---------------------------------------------------------------------------

test('readVulnRawReport: missing/corrupt/invalid raw reports throw; targetN must match vulns.length', async (t) => {
  const dir = await makeTemp(t);
  const rawPath = path.join(dir, 'raw', 'vulns.json');
  await assert.rejects(() => readVulnRawReport(rawPath), /Vulnerability raw report not found/);
  await assert.rejects(() => readVulnRawReport(''), /requires a raw report path/);

  await fs.mkdir(path.dirname(rawPath), { recursive: true });
  await fs.writeFile(rawPath, '{not json', 'utf8');
  await assert.rejects(() => readVulnRawReport(rawPath), /Invalid vulnerability raw report JSON/);

  await fs.writeFile(rawPath, '[]', 'utf8');
  await assert.rejects(() => readVulnRawReport(rawPath), /expected a JSON object/);

  await fs.writeFile(rawPath, JSON.stringify({ meta: { targetN: 0 }, vulns: {} }), 'utf8');
  await assert.rejects(() => readVulnRawReport(rawPath), /"vulns" must be an array/);

  await fs.writeFile(rawPath, JSON.stringify({ meta: 'bad', vulns: [] }), 'utf8');
  await assert.rejects(() => readVulnRawReport(rawPath), /"meta" must be an object/);

  await fs.writeFile(rawPath, JSON.stringify({ meta: { targetN: '1' }, vulns: [] }), 'utf8');
  await assert.rejects(() => readVulnRawReport(rawPath), /must be a non-negative integer/);

  await fs.writeFile(rawPath, JSON.stringify({ meta: { targetN: 2 }, vulns: [vuln()] }), 'utf8');
  await assert.rejects(() => readVulnRawReport(rawPath), /targetN.*2.*must equal vulns\.length \(1\)/);

  const valid = { schemaVersion: 1, meta: { targetN: 1 }, vulns: [vuln()] };
  await fs.writeFile(rawPath, JSON.stringify(valid), 'utf8');
  assert.deepEqual(await readVulnRawReport(rawPath), valid);

  // meta / targetN are optional for manually built raw files.
  const minimal = { vulns: [] };
  await fs.writeFile(rawPath, JSON.stringify(minimal), 'utf8');
  assert.deepEqual(await readVulnRawReport(rawPath), minimal);
});

test('commitVulnReport: missing state, corrupt state, missing/corrupt raw all fail before writing', async (t) => {
  const dir = await makeTemp(t);
  const rawPath = path.join(dir, 'raw', REPORT_DATE, 'vulns.json');
  const statePath = path.join(dir, 'state', 'vuln-seen.json');
  await writeRaw(rawPath, rawReport([vuln()]));

  // Missing state is fatal (never auto-initialized).
  await assert.rejects(() => commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE }), /Vuln state file not found/);
  await assert.rejects(fs.access(statePath));
  await assert.rejects(fs.access(path.dirname(statePath)));

  // Missing raw is fatal even when state exists.
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await saveVulnState(statePath, createEmptyVulnState());
  const missingStateBytes = await fs.readFile(statePath, 'utf8');
  await assert.rejects(
    () => commitVulnReport({ rawPath: path.join(dir, 'raw', 'missing.json'), statePath, reportDate: REPORT_DATE }),
    /Vulnerability raw report not found/,
  );
  assert.equal(await fs.readFile(statePath, 'utf8'), missingStateBytes);

  // Corrupt raw: state untouched.
  await fs.writeFile(rawPath, '{broken', 'utf8');
  await assert.rejects(() => commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE }), /Invalid vulnerability raw report JSON/);
  assert.equal(await fs.readFile(statePath, 'utf8'), missingStateBytes);

  // targetN mismatch: state untouched.
  await writeRaw(rawPath, { meta: { targetN: 3 }, vulns: [vuln()] });
  await assert.rejects(() => commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE }), /must equal vulns\.length/);
  assert.equal(await fs.readFile(statePath, 'utf8'), missingStateBytes);

  // Corrupt state: never overwritten, raw remains readable.
  await writeRaw(rawPath, rawReport([vuln()]));
  const corrupt = '{"version":1,"updatedAt":null,"seen":{"zz":"2026-12-30"}}';
  await fs.writeFile(statePath, corrupt, 'utf8');
  await assert.rejects(() => commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE }), /Invalid vuln state in/);
  assert.equal(await fs.readFile(statePath, 'utf8'), corrupt);

  // Argument validation.
  await assert.rejects(() => commitVulnReport({ statePath, reportDate: REPORT_DATE }), /requires rawPath/);
  await assert.rejects(() => commitVulnReport({ rawPath, reportDate: REPORT_DATE }), /requires statePath/);
  await assert.rejects(() => commitVulnReport({ rawPath, statePath, reportDate: 'bad-date' }), /valid YYYY-MM-DD/);
  await assert.rejects(() => commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE, now: new Date('invalid') }), /now must be a valid/);
});

test('commitVulnReport: marks exactly raw.vulns, preserves unrelated state entries, and is idempotent', async (t) => {
  const dir = await makeTemp(t);
  const rawPath = path.join(dir, 'raw', REPORT_DATE, 'vulns.json');
  const statePath = path.join(dir, 'state', 'vuln-seen.json');
  const preSeen = vuln({ id: 'CVE-2026-0001', cveId: 'CVE-2026-0001', title: 'Earlier vulnerability', advisoryUrl: 'https://example.com/earlier' });
  const preHashes = vulnHashes(preSeen);
  const seeded = markVulnsSeen(createEmptyVulnState(), [preSeen], '2026-12-20').state;
  const seededWithExtra = { ...seeded, updatedAt: '2026-12-20T00:00:00.000Z' };
  await saveVulnState(statePath, seededWithExtra);

  const itemA = vuln({ id: 'CVE-2026-1001', cveId: 'CVE-2026-1001', title: 'First newly seen vulnerability', advisoryUrl: 'https://example.com/a' });
  const itemB = vuln({
    id: 'CVE-2026-1002',
    cveId: 'CVE-2026-1002',
    ghsaId: 'GHSA-aaaa-bbbb-cccc',
    title: 'Second newly seen vulnerability',
    advisoryUrl: 'https://example.com/b',
    aliases: ['CVE-2026-1003'],
  });
  const raw = rawReport([itemA, itemB], { counts: { vulns: 2, candidates: 7, kev: 1, nvd: 3, ghsa: 2 } });
  await writeRaw(rawPath, raw);
  const now = new Date('2026-12-30T16:00:00.000Z');
  const addedA = vulnHashes(itemA);
  const addedB = vulnHashes(itemB);
  const expectedAdded = addedA.length + addedB.length;

  const first = await commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE, now });
  assert.equal(first.addedCount, expectedAdded);
  assert.equal(first.itemCount, 2);
  assert.equal(first.totalCount, preHashes.length + expectedAdded);
  assert.equal(first.changed, true);
  assert.equal(first.filePath, statePath);
  assert.equal(first.updatedAt, now.toISOString());
  assert.deepEqual(first.counts, { vulns: 2, candidates: 7, kev: 1, nvd: 3, ghsa: 2 });
  assert.equal(first.addedHashes.length, expectedAdded);

  const state = await loadVulnState(statePath);
  assert.equal(state.updatedAt, now.toISOString());
  assert.equal(Object.keys(state.seen).length, preHashes.length + expectedAdded);
  for (const hash of preHashes) assert.equal(state.seen[hash], '2026-12-20', 'unrelated earlier entries preserved');
  for (const hash of addedA) assert.equal(state.seen[hash], REPORT_DATE);
  for (const hash of addedB) assert.equal(state.seen[hash], REPORT_DATE);
  assert.equal(await fs.readdir(path.dirname(statePath)).then((names) => names.filter((name) => name.includes('.tmp')).length), 0);

  // Second commit with a later `now`: no changes, byte-identical state, timestamp preserved.
  const beforeBytes = await fs.readFile(statePath, 'utf8');
  const second = await commitVulnReport({ rawPath, statePath, reportDate: '2026-12-31', now: new Date('2026-12-31T01:00:00.000Z') });
  assert.equal(second.addedCount, 0);
  assert.equal(second.changed, false);
  assert.equal(second.itemCount, 2);
  assert.equal(second.totalCount, preHashes.length + expectedAdded);
  assert.equal(second.updatedAt, now.toISOString());
  assert.equal(second.filePath, statePath);
  assert.deepEqual(second.addedHashes, []);
  assert.equal(await fs.readFile(statePath, 'utf8'), beforeBytes);
});

test('commitVulnReport: empty state edge cases, empty-raw handling, unkeyed items and dryRun', async (t) => {
  const dir = await makeTemp(t);
  const rawPath = path.join(dir, 'raw', REPORT_DATE, 'vulns.json');
  const statePath = path.join(dir, 'state', 'vuln-seen.json');
  await fs.mkdir(path.dirname(statePath), { recursive: true });

  // Empty state + non-empty raw: works.
  await saveVulnState(statePath, createEmptyVulnState());
  await writeRaw(rawPath, rawReport([vuln({ cveId: 'CVE-2026-6001', title: 'Dry run vulnerability one', advisoryUrl: 'https://example.com/dry1' })]));
  const now = new Date('2026-12-30T17:00:00.000Z');
  const dry = await commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE, now, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.changed, true);
  assert.ok(dry.addedCount > 0);
  assert.equal(dry.totalCount, dry.addedCount);
  assert.ok(dry.addedHashes.length === dry.addedCount);
  assert.deepEqual(await loadVulnState(statePath), { version: 1, updatedAt: null, seen: {} }, 'dryRun must not write');
  // Dry run state must match a real commit's state.
  const real = await commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE, now });
  assert.equal(real.addedCount, dry.addedCount);
  assert.equal(real.totalCount, dry.totalCount);

  // Empty raw + non-empty state: no-op, not an error, no write.
  const stateBytes = await fs.readFile(statePath, 'utf8');
  await writeRaw(rawPath, { vulns: [] });
  const emptyRaw = await commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE, now: new Date('2026-12-30T18:00:00.000Z') });
  assert.equal(emptyRaw.addedCount, 0);
  assert.equal(emptyRaw.changed, false);
  assert.equal(emptyRaw.itemCount, 0);
  assert.equal(emptyRaw.totalCount, Object.keys((await loadVulnState(statePath)).seen).length);
  assert.deepEqual(emptyRaw.counts, { vulns: 0 });
  assert.equal(await fs.readFile(statePath, 'utf8'), stateBytes);

  // Empty raw + empty state: refuse to report success on no data.
  const emptyStatePath = path.join(dir, 'state', 'empty.json');
  await saveVulnState(emptyStatePath, createEmptyVulnState());
  await assert.rejects(
    () => commitVulnReport({ rawPath, statePath: emptyStatePath, reportDate: REPORT_DATE }),
    /is empty and raw report .* adds no new vulnerability keys; refusing to write an empty state/,
  );
  assert.deepEqual(await loadVulnState(emptyStatePath), { version: 1, updatedAt: null, seen: {} });

  // Unkeyed items cannot seed an empty state either.
  await writeRaw(rawPath, { meta: { targetN: 2 }, vulns: [{}, { id: 'no-keys' }] });
  await assert.rejects(
    () => commitVulnReport({ rawPath, statePath: emptyStatePath, reportDate: REPORT_DATE }),
    /refusing to write an empty state/,
  );
  assert.deepEqual(await loadVulnState(emptyStatePath), { version: 1, updatedAt: null, seen: {} });

  // Unkeyed items mixed into a non-empty state are skipped while keyed items are recorded.
  const other = vuln({ cveId: 'CVE-2026-6100', title: 'Already seen one', advisoryUrl: 'https://example.com/seen1' });
  const nonEmpty = await commitVulnReport({
    rawPath: await (async () => {
      const p = path.join(dir, 'raw', 'seed', 'vulns.json');
      await writeRaw(p, rawReport([other]));
      return p;
    })(),
    statePath,
    reportDate: REPORT_DATE,
    now,
  });
  assert.ok(nonEmpty.addedCount > 0);
  const beforeUnkeyed = await fs.readFile(statePath, 'utf8');
  await writeRaw(rawPath, { meta: { targetN: 3 }, vulns: [{}, { id: 'unkeyed' }, other] });
  const mixed = await commitVulnReport({ rawPath, statePath, reportDate: '2026-12-31', now: new Date('2026-12-31T00:00:00.000Z') });
  assert.equal(mixed.addedCount, 0);
  assert.equal(mixed.changed, false);
  assert.equal(mixed.itemCount, 3, 'itemCount reflects every raw.vulns entry');
  assert.equal(await fs.readFile(statePath, 'utf8'), beforeUnkeyed);

  // Explicit dedupeKeys on raw items are honored (including custom aliases).
  const explicit = { id: 'manual-1', dedupeKeys: ['CVE-2026-6200', 'custom alias key'], title: 'Manual item' };
  await writeRaw(rawPath, { meta: { targetN: 1 }, vulns: [explicit] });
  const explicitCommit = await commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE, now: new Date('2026-12-31T02:00:00.000Z') });
  assert.equal(explicitCommit.addedCount, 2);
  const explicitState = await loadVulnState(statePath);
  assert.equal(explicitState.seen[hashVulnKey('cve:cve-2026-6200')], REPORT_DATE);
  assert.equal(explicitState.seen[hashVulnKey('alias:custom alias key')], REPORT_DATE);
});
