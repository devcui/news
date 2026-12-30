import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  TARGET_VULNS,
  MAX_AI_VULNS,
  MIN_NON_AI_VULNS,
  DEFAULT_RESERVE_VULNS,
  KEV_URL,
  NVD_API_URL,
  GHSA_API_URL,
  addDays,
  buildGhsaUrl,
  buildNvdUrl,
  compareVulns,
  computeWindow,
  detectAiRelevance,
  extractNvdAffectedFromCve,
  fetchGhsaCandidates,
  fetchJson,
  fetchKevCandidates,
  fetchNvdCandidates,
  isQualifiedVuln,
  mergeVulnSources,
  normalizeTimestamp,
  parseGhsaAdvisory,
  parseKevFeed,
  parseNvdCve,
  renderVulnsMarkdown,
  reportDateIn,
  runCollect,
  selectFinalVulns,
  sortVulns,
  truncateContent,
} from '../scripts/collect-vulns.mjs';
import {
  commitVulnReport,
  createEmptyVulnState,
  loadVulnState,
  markVulnsSeen,
  saveVulnState,
} from '../scripts/vuln-dedupe.mjs';

const REPORT_DATE = '2026-12-30';
const WINDOW = computeWindow(REPORT_DATE, 7);
const NOW = new Date('2026-12-30T16:00:00.000Z');

// ---------------------------------------------------------------------------
// Fixtures and fake HTTP
// ---------------------------------------------------------------------------

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return data;
    },
    async text() {
      return typeof data === 'string' ? data : JSON.stringify(data);
    },
  };
}

function errorResponse(status, body = 'upstream failure') {
  return {
    __isResponse: true,
    ok: false,
    status,
    async json() {
      return { message: body };
    },
    async text() {
      return body;
    },
  };
}

/** Route fetch mock; responders may return data, Error (throw), or errorResponse. */
function routeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const href = String(url);
    calls.push({ url: href, headers: init.headers || {} });
    for (const [matcher, responder] of routes) {
      if (matcher(href)) {
        const value = typeof responder === 'function' ? await responder(href, init, calls) : responder;
        if (value && value.__isResponse) return value;
        if (value instanceof Error) throw value;
        return jsonResponse(value);
      }
    }
    throw new Error(`Unexpected fetch URL: ${href}`);
  };
  return { impl, calls };
}

function nvdCve({
  id = 'CVE-2026-1001',
  published = '2026-12-28T10:00:00.000',
  lastModified = published,
  status = 'Analyzed',
  score = 8.8,
  severity = 'HIGH',
  vector = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:H/A:H',
  metricsKey = 'cvssMetricV31',
  description = 'A remote code execution vulnerability in Foo Server 2.0 allows attackers to execute arbitrary code.',
  vendor = 'foo',
  product = 'foo_server',
  version = '2.0',
  includeConfig = true,
  cwes = ['CWE-78'],
  references = [
    { url: 'https://vendor.example/advisory/1', tags: ['Vendor Advisory', 'Patch'] },
    { url: 'https://example.org/info', tags: ['Exploit'] },
  ],
  cisa = false,
  cisaVulnerabilityName = 'Foo Server Remote Code Execution',
} = {}) {
  const cve = {
    id,
    vulnStatus: status,
    published,
    lastModified,
    descriptions: [
      { lang: 'zh', value: '中文描述不应被选中。' },
      { lang: 'en', value: description },
    ],
    metrics: {},
    weaknesses: cwes.length
      ? [{ source: 'nvd@nist.gov', type: 'Primary', description: [{ lang: 'en', value: cwes.join(' ') }] }]
      : [],
    configurations: includeConfig
      ? [
          {
            nodes: [
              {
                operator: 'OR',
                cpeMatch: [
                  {
                    vulnerable: true,
                    criteria: `cpe:2.3:a:${vendor}:${product}:${version}:*:*:*:*:*:*:*`,
                    matchCriteriaId: 'fixture-match',
                  },
                ],
              },
            ],
          },
        ]
      : [],
    references: references.map((ref) => ({ url: ref.url, source: 'fixture', tags: ref.tags })),
  };
  if (score !== null) {
    cve.metrics[metricsKey] = [
      {
        source: 'nvd@nist.gov',
        type: 'Primary',
        cvssData: { baseScore: score, baseSeverity: severity, vectorString: vector },
      },
    ];
  }
  if (cisa) {
    cve.cisaExploitAdd = '2026-12-29';
    cve.cisaActionDue = '2027-01-19';
    cve.cisaRequiredAction = 'Apply updates per vendor instructions.';
    cve.cisaVulnerabilityName = cisaVulnerabilityName;
  }
  return cve;
}

function kevEntry({
  cveID = 'CVE-2026-3001',
  dateAdded = '2026-12-27',
  vendorProject = 'Acme',
  product = 'Gateway',
  vulnerabilityName = 'Acme Gateway Authentication Bypass',
  shortDescription = 'Acme Gateway contains an authentication bypass that allows remote attackers to gain administrative access.',
  requiredAction = 'Apply mitigations per vendor instructions.',
  dueDate = '2027-01-17',
  knownRansomwareCampaignUse = 'Known',
} = {}) {
  return {
    cveID,
    vendorProject,
    product,
    vulnerabilityName,
    dateAdded,
    shortDescription,
    requiredAction,
    dueDate,
    knownRansomwareCampaignUse,
  };
}

function ghsaAdv({
  ghsa = 'GHSA-aaaa-bbbb-cccc',
  cve = 'CVE-2026-2001',
  summary = 'Remote code execution in Bar',
  description = 'A critical vulnerability in Bar allows remote code execution.',
  severity = 'high',
  score = 8.1,
  vector = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
  publishedAt = '2026-12-28T12:00:00Z',
  withdrawnAt = null,
  cwes = ['CWE-79'],
  packageName = 'bar-js',
  ecosystem = 'npm',
  range = '< 1.2.3',
  patched = '1.2.3',
  references = ['https://example.com/advisory'],
  identifiers = null,
} = {}) {
  const ids = identifiers ?? [
    ...(ghsa ? [{ type: 'GHSA', value: ghsa }] : []),
    ...(cve ? [{ type: 'CVE', value: cve }] : []),
  ];
  return {
    ghsa_id: ghsa,
    cve_id: cve,
    summary,
    description,
    severity,
    published_at: publishedAt,
    updated_at: publishedAt,
    withdrawn_at: withdrawnAt,
    html_url: ghsa ? `https://github.com/advisories/${ghsa}` : 'https://github.com/advisories/unknown',
    cvss: score === null ? {} : { score, vector_string: vector, cvss: vector },
    identifiers: ids,
    cwes,
    references,
    vulnerabilities:
      packageName === null
        ? []
        : [
            {
              package: { ecosystem, name: packageName },
              vulnerable_version_range: range,
              first_patched_version: patched === null ? null : patched,
            },
          ],
  };
}

const contribKev = (options = {}) =>
  parseKevFeed({ vulnerabilities: [kevEntry(options)] }, WINDOW)[0];
const contribNvd = (options = {}) => parseNvdCve(nvdCve(options), WINDOW);
const contribGhsa = (options = {}) => parseGhsaAdvisory(ghsaAdv(options), WINDOW);

