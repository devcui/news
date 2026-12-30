import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDeduper,
  createEmptyState,
  itemHashes,
  markItemsSeen,
  paperIdFromUrl,
  selectReportCandidates,
} from '../scripts/dedupe.mjs';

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

function emptyState() {
  return createEmptyState({ updatedAt: EPOCH });
}

test('frontier caps apply after historical and same-run dedupe, without consuming slots', () => {
  const h1 = makeItem('https://news.example.com/h1?utm_source=hn', 'Hacker News Story One', 'hacker-news');
  const h2 = makeItem('https://news.example.com/h2', 'Hacker News Story Two', 'hacker-news');
  const h3 = makeItem('https://news.example.com/h3', 'Hacker News Story Three', 'hacker-news');
  const h4 = makeItem('https://news.example.com/h4', 'Hacker News Story Four', 'hacker-news');
  const q1UrlDup = makeItem(
    'https://www.news.example.com/h2/?utm_medium=qiita',
    'Qiita Rewrite Of Hacker News Story Two',
    'qiita',
  );
  const q2 = makeItem('https://qiita.example.com/q2', 'Qiita Article Number Two', 'qiita');
  const q3 = makeItem('https://qiita.example.com/q3', 'Qiita Article Number Three', 'qiita');
  const fUrlDup = makeItem(
    'https://news.example.com/h3/?utm_campaign=feed',
    'Feed Rewrite Of Hacker News Story Three',
    'feed-a',
  );
  const fTitleDup = makeItem(
    'https://syndicate.example.net/q2-repost',
    'Qiita Article Number Two!',
    'feed-a',
  );
  const f1 = makeItem('https://feed-a.example.com/1', 'Feed A Article Number One', 'feed-a');
  const f2 = makeItem('https://feed-a.example.com/2', 'Feed A Article Number Two', 'feed-a');
  const f3 = makeItem('https://feed-a.example.com/3', 'Feed A Article Number Three', 'feed-a');

  const seen = markItemsSeen(emptyState(), [h1], '2026-01-01').state;
  const deduper = createDeduper({ seen: seen.seen });
  const result = selectReportCandidates(
    deduper,
    {
      feeds: [{ id: 'feed-a', items: [fUrlDup, fTitleDup, f1, f2, f3], limit: 2 }],
      hackerNews: [h1, h2, h3, h4],
      qiita: [q1UrlDup, q2, q3],
      githubTrending: [],
      githubSearch: [],
      hfPapers: [],
      arxiv: [],
    },
    { hackerNews: 2, qiita: 2, githubTop: 20 },
  );

  // h1 was seen previously; h2/h3 fill HN's two slots and h4 is dropped by the cap.
  // Qiita's h2 copy is same-run, so q2/q3 fill its slots. Feed-a's URL copy of h3
  // and title copy of q2 are same-run; f1/f2 fill its slots and f3 is dropped by limit.
  assert.deepEqual(result.frontier, [h2, h3, q2, q3, f1, f2]);
  assert.equal(result.selections.hackerNews.length, 2);
  assert.equal(result.selections.qiita.length, 2);
  assert.equal(result.selections.feeds.length, 1);
  assert.deepEqual(result.selections.feeds[0], [f1, f2]);
  assert.equal(result.stats.filteredSeen, 1);
  assert.equal(result.stats.filteredSameRun, 3);
  assert.equal(result.stats.filteredTotal, 4);
  assert.equal(result.stats.untracked, 0);
  assert.deepEqual(result.stats.finalCounts, { frontier: 6, githubTop20: 0, papers: 0 });
  assert.deepEqual(result.stats.bySource, {
    'hacker-news': { fetched: 4, selected: 2, filteredSeen: 1, filteredSameRun: 0, untracked: 0 },
    qiita: { fetched: 3, selected: 2, filteredSeen: 0, filteredSameRun: 1, untracked: 0 },
    'feed-a': { fetched: 5, selected: 2, filteredSeen: 0, filteredSameRun: 2, untracked: 0 },
    'github-trending': { fetched: 0, selected: 0, filteredSeen: 0, filteredSameRun: 0, untracked: 0 },
    'github-search': { fetched: 0, selected: 0, filteredSeen: 0, filteredSameRun: 0, untracked: 0 },
    'hf-papers': { fetched: 0, selected: 0, filteredSeen: 0, filteredSameRun: 0, untracked: 0 },
    arxiv: { fetched: 0, selected: 0, filteredSeen: 0, filteredSameRun: 0, untracked: 0 },
  });
  // Items dropped by a cap are not treated as collected in this run.
  assert.equal(deduper.hasInRun(h4), false);
  assert.equal(deduper.hasInRun(f3), false);
  assert.equal(deduper.inspect(h4).status, 'new');
  assert.equal(deduper.inspect(f3).status, 'new');

  // Next day: only the items actually selected on day one become historical seen.
  const committed = markItemsSeen(emptyState(), result.frontier, '2026-01-02').state;
  const day2 = createDeduper({ seen: committed.seen });
  for (const item of result.frontier) {
    assert.equal(day2.inspect(item).status, 'seen', `day-one final item should be seen: ${item.url}`);
  }
  assert.equal(day2.inspect(h4).status, 'new', 'h4 was dropped by the HN cap and must stay eligible');
  assert.equal(day2.inspect(f3).status, 'new', 'f3 was dropped by the feed cap and must stay eligible');
});

