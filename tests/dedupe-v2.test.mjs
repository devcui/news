import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  commitRawReport,
  createDeduper,
  createEmptyState,
  fingerprintItem,
  flattenCandidateItems,
  hashKey,
  isAggregateItem,
  itemHashes,
  loadSeenState,
  markItemsSeen,
  parseSeenState,
  readRawReport,
  saveSeenState,
  selectCandidates,
  selectReportCandidates,
  titleKey,
  urlKey,
} from '../scripts/dedupe.mjs';

const EPOCH = '2026-01-01T00:00:00.000Z';

let sequence = 0;
function makeItem(url, title, extra = {}) {
  sequence += 1;
  return {
    sourceId: extra.sourceId ?? 'test-source',
    source: extra.source ?? 'Test Source',
    lang: 'en',
    kind: 'article',
    title: title ?? `Distinct Candidate Story Number ${sequence}`,
    url,
    summary: '',
    publishedAt: null,
    heat: '',
    ...extra,
  };
}

function makeRepo(fullName, extra = {}) {
  sequence += 1;
  return {
    id: `repo-${sequence}`,
    type: 'github-repo',
    sourceId: 'github-trending',
    source: 'GitHub Trending',
    lang: 'en',
    kind: 'repo',
    fullName,
    title: fullName,
    url: `https://github.com/${fullName}`,
    summary: extra.summary ?? `${fullName} repository summary`,
    ...extra,
  };
}

function makeBundle(items, extra = {}) {
  return {
    id: extra.id ?? 'github-top20-bundle',
    type: 'github-top20',
    title: extra.title ?? 'GitHub Trending Daily Top 20 Projects',
    url: extra.url ?? 'https://github.com/trending',
    items,
    ...extra,
  };
}

test('itemHashes and fingerprintItem recurse through bundles without hashing bundle title or url', () => {
  const a = makeRepo('acme/alpha-tool');
  const b = makeRepo('beta/beta-library');
  const c = makeRepo('gamma/gamma-project');
  const bundle = makeBundle([a, b, a]);

  const ownUrlKey = urlKey(bundle.url);
  const ownTitleKey = titleKey(bundle.title);
  assert.equal(ownUrlKey, 'url:https://github.com/trending');
  assert.notEqual(ownTitleKey, '', 'bundle title must be informative so the negative assertion is meaningful');
  assert.equal(isAggregateItem(bundle), true);

  const keys = fingerprintItem(bundle);
  assert.equal(keys.includes(ownUrlKey), false);
  assert.equal(keys.includes(ownTitleKey), false);
  assert.deepEqual(new Set(keys), new Set([...fingerprintItem(a), ...fingerprintItem(b)]));
  assert.deepEqual(
    flattenCandidateItems([bundle]),
    [a, b, a],
    'flattenCandidateItems preserves children and order and never returns the bundle itself',
  );

  const hashes = itemHashes(bundle);
  assert.deepEqual(new Set(hashes), new Set([...itemHashes(a), ...itemHashes(b)]));
  assert.equal(hashes.length, new Set(hashes).size, 'hash union is deduplicated inside a bundle');
  assert.equal(hashes.includes(hashKey(ownUrlKey)), false);
  assert.equal(hashes.includes(hashKey(ownTitleKey)), false);

  // A type:'github-top20' item with no/empty items has no fingerprint at all.
  const emptyBundle = makeBundle([]);
  assert.equal(isAggregateItem(emptyBundle), true);
  assert.deepEqual(fingerprintItem(emptyBundle), []);
  assert.deepEqual(itemHashes(emptyBundle), []);
  assert.deepEqual(flattenCandidateItems([emptyBundle]), []);
  assert.deepEqual(
    itemHashes({ type: 'github-top20', title: bundle.title, url: bundle.url }),
    [],
  );

  // Any item carrying a non-empty items array is transparent too.
  const genericAggregate = {
    title: 'Generic Container Headline That Must Not Be Stored',
    url: 'https://example.com/container',
    items: [c],
  };
  assert.equal(isAggregateItem(genericAggregate), true);
  assert.deepEqual(itemHashes(genericAggregate), itemHashes(c));
  assert.equal(fingerprintItem(genericAggregate).includes(urlKey(genericAggregate.url)), false);
  assert.equal(fingerprintItem(genericAggregate).includes(titleKey(genericAggregate.title)), false);

  // An empty items array does not turn a normal candidate into an aggregate.
  const plainWithEmptyItems = {
    title: 'A Normal Informative Candidate Headline',
    url: 'https://example.com/plain-candidate',
    items: [],
  };
  assert.equal(isAggregateItem(plainWithEmptyItems), false);
  assert.deepEqual(itemHashes(plainWithEmptyItems), [
    hashKey('url:https://example.com/plain-candidate'),
    hashKey('title:a normal informative candidate headline'),
  ]);

  // Nested bundles contribute only leaf fingerprints; no container keys at any level.
  const nested = makeBundle(
    [
      makeBundle([a, b], { title: 'Inner Bundle Container Title', url: 'https://example.com/inner-bundle' }),
      c,
    ],
    { title: 'Outer Bundle Container Title', url: 'https://example.com/outer-bundle' },
  );
  assert.deepEqual(
    new Set(itemHashes(nested)),
    new Set([...itemHashes(a), ...itemHashes(b), ...itemHashes(c)]),
  );
  for (const forbiddenKey of [
    'url:https://example.com/inner-bundle',
    'title:inner bundle container title',
    'url:https://example.com/outer-bundle',
    'title:outer bundle container title',
  ]) {
    assert.equal(fingerprintItem(nested).includes(forbiddenKey), false, forbiddenKey);
  }
});