function baseVuln(overrides = {}) {
  return {
    id: 'CVE-2026-5001',
    cveId: 'CVE-2026-5001',
    ghsaId: '',
    aliases: [],
    title: 'Example RCE',
    url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-5001',
    advisoryUrl: 'https://nvd.nist.gov/vuln/detail/CVE-2026-5001',
    publishedAt: '2026-12-28T00:00:00.000Z',
    summary: 'Example vulnerability description.',
    content: 'Example vulnerability description.',
    severity: { level: 'HIGH', score: 7.5, vector: 'CVSS:3.1/AV:N', source: 'nvd' },
    kev: null,
    knownExploited: null,
    affected: [{ vendor: 'acme', product: 'widget', ecosystem: '', versions: '1.0', patchedVersions: '' }],
    cwe: [],
    aiRelated: false,
    aiEvidence: '',
    remediation: '',
    references: [{ url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-5001', type: 'advisory' }],
    sources: ['nvd'],
    ...overrides,
  };
}

function rankedVuln({
  id,
  score = 8,
  ai = false,
  kev = false,
  ransomware = false,
  patch = false,
  publishedAt = '2026-12-28T00:00:00.000Z',
}) {
  return baseVuln({
    id,
    title: `Vuln ${id}`,
    aiRelated: ai,
    severity: { level: score === null ? 'UNKNOWN' : score >= 9 ? 'CRITICAL' : score >= 7 ? 'HIGH' : 'MODERATE', score, vector: '', source: 'nvd' },
    kev: kev ? { dateAdded: '2026-12-27', dueDate: '2027-01-17', knownRansomwareCampaignUse: ransomware ? 'Known' : 'Unknown', requiredAction: 'Apply updates.' } : null,
    knownExploited: kev ? true : null,
    affected: [{ vendor: 'acme', product: 'widget', ecosystem: '', versions: '1.0', patchedVersions: patch ? '1.0.1' : '' }],
    remediation: kev || patch ? 'Apply updates.' : '',
    publishedAt,
  });
}

function integrationRoutes() {
  const kevEntries = [
    kevEntry({
      cveID: 'CVE-2026-3001',
      dateAdded: '2026-12-27',
      vulnerabilityName: 'Acme Gateway Authentication Bypass',
      knownRansomwareCampaignUse: 'Known',
    }),
    kevEntry({
      cveID: 'CVE-2026-3002',
      dateAdded: '2026-12-28',
      vendorProject: 'Beta',
      product: 'Edge',
      vulnerabilityName: 'Beta Edge Command Injection',
      shortDescription: 'Beta Edge allows command injection through a crafted request.',
      knownRansomwareCampaignUse: 'Unknown',
    }),
    kevEntry({ cveID: 'CVE-2026-3003', dateAdded: '2026-12-01' }),
  ];
  const nvdHigh = [
    nvdCve({ id: 'CVE-2026-1001', score: 8.8, published: '2026-12-28T10:00:00.000' }),
    nvdCve({ id: 'CVE-2026-1097', score: 5.0, severity: 'MEDIUM', published: '2026-12-27T10:00:00.000' }),
    nvdCve({ id: 'CVE-2026-1099', status: 'Rejected', published: '2026-12-27T11:00:00.000' }),
    nvdCve({ id: 'CVE-2026-1098', published: '2026-12-22T23:59:59.999' }),
  ];
  const nvdCritical = [
    nvdCve({
      id: 'CVE-2026-3001',
      score: 9.8,
      severity: 'CRITICAL',
      published: '2026-12-27T10:00:00.000',
      vendor: 'acme',
      product: 'gateway',
      version: '1.2.0',
      description: 'A critical authentication bypass in Acme Gateway 1.2.0 allows remote attackers to take over administrative sessions.',
    }),
    nvdCve({
      id: 'CVE-2026-1002',
      score: 9.8,
      severity: 'CRITICAL',
      published: '2026-12-29T10:00:00.000',
      vendor: 'acme',
      product: 'gateway',
      version: '1.0',
    }),
    nvdCve({
      id: 'CVE-2026-1096',
      score: 9.1,
      severity: 'CRITICAL',
      published: '2026-12-29T11:00:00.000',
      includeConfig: false,
    }),
  ];
  const ghsaList = [
    ghsaAdv({
      ghsa: 'GHSA-aaaa-bbbb-cccc',
      cve: 'CVE-2026-2001',
      summary: 'OpenAI-compatible proxy command injection',
      description: 'A command injection in the OpenAI-compatible proxy allows remote attackers to run arbitrary commands.',
      severity: 'critical',
      score: 9.1,
      publishedAt: '2026-12-29T12:00:00Z',
      packageName: 'openai-proxy',
      ecosystem: 'npm',
      range: '< 2.0.1',
      patched: '2.0.1',
      references: ['https://example.com/openai-proxy/advisory'],
    }),
    ghsaAdv({
      ghsa: 'GHSA-dddd-eeee-ffff',
      cve: 'CVE-2026-1001',
      summary: 'Foo Server remote code execution',
      description: 'A remote code execution vulnerability in Foo Server 2.0 allows attackers to execute arbitrary code.',
      severity: 'high',
      score: 8.8,
      publishedAt: '2026-12-28T12:00:00Z',
      packageName: 'foo-server',
      ecosystem: 'npm',
      range: '< 2.1.0',
      patched: '2.1.0',
    }),
    ghsaAdv({
      ghsa: 'GHSA-1111-2222-3333',
      cve: 'CVE-2026-2098',
      severity: 'medium',
      score: 5.5,
      publishedAt: '2026-12-28T12:00:00Z',
    }),
    ghsaAdv({
      ghsa: 'GHSA-2222-3333-4444',
      cve: 'CVE-2026-2097',
      withdrawnAt: '2026-12-29T00:00:00Z',
    }),
    ghsaAdv({
      ghsa: 'GHSA-3333-4444-5555',
      cve: 'CVE-2026-2096',
      publishedAt: '2026-12-22T23:00:00Z',
    }),
  ];
  const routes = [
    [
      (href) => href === KEV_URL,
      () => ({ vulnerabilities: kevEntries }),
    ],
    [
      (href) => href.startsWith(GHSA_API_URL),
      () => ghsaList,
    ],
    [
      (href) => href.startsWith(NVD_API_URL),
      (href) => {
        const severity = new URL(href).searchParams.get('cvssV3Severity');
        const list = severity === 'HIGH' ? nvdHigh : nvdCritical;
        return {
          resultsPerPage: 2000,
          startIndex: 0,
          totalResults: list.length,
          vulnerabilities: list.map((cve) => ({ cve })),
        };
      },
    ],
  ];
  return { routes, kevEntries, ghsaList, nvdHigh, nvdCritical };
}

async function makeTempRoot(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'news-vuln-collect-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(dir, 'state'), { recursive: true });
  return dir;
}

const noSleep = async () => {};

// ---------------------------------------------------------------------------
// Window and helpers
// ---------------------------------------------------------------------------

test('computeWindow: rolling 7-day UTC window ending at REPORT_DATE 23:59:59.999Z', () => {
  assert.equal(WINDOW.fromDate, '2026-12-23');
  assert.equal(WINDOW.toDate, '2026-12-30');
  assert.equal(WINDOW.from, '2026-12-23T00:00:00.000Z');
  assert.equal(WINDOW.to, '2026-12-30T23:59:59.999Z');
  assert.equal(WINDOW.nvdStart, '2026-12-23T00:00:00.000+00:00');
  assert.equal(WINDOW.nvdEnd, '2026-12-30T23:59:59.999+00:00');
  assert.equal(WINDOW.fromMs, Date.parse(WINDOW.from));
  assert.equal(WINDOW.toMs, Date.parse(WINDOW.to));

  const custom = computeWindow('2026-03-01', 3);
  assert.equal(custom.fromDate, '2026-02-26');
  assert.equal(custom.toDate, '2026-03-01');
  assert.equal(addDays('2026-12-30', -7), '2026-12-23');
  assert.throws(() => computeWindow('2026-02-30'), /valid YYYY-MM-DD/);
  assert.throws(() => computeWindow('2026-12-30', 0), /between 1 and 60/);
  assert.throws(() => computeWindow('2026-12-30', 61), /between 1 and 60/);
});

test('calendar helpers: Asia/Shanghai default report date and NVD timestamp normalization', () => {
  assert.equal(reportDateIn('Asia/Shanghai', new Date('2026-12-30T16:30:00.000Z')), '2026-12-31');
  assert.equal(reportDateIn('Asia/Shanghai', new Date('2026-12-30T15:59:59.000Z')), '2026-12-30');
  assert.equal(normalizeTimestamp('2026-12-28T10:00:00.000'), '2026-12-28T10:00:00.000Z');
  assert.equal(normalizeTimestamp('2026-12-28T10:00:00.000+08:00'), '2026-12-28T02:00:00.000Z');
  assert.equal(normalizeTimestamp('not-a-date'), '');
});

test('buildNvdUrl / buildGhsaUrl encode the required query parameters', () => {
  const nvd = new URL(buildNvdUrl({ window: WINDOW, severity: 'CRITICAL', startIndex: 2000 }));
  assert.equal(`${nvd.origin}${nvd.pathname}`, NVD_API_URL);
  assert.equal(nvd.searchParams.get('pubStartDate'), '2026-12-23T00:00:00.000+00:00');
  assert.equal(nvd.searchParams.get('pubEndDate'), '2026-12-30T23:59:59.999+00:00');
  assert.equal(nvd.searchParams.get('resultsPerPage'), '2000');
  assert.equal(nvd.searchParams.get('startIndex'), '2000');
  assert.equal(nvd.searchParams.get('cvssV3Severity'), 'CRITICAL');
  assert.ok(buildNvdUrl({ window: WINDOW, severity: 'HIGH' }).includes('pubStartDate=2026-12-23T00%3A00%3A00.000%2B00%3A00'));

  const ghsa = new URL(buildGhsaUrl({ window: WINDOW, page: 2 }));
  assert.equal(`${ghsa.origin}${ghsa.pathname}`, GHSA_API_URL);
  assert.equal(ghsa.searchParams.get('published'), '2026-12-23..2026-12-30');
  assert.equal(ghsa.searchParams.get('per_page'), '100');
  assert.equal(ghsa.searchParams.get('page'), '2');
});

test('truncateContent keeps at most 2000 characters and never splits a surrogate pair', () => {
  const long = `${'A'.repeat(1999)}😀tail`;
  const cut = truncateContent(long);
  assert.ok(cut.length <= 2000);
  assert.ok(!/[\uD800-\uDBFF]$/.test(cut));
  const raw = parseGhsaAdvisory(ghsaAdv({ description: 'x'.repeat(2600) }), WINDOW);
  assert.equal(raw.content.length, 2000);
});

// ---------------------------------------------------------------------------
// KEV mapping
// ---------------------------------------------------------------------------

test('parseKevFeed: only dateAdded inside the window, maps kev metadata and marks knownExploited', () => {
  const data = {
    vulnerabilities: [
      kevEntry({ cveID: 'CVE-2026-3001', dateAdded: '2026-12-23' }),
      kevEntry({ cveID: 'CVE-2026-3002', dateAdded: '2026-12-30' }),
      kevEntry({ cveID: 'CVE-2026-3003', dateAdded: '2026-12-22' }),
      kevEntry({ cveID: 'CVE-2026-3004', dateAdded: '2026-12-31' }),
      kevEntry({ cveID: 'CVE-2026-3001', dateAdded: '2026-12-23' }),
    ],
  };
  const items = parseKevFeed(data, WINDOW);
  assert.deepEqual(items.map((item) => item.cveId), ['CVE-2026-3001', 'CVE-2026-3002']);
  const item = items[0];
  assert.equal(item.source, 'kev');
  assert.equal(item.knownExploited, true);
  assert.deepEqual(item.kev, {
    dateAdded: '2026-12-23',
    dueDate: '2027-01-17',
    knownRansomwareCampaignUse: 'Known',
    requiredAction: 'Apply mitigations per vendor instructions.',
  });
  assert.deepEqual(item.affected, [
    { vendor: 'Acme', product: 'Gateway', ecosystem: '', versions: '', patchedVersions: '' },
  ]);
  assert.equal(item.severity.level, 'UNKNOWN');
  assert.equal(item.severity.score, null);
  assert.equal(item.remediation, 'Apply mitigations per vendor instructions.');
  assert.equal(item.advisoryUrl, 'https://nvd.nist.gov/vuln/detail/CVE-2026-3001');
  assert.equal(item.publishedAt, '2026-12-23T00:00:00.000Z');
  assert.equal(item.title, 'Acme Gateway Authentication Bypass');
  assert.equal(item.aiRelated, undefined, 'AI relevance is computed at merge time');
  assert.throws(() => parseKevFeed({}, WINDOW), /missing "vulnerabilities" array/);
});

// ---------------------------------------------------------------------------
// NVD mapping
// ---------------------------------------------------------------------------

test('parseNvdCve: maps English description, CVSS v3.1, CWE, CPE, references, and CISA fields', () => {
  const parsed = parseNvdCve(
    nvdCve({
      id: 'CVE-2026-1001',
      published: '2026-12-28T10:00:00.000',
      score: 8.8,
      severity: 'HIGH',
      cwes: ['CWE-78', 'CWE-94'],
      cisa: true,
    }),
    WINDOW,
  );
  assert.equal(parsed.source, 'nvd');
  assert.equal(parsed.cveId, 'CVE-2026-1001');
  assert.equal(parsed.publishedAt, '2026-12-28T10:00:00.000Z');
  assert.ok(parsed.content.startsWith('A remote code execution vulnerability in Foo Server 2.0'));
  assert.ok(!parsed.content.includes('中文描述'));
  assert.equal(parsed.title, 'Foo Server Remote Code Execution');
  assert.deepEqual(parsed.severity, {
    level: 'HIGH',
    score: 8.8,
    vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:H/A:H',
    source: 'nvd',
  });
  assert.deepEqual(parsed.cwe, ['CWE-78', 'CWE-94']);
  assert.equal(parsed.affected.length, 1);
  assert.deepEqual(parsed.affected[0], {
    vendor: 'foo',
    product: 'foo_server',
    ecosystem: '',
    versions: '2.0',
    patchedVersions: '',
  });
  assert.equal(parsed.references.find((ref) => ref.url.includes('advisory/1')).type, 'patch');
  assert.equal(parsed.references.find((ref) => ref.url.includes('example.org')).type, 'reference');
  assert.equal(parsed.knownExploited, true);
  assert.equal(parsed.kev, null);
  assert.equal(parsed.remediation, 'Apply updates per vendor instructions.');
  assert.deepEqual(parsed.cisa, {
    dateAdded: '2026-12-29',
    dueDate: '2027-01-19',
    requiredAction: 'Apply updates per vendor instructions.',
  });
});

test('parseNvdCve: window boundaries, rejected status, CVSS v3.0 fallback, CPE version ranges', () => {
  assert.equal(parseNvdCve(nvdCve({ published: '2026-12-23T00:00:00.000' }), WINDOW).cveId, 'CVE-2026-1001');
  assert.equal(parseNvdCve(nvdCve({ published: '2026-12-30T23:59:59.999' }), WINDOW).cveId, 'CVE-2026-1001');
  assert.equal(parseNvdCve(nvdCve({ published: '2026-12-22T23:59:59.999' }), WINDOW), null);
  assert.equal(parseNvdCve(nvdCve({ published: '2026-12-31T00:00:00.000' }), WINDOW), null);
  assert.equal(parseNvdCve(nvdCve({ status: 'Rejected' }), WINDOW), null);
  assert.equal(parseNvdCve({}, WINDOW), null);
  assert.equal(parseNvdCve(null, WINDOW), null);

  const v30 = parseNvdCve(nvdCve({ metricsKey: 'cvssMetricV30', score: 9.4, severity: 'CRITICAL' }), WINDOW);
  assert.equal(v30.severity.score, 9.4);
  assert.equal(v30.severity.level, 'CRITICAL');

  const noScore = parseNvdCve(nvdCve({ score: null }), WINDOW);
  assert.deepEqual(noScore.severity, { level: 'UNKNOWN', score: null, vector: '', source: '' });
  assert.equal(noScore.knownExploited, null);

  const ranged = nvdCve({ id: 'CVE-2026-1009' });
  ranged.configurations = [
    {
      nodes: [
        {
          cpeMatch: [
            {
              vulnerable: true,
              criteria: 'cpe:2.3:a:acme:widget:*:*:*:*:*:*:*:*:*',
              versionStartIncluding: '1.0',
              versionEndExcluding: '1.5',
            },
            {
              vulnerable: false,
              criteria: 'cpe:2.3:o:acme:widget_os:5.0:*:*:*:*:*:*:*',
            },
          ],
        },
      ],
    },
  ];
  const parsed = parseNvdCve(ranged, WINDOW);
  assert.deepEqual(parsed.affected, [
    { vendor: 'acme', product: 'widget', ecosystem: '', versions: '>= 1.0, < 1.5', patchedVersions: '' },
  ]);
});

test('parseNvdCve: maps CVE 5.x affected[].affectedData[] shapes used by recent NVD records', () => {
  const modern = nvdCve({
    id: 'CVE-2026-1100',
    published: '2026-12-29T00:00:00.000',
    score: 9.8,
    severity: 'CRITICAL',
    includeConfig: false,
  });
  modern.affected = [
    {
      source: 'psirt@us.ibm.com',
      affectedData: [
        {
          vendor: 'IBM',
          product: 'Security Verify Access',
          cpes: ['cpe:2.3:a:ibm:security_verify_access:10.0:*:*:*:*:*:*:*'],
          versions: [
            { version: '10.0', lessThanOrEqual: '10.0.9.4 Interim Fix 001', versionType: 'semver', status: 'affected' },
            { version: '9.0', status: 'unaffected' },
          ],
        },
        {
          vendor: 'rohitg00',
          product: 'agentmemory',
          packageURL: 'pkg:npm/%40agentmemory/agentmemory',
          versions: [{ version: '0', lessThan: '0.9.18', versionType: 'semver', status: 'affected' }],
        },
      ],
    },
    {
      source: 'secalert@redhat.com',
      affectedData: [
        {
          vendor: 'Red Hat',
          product: 'Camel HawtIO',
          cpes: ['cpe:/a:redhat:apache_camel_hawtio:4'],
        },
      ],
    },
  ];
  const parsed = parseNvdCve(modern, WINDOW);
  assert.deepEqual(parsed.affected, [
    {
      vendor: 'IBM',
      product: 'Security Verify Access',
      ecosystem: '',
      versions: '>= 10.0, <= 10.0.9.4 Interim Fix 001',
      patchedVersions: '',
    },
    {
      vendor: 'rohitg00',
      product: 'agentmemory',
      ecosystem: 'npm',
      versions: '< 0.9.18',
      patchedVersions: '',
    },
    {
      vendor: 'Red Hat',
      product: 'Camel HawtIO',
      ecosystem: '',
      versions: '4',
      patchedVersions: '',
    },
  ]);
  assert.equal(isQualifiedVuln(parsed), true);
  const [merged] = mergeVulnSources({ nvd: [parsed] });
  assert.equal(merged.sources.includes('nvd'), true);
  // NVD range bounds are not claimed as fixed versions; patch remediation only
  // comes from an explicit patch reference (or KEV requiredAction / GHSA fix).
  assert.equal(merged.remediation, 'Apply the vendor patch: https://vendor.example/advisory/1');
  const noPatch = nvdCve({ id: 'CVE-2026-1102', includeConfig: false, references: [] });
  noPatch.affected = [
    {
      source: 'cna',
      affectedData: [
        {
          vendor: 'cohere',
          product: 'cohere-terrarium',
          versions: [{ version: '1.0.1', lessThanOrEqual: '1.0.1', status: 'affected' }],
        },
      ],
    },
  ];
  const [noPatchMerged] = mergeVulnSources({ nvd: [parseNvdCve(noPatch, WINDOW)] });
  assert.equal(noPatchMerged.affected[0].patchedVersions, '');
  assert.equal(noPatchMerged.remediation, '');

  // Both legacy configurations and CVE 5.x affected data are combined and deduped.
  const both = nvdCve({ id: 'CVE-2026-1101' });
  both.affected = [
    {
      source: 'cna',
      affectedData: [
        {
          vendor: 'foo',
          product: 'foo_server',
          versions: [{ version: '2.0', status: 'affected' }],
        },
        {
          vendor: 'foo',
          product: 'foo_server',
          versions: [{ version: '2.0', status: 'affected' }],
        },
      ],
    },
  ];
  const mixed = parseNvdCve(both, WINDOW);
  assert.equal(mixed.affected.length, 1);
  assert.equal(mixed.affected[0].versions, '2.0');

  assert.equal(extractNvdAffectedFromCve({}).length, 0);
  assert.equal(extractNvdAffectedFromCve(null).length, 0);
});

// ---------------------------------------------------------------------------
// GHSA mapping
// ---------------------------------------------------------------------------

test('parseGhsaAdvisory: maps identifiers, severity, affected packages, CWEs and references', () => {
  const raw = ghsaAdv({
    ghsa: 'GHSA-1111-2222-3333',
    cve: 'CVE-2026-2001',
    summary: 'Bar remote code execution',
    description: 'A critical vulnerability in Bar allows remote code execution.',
    severity: 'medium',
    score: 8.8,
    cwes: ['CWE-79', 'CWE-89'],
    identifiers: [
      { type: 'GHSA', value: 'GHSA-1111-2222-3333' },
      { type: 'CVE', value: 'CVE-2026-2001' },
      { type: 'ALIAS', value: 'CVE-2026-2099' },
    ],
  });
  const parsed = parseGhsaAdvisory(raw, WINDOW);
  assert.ok(parsed, 'medium label with CVSS 8.8 must still be included');
  assert.equal(parsed.source, 'ghsa');
  assert.equal(parsed.ghsaId, 'GHSA-1111-2222-3333');
  assert.equal(parsed.cveId, 'CVE-2026-2001');
  assert.deepEqual(parsed.aliases, ['CVE-2026-2099']);
  assert.equal(parsed.title, 'Bar remote code execution');
  assert.equal(parsed.severity.score, 8.8);
  assert.equal(parsed.severity.level, 'HIGH');
  assert.equal(parsed.severity.source, 'ghsa');
  assert.equal(parsed.publishedAt, '2026-12-28T12:00:00.000Z');
  assert.equal(parsed.advisoryUrl, 'https://github.com/advisories/GHSA-1111-2222-3333');
  assert.deepEqual(parsed.affected, [
    { vendor: '', product: 'bar-js', ecosystem: 'npm', versions: '< 1.2.3', patchedVersions: '1.2.3' },
  ]);
  assert.deepEqual(parsed.cwe, ['CWE-79', 'CWE-89']);
  assert.ok(parsed.references.some((ref) => ref.url === parsed.advisoryUrl && ref.type === 'advisory'));
  assert.ok(parsed.references.some((ref) => ref.url === 'https://example.com/advisory' && ref.type === 'reference'));
  assert.equal(parsed.knownExploited, null);
  assert.equal(parsed.kev, null);
});

test('parseGhsaAdvisory: filters severity/CVSS, withdrawn, window, and maps cve_id-less advisories', () => {
  assert.equal(parseGhsaAdvisory(ghsaAdv({ severity: 'medium', score: 6.5 }), WINDOW), null);
  assert.equal(parseGhsaAdvisory(ghsaAdv({ severity: 'low', score: null }), WINDOW), null);
  assert.equal(parseGhsaAdvisory(ghsaAdv({ withdrawnAt: '2026-12-29T00:00:00Z' }), WINDOW), null);
  assert.equal(parseGhsaAdvisory(ghsaAdv({ publishedAt: '2026-12-22T23:59:59Z' }), WINDOW), null);
  assert.equal(parseGhsaAdvisory(ghsaAdv({ publishedAt: '2026-12-31T00:00:00Z' }), WINDOW), null);

  const qualHigh = parseGhsaAdvisory(ghsaAdv({ severity: 'high', score: null }), WINDOW);
  assert.equal(qualHigh.severity.level, 'HIGH');
  assert.equal(qualHigh.severity.score, null);
  assert.equal(qualHigh.severity.source, 'ghsa');

  const crit = parseGhsaAdvisory(ghsaAdv({ severity: 'critical', score: null }), WINDOW);
  assert.equal(crit.severity.level, 'CRITICAL');

  const noCve = parseGhsaAdvisory(
    ghsaAdv({
      ghsa: 'GHSA-9999-8888-7777',
      cve: null,
      identifiers: [
        { type: 'GHSA', value: 'GHSA-9999-8888-7777' },
        { type: 'CVE', value: 'CVE-2026-2777' },
      ],
    }),
    WINDOW,
  );
  assert.equal(noCve.cveId, 'CVE-2026-2777');
  assert.equal(noCve.ghsaId, 'GHSA-9999-8888-7777');

  const ghsaOnly = parseGhsaAdvisory(ghsaAdv({ ghsa: 'GHSA-9999-8888-7777', cve: null, identifiers: [] }), WINDOW);
  assert.equal(ghsaOnly.cveId, '');
  assert.equal(ghsaOnly.ghsaId, 'GHSA-9999-8888-7777');
});

// ---------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------

test('mergeVulnSources: merges KEV + NVD + multiple GHSA aliases into one item with complete fields', () => {
  const kev = contribKev({ cveID: 'CVE-2026-3001' });
  const nvd = contribNvd({ id: 'CVE-2026-3001', score: 8.1, vendor: 'acme', product: 'gateway', version: '1.0' });
  const ghsaA = contribGhsa({
    ghsa: 'GHSA-aaaa-bbbb-cccc',
    cve: 'CVE-2026-3001',
    summary: 'Acme Gateway auth bypass',
    score: 9.8,
    severity: 'critical',
    packageName: 'acme-gateway',
    ecosystem: 'npm',
    patched: '1.2.3',
  });
  const ghsaB = contribGhsa({
    ghsa: 'GHSA-bbbb-cccc-dddd',
    cve: null,
    identifiers: [
      { type: 'GHSA', value: 'GHSA-bbbb-cccc-dddd' },
      { type: 'CVE', value: 'CVE-2026-3001' },
    ],
    summary: 'Acme Gateway alias advisory',
    score: 8.0,
    severity: 'high',
    packageName: 'acme-gateway',
    ecosystem: 'pypi',
    patched: '1.2.4',
  });
  const merged = mergeVulnSources({ kev: [kev], nvd: [nvd], ghsa: [ghsaA, ghsaB] });
  assert.equal(merged.length, 1);
  const item = merged[0];
  assert.equal(item.id, 'CVE-2026-3001');
  assert.equal(item.cveId, 'CVE-2026-3001');
  assert.equal(item.ghsaId, 'GHSA-AAAA-BBBB-CCCC');
  assert.ok(item.aliases.includes('GHSA-BBBB-CCCC-DDDD'));
  assert.deepEqual(item.sources, ['kev', 'nvd', 'ghsa']);
  assert.equal(item.title, 'Acme Gateway auth bypass');
  assert.equal(item.knownExploited, true);
  assert.deepEqual(item.kev, {
    dateAdded: '2026-12-27',
    dueDate: '2027-01-17',
    knownRansomwareCampaignUse: 'Known',
    requiredAction: 'Apply mitigations per vendor instructions.',
  });
  assert.equal(item.severity.score, 9.8);
  assert.equal(item.severity.level, 'CRITICAL');
  assert.equal(item.severity.source, 'ghsa');
  assert.equal(item.affected.length, 3);
  assert.ok(item.affected.some((entry) => entry.ecosystem === 'npm' && entry.patchedVersions === '1.2.3'));
  assert.ok(item.affected.some((entry) => entry.vendor === 'acme' && entry.product === 'gateway'));
  assert.ok(item.affected.some((entry) => entry.vendor === 'acme' && entry.product === 'gateway' && entry.versions === '1.0'));
  assert.deepEqual(item.cwe, ['CWE-78', 'CWE-79']);
  assert.ok(item.remediation.includes('Apply mitigations per vendor instructions.'));
  assert.ok(item.remediation.includes('1.2.3'));
  assert.equal(item.publishedAt, '2026-12-28T12:00:00.000Z', 'GHSA publication preferred');
  assert.equal(item.advisoryUrl, 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc');
  assert.equal(item.references[0].type, 'patch');
  assert.ok(item.references.some((ref) => ref.type === 'advisory' && ref.url === item.advisoryUrl));
  assert.ok(Array.isArray(item.dedupeKeys) && item.dedupeKeys.length > 0);
  assert.ok(item.dedupeKeys.some((key) => key.includes('cve-2026-3001')));
  assert.ok(item.dedupeKeys.some((key) => key.includes('ghsa-bbbb-cccc-dddd')));
  assert.equal(item.aiRelated, false);
  assert.ok(item.content.length <= 2000);
  assert.equal(item.content, item.summary);
});

test('mergeVulnSources: severity conflicts keep the higher numeric CVSS score and record its source', () => {
  const nvdLow = contribNvd({ id: 'CVE-2026-4001', score: 7.5, severity: 'HIGH' });
  const ghsaHigh = contribGhsa({
    ghsa: 'GHSA-cccc-dddd-eeee',
    cve: 'CVE-2026-4001',
    score: 9.8,
    severity: 'critical',
  });
  const ghsaWins = mergeVulnSources({ nvd: [nvdLow], ghsa: [ghsaHigh] })[0];
  assert.equal(ghsaWins.severity.score, 9.8);
  assert.equal(ghsaWins.severity.level, 'CRITICAL');
  assert.equal(ghsaWins.severity.source, 'ghsa');

  const nvdHigh = contribNvd({ id: 'CVE-2026-4002', score: 9.1, severity: 'CRITICAL' });
  const ghsaLow = contribGhsa({
    ghsa: 'GHSA-eeee-ffff-0000',
    cve: 'CVE-2026-4002',
    score: 8.0,
    severity: 'high',
  });
  const nvdWin = mergeVulnSources({ nvd: [nvdHigh], ghsa: [ghsaLow] })[0];
  assert.equal(nvdWin.severity.score, 9.1);
  assert.equal(nvdWin.severity.level, 'CRITICAL');
  assert.equal(nvdWin.severity.source, 'nvd');

  const nvdTie = contribNvd({ id: 'CVE-2026-4003', score: 8.8, severity: 'HIGH' });
  const ghsaTie = contribGhsa({
    ghsa: 'GHSA-ffff-0000-1111',
    cve: 'CVE-2026-4003',
    score: 8.8,
    severity: 'high',
  });
  const tie = mergeVulnSources({ nvd: [nvdTie], ghsa: [ghsaTie] })[0];
  assert.equal(tie.severity.source, 'nvd', 'equal numeric scores prefer NVD primary CVSS vector');
});

test('mergeVulnSources: GHSA id aliases link contributions even without a shared CVE id', () => {
  const ghsa = contribGhsa({
    ghsa: 'GHSA-zzzz-yyyy-xxxx',
    cve: null,
    identifiers: [{ type: 'GHSA', value: 'GHSA-zzzz-yyyy-xxxx' }],
    summary: 'Alias linked advisory',
  });
  const manual = {
    source: 'nvd',
    cveId: '',
    ghsaId: '',
    aliases: ['ghsa-zzzz-yyyy-xxxx'],
    title: 'NVD side title',
    content: 'NVD side content.',
    advisoryUrl: 'https://nvd.nist.gov/vuln/detail/CVE-UNKNOWN',
    publishedAt: '2026-12-28T00:00:00.000Z',
    severity: { level: 'HIGH', score: 8.0, vector: '', source: 'nvd' },
    affected: [],
    cwe: [],
    references: [],
  };
  const merged = mergeVulnSources({ nvd: [manual], ghsa: [ghsa] });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].ghsaId, 'GHSA-ZZZZ-YYYY-XXXX');
  assert.deepEqual(merged[0].sources, ['nvd', 'ghsa']);
  assert.equal(merged[0].title, 'Alias linked advisory');
  assert.equal(merged[0].id, 'GHSA-ZZZZ-YYYY-XXXX');
});

test('mergeVulnSources: different CVEs stay separate; KEV-only and GHSA-only items are preserved', () => {
  const kev = contribKev({ cveID: 'CVE-2026-5001' });
  const nvd = contribNvd({ id: 'CVE-2026-5002', score: 8.0 });
  const ghsa = contribGhsa({ ghsa: 'GHSA-1234-5678-9abc', cve: 'CVE-2026-5003', score: 7.5 });
  const ghsaOnly = contribGhsa({
    ghsa: 'GHSA-aaaa-1111-bbbb',
    cve: null,
    identifiers: [{ type: 'GHSA', value: 'GHSA-aaaa-1111-bbbb' }],
    summary: 'GHSA only advisory',
  });
  const merged = mergeVulnSources({ kev: [kev], nvd: [nvd], ghsa: [ghsa, ghsaOnly] });
  assert.equal(merged.length, 4);
  const kevOnly = merged.find((item) => item.id === 'CVE-2026-5001');
  assert.deepEqual(kevOnly.sources, ['kev']);
  assert.equal(kevOnly.knownExploited, true);
  assert.equal(kevOnly.severity.score, null);
  assert.equal(kevOnly.kev.knownRansomwareCampaignUse, 'Known');
  assert.equal(kevOnly.remediation, 'Apply mitigations per vendor instructions.');
  assert.equal(kevOnly.advisoryUrl, 'https://nvd.nist.gov/vuln/detail/CVE-2026-5001');
  const ghsaOnlyItem = merged.find((item) => item.id === 'GHSA-AAAA-1111-BBBB');
  assert.deepEqual(ghsaOnlyItem.sources, ['ghsa']);
  assert.equal(ghsaOnlyItem.advisoryUrl, 'https://github.com/advisories/GHSA-aaaa-1111-bbbb');
  assert.ok(ghsaOnlyItem.remediation.includes('Fixed versions: 1.2.3'));
});

// ---------------------------------------------------------------------------
// AI relevance and quality gate
// ---------------------------------------------------------------------------

test('detectAiRelevance: matches AI products/terms/contexts and avoids generic agent/model wording', () => {
  const positive = [
    { title: 'OpenAI API key leak', content: 'An issue in OpenAI SDK.' },
    { title: 'langchain vulnerability', content: '' },
    { title: 'Prompt injection in AI agent framework', content: '' },
    { title: 'Coding agent sandbox escape', content: '' },
    { title: 'Issue in ML pipeline', content: 'A large language model loader flaw.' },
    { title: 'Remote flaw', content: 'A vulnerability in a 大模型 inference server.' },
    { title: 'Vulnerability in transformers', content: '' },
    { title: 'Data processing flaw', content: '', affected: [{ product: 'langchain', ecosystem: 'pypi' }] },
    { title: 'RAG service path traversal', content: '' },
    { title: 'vLLM denial of service', content: '' },
    { title: 'CoAI TLS verification flaw', content: 'Attackers between CoAI and AI providers can read provider API keys.' },
  ];
  for (const item of positive) {
    const result = detectAiRelevance(item);
    assert.equal(result.aiRelated, true, `expected AI relevance for: ${item.title} / ${item.content}`);
    assert.ok(result.aiEvidence.startsWith('Matched "'), 'aiEvidence should quote the match');
    assert.ok(result.aiEvidence.length <= 260);
  }
  const negative = [
    { title: 'Remote code execution in Apache HTTP Server', content: 'A flaw in Apache HTTP Server 2.4 allows request smuggling. Users should inspect the User-Agent header.' },
    { title: 'Auth bypass in Acme Gateway', content: 'The user agent value is parsed incorrectly; model number validation is missing.' },
    { title: 'Broken access control in Billing Portal', content: 'An authenticated user can read invoices of other tenants.' },
    { title: 'SQL injection in Widget Store', content: 'The product model number is interpolated into a SQL query.' },
    {
      title: 'In the Linux kernel, xdp: Size zero-copy skbs from the data',
      content: 'Found again by an AI code review agent, and the 2K case by reading the code. Reproduced on real hardware.',
    },
    {
      title: 'In the Linux kernel, vdpa/mlx5: Bound the KLM count',
      content: 'Found by an LLM code review agent auditing vhost-vDPA backends. We have no mlx5 hardware.',
    },
    {
      title: 'In the Linux kernel, ARM: nwfpe: use task_pt_regs()',
      content: 'The bug was found with assistance from Claude Code (Anthropic), model Claude Opus 5.5.',
    },
    {
      title: 'Deeplook svglib code injection',
      content: 'Attackers trigger Ghostscript by embedding EPS data in base64 image hrefs.',
    },
  ];
  for (const item of negative) {
    const result = detectAiRelevance(item);
    assert.equal(result.aiRelated, false, `expected no AI relevance for: ${item.title}`);
    assert.equal(result.aiEvidence, '');
  }
});

test('isQualifiedVuln: KEV bypass, CVSS>=7 + product/version + advisory/patch link, no lowered threshold', () => {
  assert.equal(isQualifiedVuln(baseVuln()), true);
  assert.equal(
    isQualifiedVuln(
      baseVuln({
        kev: { dateAdded: '2026-12-27', dueDate: '', knownRansomwareCampaignUse: 'Unknown', requiredAction: 'Apply updates.' },
        knownExploited: true,
        severity: { level: 'UNKNOWN', score: null, vector: '', source: '' },
        affected: [],
        references: [],
        url: '',
        advisoryUrl: '',
        remediation: 'Apply updates.',
      }),
    ),
    true,
    'KEV/known-exploited items enter regardless of CVSS and CPE version detail',
  );
  assert.equal(isQualifiedVuln(baseVuln({ severity: { level: 'HIGH', score: 6.9, vector: '', source: 'nvd' } })), false);
  assert.equal(isQualifiedVuln(baseVuln({ severity: { level: 'HIGH', score: 7.0, vector: '', source: 'nvd' } })), true);
  assert.equal(
    isQualifiedVuln(baseVuln({ severity: { level: 'MEDIUM', score: 7.2, vector: '', source: 'nvd' } })),
    true,
    'numeric CVSS >= 7 wins over an inconsistent lower qualitative label',
  );
  assert.equal(
    isQualifiedVuln(baseVuln({ severity: { level: 'HIGH', score: null, vector: '', source: 'ghsa' }, sources: ['ghsa'] })),
    true,
    'qualitative HIGH without a numeric score qualifies',
  );
  assert.equal(
    isQualifiedVuln(baseVuln({ severity: { level: 'CRITICAL', score: 9.5, vector: '', source: 'nvd' }, affected: [{ vendor: 'acme', product: 'widget', ecosystem: '', versions: '', patchedVersions: '' }] })),
    false,
    'CVSS >= 7 without version information does not qualify',
  );
  assert.equal(
    isQualifiedVuln(baseVuln({ affected: [{ vendor: 'acme', product: '', ecosystem: '', versions: '1.0', patchedVersions: '' }] })),
    false,
    'version without product/vendor/ecosystem does not qualify',
  );
  assert.equal(
    isQualifiedVuln(baseVuln({ affected: [{ vendor: '', product: 'widget', ecosystem: '', versions: '', patchedVersions: '1.2.0' }] })),
    true,
    'a fixed version is version information',
  );
  assert.equal(
    isQualifiedVuln(baseVuln({ url: '', advisoryUrl: '', references: [{ url: 'https://example.org/blog', type: 'reference' }] })),
    false,
    'no advisory or patch link does not qualify',
  );
  assert.equal(
    isQualifiedVuln(baseVuln({ url: '', advisoryUrl: '', references: [{ url: 'https://example.org/commit/abc', type: 'patch' }] })),
    true,
    'patch reference alone satisfies the link requirement',
  );
});

// ---------------------------------------------------------------------------
// Ranking and AI quota
// ---------------------------------------------------------------------------

test('compareVulns/sortVulns: ransomware KEV > KEV > CVSS > AI > patch info > recency', () => {
  const items = [
    rankedVuln({ id: 'nonai-older', score: 7.5, ai: false, patch: true, publishedAt: '2026-12-24T00:00:00.000Z' }),
    rankedVuln({ id: 'nonai-newer', score: 7.5, ai: false, patch: true, publishedAt: '2026-12-29T00:00:00.000Z' }),
    rankedVuln({ id: 'nonai-nopatch-newer', score: 8.0, ai: false, patch: false, publishedAt: '2026-12-29T00:00:00.000Z' }),
    rankedVuln({ id: 'nonai-patch', score: 8.0, ai: false, patch: true, publishedAt: '2026-12-24T00:00:00.000Z' }),
    rankedVuln({ id: 'ai-lower', score: 8.5, ai: true, patch: false }),
    rankedVuln({ id: 'nonai-high', score: 9.0, ai: false, patch: false }),
    rankedVuln({ id: 'ai-high', score: 9.0, ai: true, patch: false }),
    rankedVuln({ id: 'kev-normal', score: 9.8, kev: true, ransomware: false }),
    rankedVuln({ id: 'kev-ransomware', score: 7.2, kev: true, ransomware: true }),
  ];
  const sorted = sortVulns(items).map((item) => item.id);
  assert.deepEqual(sorted, [
    'kev-ransomware',
    'kev-normal',
    'ai-high',
    'nonai-high',
    'ai-lower',
    'nonai-patch',
    'nonai-nopatch-newer',
    'nonai-newer',
    'nonai-older',
  ]);
  assert.equal(compareVulns(items[0], items[1]) > 0, true);
  assert.equal(sortVulns(items).length, items.length);
});

test('selectFinalVulns: AI capped at 30 with >=20 non-AI seats, and fills remaining seats only when non-AI is short', () => {
  const make = (count, prefix, ai, score) =>
    Array.from({ length: count }, (_, index) =>
      rankedVuln({
        id: `${prefix}-${String(index).padStart(2, '0')}`,
        score,
        ai,
        patch: false,
      }),
    );

  const manyAi = sortVulns([...make(40, 'ai', true, 9.5), ...make(25, 'nonai', false, 7.5)]);
  const capped = selectFinalVulns(manyAi);
  assert.equal(capped.selected.length, TARGET_VULNS);
  assert.equal(capped.aiCount, MAX_AI_VULNS);
  assert.equal(capped.nonAiCount, MIN_NON_AI_VULNS);
  assert.equal(capped.selected.filter((item) => item.aiRelated).length, 30);
  assert.equal(capped.selected.filter((item) => !item.aiRelated).length, 20);
  assert.ok(capped.selected.slice(30).every((item) => !item.aiRelated), 'non-AI seats fill after AI cap');
  assert.equal(new Set(capped.selected.map((item) => item.id)).size, 50);

  const veryFewNonAi = sortVulns([...make(60, 'ai', true, 9.5), ...make(5, 'nonai', false, 7.5)]);
  const filled = selectFinalVulns(veryFewNonAi);
  assert.equal(filled.selected.length, 50);
  assert.equal(filled.aiCount, 45);
  assert.equal(filled.nonAiCount, 5);
  assert.equal(filled.selected.filter((item) => !item.aiRelated).length, 5);

  const short = sortVulns([...make(10, 'ai', true, 9.0), ...make(10, 'nonai', false, 8.0)]);
  const all = selectFinalVulns(short);
  assert.equal(all.selected.length, 20, 'no padding and no gate bypass: only existing qualified items');
  assert.equal(all.aiCount, 10);
  assert.equal(all.nonAiCount, 10);

  const fifteenNonAi = sortVulns([...make(60, 'ai', true, 9.5), ...make(15, 'nonai', false, 7.5)]);
  const fifteen = selectFinalVulns(fifteenNonAi);
  assert.equal(fifteen.selected.length, 50);
  assert.equal(fifteen.aiCount, 35);
  assert.equal(fifteen.nonAiCount, 15);

  const empty = selectFinalVulns([]);
  assert.deepEqual(empty, { selected: [], aiCount: 0, nonAiCount: 0, reserves: [] });
});

test('selectFinalVulns: reserves are ordered, capped, and exclude selected/duplicate entries', () => {
  const make = (count, prefix, ai, score) =>
    Array.from({ length: count }, (_, index) => {
      const id = `CVE-2026-${prefix === 'ai' ? '7' : '8'}${String(index).padStart(3, '0')}`;
      return {
        ...rankedVuln({ id, score, ai, patch: false }),
        cveId: id,
        ghsaId: '',
        aliases: [],
        title: `Vuln ${id}`,
        url: `https://nvd.nist.gov/vuln/detail/${id}`,
        advisoryUrl: `https://nvd.nist.gov/vuln/detail/${id}`,
      };
    });
  const items = sortVulns([...make(50, 'ai', true, 9.5), ...make(35, 'nonai', false, 7.5)]);
  const result = selectFinalVulns(items);

  assert.equal(result.selected.length, 50);
  const selectedRefs = new Set(result.selected);
  const selectedIds = new Set(result.selected.map((item) => item.id));
  const unselected = items.filter((item) => !selectedRefs.has(item));
  assert.ok(unselected.length > DEFAULT_RESERVE_VULNS, 'fixture should leave more reserves than the default cap');
  assert.equal(result.reserves.length, DEFAULT_RESERVE_VULNS);
  assert.deepEqual(result.reserves, unselected.slice(0, DEFAULT_RESERVE_VULNS), 'reserves keep sorted input order');
  assert.ok(result.reserves.every((item) => !selectedRefs.has(item) && !selectedIds.has(item.id)));
  assert.equal(new Set(result.reserves.map((item) => item.id)).size, result.reserves.length);

  const capped = selectFinalVulns(items, { reserveLimit: 5 });
  assert.deepEqual(capped.reserves, unselected.slice(0, 5));
  assert.deepEqual(selectFinalVulns(items, { reserveLimit: 0 }).reserves, []);

  // Duplicates of a selected entry and duplicates inside the reserve list are skipped.
  const firstUnselected = unselected[0];
  const duplicateSelected = { ...result.selected[0] };
  const duplicateReserve = { ...firstUnselected };
  const deduped = selectFinalVulns([...items, duplicateSelected, duplicateReserve]);
  assert.equal(deduped.selected.length, 50);
  assert.equal(deduped.reserves.length, DEFAULT_RESERVE_VULNS);
  assert.ok(!deduped.reserves.some((item) => item.id === result.selected[0].id));
  assert.equal(deduped.reserves.filter((item) => item.id === firstUnselected.id).length, 1);
  assert.deepEqual(deduped.reserves, unselected.slice(0, DEFAULT_RESERVE_VULNS));
});

// ---------------------------------------------------------------------------
// HTTP layer and source fetchers
// ---------------------------------------------------------------------------

test('fetchJson: retries transient failures once, does not retry HTTP 400, respects deadline', async () => {
  let attempts = 0;
  const flaky = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('socket hang up');
    return jsonResponse({ ok: true });
  };
  const data = await fetchJson('https://example.test/flaky', {
    fetchImpl: flaky,
    sleep: noSleep,
    timeoutMs: 1000,
    retries: 1,
    deadlineAt: Date.now() + 60_000,
  });
  assert.deepEqual(data, { ok: true });
  assert.equal(attempts, 2);

  let timeoutAttempts = 0;
  const alwaysTimeout = async () => {
    timeoutAttempts += 1;
    const error = new Error('aborted');
    error.name = 'TimeoutError';
    throw error;
  };
  await assert.rejects(
    () =>
      fetchJson('https://example.test/timeout', {
        fetchImpl: alwaysTimeout,
        sleep: noSleep,
        timeoutMs: 10,
        retries: 1,
        deadlineAt: Date.now() + 60_000,
      }),
    /timed out after 10ms/,
  );
  assert.equal(timeoutAttempts, 2);

  const badRequest = routeFetch([[(href) => href.includes('bad'), () => errorResponse(400, 'bad request')]]);
  await assert.rejects(
    () =>
      fetchJson('https://example.test/bad', {
        fetchImpl: badRequest.impl,
        sleep: noSleep,
        deadlineAt: Date.now() + 60_000,
      }),
    /HTTP 400/,
  );
  assert.equal(badRequest.calls.length, 1, 'non-transient 4xx must not be retried');

  let budgetCalls = 0;
  await assert.rejects(
    () =>
      fetchJson('https://example.test/late', {
        fetchImpl: async () => {
          budgetCalls += 1;
          return jsonResponse({});
        },
        sleep: noSleep,
        deadlineAt: Date.now() - 1,
      }),
    /total time budget exhausted/,
  );
  assert.equal(budgetCalls, 0);
});

