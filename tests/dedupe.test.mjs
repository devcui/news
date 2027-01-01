import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HASH_HEX_LENGTH,
  MIN_TITLE_KEY_LENGTH,
  createDeduper,
  createEmptyState,
  fingerprintItem,
  githubRepoFromUrl,
  hashKey,
  itemHashes,
  markItemsSeen,
  normalizeTitle,
  normalizeUrl,
  paperIdFromUrl,
  resolveStatePath,
  selectCandidates,
  titleKey,
  urlKey,
} from '../scripts/dedupe.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let sequence = 0;
function makeItem(url, title, extra = {}) {
  sequence += 1;
  return {
    sourceId: extra.sourceId ?? 'test-source',
    source: extra.source ?? 'Test Source',
    lang: 'en',
    kind: 'article',
    title: title ?? `Distinct Test Story Number ${sequence}`,
    url,
    summary: '',
    publishedAt: null,
    heat: '',
    ...extra,
  };
}

test('normalizeUrl canonicalizes scheme, host, path, query and tracking params', () => {
  assert.equal(
    normalizeUrl('HTTPS://WWW.Example.COM:443/Path/?utm_source=x&b=2&a=1&fbclid=z#frag'),
    'https://example.com/Path?a=1&b=2',
  );
  assert.equal(normalizeUrl('https://example.com/'), 'https://example.com');
  assert.equal(normalizeUrl('https://example.com/a/b///'), 'https://example.com/a/b');
  assert.equal(
    normalizeUrl('http://Example.COM:8080/a/?mc_cid=1&mc_eid=2&gclid=3&UTM_Campaign=4&utm_medium=mail'),
    'http://example.com:8080/a',
  );
  assert.equal(normalizeUrl('https://example.com/a?b=2&a=3&a=1'), 'https://example.com/a?a=1&a=3&b=2');
  assert.equal(normalizeUrl('https://example.com/a?utm_source=x&utm_term=y&igshid=z'), 'https://example.com/a');
  assert.equal(normalizeUrl('https://user:pass@www.example.com/x#top'), 'https://example.com/x');
  assert.equal(normalizeUrl('https://example.com./x'), 'https://example.com/x');
  assert.equal(normalizeUrl('https://example.com/a?q=%E4%B8%AD%E6%96%87'), 'https://example.com/a?q=%E4%B8%AD%E6%96%87');
  // Unrelated paths keep their case; only scheme and host are lowercased.
  assert.notEqual(normalizeUrl('https://example.com/Path'), normalizeUrl('https://example.com/path'));
  // Unsupported or unusable URLs have no URL key.
  assert.equal(normalizeUrl('ftp://example.com/x'), '');
  assert.equal(normalizeUrl('mailto:test@example.com'), '');
  assert.equal(normalizeUrl('not a url'), '');
  assert.equal(normalizeUrl(''), '');
  assert.equal(normalizeUrl(null), '');
  assert.equal(normalizeUrl(undefined), '');
});

test('GitHub URLs key stably by github:owner/repo across path, suffix and case variants', () => {
  const variants = [
    'https://github.com/Owner/Repo',
    'https://www.github.com/owner/repo/',
    'https://github.com/owner/repo.git',
    'https://github.com/Owner/Repo/tree/main/packages',
    'https://github.com/Owner/Repo/issues/12?utm_source=hn#issuecomment-1',
    'git+https://github.com/Owner/Repo.git',
    'git@github.com:Owner/Repo.git',
    'ssh://git@github.com/Owner/Repo.git',
    'git://github.com/Owner/Repo.git',
  ];
  for (const variant of variants) {
    assert.equal(githubRepoFromUrl(variant), 'owner/repo', variant);
    assert.equal(urlKey(variant), 'github:owner/repo', variant);
  }
  assert.equal(urlKey('https://github.com/Other/Repo'), 'github:other/repo');
  assert.equal(githubRepoFromUrl('https://github.com/trending'), '');
  assert.equal(githubRepoFromUrl('https://github.com/orgs/foo'), '');
  assert.equal(githubRepoFromUrl('https://github.com/owner'), '');
  assert.equal(githubRepoFromUrl('https://notgithub.com/owner/repo'), '');
  // Non-repository GitHub pages fall back to generic URL normalization.
  assert.equal(urlKey('https://github.com/trending'), 'url:https://github.com/trending');
});