test('GitHub selection takes Trending first and fills remaining Top 20 slots with unseen Search repos', () => {
  // Case 1: Trending alone fills the cap; Search repos are not inspected at all.
  const t1 = makeItem('https://github.com/acme/one', 'Acme/One', 'github-trending');
  const t2 = makeItem('https://github.com/acme/two', 'Acme/Two', 'github-trending');
  const t3 = makeItem('https://github.com/acme/three', 'Acme/Three', 'github-trending');
  const t4 = makeItem('https://github.com/acme/four', 'Acme/Four', 'github-trending');
  const t5 = makeItem('https://github.com/acme/five', 'Acme/Five', 'github-trending');
  const sT2Dup = makeItem('https://github.com/ACME/two.git?utm_source=search', 'Acme/Two', 'github-search');
  const s1 = makeItem('https://github.com/beta/one', 'Beta/One', 'github-search');
  const s2 = makeItem('https://github.com/beta/two', 'Beta/Two', 'github-search');

  const seen = markItemsSeen(emptyState(), [t1], '2026-01-01').state;
  const deduper = createDeduper({ seen: seen.seen });
  const full = selectReportCandidates(
    deduper,
    { githubTrending: [t1, t2, t3, t4, t5], githubSearch: [sT2Dup, s1, s2] },
    { githubTop: 3 },
  );
  assert.deepEqual(
    full.selections.githubTrending.map((item) => item.url),
    [t2.url, t3.url, t4.url],
  );
  assert.deepEqual(full.selections.githubSearch, []);
  assert.deepEqual(
    full.githubTop.map(({ rank, url }) => ({ rank, url })),
    [
      { rank: 1, url: t2.url },
      { rank: 2, url: t3.url },
      { rank: 3, url: t4.url },
    ],
  );
  assert.deepEqual(full.stats.finalCounts, { frontier: 0, githubTop20: 3, papers: 0 });
  assert.deepEqual(full.stats.bySource['github-trending'], {
    fetched: 5,
    selected: 3,
    filteredSeen: 1,
    filteredSameRun: 0,
    untracked: 0,
  });
  assert.deepEqual(full.stats.bySource['github-search'], {
    fetched: 3,
    selected: 0,
    filteredSeen: 0,
    filteredSameRun: 0,
    untracked: 0,
  });
  assert.equal(deduper.hasInRun(t5), false, 't5 was dropped by the Top cap and is not collected');
  assert.equal(deduper.hasInRun(s1), false, 'Search was not inspected once Trending filled the cap');

  // Case 2: Trending has two selected repos, so Search fills exactly one more slot.
  const t2b = makeItem('https://github.com/gamma/two', 'Gamma/Two', 'github-trending');
  const t2c = makeItem('https://github.com/gamma/three', 'Gamma/Three', 'github-trending');
  const sT2bDup = makeItem('https://github.com/GAMMA/two/tree/main', 'Gamma/Two', 'github-search');
  const sAlpha = makeItem('https://github.com/delta/alpha', 'Delta/Alpha', 'github-search');
  const sBeta = makeItem('https://github.com/delta/beta', 'Delta/Beta', 'github-search');
  const sGamma = makeItem('https://github.com/delta/gamma', 'Delta/Gamma', 'github-search');
  const seen2 = markItemsSeen(emptyState(), [t1], '2026-01-01').state;
  const deduper2 = createDeduper({ seen: seen2.seen });
  const mixed = selectReportCandidates(
    deduper2,
    { githubTrending: [t1, t2b, t2c], githubSearch: [sT2bDup, sAlpha, sBeta, sGamma] },
    { githubTop: 3 },
  );
  assert.deepEqual(
    mixed.githubTop.map(({ rank, url }) => ({ rank, url })),
    [
      { rank: 1, url: t2b.url },
      { rank: 2, url: t2c.url },
      { rank: 3, url: sAlpha.url },
    ],
  );
  assert.deepEqual(
    mixed.selections.githubSearch.map((item) => item.url),
    [sAlpha.url],
  );
  assert.deepEqual(mixed.stats.bySource['github-trending'], {
    fetched: 3,
    selected: 2,
    filteredSeen: 1,
    filteredSameRun: 0,
    untracked: 0,
  });
  assert.deepEqual(mixed.stats.bySource['github-search'], {
    fetched: 4,
    selected: 1,
    filteredSeen: 0,
    filteredSameRun: 1,
    untracked: 0,
  });
  assert.equal(deduper2.hasInRun(sBeta), false, 'items after the Top cap are not marked collected');
  assert.equal(deduper2.hasInRun(sGamma), false);
  // The Search duplicate shares its repo key (and hashes) with an accepted Trending repo.
  assert.equal(deduper2.inspect(sT2bDup).status, 'same-run');
  assert.deepEqual(itemHashes(sT2bDup), itemHashes(t2b));

  // Case 3: Trending failed (empty) while Search still works; Search fills the Top list.
  const fallback = selectReportCandidates(
    createDeduper(),
    { githubTrending: [], githubSearch: [s1, s2, sAlpha, sBeta] },
    { githubTop: 2 },
  );
  assert.deepEqual(
    fallback.githubTop.map(({ rank, url }) => ({ rank, url })),
    [
      { rank: 1, url: s1.url },
      { rank: 2, url: s2.url },
    ],
  );
  assert.deepEqual(fallback.stats.bySource['github-trending'], {
    fetched: 0,
    selected: 0,
    filteredSeen: 0,
    filteredSameRun: 0,
    untracked: 0,
  });
  assert.equal(fallback.stats.bySource['github-search'].selected, 2);
});