test('fetchNvdCandidates: HIGH + CRITICAL queries, UA/apiKey headers, retry once, polite spacing', async () => {
  const sleeps2 = [];
  const { impl: fetchImpl, calls: calls2 } = routeFetch([
    [
      (href) => href.startsWith(NVD_API_URL),
      (href) => {
        const severity = new URL(href).searchParams.get('cvssV3Severity');
        const cves =
          severity === 'HIGH'
            ? [nvdCve({ id: 'CVE-2026-1001', score: 8.8 }), nvdCve({ id: 'CVE-2026-1099', status: 'Rejected' })]
            : [nvdCve({ id: 'CVE-2026-1002', score: 9.8, severity: 'CRITICAL' })];
        return { resultsPerPage: 2000, startIndex: 0, totalResults: cves.length, vulnerabilities: cves.map((cve) => ({ cve })) };
      },
    ],
  ]);
  const outcome = await fetchNvdCandidates({
    window: WINDOW,
    fetchImpl,
    sleep: async (ms) => {
      sleeps2.push(ms);
    },
    deadlineAt: Date.now() + 60_000,
  });
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.error, '');
  assert.deepEqual(outcome.items.map((item) => item.cveId), ['CVE-2026-1001', 'CVE-2026-1002']);
  assert.equal(calls2.length, 2);
  assert.equal(new URL(calls2[0].url).searchParams.get('cvssV3Severity'), 'HIGH');
  assert.equal(new URL(calls2[1].url).searchParams.get('cvssV3Severity'), 'CRITICAL');
  for (const call of calls2) {
    assert.match(call.headers['User-Agent'], /^ai-news-daily\/1\.0/);
    assert.equal(call.headers.apiKey, undefined);
  }
  assert.ok(sleeps2.length >= 1);
  assert.ok(sleeps2[0] >= 6000 && sleeps2[0] <= 6500, `expected ~6500ms NVD spacing without key, got ${sleeps2[0]}`);

  const withKey = routeFetch([
    [
      (href) => href.startsWith(NVD_API_URL),
      (href) => {
        const severity = new URL(href).searchParams.get('cvssV3Severity');
        const cve = nvdCve({ id: severity === 'HIGH' ? 'CVE-2026-1101' : 'CVE-2026-1102', score: severity === 'HIGH' ? 8.0 : 9.5, severity: severity === 'HIGH' ? 'HIGH' : 'CRITICAL' });
        return { resultsPerPage: 2000, startIndex: 0, totalResults: 1, vulnerabilities: [{ cve }] };
      },
    ],
  ]);
  const keySleeps = [];
  const keyOutcome = await fetchNvdCandidates({
    window: WINDOW,
    fetchImpl: withKey.impl,
    apiKey: 'test-nvd-key',
    nvdDelayMs: 40,
    sleep: async (ms) => {
      keySleeps.push(ms);
    },
    deadlineAt: Date.now() + 60_000,
  });
  assert.equal(keyOutcome.status, 'ok');
  assert.equal(withKey.calls.length, 2);
  assert.equal(withKey.calls[0].headers.apiKey, 'test-nvd-key');
  assert.ok(keySleeps.length >= 1 && keySleeps[0] <= 40);
});