test('arXiv and Hugging Face paper URLs share paper:<id> keys regardless of version or .pdf', () => {
  const variants = [
    'https://arxiv.org/abs/2501.12345',
    'https://arxiv.org/abs/2501.12345v3',
    'https://arxiv.org/abs/2501.12345/',
    'http://www.arxiv.org/pdf/2501.12345v1.pdf',
    'https://arxiv.org/pdf/2501.12345.pdf',
    'https://arxiv.org/html/2501.12345v2',
    'https://huggingface.co/papers/2501.12345',
    'https://huggingface.co/papers/2501.12345v2',
    'https://huggingface.co/papers/2501.12345.pdf',
    'https://hf.co/papers/2501.12345?utm_source=newsletter',
  ];
  for (const variant of variants) {
    assert.equal(paperIdFromUrl(variant), '2501.12345', variant);
    assert.equal(urlKey(variant), 'paper:2501.12345', variant);
  }
  // Old-style arXiv identifiers keep their archive prefix and are lowercased.
  assert.equal(urlKey('https://arxiv.org/abs/cs/0112017v1'), 'paper:cs/0112017');
  assert.equal(urlKey('https://arxiv.org/pdf/math.GT/0309136v2'), 'paper:math.gt/0309136');
  // Non-paper pages are not forced into a paper key.
  assert.equal(paperIdFromUrl('https://arxiv.org/list/cs.AI/recent'), '');
  assert.equal(paperIdFromUrl('https://huggingface.co/papers'), '');
  assert.equal(paperIdFromUrl('https://huggingface.co/models/org/model'), '');
  assert.equal(urlKey('https://arxiv.org/list/cs.AI/recent'), 'url:https://arxiv.org/list/cs.AI/recent');
});

test('title normalization handles case, punctuation, apostrophes, full-width forms and CJK', () => {
  assert.equal(normalizeTitle('  Hello,   WORLD!!  '), 'hello world');
  assert.equal(normalizeTitle('ＡＩ 智能体：新进展！'), 'ai 智能体 新进展');
  assert.equal(normalizeTitle("OpenAI's Model: It's Here!"), 'openais model its here');
  assert.equal(normalizeTitle('OpenAI—GPT-5…'), 'openai gpt 5');
  assert.equal(normalizeTitle('A_B/C'), 'a b c');
  assert.equal(normalizeTitle('大模型：智能体，新进展！'), '大模型 智能体 新进展');
  assert.equal(normalizeTitle(null), '');
  // Normalization is idempotent even when lowercasing produces combining
  // marks that a second NFKC pass reorders.
  const combiningTitle = 'İ\u0327AΑΟi\u00a0 remote code execution';
  const normalizedCombining = 'i\u0327\u0307aαοi remote code execution';
  assert.equal(normalizeTitle(combiningTitle), normalizedCombining);
  assert.equal(normalizeTitle(normalizedCombining), normalizedCombining);
  assert.equal(normalizeTitle(normalizeTitle(combiningTitle)), normalizeTitle(combiningTitle));
  assert.equal(titleKey(combiningTitle), titleKey(normalizedCombining));
  assert.equal(titleKey('OpenAI Releases GPT-5!'), 'title:openai releases gpt 5');
  assert.equal(titleKey('openai   releases   gpt-5'), titleKey('OpenAI Releases GPT-5!'));
  assert.equal(titleKey('大模型智能体最新研究进展发布'), 'title:大模型智能体最新研究进展发布');
  // Short or content-free titles are not used as global suppression keys.
  assert.ok('AI News'.length < MIN_TITLE_KEY_LENGTH);
  assert.equal(titleKey('AI News'), '');
  assert.equal(titleKey('AI 快讯'), '');
  assert.equal(titleKey('!!!'), '');
  assert.equal(titleKey('   '), '');
  assert.equal(titleKey(null), '');
  const nineChars = 'OpenAI 发布';
  assert.equal([...normalizeTitle(nineChars)].length, 9);
  assert.equal(titleKey(nineChars), '');
  assert.notEqual(titleKey('OpenAI 发布新模型'), '');
});

