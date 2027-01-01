import path from 'node:path';
import { LEXICON_REL_DIR, loadLexiconEntries, textHitsLexicon } from './sensitive-lexicon.mjs';

const FRONTIER_FIELDS = [
  'title',
  'sourceName',
  'sourceId',
  'lang',
  'publishedAt',
  'time',
  'authors',
  'contentStatus',
  'url',
  'discussionUrl',
  'summary',
  'abstract',
  'content',
  'description',
  'journal',
  'categories',
  'paperDate',
  'aiSummary',
];

const GITHUB_FIELDS = ['fullName', 'title', 'language', 'basis', 'url', 'summary', 'description'];

const VULN_FIELDS = [
  'title',
  'cveId',
  'ghsaId',
  'severity',
  'knownExploited',
  'publishedAt',
  'advisoryUrl',
  'url',
  'summary',
  'content',
  'description',
  'affected',
  'remediation',
  'kev',
  'aiEvidence',
  'references',
];

function appendStrings(value, out, depth = 0) {
  if (value === null || value === undefined || depth > 3) return;
  if (typeof value === 'string' || typeof value === 'number') {
    out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) appendStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) appendStrings(item, out, depth + 1);
  }
}

function fieldsFor(kind) {
  if (kind === 'github') return GITHUB_FIELDS;
  if (kind === 'vuln') return VULN_FIELDS;
  return FRONTIER_FIELDS;
}

/**
 * Build the text a prompt may expose from one candidate. Only prompt-visible
 * fields are scanned so filtering does not discard items for unseen metadata.
 */
export function candidateScanText(kind, item) {
  if (!item || typeof item !== 'object') return '';
  const out = [];
  for (const key of fieldsFor(kind)) {
    if (Object.prototype.hasOwnProperty.call(item, key)) appendStrings(item[key], out);
  }
  return out.join('\n');
}

export function candidateHitsLexicon(kind, item, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  const text = candidateScanText(kind, item);
  return text ? textHitsLexicon(text, entries) : false;
}

export function filterCleanCandidates(items, entries, kind) {
  const kept = [];
  let dropped = 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (candidateHitsLexicon(kind, item, entries)) dropped += 1;
    else kept.push(item);
  }
  return { kept, dropped };
}

export function filterGithubBundle(bundle, entries) {
  if (!bundle || typeof bundle !== 'object') return { bundle: null, droppedItems: 0, dropped: false };
  const originalItems = Array.isArray(bundle.items) ? bundle.items : [];
  const { kept, dropped } = filterCleanCandidates(originalItems, entries, 'github');
  if (originalItems.length > 0 && kept.length === 0) {
    return { bundle: null, droppedItems: dropped, dropped: true };
  }
  const items = kept.map((item, index) => ({ ...item, rank: index + 1 }));
  const filteredBundle = dropped > 0
    ? { ...bundle, title: `GitHub 当日 AI 项目 Top ${items.length}`, items }
    : { ...bundle, items };
  return { bundle: filteredBundle, droppedItems: dropped, dropped: false };
}

/**
 * Best-effort lexicon prefilter for raw.json. It filters selected entries,
 * removes hit GitHub subitems, filters reserves, and promotes clean reserves
 * back into the selected list so a normal day keeps its target count.
 */