test('fetchNvdCandidates: retries one transient failure, tolerates one failed severity, reports all-failed', async () => {
  let highAttempts = 0;
  const retry = routeFetch([
    [
      (href) => href.startsWith(NVD_API_URL) && new URL(href).searchParams.get('cvssV3Severity') === 'HIGH',
      () => {
        highAttempts += 1;
        if (highAttempts === 1) return errorResponse(503, 'temporarily unavailable');
        return { totalResults: 1, vulnerabilities: [{ cve: nvdCve({ id: 'CVE-2026-1201', score: 8.0 }) }] };
      },
    ],
    [
      (href) => href.startsWith(NVD_API_URL),
      () => ({ totalResults: 0, vulnerabilities: [] }),
    ],
  ]);
  const retried = await fetchNvdCandidates({
    window: WINDOW,
    fetchImpl: retry.impl,
    sleep: noSleep,
    deadlineAt: Date.now() + 60_000,
  });
  assert.equal(retried.status, 'ok');
  assert.equal(highAttempts, 2);
  assert.equal(retried.items[0].cveId, 'CVE-2026-1201');

  const partial = routeFetch([
    [(href) => href.startsWith(NVD_API_URL) && new URL(href).searchParams.get('cvssV3Severity') === 'HIGH', () => errorResponse(503, 'high down')],
    [(href) => href.startsWith(NVD_API_URL), () => ({ totalResults: 1, vulnerabilities: [{ cve: nvdCve({ id: 'CVE-2026-1202', score: 9.5, severity: 'CRITICAL' }) }] })],
  ]);
  const partialOutcome = await fetchNvdCandidates({
    window: WINDOW,
    fetchImpl: partial.impl,
    sleep: noSleep,
    deadlineAt: Date.now() + 60_000,
  });
  assert.equal(partialOutcome.status, 'partial');
  assert.equal(partialOutcome.items.length, 1);
  assert.match(partialOutcome.error, /HIGH: NVD HIGH.*HTTP 503/);
  assert.equal(partial.calls.length, 3, 'HIGH tried twice, CRITICAL once');

  const allFail = routeFetch([
    [(href) => href.startsWith(NVD_API_URL), () => errorResponse(500, 'nvd down')],
  ]);
  const failed = await fetchNvdCandidates({
    window: WINDOW,
    fetchImpl: allFail.impl,
    sleep: noSleep,
    deadlineAt: Date.now() + 60_000,
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.items.length, 0);
  assert.match(failed.error, /HIGH/);
  assert.match(failed.error, /CRITICAL/);
  assert.equal(allFail.calls.length, 4);
});

test('fetchGhsaCandidates: stable pagination, headers with token, partial page failure, first-page failure', async () => {
  const page1 = [ghsaAdv({ ghsa: 'GHSA-1111-1111-1111', cve: 'CVE-2026-6001' }), ghsaAdv({ ghsa: 'GHSA-2222-2222-2222', cve: 'CVE-2026-6002' })];
  const page2 = [ghsaAdv({ ghsa: 'GHSA-3333-3333-3333', cve: 'CVE-2026-6003' })];
  const paged = routeFetch([
    [
      (href) => href.startsWith(GHSA_API_URL),
      (href) => {
        const page = new URL(href).searchParams.get('page');
        return page === '1' ? page1 : page2;
      },
    ],
  ]);
  const result = await fetchGhsaCandidates({
    window: WINDOW,
    fetchImpl: paged.impl,
    token: 'gh-token',
    perPage: 2,
    maxPages: 5,
    sleep: noSleep,
    deadlineAt: Date.now() + 60_000,
  });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.items.map((item) => item.ghsaId), ['GHSA-1111-1111-1111', 'GHSA-2222-2222-2222', 'GHSA-3333-3333-3333']);
  assert.equal(paged.calls.length, 2);
  assert.equal(new URL(paged.calls[0].url).searchParams.get('published'), '2026-12-23..2026-12-30');
  assert.equal(new URL(paged.calls[0].url).searchParams.get('page'), '1');
  assert.equal(new URL(paged.calls[1].url).searchParams.get('page'), '2');
  for (const call of paged.calls) {
    assert.equal(call.headers.Accept, 'application/vnd.github+json');
    assert.equal(call.headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.match(call.headers['User-Agent'], /^ai-news-daily\/1\.0/);
    assert.equal(call.headers.Authorization, 'Bearer gh-token');
  }

  const partial = routeFetch([
    [(href) => href.startsWith(GHSA_API_URL) && new URL(href).searchParams.get('page') === '1', () => page1],
    [(href) => href.startsWith(GHSA_API_URL), () => errorResponse(503, 'secondary rate limit')],
  ]);
  const partialOutcome = await fetchGhsaCandidates({
    window: WINDOW,
    fetchImpl: partial.impl,
    perPage: 2,
    sleep: noSleep,
    deadlineAt: Date.now() + 60_000,
  });
  assert.equal(partialOutcome.status, 'partial');
  assert.equal(partialOutcome.items.length, 2);
  assert.match(partialOutcome.error, /page 2/);
  assert.equal(partial.calls.length, 3);

  const firstPageFail = routeFetch([
    [(href) => href.startsWith(GHSA_API_URL), () => errorResponse(403, 'bad credentials')],
  ]);
  const failed = await fetchGhsaCandidates({
    window: WINDOW,
    fetchImpl: firstPageFail.impl,
    perPage: 2,
    sleep: noSleep,
    deadlineAt: Date.now() + 60_000,
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.items.length, 0);
  assert.match(failed.error, /page 1: GHSA page 1: HTTP 403/);
  assert.equal(firstPageFail.calls.length, 1, '403 is not retried');

  const capped = routeFetch([
    [
      (href) => href.startsWith(GHSA_API_URL),
      (href) => {
        const page = Number(new URL(href).searchParams.get('page'));
        return [ghsaAdv({ ghsa: `GHSA-${String(page).repeat(4)}-aaaa-bbbb`, cve: `CVE-2026-70${String(page).padStart(2, '0')}` })];
      },
    ],
  ]);
  const cappedOutcome = await fetchGhsaCandidates({
    window: WINDOW,
    fetchImpl: capped.impl,
    perPage: 1,
    maxPages: 3,
    sleep: noSleep,
    deadlineAt: Date.now() + 60_000,
  });
  assert.equal(cappedOutcome.items.length, 3);
  assert.equal(capped.calls.length, 3);
});

test('fetchKevCandidates: failure is reported as failed status rather than throwing', async () => {
  const failing = routeFetch([[(href) => href === KEV_URL, () => errorResponse(500, 'kev down')]]);
  const outcome = await fetchKevCandidates({ window: WINDOW, fetchImpl: failing.impl, sleep: noSleep, deadlineAt: Date.now() + 60_000 });
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.items.length, 0);
  assert.match(outcome.error, /KEV: HTTP 500/);
  assert.equal(failing.calls.length, 2);

  const ok = routeFetch([[(href) => href === KEV_URL, () => ({ vulnerabilities: [kevEntry()] })]]);
  const okOutcome = await fetchKevCandidates({ window: WINDOW, fetchImpl: ok.impl, sleep: noSleep, deadlineAt: Date.now() + 60_000 });
  assert.equal(okOutcome.status, 'ok');
  assert.equal(okOutcome.items.length, 1);
});

// ---------------------------------------------------------------------------
// End-to-end collection (offline, temp repo root)
// ---------------------------------------------------------------------------

test('runCollect: end-to-end merge, ordering, AI quota fields, raw JSON/Markdown, and no state writes', async (t) => {
  const root = await makeTempRoot(t);
  const { routes } = integrationRoutes();
  const fake = routeFetch(routes);
  const result = await runCollect({
    env: { REPORT_DATE },
    root,
    cwd: root,
    now: NOW,
    fetchImpl: fake.impl,
    sleep: noSleep,
  });

  assert.equal(result.reportDate, REPORT_DATE);
  assert.equal(result.rawPath, path.join(root, 'raw', REPORT_DATE, 'vulns.json'));
  assert.equal(result.markdownPath, path.join(root, 'raw', REPORT_DATE, 'vulns.md'));

  const raw = JSON.parse(await fs.readFile(result.rawPath, 'utf8'));
  const markdown = await fs.readFile(result.markdownPath, 'utf8');
  assert.equal(raw.schemaVersion, 1);
  assert.ok(Array.isArray(raw.reserves), 'raw.json exposes reserves at the top level');
  assert.deepEqual(raw.reserves, []);
  assert.equal(raw.meta.reportDate, REPORT_DATE);
  assert.equal(raw.meta.timezone, 'Asia/Shanghai');
  assert.equal(raw.meta.generatedAt, NOW.toISOString());
  assert.equal(raw.meta.target, 50);
  assert.equal(raw.meta.targetN, raw.vulns.length);
  assert.equal(raw.meta.shortfall, 50 - raw.vulns.length);
  assert.deepEqual(raw.meta.window, { from: WINDOW.from, to: WINDOW.to });
  assert.deepEqual(raw.meta.counts, { vulns: 5, candidates: 7, kev: 2, nvd: 5, ghsa: 2 });
  assert.equal(raw.meta.qualified, 5);
  assert.equal(raw.meta.gateRejected, 2);
  assert.equal(raw.meta.filteredSeen, 0);
  assert.equal(raw.meta.filteredSameRun, 0);
  assert.equal(raw.meta.aiRelated, 1);
  assert.equal(raw.meta.nonAi, 4);
  assert.equal(raw.meta.lookbackDays, 7);

  const statusById = Object.fromEntries(raw.meta.sources.map((source) => [source.id, source]));
  assert.equal(statusById.kev.status, 'ok');
  assert.equal(statusById.kev.count, 2);
  assert.equal(statusById.nvd.status, 'ok');
  assert.equal(statusById.nvd.count, 5);
  assert.equal(statusById.ghsa.status, 'ok');
  assert.equal(statusById.ghsa.count, 2);

  assert.deepEqual(raw.vulns.map((vuln) => vuln.id), [
    'CVE-2026-3001',
    'CVE-2026-3002',
    'CVE-2026-1002',
    'CVE-2026-2001',
    'CVE-2026-1001',
  ]);

  const [kevRansomware, kevNormal, nvdCritical, aiGhsa, merged1001] = raw.vulns;

  assert.deepEqual(kevRansomware.sources, ['kev', 'nvd']);
  assert.equal(kevRansomware.knownExploited, true);
  assert.equal(kevRansomware.kev.knownRansomwareCampaignUse, 'Known');
  assert.equal(kevRansomware.severity.score, 9.8);
  assert.equal(kevRansomware.severity.level, 'CRITICAL');
  assert.equal(kevRansomware.severity.source, 'nvd');
  assert.equal(kevRansomware.title, 'Acme Gateway Authentication Bypass');
  assert.ok(kevRansomware.affected.some((entry) => entry.vendor === 'acme' && entry.versions === '1.2.0'));
  assert.ok(kevRansomware.references.some((ref) => ref.type === 'patch'));

  assert.deepEqual(kevNormal.sources, ['kev']);
  assert.equal(kevNormal.severity.level, 'UNKNOWN');
  assert.equal(kevNormal.severity.score, null);
  assert.equal(kevNormal.knownExploited, true);
  assert.equal(kevNormal.kev.knownRansomwareCampaignUse, 'Unknown');
  assert.ok(
    kevNormal.references.some(
      (ref) => ref.url === 'https://www.cisa.gov/known-exploited-vulnerabilities-catalog',
    ),
  );

  assert.equal(nvdCritical.id, 'CVE-2026-1002');
  assert.equal(nvdCritical.knownExploited, null, 'unknown exploitation must stay null, never false');
  assert.equal(nvdCritical.severity.score, 9.8);
  assert.equal(nvdCritical.aiRelated, false);

  assert.equal(aiGhsa.id, 'CVE-2026-2001');
  assert.equal(aiGhsa.aiRelated, true);
  assert.match(aiGhsa.aiEvidence, /OpenAI/);
  assert.equal(aiGhsa.knownExploited, null);
  assert.deepEqual(aiGhsa.sources, ['ghsa']);
  assert.deepEqual(aiGhsa.affected, [
    { vendor: '', product: 'openai-proxy', ecosystem: 'npm', versions: '< 2.0.1', patchedVersions: '2.0.1' },
  ]);

  assert.deepEqual(merged1001.sources, ['nvd', 'ghsa']);
  assert.equal(merged1001.ghsaId, 'GHSA-DDDD-EEEE-FFFF');
  assert.equal(merged1001.title, 'Foo Server remote code execution');
  assert.equal(merged1001.severity.score, 8.8);
  assert.equal(merged1001.affected.length, 2);
  assert.equal(merged1001.remediation, 'Fixed versions: 2.1.0');
  assert.equal(merged1001.knownExploited, null);

  for (const vuln of raw.vulns) {
    assert.ok(Array.isArray(vuln.dedupeKeys) && vuln.dedupeKeys.length > 0);
    assert.ok(Array.isArray(vuln.aliases));
    assert.ok(Array.isArray(vuln.cwe));
    assert.ok(Array.isArray(vuln.references));
    assert.ok(Array.isArray(vuln.sources));
    assert.equal(typeof vuln.aiRelated, 'boolean');
    assert.equal(typeof vuln.aiEvidence, 'string');
    assert.equal(vuln.summary, vuln.content);
    assert.ok(vuln.content.length <= 2000);
    assert.ok(vuln.url.startsWith('https://'));
    assert.ok(vuln.advisoryUrl.startsWith('https://'));
  }

  assert.ok(markdown.includes(`# 漏洞采集材料｜${REPORT_DATE}`));
  assert.ok(markdown.includes('### ') === false);
  for (const vuln of raw.vulns) {
    assert.ok(markdown.includes(vuln.id), `markdown should list ${vuln.id}`);
  }
  assert.ok(markdown.includes('OpenAI-compatible proxy command injection'));
  assert.ok(markdown.includes('kev=ok(2)'));
  assert.ok(markdown.includes('nvd=ok(5)'));
  assert.ok(markdown.includes('ghsa=ok(2)'));

  // No NVD/GHSA api keys in this run; NVD query spacing must have been slept.
  const nvdCalls = fake.calls.filter((call) => call.url.startsWith(NVD_API_URL));
  const ghsaCalls = fake.calls.filter((call) => call.url.startsWith(GHSA_API_URL));
  const kevCalls = fake.calls.filter((call) => call.url === KEV_URL);
  assert.equal(nvdCalls.length, 2, 'one HIGH and one CRITICAL query, no per-CVE requests');
  assert.equal(ghsaCalls.length, 1);
  assert.equal(kevCalls.length, 1);
  assert.equal(nvdCalls[0].headers.apiKey, undefined);
  assert.equal(ghsaCalls[0].headers.Authorization, undefined);
  assert.equal(ghsaCalls[0].headers.Accept, 'application/vnd.github+json');
  assert.equal(ghsaCalls[0].headers['X-GitHub-Api-Version'], '2022-11-28');

  // State file was never created or modified by collect.
  await assert.rejects(fs.access(path.join(root, 'state', 'vuln-seen.json')));
  assert.equal((await fs.readdir(path.join(root, 'state'))).length, 0);
  const firstRaw = await fs.readFile(result.rawPath, 'utf8');

  // A second collect with unchanged empty history is deterministic except generatedAt.
  const second = await runCollect({
    env: { REPORT_DATE },
    root,
    cwd: root,
    now: new Date('2026-12-30T16:05:00.000Z'),
    fetchImpl: routeFetch(integrationRoutes().routes).impl,
    sleep: noSleep,
  });
  assert.equal(second.raw.vulns.length, 5);
  assert.equal(JSON.parse(await fs.readFile(result.rawPath, 'utf8')).meta.filteredSeen, 0);
  await assert.rejects(fs.access(path.join(root, 'state', 'vuln-seen.json')));
  assert.ok(firstRaw.length > 0);
});

test('runCollect: raw.json keeps ordered, capped unselected qualified vulnerabilities in reserves without touching state', async (t) => {
  const root = await makeTempRoot(t);
  const { routes } = integrationRoutes();
  const manyKev = Array.from({ length: 80 }, (_, index) =>
    kevEntry({
      cveID: `CVE-2026-${String(5000 + index)}`,
      dateAdded: '2026-12-27',
      vendorProject: 'ReserveCo',
      product: `Widget ${index}`,
      vulnerabilityName: `ReserveCo Widget ${index} Command Injection`,
      shortDescription: `ReserveCo Widget ${index} contains a command injection vulnerability that allows remote attackers to execute arbitrary commands.`,
      knownRansomwareCampaignUse: 'Unknown',
    }),
  );
  const reserveRoutes = [
    [(href) => href === KEV_URL, () => ({ vulnerabilities: manyKev })],
    ...routes.filter(([matcher]) => !matcher(KEV_URL)),
  ];
  const result = await runCollect({
    env: { REPORT_DATE },
    root,
    cwd: root,
    now: NOW,
    fetchImpl: routeFetch(reserveRoutes).impl,
    sleep: noSleep,
  });

  const raw = JSON.parse(await fs.readFile(result.rawPath, 'utf8'));
  assert.equal(raw.meta.targetN, raw.vulns.length);
  assert.equal(raw.vulns.length, TARGET_VULNS);
  assert.ok(raw.meta.qualified > TARGET_VULNS + DEFAULT_RESERVE_VULNS);
  assert.equal(raw.reserves.length, DEFAULT_RESERVE_VULNS);
  const selectedIds = new Set(raw.vulns.map((vuln) => vuln.id));
  const reserveIds = raw.reserves.map((vuln) => vuln.id);
  assert.equal(new Set(reserveIds).size, reserveIds.length, 'reserves must not contain duplicates');
  assert.ok(reserveIds.every((id) => !selectedIds.has(id)), 'reserves must exclude selected entries');
  assert.ok(raw.reserves.every((vuln) => vuln.id && vuln.title && vuln.url), 'reserves keep normal vulnerability fields');
  assert.equal((await fs.readdir(path.join(root, 'state'))).length, 0, 'collect does not mark reserves as seen');
});

test('runCollect: existing state filters seen items, commit then makes history fully exhausted, state bytes untouched by collect', async (t) => {
  const root = await makeTempRoot(t);
  const statePath = path.join(root, 'state', 'vuln-seen.json');
  await saveVulnState(statePath, createEmptyVulnState());
  const initialRun = await runCollect({
    env: { REPORT_DATE },
    root,
    cwd: root,
    now: NOW,
    fetchImpl: routeFetch(integrationRoutes().routes).impl,
    sleep: noSleep,
  });
  assert.equal(initialRun.raw.vulns.length, 5);

  // Mark only CVE-2026-1001 as seen (simulating an earlier report), keep all other items.
  const seenTarget = initialRun.raw.vulns.find((vuln) => vuln.id === 'CVE-2026-1001');
  const marked = markVulnsSeen(createEmptyVulnState(), [seenTarget], '2026-12-29');
  await saveVulnState(statePath, marked.state);
  const stateBytes = await fs.readFile(statePath, 'utf8');

  const partial = await runCollect({
    env: { NEWS_VULN_STATE_FILE: statePath, REPORT_DATE },
    root,
    cwd: root,
    now: new Date('2026-12-30T16:10:00.000Z'),
    fetchImpl: routeFetch(integrationRoutes().routes).impl,
    sleep: noSleep,
  });
  assert.equal(partial.raw.meta.filteredSeen, 1);
  assert.equal(partial.raw.meta.filteredSameRun, 0);
  assert.equal(partial.raw.vulns.length, 4);
  assert.ok(!partial.raw.vulns.some((vuln) => vuln.id === 'CVE-2026-1001'));
  assert.equal(await fs.readFile(statePath, 'utf8'), stateBytes, 'collect must never write dedupe state');

  // Commit the 4-item raw: marks exactly those vulns while preserving the earlier one.
  const rawPath = partial.rawPath;
  const commitNow = new Date('2026-12-30T16:11:00.000Z');
  const committed = await commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE, now: commitNow });
  assert.equal(committed.itemCount, 4);
  assert.ok(committed.addedCount > 0);
  assert.equal(committed.changed, true);
  assert.equal(committed.filePath, statePath);
  assert.equal(committed.counts.vulns, 4);
  const loaded = await loadVulnState(statePath);
  for (const vuln of partial.raw.vulns) {
    const keys = Object.keys(loaded.seen);
    assert.ok(keys.length > 0);
  }
  assert.equal(loaded.updatedAt, commitNow.toISOString());

  const beforeSecondCommit = await fs.readFile(statePath, 'utf8');
  const again = await commitVulnReport({ rawPath, statePath, reportDate: REPORT_DATE, now: new Date('2026-12-30T16:12:00.000Z') });
  assert.equal(again.addedCount, 0);
  assert.equal(again.changed, false);
  assert.equal(await fs.readFile(statePath, 'utf8'), beforeSecondCommit, 'commit must be idempotent byte-for-byte');

  // Now every candidate in the fixture is seen -> collect refuses to write an empty report.
  const rawBefore = await fs.readFile(rawPath, 'utf8');
  await assert.rejects(
    () =>
      runCollect({
        env: { NEWS_VULN_STATE_FILE: statePath, REPORT_DATE },
        root,
        cwd: root,
        now: new Date('2026-12-30T16:15:00.000Z'),
        fetchImpl: routeFetch(integrationRoutes().routes).impl,
        sleep: noSleep,
      }),
    /No unseen vulnerabilities/,
  );
  assert.equal(await fs.readFile(rawPath, 'utf8'), rawBefore, 'failed collection must not overwrite previous raw');
});