test('papers dedupe HF and arXiv before source caps and the combined cap', () => {
  const hf = [];
  for (let i = 1; i <= 14; i += 1) {
    hf.push(
      makeItem(
        `https://huggingface.co/papers/2501.${String(i).padStart(5, '0')}`,
        `Hugging Face Paper Title Number ${i}`,
        'hf-papers',
      ),
    );
  }
  // arXiv repeats hf[1] (paper 2501.00002) under a different URL and title.
  const arxivDup = makeItem(
    'https://arxiv.org/abs/2501.00002v2',
    'arXiv Version Of Hugging Face Paper Two',
    'arxiv',
  );
  const arxivUnique = [];
  for (let i = 0; i < 11; i += 1) {
    arxivUnique.push(
      makeItem(
        `https://arxiv.org/abs/2501.${String(10000 + i).padStart(5, '0')}`,
        `arXiv Unique Paper Title Number ${i + 1}`,
        'arxiv',
      ),
    );
  }
  const arxiv = [arxivDup, ...arxivUnique];

  // hf[0] was collected on a previous day.
  const seen = markItemsSeen(emptyState(), [hf[0]], '2026-01-01').state;
  const deduper = createDeduper({ seen: seen.seen });
  const result = selectReportCandidates(
    deduper,
    { hfPapers: hf, arxiv },
    { hfPapers: 12, arxiv: 12, paperCombined: 20 },
  );

  // HF: hf[0] seen -> hf[1..12] selected (12), hf[13] dropped by HF cap.
  assert.deepEqual(result.selections.hfPapers, hf.slice(1, 13));
  // arXiv cap = min(12, 20 - 12) = 8; the repeated paper is filtered first, so 8 new ones fit.
  assert.deepEqual(result.selections.arxiv, arxivUnique.slice(0, 8));
  assert.deepEqual(result.papers, [...hf.slice(1, 13), ...arxivUnique.slice(0, 8)]);
  assert.equal(result.papers.length, 20);
  assert.equal(new Set(result.papers.map((paper) => paperIdFromUrl(paper.url))).size, 20);
  assert.equal(
    result.papers.filter((paper) => paperIdFromUrl(paper.url) === '2501.00002').length,
    1,
    'the HF/arXiv duplicate paper appears exactly once',
  );
  assert.deepEqual(result.stats.finalCounts, { frontier: 0, githubTop20: 0, papers: 20 });
  assert.deepEqual(result.stats.bySource['hf-papers'], {
    fetched: 14,
    selected: 12,
    filteredSeen: 1,
    filteredSameRun: 0,
    untracked: 0,
  });
  assert.deepEqual(result.stats.bySource.arxiv, {
    fetched: 12,
    selected: 8,
    filteredSeen: 0,
    filteredSameRun: 1,
    untracked: 0,
  });
  assert.equal(result.stats.filteredSeen, 1);
  assert.equal(result.stats.filteredSameRun, 1);
  assert.equal(deduper.hasInRun(hf[13]), false, 'hf[13] was dropped by the HF cap');
  assert.equal(deduper.hasInRun(arxivUnique[8]), false, 'arxivUnique[8] was dropped by the combined cap');

  // A smaller combined cap also limits HF, and an exhausted combined cap leaves arXiv uninspected.
  const small = selectReportCandidates(
    createDeduper(),
    { hfPapers: hf.slice(0, 5), arxiv: arxivUnique.slice(0, 3) },
    { hfPapers: 4, arxiv: 2, paperCombined: 3 },
  );
  assert.equal(small.papers.length, 3);
  assert.deepEqual(small.papers, hf.slice(0, 3));
  assert.deepEqual(small.selections.arxiv, []);
  assert.equal(small.stats.bySource['hf-papers'].selected, 3);
  assert.equal(small.stats.bySource['hf-papers'].fetched, 5);
  assert.equal(small.stats.bySource.arxiv.fetched, 3);
  assert.equal(small.stats.bySource.arxiv.selected, 0);
});