export function sanitizeRawForGeneration(raw, entries) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const meta = { ...(source.meta && typeof source.meta === 'object' ? source.meta : {}) };
  const declaredTarget = Number(meta.targetN);
  const originalTarget = Number.isInteger(declaredTarget) && declaredTarget >= 0
    ? Math.min(declaredTarget, 100)
    : 100;

  const frontierFilter = filterCleanCandidates(source.frontier, entries, 'frontier');
  const paperFilter = filterCleanCandidates(source.papers, entries, 'paper');
  const originalBundles = Array.isArray(source.githubTop20) ? source.githubTop20 : [];
  const bundles = [];
  let githubItemsDropped = 0;
  let githubBundleDropped = false;
  for (const bundle of originalBundles) {
    if (!bundle || !Array.isArray(bundle.items)) {
      if (bundle) bundles.push(bundle);
      continue;
    }
    const filteredBundle = filterGithubBundle(bundle, entries);
    githubItemsDropped += filteredBundle.droppedItems;
    if (filteredBundle.bundle) bundles.push(filteredBundle.bundle);
    else githubBundleDropped = true;
  }

  const reservesSource = source.reserves && typeof source.reserves === 'object' ? source.reserves : {};
  const frontierReserveFilter = filterCleanCandidates(reservesSource.frontier, entries, 'frontier');
  const paperReserveFilter = filterCleanCandidates(reservesSource.papers, entries, 'paper');
  const frontier = [...frontierFilter.kept];
  const papers = [...paperFilter.kept];
  const reserveFrontier = [...frontierReserveFilter.kept];
  const reservePapers = [...paperReserveFilter.kept];

  const selectedKeys = new Set(
    [...frontier, ...papers].map((item) => String(item?.url ?? '').trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean),
  );
  const totalCapacity = frontier.length + papers.length + bundles.length + reserveFrontier.length + reservePapers.length;
  const desired = Math.min(originalTarget, totalCapacity);
  let promoted = 0;
  let turn = 0;
  while (frontier.length + papers.length + bundles.length < desired) {
    const order = turn % 2 === 0 ? ['frontier', 'papers'] : ['papers', 'frontier'];
    let picked = false;
    for (const kind of order) {
      const pool = kind === 'frontier' ? reserveFrontier : reservePapers;
      if (pool.length === 0) continue;
      const item = pool[0];
      const key = String(item?.url ?? '').trim().replace(/\/+$/, '').toLowerCase();
      if (key && selectedKeys.has(key)) {
        pool.shift();
        continue;
      }
      pool.shift();
      if (kind === 'frontier') frontier.push(item);
      else papers.push(item);
      if (key) selectedKeys.add(key);
      promoted += 1;
      picked = true;
      break;
    }
    if (!picked) break;
    turn += 1;
  }

  const finalCount = frontier.length + papers.length + bundles.length;
  const targetN = Math.min(originalTarget, finalCount);
  const results = {
    filteredFrontier: frontierFilter.dropped,
    filteredPapers: paperFilter.dropped,
    filteredGithubItems: githubItemsDropped,
    droppedGithubBundle: githubBundleDropped,
    filteredFrontierReserves: frontierReserveFilter.dropped,
    filteredPaperReserves: paperReserveFilter.dropped,
    promoted,
  };

  meta.targetN = targetN;
  meta.counts = {
    ...(meta.counts && typeof meta.counts === 'object' ? meta.counts : {}),
    frontier: frontier.length,
    githubTop20: bundles.length,
    githubItems: bundles.reduce((count, bundle) => count + (Array.isArray(bundle?.items) ? bundle.items.length : 0), 0),
    papers: papers.length,
    total: targetN,
  };
  meta.reserveCounts = {
    ...(meta.reserveCounts && typeof meta.reserveCounts === 'object' ? meta.reserveCounts : {}),
    frontier: reserveFrontier.length,
    papers: reservePapers.length,
  };
  meta.lexiconFilter = results;
  if (targetN < 100) {
    meta.shortfall = `词库预过滤后候选容量不足：目标 ${originalTarget} 条，实际 ${targetN} 条（frontier ${frontier.length} 条、githubTop20 ${bundles.length} 条、papers ${papers.length} 条）；已按实际可用数量生成。`;
  } else if (originalTarget >= 100 && totalCapacity >= 100) {
    meta.shortfall = null;
  }
  if (meta.selection && typeof meta.selection === 'object') {
    const selection = { ...meta.selection };
    if (selection.selected && typeof selection.selected === 'object') {
      selection.selected = {
        ...selection.selected,
        frontier: frontier.length,
        papers: papers.length,
        githubTop20: bundles.length,
        githubItems: bundles.reduce((count, bundle) => count + (Array.isArray(bundle?.items) ? bundle.items.length : 0), 0),
        total: targetN,
      };
    }
    if (selection.reserves && typeof selection.reserves === 'object') {
      selection.reserves = {
        ...selection.reserves,
        counts: {
          ...(selection.reserves.counts && typeof selection.reserves.counts === 'object' ? selection.reserves.counts : {}),
          frontier: reserveFrontier.length,
          papers: reservePapers.length,
        },
      };
    }
    meta.selection = selection;
  }

  return {
    raw: {
      ...source,
      meta,
      frontier,
      githubTop20: bundles,
      papers,
      reserves: {
        ...reservesSource,
        frontier: reserveFrontier,
        papers: reservePapers,
      },
    },
    stats: results,
  };
}

export function sanitizeVulnsForGeneration(vulns, entries) {
  const source = vulns && typeof vulns === 'object' ? vulns : {};
  const meta = { ...(source.meta && typeof source.meta === 'object' ? source.meta : {}) };
  const declaredTarget = Number(meta.targetN);
  const originalTarget = Number.isInteger(declaredTarget) && declaredTarget >= 0
    ? Math.min(declaredTarget, 50)
    : null;
  const itemFilter = filterCleanCandidates(source.vulns, entries, 'vuln');
  const reserveFilter = filterCleanCandidates(source.reserves, entries, 'vuln');
  const items = [...itemFilter.kept];
  const reserves = [...reserveFilter.kept];
  const seen = new Set(items.map((item) => String(item?.advisoryUrl || item?.url || '').trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean));
  const desired = originalTarget === null
    ? items.length
    : Math.min(originalTarget, items.length + reserves.length);
  let promoted = 0;
  while (items.length < desired && reserves.length > 0) {
    const item = reserves.shift();
    const key = String(item?.advisoryUrl || item?.url || '').trim().replace(/\/+$/, '').toLowerCase();
    if (key && seen.has(key)) continue;
    items.push(item);
    if (key) seen.add(key);
    promoted += 1;
  }
  const targetN = originalTarget === null ? items.length : Math.min(originalTarget, items.length);
  meta.targetN = targetN;
  if (meta.counts && typeof meta.counts === 'object') {
    meta.counts = {
      ...meta.counts,
      vulns: items.length,
      reserves: reserves.length,
    };
  }
  if ('reserveCounts' in meta) meta.reserveCounts = reserves.length;
  meta.lexiconFilter = {
    filteredVulns: itemFilter.dropped,
    filteredReserves: reserveFilter.dropped,
    promoted,
  };
  return {
    raw: { ...source, meta, vulns: items, reserves },
    stats: meta.lexiconFilter,
  };
}

export async function loadLexiconForFilter(root, explicitEntries) {
  if (Array.isArray(explicitEntries)) return explicitEntries;
  const { entries } = await loadLexiconEntries(path.join(root, LEXICON_REL_DIR));
  return entries;
}