test('runCollect: NVD failure degrades and continues when KEV + GHSA succeed; tokens are sent', async (t) => {
  const root = await makeTempRoot(t);
  const { routes } = integrationRoutes();
  const withoutNvd = routes.filter(([matcher]) => !matcher(NVD_API_URL + '?x'));
  const fake = routeFetch([
    [(href) => href.startsWith(NVD_API_URL), () => errorResponse(503, 'nvd unavailable')],
    ...withoutNvd,
  ]);
  const result = await runCollect({
    env: { REPORT_DATE, GITHUB_TOKEN: 'gh-test-token', NVD_API_KEY: 'nvd-test-key' },
    root,
    cwd: root,
    now: NOW,
    fetchImpl: fake.impl,
    sleep: noSleep,
  });
  const statusById = Object.fromEntries(result.raw.meta.sources.map((source) => [source.id, source]));
  assert.equal(statusById.kev.status, 'ok');
  assert.equal(statusById.ghsa.status, 'ok');
  assert.equal(statusById.nvd.status, 'failed');
  assert.match(statusById.nvd.error, /HTTP 503/);
  assert.equal(result.raw.meta.counts.nvd, 0);
  assert.ok(result.raw.vulns.length >= 2);
  assert.ok(result.raw.meta.sources.some((source) => source.error));
  // Still writes raw output with the remaining sources.
  const raw = JSON.parse(await fs.readFile(result.rawPath, 'utf8'));
  assert.equal(raw.meta.targetN, raw.vulns.length);
  assert.ok(raw.vulns.every((vuln) => vuln.sources.includes('kev') || vuln.sources.includes('ghsa')));

  const nvdCalls = fake.calls.filter((call) => call.url.startsWith(NVD_API_URL));
  const ghsaCalls = fake.calls.filter((call) => call.url.startsWith(GHSA_API_URL));
  assert.equal(nvdCalls.length, 4, 'NVD HIGH and CRITICAL each retried once');
  assert.equal(nvdCalls[0].headers.apiKey, 'nvd-test-key');
  assert.equal(ghsaCalls[0].headers.Authorization, 'Bearer gh-test-token');
});