test('category priority is frontier -> GitHub -> papers for shared URLs and titles', () => {
  const hnRepo = makeItem(
    'https://github.com/Acme/Tool',
    'Acme Tool Discussion On Hacker News',
    'hacker-news',
  );
  const hnShared = makeItem(
    'https://blog.example.com/shared-story',
    'Shared Cross Category Story Headline',
    'hacker-news',
  );
  const trendRepo = makeItem(
    'https://github.com/acme/tool.git?utm_source=trending',
    'Acme/Tool',
    'github-trending',
  );
  const trendOther = makeItem('https://github.com/gamma/other', 'Gamma/Other', 'github-trending');
  const searchRepo = makeItem(
    'https://github.com/ACME/TOOL/issues',
    'Acme/Tool',
    'github-search',
  );
  const searchOther = makeItem('https://github.com/delta/project', 'Delta/Project', 'github-search');
  const hfTitleDup = makeItem(
    'https://huggingface.co/papers/2502.00001',
    'Shared Cross Category Story Headline!',
    'hf-papers',
  );
  const hfUrlDup = makeItem(
    'https://blog.example.com/shared-story?utm_source=hf',
    'A Different Hugging Face Paper Title',
    'hf-papers',
  );
  const hfUnique = makeItem(
    'https://huggingface.co/papers/2502.00002',
    'A Unique Paper From Hugging Face',
    'hf-papers',
  );
  const arxivDupHf = makeItem(
    'https://arxiv.org/abs/2502.00002v2',
    'arXiv Copy Of Unique Paper',
    'arxiv',
  );
  const arxivUnique = makeItem(
    'https://arxiv.org/abs/2502.00003',
    'A Unique Paper From arXiv Listing',
    'arxiv',
  );

  const deduper = createDeduper();
  const result = selectReportCandidates(
    deduper,
    {
      hackerNews: [hnRepo, hnShared],
      githubTrending: [trendRepo, trendOther],
      githubSearch: [searchRepo, searchOther],
      hfPapers: [hfTitleDup, hfUrlDup, hfUnique],
      arxiv: [arxivDupHf, arxivUnique],
    },
    { hackerNews: 10, qiita: 0, githubTop: 2, hfPapers: 5, arxiv: 5, paperCombined: 5 },
  );

  assert.deepEqual(result.frontier, [hnRepo, hnShared]);
  assert.deepEqual(
    result.githubTop.map(({ rank, url }) => ({ rank, url })),
    [
      { rank: 1, url: trendOther.url },
      { rank: 2, url: searchOther.url },
    ],
  );
  assert.deepEqual(result.papers, [hfUnique, arxivUnique]);
  assert.deepEqual(result.stats.finalCounts, { frontier: 2, githubTop20: 2, papers: 2 });
  assert.deepEqual(result.stats.bySource, {
    'hacker-news': { fetched: 2, selected: 2, filteredSeen: 0, filteredSameRun: 0, untracked: 0 },
    qiita: { fetched: 0, selected: 0, filteredSeen: 0, filteredSameRun: 0, untracked: 0 },
    'github-trending': { fetched: 2, selected: 1, filteredSeen: 0, filteredSameRun: 1, untracked: 0 },
    'github-search': { fetched: 2, selected: 1, filteredSeen: 0, filteredSameRun: 1, untracked: 0 },
    'hf-papers': { fetched: 3, selected: 1, filteredSeen: 0, filteredSameRun: 2, untracked: 0 },
    arxiv: { fetched: 2, selected: 1, filteredSeen: 0, filteredSameRun: 1, untracked: 0 },
  });
  assert.equal(result.stats.filteredSameRun, 5);
  assert.equal(result.stats.filteredSeen, 0);
  // Rejected candidates match an accepted key but must not leak their other, unique key
  // into the same-run set.
  for (const rejected of [hfTitleDup, hfUrlDup, trendRepo]) {
    assert.equal(deduper.inspect(rejected).status, 'same-run');
  }
  assert.equal(
    deduper.hasInRun({ url: hfTitleDup.url, title: '' }),
    false,
    'rejected HF paper must not leak its unique paper URL key',
  );
  assert.equal(
    deduper.hasInRun({ url: '', title: hfUrlDup.title }),
    false,
    'rejected HF URL duplicate must not leak its unique title key',
  );
});