test('markItemsSeen records bundle repo hashes only and keeps old state hashes and dates', () => {
  const legacyRepo = makeRepo('acme/legacy-repo');
  const newRepo = makeRepo('fresh/new-project');
  const legacyHashes = itemHashes(legacyRepo);
  const unrelatedOldHash = hashKey('url:https://old.example.com/from-2025');
  const oldState = {
    version: 1,
    updatedAt: EPOCH,
    seen: {
      ...Object.fromEntries(legacyHashes.map((hash) => [hash, '2026-01-01'])),
      [unrelatedOldHash]: '2025-12-31',
    },
  };
  // The existing on-disk state format remains accepted unchanged.
  assert.deepEqual(parseSeenState(JSON.stringify(oldState)), oldState);

  const bundle = makeBundle([legacyRepo, newRepo, legacyRepo]);
  const marked = markItemsSeen(oldState, [bundle], '2026-01-02');
  const newHashes = itemHashes(newRepo);
  assert.equal(marked.addedCount, newHashes.length);
  assert.deepEqual(new Set(marked.addedHashes), new Set(newHashes));
  assert.equal(marked.itemCount, 1);
  assert.equal(marked.unkeyed, 0);
  assert.deepEqual(oldState.seen, { ...Object.fromEntries(legacyHashes.map((hash) => [hash, '2026-01-01'])), [unrelatedOldHash]: '2025-12-31' });

  for (const hash of legacyHashes) {
    assert.equal(marked.state.seen[hash], '2026-01-01', 'existing first-seen dates are preserved');
  }
  assert.equal(marked.state.seen[unrelatedOldHash], '2025-12-31');
  for (const hash of newHashes) assert.equal(marked.state.seen[hash], '2026-01-02');

  for (const bundleKey of [urlKey(bundle.url), titleKey(bundle.title)]) {
    assert.notEqual(bundleKey, '');
    assert.equal(Object.hasOwn(marked.state.seen, hashKey(bundleKey)), false, `bundle key stored: ${bundleKey}`);
  }

  // Existing old hashes still suppress matching children in a later bundle.
  const deduper = createDeduper({ seen: marked.state.seen });
  const nextDay = makeBundle([
    legacyRepo,
    newRepo,
    makeRepo('fresh/second-project'),
  ]);
  const selected = selectCandidates(deduper, [nextDay], { limit: 20 });
  assert.deepEqual(selected.map((item) => item.fullName), ['fresh/second-project']);
  assert.equal(deduper.stats.filteredSeen, 2);
  assert.equal(deduper.stats.filteredSameRun, 0);
});