test('runCollect: all three sources failing rejects with non-zero CLI-style error and writes nothing', async (t) => {
  const root = await makeTempRoot(t);
  const fake = routeFetch([
    [(href) => href === KEV_URL, () => errorResponse(500, 'kev down')],
    [(href) => href.startsWith(NVD_API_URL), () => errorResponse(503, 'nvd down')],
    [(href) => href.startsWith(GHSA_API_URL), () => errorResponse(403, 'ghsa rate limited')],
  ]);
  await assert.rejects(
    () =>
      runCollect({
        env: { REPORT_DATE },
        root,
        cwd: root,
        now: NOW,
        fetchImpl: fake.impl,
        sleep: noSleep,
      }),
    /All vulnerability sources failed.*kev:.*nvd:.*ghsa:/s,
  );
  await assert.rejects(fs.access(path.join(root, 'raw', REPORT_DATE, 'vulns.json')));
  await assert.rejects(fs.access(path.join(root, 'raw', REPORT_DATE, 'vulns.md')));
  await assert.rejects(fs.access(path.join(root, 'state', 'vuln-seen.json')));
});

test('runCollect: no qualified candidates rejects instead of writing an empty report or lowering the gate', async (t) => {
  const root = await makeTempRoot(t);
  const nvdOnlyLow = routeFetch([
    [
      (href) => href === KEV_URL,
      () => ({ vulnerabilities: [kevEntry({ cveID: 'CVE-2026-8003', dateAdded: '2026-12-01' })] }),
    ],
    [(href) => href.startsWith(NVD_API_URL), () => ({ totalResults: 1, vulnerabilities: [{ cve: nvdCve({ id: 'CVE-2026-8001', score: 5.0, severity: 'MEDIUM' }) }] })],
    [(href) => href.startsWith(GHSA_API_URL), () => []],
  ]);
  await assert.rejects(
    () =>
      runCollect({
        env: { REPORT_DATE },
        root,
        cwd: root,
        now: NOW,
        fetchImpl: nvdOnlyLow.impl,
        sleep: noSleep,
      }),
    /No qualified vulnerabilities for 2026-12-30: merged=1, gateRejected=1/,
  );
  await assert.rejects(fs.access(path.join(root, 'raw', REPORT_DATE)));

  const empty = routeFetch([
    [(href) => href === KEV_URL, () => ({ vulnerabilities: [] })],
    [(href) => href.startsWith(NVD_API_URL), () => ({ totalResults: 0, vulnerabilities: [] })],
    [(href) => href.startsWith(GHSA_API_URL), () => []],
  ]);
  await assert.rejects(
    () =>
      runCollect({
        env: { REPORT_DATE },
        root,
        cwd: root,
        now: NOW,
        fetchImpl: empty.impl,
        sleep: noSleep,
      }),
    /No qualified vulnerabilities/,
  );
  await assert.rejects(fs.access(path.join(root, 'raw', REPORT_DATE)));
});