test('fingerprintItem returns URL and informative title keys, and hashes are deterministic 128-bit hex', () => {
  const item = makeItem(
    'HTTPS://WWW.Example.com/post/?utm_source=x&b=2&a=1#top',
    'OpenAI Releases GPT-5!',
  );
  assert.deepEqual(fingerprintItem(item), [
    'url:https://example.com/post?a=1&b=2',
    'title:openai releases gpt 5',
  ]);
  assert.deepEqual(itemHashes(item), [
    hashKey('url:https://example.com/post?a=1&b=2'),
    hashKey('title:openai releases gpt 5'),
  ]);
  assert.match(hashKey('url:https://example.com/post?a=1&b=2'), /^[0-9a-f]{32}$/);
  assert.equal(hashKey('anything').length, HASH_HEX_LENGTH);
  assert.equal(hashKey('anything'), hashKey('anything'));
  assert.notEqual(hashKey('anything'), hashKey('anything else'));
  // Unusable URL plus short title yields no keys; a usable title alone is enough.
  assert.deepEqual(fingerprintItem({ url: 'not-a-url', title: 'Short' }), []);
  assert.deepEqual(fingerprintItem({ url: 'not-a-url', title: 'Sufficiently Informative Title' }), [
    'title:sufficiently informative title',
  ]);
  assert.deepEqual(fingerprintItem(null), []);
});

test('same-run dedupe filters duplicate URLs, informative titles and papers across sources', () => {
  const deduper = createDeduper();
  const original = makeItem('https://example.com/article?utm_source=hn', 'OpenAI Releases a New Model');
  const canonicalUrlCopy = makeItem(
    'https://www.example.com/article/?utm_medium=newsletter#comments',
    'OpenAI Releases a New Model',
    { sourceId: 'mirror', source: 'Mirror' },
  );
  const titleOnlyCopy = makeItem(
    'https://another-site.example.org/reposted-story',
    'OpenAI Releases a New Model!',
    { sourceId: 'repost', source: 'Repost' },
  );
  const differentUrlSameTitle = makeItem('https://site.example.net/other', 'OpenAI Releases a New Model');
  const distinct = makeItem('https://example.com/unique-story', 'A Completely Distinct Headline');
  const hfPaper = makeItem('https://huggingface.co/papers/2501.12345', 'Hugging Face Paper Title Here');
  const arxivPaper = makeItem(
    'https://arxiv.org/abs/2501.12345v2',
    'arXiv Mirror With A Different Title',
    { sourceId: 'arxiv' },
  );
  const untracked = { url: 'not-a-url', title: 'tiny' };

  assert.equal(deduper.inspect(original).status, 'new');
  assert.equal(deduper.accept(original).accepted, true);
  assert.equal(deduper.inspect(canonicalUrlCopy).status, 'same-run');
  assert.equal(deduper.inspect(titleOnlyCopy).status, 'same-run');
  assert.equal(deduper.inspect(differentUrlSameTitle).status, 'same-run');
  assert.equal(deduper.accept(canonicalUrlCopy).accepted, false);
  assert.equal(deduper.accept(titleOnlyCopy).accepted, false);
  assert.equal(deduper.accept(differentUrlSameTitle).accepted, false);
  assert.equal(deduper.accept(distinct).accepted, true);
  assert.equal(deduper.accept(hfPaper).accepted, true);
  assert.equal(deduper.inspect(arxivPaper).status, 'same-run');
  assert.equal(deduper.accept(arxivPaper).accepted, false);
  assert.equal(deduper.accept(untracked).status, 'untracked');

  assert.deepEqual(deduper.stats, {
    processed: 8,
    accepted: 4,
    filteredSeen: 0,
    filteredSameRun: 4,
    untracked: 1,
  });
  assert.equal(deduper.hasInRun(original), true);
  assert.equal(deduper.hasSeen(original), false);
});

test('short titles do not suppress unrelated URLs in the same run', () => {
  const deduper = createDeduper();
  const first = makeItem('https://example.com/news/1', 'AI 快讯');
  const second = makeItem('https://example.com/news/2', 'AI 快讯');
  assert.equal(deduper.accept(first).accepted, true);
  assert.equal(deduper.inspect(second).status, 'new');
  assert.equal(deduper.accept(second).accepted, true);
  assert.equal(deduper.stats.filteredSameRun, 0);
});