test('bundle children are deduplicated individually: same-run duplicates filtered, old repos skipped, new ones kept', () => {
  const legacy = makeRepo('acme/legacy-repo');
  const fresh1 = makeRepo('acme/fresh-one');
  const fresh2 = makeRepo('acme/fresh-two');
  const day1Bundle = makeBundle([legacy, fresh1, legacy, fresh1], { id: 'day-one' });

  const day1Deduper = createDeduper();
  const day1Selected = selectCandidates(day1Deduper, [day1Bundle], { limit: 20 });
  assert.deepEqual(day1Selected, [legacy, fresh1]);
  assert.equal(day1Deduper.stats.processed, 4);
  assert.equal(day1Deduper.stats.accepted, 2);
  assert.equal(day1Deduper.stats.filteredSameRun, 2);
  assert.equal(day1Deduper.hasInRun(legacy), true);
  assert.equal(day1Deduper.hasSeen(day1Bundle), false);

  const day1State = markItemsSeen(createEmptyState({ updatedAt: EPOCH }), [day1Bundle], '2026-01-01').state;
  const day2Bundle = makeBundle([legacy, fresh2, fresh2], { id: 'day-two' });
  const day2Deduper = createDeduper({ seen: day1State.seen });
  const day2Selected = selectCandidates(day2Deduper, [day2Bundle], { limit: 20 });
  assert.deepEqual(day2Selected, [fresh2]);
  assert.equal(day2Deduper.stats.filteredSeen, 1);
  assert.equal(day2Deduper.stats.filteredSameRun, 1);
  assert.equal(day2Deduper.hasInRun(legacy), false);

  // The daily bundle itself is never blocked by its own recurring title/url,
  // even if a corrupt/old state happened to contain those hashes.
  const pollutedSeen = {
    ...day1State.seen,
    [hashKey(urlKey(day2Bundle.url))]: '2026-01-01',
    [hashKey(titleKey(day2Bundle.title))]: '2026-01-01',
  };
  const pollutedDeduper = createDeduper({ seen: pollutedSeen });
  const day3Bundle = makeBundle(
    [makeRepo('acme/new-day-three')],
    { id: 'day-three', title: day2Bundle.title, url: day2Bundle.url },
  );
  const day3Selected = selectCandidates(pollutedDeduper, [day3Bundle], { limit: 20 });
  assert.deepEqual(day3Selected.map((item) => item.fullName), ['acme/new-day-three']);
  assert.deepEqual(
    flattenCandidateItems([day3Bundle, day2Bundle]),
    [...day3Bundle.items, ...day2Bundle.items],
  );
});

test('selectReportCandidates treats bundles as transparent GitHub candidates and fills Top 20 after dedupe', () => {
  const a = makeRepo('acme/alpha-tool');
  const b = makeRepo('acme/beta-tool');
  const c = makeRepo('acme/gamma-tool');
  const d = makeRepo('acme/delta-tool');
  const trending = makeBundle([a, b, a], { id: 'trending' });
  const search = makeBundle([b, c, d], { id: 'search', title: 'GitHub Search Bundle' });

  const deduper = createDeduper();
  const selection = selectReportCandidates(
    deduper,
    { githubTrending: [trending], githubSearch: [search] },
    { githubTop: 3 },
  );

  assert.deepEqual(selection.githubTop, [
    { rank: 1, ...a },
    { rank: 2, ...b },
    { rank: 3, ...c },
  ]);
  assert.equal(selection.githubTop.some((item) => item.type === 'github-top20'), false);
  assert.equal(selection.bySource['github-trending'].fetched, 3);
  assert.equal(selection.bySource['github-trending'].selected, 2);
  assert.equal(selection.bySource['github-search'].fetched, 3);
  assert.equal(selection.bySource['github-search'].selected, 1);
  assert.equal(selection.stats.filteredSameRun, 2);
  assert.equal(selection.stats.finalCounts.githubTop20, 3);
  // The search repo dropped by the Top-3 cap was never processed or marked.
  assert.equal(deduper.hasInRun(d), false);
  assert.equal(deduper.inspect(d).status, 'new');

  // One shared deduper still gives frontier -> GitHub -> papers priority across categories.
  const sharedRepo = makeRepo('acme/shared-repo');
  const newRepo = makeRepo('acme/new-repo');
  const hnItem = makeItem('https://github.com/acme/shared-repo', 'Show HN: Acme Shared Repo');
  const hfPaper = makeItem(
    'https://huggingface.co/papers/2501.12345',
    'A Very Distinctive Paper Headline',
    { sourceId: 'hf-papers' },
  );
  const arxivCopy = makeItem(
    'https://arxiv.org/abs/2501.12345v2',
    'A Different arXiv Mirror Headline',
    { sourceId: 'arxiv' },
  );
  const crossDeduper = createDeduper();
  const cross = selectReportCandidates(
    crossDeduper,
    {
      hackerNews: [hnItem],
      githubTrending: [makeBundle([sharedRepo, newRepo])],
      hfPapers: [hfPaper],
      arxiv: [arxivCopy],
    },
    { hackerNews: 1, githubTop: 20, hfPapers: 10, arxiv: 10, paperCombined: 20 },
  );
  assert.deepEqual(cross.frontier, [hnItem]);
  assert.deepEqual(cross.githubTop.map((item) => item.fullName), ['acme/new-repo']);
  assert.deepEqual(cross.papers, [hfPaper]);
  assert.equal(cross.stats.filteredSameRun, 2);
  assert.equal(crossDeduper.inspect(arxivCopy).status, 'same-run');
});