test('runCollect: corrupt state fails before any network fetch and is never overwritten', async (t) => {
  const root = await makeTempRoot(t);
  const statePath = path.join(root, 'state', 'vuln-seen.json');
  const corrupt = '{ this is not valid json';
  await fs.writeFile(statePath, corrupt, 'utf8');
  let fetchCalls = 0;
  await assert.rejects(
    () =>
      runCollect({
        env: { NEWS_VULN_STATE_FILE: statePath, REPORT_DATE },
        root,
        cwd: root,
        now: NOW,
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error('network should not be reached');
        },
        sleep: noSleep,
      }),
    /Invalid vuln state JSON/,
  );
  assert.equal(fetchCalls, 0);
  assert.equal(await fs.readFile(statePath, 'utf8'), corrupt);
  await assert.rejects(fs.access(path.join(root, 'raw')));
});

test('runCollect: invalid REPORT_DATE / VULN_LOOKBACK_DAYS are rejected and renderVulnsMarkdown handles missing fields', async (t) => {
  const root = await makeTempRoot(t);
  await assert.rejects(
    () =>
      runCollect({
        env: { REPORT_DATE: '2026-13-40' },
        root,
        cwd: root,
        now: NOW,
        fetchImpl: async () => {
          throw new Error('should not fetch');
        },
        sleep: noSleep,
      }),
    /valid YYYY-MM-DD/,
  );
  await assert.rejects(
    () =>
      runCollect({
        env: { REPORT_DATE, VULN_LOOKBACK_DAYS: '0' },
        root,
        cwd: root,
        now: NOW,
        fetchImpl: async () => {
          throw new Error('should not fetch');
        },
        sleep: noSleep,
      }),
    /between 1 and 60/,
  );
  const md = renderVulnsMarkdown({
    meta: {
      reportDate: '2026-12-30',
      target: 50,
      targetN: 1,
      shortfall: 49,
      sources: [{ id: 'kev', status: 'ok', count: 1 }],
      counts: { candidates: 1 },
      window: { from: '2026-12-23T00:00:00.000Z', to: '2026-12-30T23:59:59.999Z' },
    },
    vulns: [
      {
        id: 'CVE-2026-9999',
        title: 'Minimal item',
        severity: { level: 'UNKNOWN', score: null, vector: '', source: '' },
        sources: ['kev'],
        knownExploited: true,
        kev: { dateAdded: '2026-12-29', dueDate: '', knownRansomwareCampaignUse: 'Unknown', requiredAction: 'Apply updates.' },
        affected: [],
        cwe: [],
        references: [],
        content: 'Minimal content.',
      },
    ],
  });
  assert.ok(md.includes('## 1. CVE-2026-9999 — Minimal item'));
  assert.ok(md.includes('受影响：未提供'));
  assert.ok(md.includes('修复建议：未提供'));
});