test('persistent seen hashes skip URL or title matches and do not suppress short titles', () => {
  const empty = createEmptyState({ updatedAt: '2026-01-01T00:00:00.000Z' });
  const old = makeItem('https://example.com/old-story?utm_source=rss', 'Old Story Headline About Models', {
    sourceId: 'feed',
  });
  const shortOld = makeItem('https://example.com/short-old', 'AI 快讯', { sourceId: 'feed' });

  const marked = markItemsSeen(empty, [old, shortOld], '2026-01-01');
  assert.equal(marked.addedCount, itemHashes(old).length + itemHashes(shortOld).length);
  assert.equal(marked.state.seen[hashKey(urlKey(old.url))], '2026-01-01');
  assert.equal(marked.state.seen[hashKey(titleKey(old.title))], '2026-01-01');
  assert.deepEqual(empty.seen, {}, 'markItemsSeen must not mutate its input state');

  const deduper = createDeduper({ seen: marked.state.seen });
  const sameUrlNewTitle = makeItem('https://example.com/old-story', 'A Brand New Headline For Old Link');
  const sameTitleNewUrl = makeItem(
    'https://mirror.example.net/reprint',
    'Old Story Headline About Models!',
    { sourceId: 'mirror' },
  );
  const fresh = makeItem('https://example.com/fresh-story', 'A Fresh Story Headline For Today');
  const unrelatedShortTitle = makeItem('https://example.com/short-new', 'AI 快讯');

  assert.equal(deduper.inspect(old).status, 'seen');
  assert.equal(deduper.inspect(sameUrlNewTitle).status, 'seen');
  assert.equal(deduper.inspect(sameTitleNewUrl).status, 'seen');
  assert.equal(deduper.inspect(fresh).status, 'new');
  assert.equal(deduper.inspect(unrelatedShortTitle).status, 'new');

  // selectCandidates skips seen items without consuming their slots.
  const selected = selectCandidates(deduper, [old, sameTitleNewUrl, fresh, unrelatedShortTitle], { limit: 2 });
  assert.deepEqual(selected, [fresh, unrelatedShortTitle]);
  assert.deepEqual(deduper.stats, {
    processed: 4,
    accepted: 2,
    filteredSeen: 2,
    filteredSameRun: 0,
    untracked: 0,
  });
});

test('selectCandidates applies limits only after dedupe and never marks dropped items', () => {
  const deduper = createDeduper();
  const items = [
    makeItem('https://example.com/1', 'First Distinct Candidate Headline'),
    makeItem('https://example.com/2', 'Second Distinct Candidate Headline'),
    makeItem('https://example.com/3', 'Third Distinct Candidate Headline'),
  ];
  const selected = selectCandidates(deduper, items, { limit: 2 });
  assert.deepEqual(selected, [items[0], items[1]]);
  assert.equal(deduper.stats.processed, 2);
  assert.equal(deduper.hasInRun(items[2]), false);
  assert.equal(deduper.inspect(items[2]).status, 'new');

  const zero = createDeduper();
  assert.deepEqual(selectCandidates(zero, items, { limit: 0 }), []);
  assert.equal(zero.stats.processed, 0);
  assert.equal(zero.hasInRun(items[0]), false);

  // Duplicates before a limit still consume no slot: items[1] is a duplicate of items[0].
  const duplicate = createDeduper();
  duplicate.accept(items[0]);
  const before = duplicate.stats;
  const second = makeItem('https://example.com/second', 'Second Distinct Candidate Headline');
  const third = makeItem('https://example.com/third', 'Third Distinct Candidate Headline');
  const picked = selectCandidates(duplicate, [items[0], second, third], { limit: 2 });
  assert.deepEqual(picked, [second, third]);
  assert.equal(duplicate.stats.filteredSameRun - before.filteredSameRun, 1);
});

test('resolveStatePath defaults to state/seen.json and honors NEWS_STATE_FILE', () => {
  assert.equal(resolveStatePath({ env: {}, root: REPO_ROOT }), path.join(REPO_ROOT, 'state', 'seen.json'));
  assert.equal(
    resolveStatePath({ env: { NEWS_STATE_FILE: '' }, root: REPO_ROOT }),
    path.join(REPO_ROOT, 'state', 'seen.json'),
  );
  assert.equal(
    resolveStatePath({ env: { NEWS_STATE_FILE: '   ' }, root: REPO_ROOT }),
    path.join(REPO_ROOT, 'state', 'seen.json'),
  );
  const absolute = path.join(REPO_ROOT, 'tmp-state-file.json');
  assert.equal(resolveStatePath({ env: { NEWS_STATE_FILE: absolute }, root: REPO_ROOT }), absolute);
  const cwd = path.join(REPO_ROOT, 'some-cwd');
  assert.equal(
    resolveStatePath({ env: { NEWS_STATE_FILE: 'relative/seen.json' }, root: REPO_ROOT, cwd }),
    path.resolve(cwd, 'relative/seen.json'),
  );
});