test('readRawReport and commitRawReport support v2 raw with a github-top20 bundle and preserve extra meta', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'news-dedupe-v2-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const rawPath = path.join(dir, 'raw', '2026-02-10', 'raw.json');
  const statePath = path.join(dir, 'state', 'seen.json');
  await fs.mkdir(path.dirname(rawPath), { recursive: true });

  const legacyRepo = makeRepo('old-org/legacy-project', {
    title: 'Old Org Legacy Project',
    sourceId: 'github-trending',
  });
  const newRepo = makeRepo('new-org/fresh-project', {
    title: 'New Org Fresh Project',
    sourceId: 'github-trending',
  });
  const newRepoFromSearch = makeRepo('new-org/fresh-project', {
    id: 'repo-search-copy',
    title: 'New Org Fresh Project',
    sourceId: 'github-search',
    source: 'GitHub Search',
  });
  const dayBundle = makeBundle([legacyRepo, newRepo, newRepoFromSearch], {
    id: 'github-top20-2026-02-10',
    title: 'GitHub Trending Daily Top 20 Projects',
    url: 'https://github.com/trending',
  });
  const f1 = makeItem('https://example.com/v2-frontier', 'V2 Frontier Headline Story');
  const p1 = makeItem('https://arxiv.org/abs/2602.00001', 'V2 Paper Headline Story');
  const dropped = makeItem('https://example.com/dropped-by-cap', 'V2 Dropped Candidate Headline');

  const rawV2 = {
    schemaVersion: 2,
    meta: {
      reportDate: '2026-02-10',
      generatedAt: '2026-02-10T05:00:00.000Z',
      targetN: 100,
      counts: { frontier: 1, githubTop: 1, papers: 1, total: 3 },
    },
    sources: [{ sourceId: 'github-trending', ok: true, count: 2 }],
    frontier: [f1],
    githubTop20: [dayBundle],
    papers: [p1],
    candidates: [dropped, f1],
    droppedByLimit: [dropped],
  };
  await fs.writeFile(rawPath, `${JSON.stringify(rawV2, null, 2)}\n`, 'utf8');

  const read = await readRawReport(rawPath);
  assert.deepEqual(read, rawV2, 'v2 raw and extra meta fields must round-trip unchanged');
  assert.equal(read.schemaVersion, 2);
  assert.equal(read.meta.targetN, 100);

  const oldHashes = itemHashes(legacyRepo);
  const oldSeen = Object.fromEntries(oldHashes.map((hash) => [hash, '2026-02-09']));
  await saveSeenState(statePath, { version: 1, updatedAt: EPOCH, seen: oldSeen });

  const now = new Date('2026-02-10T06:00:00.000Z');
  const expectedAdded = new Set([
    ...itemHashes(f1),
    ...itemHashes(p1),
    ...itemHashes(newRepo),
  ]);
  const result = await commitRawReport({ rawPath, statePath, reportDate: '2026-02-10', now });
  assert.equal(result.changed, true);
  assert.equal(result.addedCount, expectedAdded.size);
  assert.equal(result.totalCount, oldHashes.length + expectedAdded.size);
  assert.equal(result.itemCount, 3, 'frontier + one bundle + papers are top-level final entries');
  assert.equal(result.unkeyed, 0);
  assert.deepEqual(result.counts, { frontier: 1, githubTop20: 1, papers: 1 });
  assert.equal(result.updatedAt, now.toISOString());
  assert.deepEqual(new Set(result.addedHashes), expectedAdded);

  const loaded = await loadSeenState(statePath);
  assert.equal(loaded.version, 1, 'state file format stays compatible with existing state/seen.json');
  assert.equal(loaded.updatedAt, now.toISOString());
  for (const hash of oldHashes) assert.equal(loaded.seen[hash], '2026-02-09');
  for (const hash of expectedAdded) assert.equal(loaded.seen[hash], '2026-02-10');

  for (const bundleKey of [urlKey(dayBundle.url), titleKey(dayBundle.title)]) {
    assert.notEqual(bundleKey, '');
    assert.equal(Object.hasOwn(loaded.seen, hashKey(bundleKey)), false, `bundle key entered state: ${bundleKey}`);
  }
  for (const hash of itemHashes(dropped)) {
    assert.equal(Object.hasOwn(loaded.seen, hash), false, 'non-final candidate must not enter state');
  }
  const stateText = await fs.readFile(statePath, 'utf8');
  for (const forbidden of ['https://', 'github.com', 'Frontier', 'Paper', 'GitHub Trending']) {
    assert.equal(stateText.includes(forbidden), false, `state leaked text: ${forbidden}`);
  }

  // Re-running is a no-op, even on a later date: bytes including updatedAt stay identical.
  const second = await commitRawReport({
    rawPath,
    statePath,
    reportDate: '2026-02-11',
    now: new Date('2026-02-11T01:00:00.000Z'),
  });
  assert.equal(second.changed, false);
  assert.equal(second.addedCount, 0);
  assert.deepEqual(second.addedHashes, []);
  assert.equal(second.totalCount, oldHashes.length + expectedAdded.size);
  assert.equal(second.updatedAt, now.toISOString());
  assert.equal(await fs.readFile(statePath, 'utf8'), stateText);
});