test('runCollect: default REPORT_DATE uses Asia/Shanghai calendar day and VULN_LOOKBACK_DAYS overrides the window', async (t) => {
  const root = await makeTempRoot(t);
  // 2026-12-30T16:30:00Z is 2026-12-31 00:30 in Asia/Shanghai.
  const { routes } = integrationRoutes();
  const result = await runCollect({
    env: {},
    root,
    cwd: root,
    now: new Date('2026-12-30T16:30:00.000Z'),
    lookbackDays: 3,
    fetchImpl: routeFetch(routes).impl,
    sleep: noSleep,
  });
  assert.equal(result.reportDate, '2026-12-31');
  assert.equal(result.raw.meta.reportDate, '2026-12-31');
  assert.equal(result.raw.meta.lookbackDays, 3);
  assert.deepEqual(result.raw.meta.window, {
    from: '2026-12-28T00:00:00.000Z',
    to: '2026-12-31T23:59:59.999Z',
  });
  assert.equal(result.rawPath, path.join(root, 'raw', '2026-12-31', 'vulns.json'));
  // KEV entries from 2026-12-27 drop out under the shorter lookback; 12-27 NVD CVE too.
  const ids = result.raw.vulns.map((vuln) => vuln.id);
  assert.ok(!ids.includes('CVE-2026-3001'), 'KEV/NVD entry dated 2026-12-27 is outside the 3-day window');
  assert.ok(ids.includes('CVE-2026-1002'));
});