test('next-day v2 raw with repeated and new bundle repos marks only new hashes', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'news-dedupe-v2-nextday-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const statePath = path.join(dir, 'state', 'seen.json');
  await saveSeenState(statePath, createEmptyState({ updatedAt: EPOCH }));

  const oldRepo = makeRepo('acme/repeated-repo');
  const newRepo = makeRepo('acme/brand-new-repo');
  const day1RawPath = path.join(dir, 'raw', '2026-02-01', 'raw.json');
  await fs.mkdir(path.dirname(day1RawPath), { recursive: true });
  await fs.writeFile(
    day1RawPath,
    JSON.stringify({
      schemaVersion: 2,
      meta: { reportDate: '2026-02-01', targetN: 100 },
      frontier: [],
      githubTop20: [makeBundle([oldRepo], { id: 'day-one-bundle' })],
      papers: [],
    }),
    'utf8',
  );
  const day1 = await commitRawReport({
    rawPath: day1RawPath,
    statePath,
    reportDate: '2026-02-01',
    now: new Date('2026-02-01T06:00:00.000Z'),
  });
  assert.equal(day1.addedCount, itemHashes(oldRepo).length);

  const day2RawPath = path.join(dir, 'raw', '2026-02-02', 'raw.json');
  await fs.mkdir(path.dirname(day2RawPath), { recursive: true });
  await fs.writeFile(
    day2RawPath,
    JSON.stringify({
      schemaVersion: 2,
      meta: { reportDate: '2026-02-02', targetN: 100 },
      frontier: [],
      githubTop20: [makeBundle([oldRepo, newRepo], { id: 'day-two-bundle' })],
      papers: [],
    }),
    'utf8',
  );
  const day2 = await commitRawReport({
    rawPath: day2RawPath,
    statePath,
    reportDate: '2026-02-02',
    now: new Date('2026-02-02T06:00:00.000Z'),
  });
  assert.equal(day2.changed, true);
  assert.equal(day2.addedCount, itemHashes(newRepo).length);
  assert.deepEqual(new Set(day2.addedHashes), new Set(itemHashes(newRepo)));
  const loaded = await loadSeenState(statePath);
  assert.deepEqual(new Set(Object.keys(loaded.seen)), new Set([...itemHashes(oldRepo), ...itemHashes(newRepo)]));
  for (const hash of itemHashes(oldRepo)) assert.equal(loaded.seen[hash], '2026-02-01');
  for (const hash of itemHashes(newRepo)) assert.equal(loaded.seen[hash], '2026-02-02');
});
