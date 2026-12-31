import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildEpmcQuery,
  buildPubmedTerm,
  classifyStudyType,
  cleanAbstract,
  cleanTitle,
  collectMedical,
  decodeHtmlEntities,
  dedupeCandidates,
  formatDateInTimeZone,
  hasExcludedPublicationTypes,
  isNonPaperTitle,
  loadConfig,
  makeDateWindow,
  parseEpmcPayload,
  parsePubMedXml,
  rankCandidates,
  scoreCandidate,
} from '../scripts/collect.mjs';

const CONFIG = loadConfig();
const byId = (id) => CONFIG.journals.find((journal) => journal.id === id);
const NEJM = byId('nejm');
const LANCET = byId('lancet');
const JAMA = byId('jama');
const BMJ = byId('bmj');
const THORAX = byId('thorax');
const UNKNOWN_JOURNAL = {
  id: 'not-whitelisted',
  name: 'Unknown Journal',
  shortName: 'Unknown J',
  issn: '9999-9999',
  eissn: '8888-8888',
  nlmId: '999999',
  pubmedTa: 'Unknown J',
  tier: 3,
};

// ---------------------------------------------------------------------------
// 测试夹具：不联网，直接返回 Europe PMC JSON 与 PubMed XML
// ---------------------------------------------------------------------------

function epmcRecord({
  pmid,
  doi = '',
  title,
  abstract = '',
  journal = NEJM,
  date = '2026-12-29',
  pubTypes = ['Journal Article'],
  authors = ['Alice Smith', 'Bob Jones'],
} = {}) {
  return {
    id: String(pmid),
    source: 'MED',
    pmid: String(pmid),
    doi,
    title,
    authorString: authors.join(', '),
    authorList: { author: authors.map((fullName) => ({ fullName })) },
    journalInfo: {
      dateOfPublication: date.slice(0, 7),
      printPublicationDate: date,
      journal: {
        medlineAbbreviation: journal.pubmedTa || journal.shortName,
        title: journal.name,
        issn: journal.issn || undefined,
        essn: journal.eissn || undefined,
        nlmid: journal.nlmId,
      },
    },
    firstPublicationDate: date,
    electronicPublicationDate: date,
    pubTypeList: { pubType: pubTypes },
    abstractText: abstract,
  };
}

function xmlDateParts(date) {
  const [year, month, day] = String(date).split('-');
  const monthName = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ][Number(month) - 1];
  return `<Year>${year}</Year><Month>${monthName}</Month><Day>${Number(day)}</Day>`;
}

function pubmedArticleXml({
  pmid,
  doi = '',
  title,
  journal = NEJM,
  date = '2026-12-29',
  electronicDate = '',
  abstract = '',
  abstractParts = [],
  otherAbstract = '',
  pubTypes = ['Journal Article'],
  authors = [{ last: 'Smith', fore: 'Alice' }],
  status = 'aheadofprint',
  useArticleId = false,
} = {}) {
  const authorXml = authors
    .map((author) => {
      if (author.collective) return `<Author><CollectiveName>${author.collective}</CollectiveName></Author>`;
      return `<Author><LastName>${author.last}</LastName><ForeName>${author.fore}</ForeName><Initials>${String(author.fore || '').slice(0, 1)}</Initials></Author>`;
    })
    .join('');
  const abstractInner = abstractParts.length
    ? abstractParts
        .map(
          (part) =>
            `<AbstractText${part.label ? ` Label="${part.label}"` : ''}>${part.text}</AbstractText>`,
        )
        .join('')
    : abstract
      ? `<AbstractText>${abstract}</AbstractText>`
      : '';
  const abstractXml = abstractInner ? `<Abstract>${abstractInner}</Abstract>` : '';
  const otherXml = otherAbstract
    ? `<OtherAbstract Type="plain-language-summary"><AbstractText>${otherAbstract}</AbstractText></OtherAbstract>`
    : '';
  const articleDateXml = electronicDate
    ? `<ArticleDate DateType="Electronic">${xmlDateParts(electronicDate)}</ArticleDate>`
    : '';
  const eLocationXml = doi && !useArticleId
    ? `<ELocationID EIdType="doi" ValidYN="Y">${doi}</ELocationID>`
    : '';
  const articleIdXml = doi
    ? `<ArticleIdList><ArticleId IdType="pubmed">${pmid}</ArticleId><ArticleId IdType="doi">${doi}</ArticleId></ArticleIdList>`
    : `<ArticleIdList><ArticleId IdType="pubmed">${pmid}</ArticleId></ArticleIdList>`;
  return `<PubmedArticle>
  <MedlineCitation>
    <PMID Version="1">${pmid}</PMID>
    <Article PubModel="Print">
      <Journal>
        <ISSN IssnType="Electronic">${journal.eissn || journal.issn}</ISSN>
        <JournalIssue CitedMedium="Internet">
          <PubDate>${xmlDateParts(date)}</PubDate>
        </JournalIssue>
        <Title>${journal.name}</Title>
        <ISOAbbreviation>${journal.shortName}</ISOAbbreviation>
      </Journal>
      <ArticleTitle>${title}</ArticleTitle>
      ${abstractXml}
      ${authorXml ? `<AuthorList>${authorXml}</AuthorList>` : ''}
      ${articleDateXml}
      <PublicationTypeList>${pubTypes.map((type) => `<PublicationType>${type}</PublicationType>`).join('')}</PublicationTypeList>
      ${eLocationXml}
    </Article>
    ${otherXml}
    <MedlineJournalInfo>
      <MedlineTA>${journal.pubmedTa || journal.shortName}</MedlineTA>
      <NlmUniqueID>${journal.nlmId}</NlmUniqueID>
      <ISSNLinking>${journal.issn || journal.eissn}</ISSNLinking>
    </MedlineJournalInfo>
  </MedlineCitation>
  <PubmedData>
    <History>
      <PubMedPubDate PubStatus="entrez">${xmlDateParts(date)}</PubMedPubDate>
    </History>
    <PublicationStatus>${status}</PublicationStatus>
    ${articleIdXml}
  </PubmedData>
</PubmedArticle>`;
}

function textResponse(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => body,
  };
}

function makeFetchMock({
  epmcPayload = { version: '6.9', hitCount: 0, resultList: { result: [] } },
  pubmedXml = '',
  pubmedIds,
  esearchCount,
  failEpmc = 0,
  failEsearch = 0,
  failEfetch = 0,
  failureStatus = 503,
  retryAfter = '',
  captured = [],
  delays = { epmc: 0, esearch: 0, efetch: 0 },
} = {}) {
  const ids =
    pubmedIds ??
    [...String(pubmedXml).matchAll(/<PMID\b[^>]*>(\d+)<\/PMID>/g)].map((match) => match[1]);
  const stats = { epmcCalls: 0, esearchCalls: 0, efetchCalls: 0 };
  const pause = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    captured.push({ url: String(url), method: init.method || 'GET', body: init.body || '', headers: init.headers || {} });
    if (parsed.hostname === 'www.ebi.ac.uk') {
      stats.epmcCalls += 1;
      await pause(delays.epmc);
      if (stats.epmcCalls <= failEpmc) {
        return textResponse('busy', failureStatus, retryAfter ? { 'retry-after': retryAfter } : {});
      }
      return textResponse(JSON.stringify(epmcPayload));
    }
    if (parsed.pathname.endsWith('/esearch.fcgi')) {
      stats.esearchCalls += 1;
      await pause(delays.esearch);
      if (stats.esearchCalls <= failEsearch) {
        return textResponse('busy', failureStatus, retryAfter ? { 'retry-after': retryAfter } : {});
      }
      return textResponse(
        JSON.stringify({
          esearchresult: {
            count: String(esearchCount ?? ids.length),
            idlist: ids,
          },
        }),
      );
    }
    if (parsed.pathname.endsWith('/efetch.fcgi')) {
      stats.efetchCalls += 1;
      await pause(delays.efetch);
      if (stats.efetchCalls <= failEfetch) {
        return textResponse('busy', failureStatus, retryAfter ? { 'retry-after': retryAfter } : {});
      }
      return textResponse(pubmedXml);
    }
    throw new Error(`测试未预期的请求：${url}`);
  };
  return { fetchImpl, stats };
}

function pipelineFixture() {
  const epmc = [
    epmcRecord({
      pmid: 1001,
      doi: '10.1000/nejm.rct',
      title: 'A Randomized Trial of &lt;i&gt;New&lt;/i&gt; Therapy.',
      abstract:
        '<h4>Background</h4>Current treatment is inadequate.<h4>Methods</h4>The trial enrolled 500 patients.<h4>Results</h4>Risk fell by 25% (p&lt;0.05).',
      pubTypes: ['Journal Article', 'Randomized Controlled Trial'],
      date: '2026-12-29',
    }),
    epmcRecord({
      pmid: 1002,
      doi: '10.1000/lancet.review',
      title: 'Hypertension Management: A Review.',
      abstract: '<h4>Background</h4>We review trials of blood pressure control.',
      journal: LANCET,
      pubTypes: ['Review', 'Journal Article'],
      date: '2026-12-30',
    }),
    epmcRecord({
      pmid: 1003,
      doi: '10.1000/editorial',
      title: 'Editorial: The Year in Medicine',
      abstract: 'An editorial with an abstract still is not a research paper.',
      journal: JAMA,
      pubTypes: ['Editorial'],
      date: '2026-12-29',
    }),
    epmcRecord({
      pmid: 1004,
      doi: '10.1000/no-abstract',
      title: 'A Trial Reporting Only a Title',
      abstract: '',
      journal: JAMA,
      date: '2026-12-29',
    }),
    epmcRecord({
      pmid: 1005,
      doi: '10.1000/podcast',
      title: 'NEJM Podcast: A Conversation About Trials',
      abstract: 'Podcast description with an abstract-looking paragraph.',
      date: '2026-12-29',
    }),
    epmcRecord({
      pmid: 1006,
      doi: '10.1000/christmas',
      title: "Statistical issues with Santa's annual classification of children: simulation study",
      abstract: 'A Christmas issue simulation study about Santa Claus.',
      journal: BMJ,
      date: '2026-12-29',
    }),
    epmcRecord({
      pmid: 1007,
      doi: '10.1000/old',
      title: 'A Trial Outside the Window',
      abstract: 'Background: This article is too old for the four-day window.',
      date: '2026-12-20',
    }),
    epmcRecord({
      pmid: 1008,
      doi: '10.1000/future',
      title: 'A Trial Dated After the Report Day',
      abstract: 'Background: This article is in the future.',
      date: '2027-01-02',
    }),
    epmcRecord({
      pmid: 1009,
      doi: '10.1000/unknown-journal',
      title: 'A Trial in an Unlisted Journal',
      abstract: 'Background: This journal is not on the whitelist.',
      journal: UNKNOWN_JOURNAL,
      date: '2026-12-30',
    }),
    epmcRecord({
      pmid: 1010,
      doi: '',
      title: 'Breath Biomarkers for Lung Cancer Diagnosis: A Validation Study',
      abstract:
        '<h4>Background</h4>Breath analysis may detect lung cancer.<h4>Methods</h4>We enrolled 800 participants across three centres.',
      journal: THORAX,
      date: '2026-12-31',
    }),
    epmcRecord({
      pmid: 1011,
      doi: '10.1000/case',
      title: 'A Case Report of a Rare Adverse Event',
      abstract: 'We report one patient with a rare adverse event.',
      journal: THORAX,
      pubTypes: ['Case Reports'],
      date: '2026-12-29',
    }),
    epmcRecord({
      pmid: 1012,
      doi: '10.1000/comment',
      title: 'A Promising Trial With an Important Caveat',
      abstract: 'This comment discusses the trial limitations.',
      pubTypes: ['Comment'],
      date: '2026-12-29',
    }),
    epmcRecord({
      pmid: 1013,
      doi: '10.1000/what-is',
      title: 'What Is the Role of Aspirin in Primary Prevention?',
      abstract: 'A patient education overview with an abstract-looking paragraph.',
      date: '2026-12-29',
    }),
    epmcRecord({
      pmid: 1014,
      doi: '10.1000/meta',
      title: 'Blood Pressure Targets and Cardiovascular Events: A Meta-Analysis',
      abstract:
        '<h4>Background</h4>Optimal blood pressure targets remain uncertain.<h4>Methods</h4>We pooled 18 trials with 45,000 participants.<h4>Results</h4>Intensive control reduced events by 12%.',
      journal: LANCET,
      pubTypes: ['Meta-Analysis', 'Journal Article'],
      date: '2026-12-29',
    }),
  ];
  const pubmedXml = [
    pubmedArticleXml({
      pmid: 1001,
      doi: '10.1000/NEJM.RCT',
      title: 'A Randomized Trial of New Therapy.',
      journal: NEJM,
      date: '2026-12-29',
      abstract: 'PubMed duplicate abstract that must not replace Europe PMC.',
      pubTypes: ['Journal Article'],
    }),
    pubmedArticleXml({
      pmid: 2001,
      doi: '10.1000/pubmed.new',
      title: 'A New PubMed-Only Trial of Early Mobilization',
      journal: NEJM,
      date: '2026-12-31',
      electronicDate: '2026-12-30',
      abstractParts: [
        { label: 'Importance', text: 'Early mobilization may improve recovery.' },
        { label: 'Results', text: 'Recovery improved by 4.2 days.' },
      ],
      pubTypes: ['Journal Article', 'Randomized Controlled Trial'],
    }),
    pubmedArticleXml({
      pmid: 2002,
      doi: '10.1000/plain-language-only',
      title: 'A Study With Only a Plain Language Summary',
      journal: LANCET,
      date: '2026-12-30',
      otherAbstract: 'This plain language summary must never be used as the paper abstract.',
      pubTypes: ['Journal Article'],
    }),
    pubmedArticleXml({
      pmid: 2003,
      doi: '10.1000/old-online-first',
      title: 'An Old Online-First Article Newly Given a Print Date',
      journal: NEJM,
      date: '2026-12-29',
      electronicDate: '2025-11-20',
      abstract: 'Background: This was first published more than a year ago.',
      pubTypes: ['Journal Article'],
    }),
    pubmedArticleXml({
      pmid: 2004,
      doi: '10.1000/retraction',
      title: 'Retraction: A Previously Published Study',
      journal: NEJM,
      date: '2026-12-29',
      abstract: 'This article has been retracted because of data concerns.',
      pubTypes: ['Retraction of Publication'],
    }),
    pubmedArticleXml({
      pmid: 2005,
      doi: '10.1000/unknown-pubmed',
      title: 'A PubMed Article From an Unlisted Journal',
      journal: UNKNOWN_JOURNAL,
      date: '2026-12-30',
      abstract: 'Background: This journal is not on the whitelist.',
      pubTypes: ['Journal Article'],
    }),
    pubmedArticleXml({
      pmid: 3001,
      doi: '10.1000/nejm.rct',
      title: 'A Different Title for the Same DOI Trial',
      journal: NEJM,
      date: '2026-12-30',
      abstract: 'Another duplicate abstract from a different PMID with the same DOI.',
      pubTypes: ['Journal Article'],
    }),
  ].join('\n');
  return { epmcPayload: { version: '6.9', hitCount: epmc.length, resultList: { result: epmc } }, pubmedXml };
}

// ---------------------------------------------------------------------------
// 配置与查询构造
// ---------------------------------------------------------------------------

test('配置包含 37 本白名单期刊、唯一标识与已核实的 ISSN/NLM', () => {
  assert.equal(CONFIG.journals.length, 37);
  assert.equal(new Set(CONFIG.journals.map((journal) => journal.id)).size, 37);
  assert.equal(new Set(CONFIG.journals.map((journal) => journal.pubmedTa)).size, 37);
  assert.equal(CONFIG.maxAgeDays, 14);
  assert.equal(CONFIG.maxPapers, 50);
  for (const journal of CONFIG.journals) {
    assert.ok(journal.name, `${journal.id} 缺少刊名`);
    assert.ok(journal.homepage, `${journal.id} 缺少主页`);
    assert.ok(journal.nlmId, `${journal.id} 缺少 NLM ID`);
    assert.ok(journal.pubmedTa, `${journal.id} 缺少 PubMed TA`);
    assert.ok([1, 2, 3].includes(journal.tier), `${journal.id} tier 非法`);
    assert.ok(journal.issn || journal.eissn, `${journal.id} 缺少 ISSN/EISSN`);
  }
  assert.equal(NEJM.issn, '0028-4793');
  assert.equal(NEJM.nlmId, '0255562');
  assert.equal(byId('nature-medicine').nlmId, '9502015');
  assert.equal(byId('jama-cardiology').issn, '2380-6583');
  assert.equal(byId('jama-cardiology').eissn, '2380-6591');
  assert.equal(byId('jama-cardiology').nlmId, '101676033');
  assert.equal(byId('bmc-medicine').issn, null);
  assert.equal(byId('bmc-medicine').eissn, '1741-7015');
  assert.ok(!CONFIG.journals.some((journal) => journal.issn === '2380-8195'));
});

test('日期窗口：默认报告日前 4 天含当日，支持跨年与日期校验', () => {
  assert.deepEqual(makeDateWindow('2026-12-31', 4), {
    date: '2026-12-31',
    from: '2026-12-28',
    to: '2026-12-31',
    days: 4,
    maxAgeDays: 4,
  });
  assert.equal(makeDateWindow('2027-01-02', 4).from, '2026-12-30');
  assert.equal(makeDateWindow('2026-03-01', 1).from, '2026-03-01');
  assert.throws(() => makeDateWindow('2026-02-30', 4));
  assert.throws(() => makeDateWindow('2026/12/31', 4));
  assert.equal(formatDateInTimeZone(new Date('2026-12-31T16:30:00.000Z')), '2027-01-01');
});

test('Europe PMC 与 PubMed 查询按 37 刊白名单和边界窗口构造', () => {
  const epmcQuery = buildEpmcQuery(CONFIG.journals, '2026-12-18', '2026-12-31');
  assert.ok(epmcQuery.startsWith('(ISSN:0028-4793 OR ESSN:1533-4406 OR ISSN:0140-6736'));
  assert.ok(epmcQuery.includes('ESSN:1741-7015'));
  assert.ok(epmcQuery.endsWith('AND FIRST_PDATE:[2026-12-18 TO 2026-12-31] AND SRC:MED'));
  // 实测 Europe PMC 对逐刊嵌套括号会返回 0，且 ISSN 必须保留连字符。
  assert.ok(!epmcQuery.includes('((ISSN'));
  assert.ok(!epmcQuery.includes('ISSN:00284793'));

  const pubmedTerm = buildPubmedTerm(CONFIG.journals, '2026-12-18', '2026-12-31');
  assert.equal((pubmedTerm.match(/\[ta\]/g) || []).length, 37);
  assert.ok(pubmedTerm.includes('"N Engl J Med"[ta]'));
  assert.ok(pubmedTerm.includes('"Lancet"[ta]'));
  assert.ok(pubmedTerm.includes('"JAMA Cardiol"[ta]'));
  assert.ok(pubmedTerm.endsWith('AND ("2026/12/18"[EDAT] : "2026/12/31"[EDAT])'));
  assert.equal(epmcQuery.includes('2380-8195'), false);
});

test('实际请求参数：EPMC core + 第一个日期字段，PubMed EDAT + POST efetch', async () => {
  const captured = [];
  const mock = makeFetchMock({ captured });
  const result = await collectMedical({
    date: '2026-12-31',
    fetchImpl: mock.fetchImpl,
    rateLimitMs: 0,
    retryBaseMs: 0,
  });
  assert.equal(result.candidates.length, 0);
  const epmcCall = captured.find((item) => item.url.includes('europepmc'));
  assert.ok(epmcCall);
  const epmcUrl = new URL(epmcCall.url);
  assert.equal(epmcUrl.searchParams.get('resultType'), 'core');
  assert.equal(epmcUrl.searchParams.get('format'), 'json');
  assert.equal(epmcUrl.searchParams.get('sort'), 'FIRST_PDATE_D desc');
  assert.equal(epmcUrl.searchParams.get('query'), buildEpmcQuery(CONFIG.journals, '2026-12-18', '2026-12-31'));
  const esearchCall = captured.find((item) => item.url.includes('esearch.fcgi'));
  const searchUrl = new URL(esearchCall.url);
  assert.equal(searchUrl.searchParams.get('db'), 'pubmed');
  assert.equal(searchUrl.searchParams.get('retmode'), 'json');
  assert.equal(searchUrl.searchParams.get('tool'), 'news-medical-pipeline');
  assert.equal(searchUrl.searchParams.get('email'), null);
  assert.equal(searchUrl.searchParams.get('term'), buildPubmedTerm(CONFIG.journals, '2026-12-18', '2026-12-31'));
  assert.equal(captured.some((item) => item.url.includes('efetch')), false);
  assert.equal(mock.stats.epmcCalls, 1);
  assert.equal(mock.stats.esearchCalls, 1);
});

// ---------------------------------------------------------------------------
// 清洗、类型、标题与评分
// ---------------------------------------------------------------------------

test('HTML 实体、结构化摘要标题与内联标签清理', () => {
  assert.equal(decodeHtmlEntities('p &lt; 0.05 &amp; &#x3b1;&#x3b2; &nbsp;ok'), 'p < 0.05 & αβ  ok');
  const cleaned = cleanAbstract(
    '<h4>Background</h4>Underlying &lt;i&gt;disease&lt;/i&gt; affects 10&nbsp;000 people.<h4>Methods</h4>We enrolled 1,200 patients (p&lt;0.05).',
  );
  assert.ok(cleaned.startsWith('Background: Underlying disease affects 10 000 people.'));
  assert.ok(cleaned.includes('\nMethods: We enrolled 1,200 patients (p<0.05).'));
  assert.ok(!cleaned.includes('<h4'));
  assert.ok(!cleaned.includes('<i>'));
  assert.ok(!cleaned.includes('</'));
  assert.equal(cleanAbstract('<p>No abstract available.</p>'), '');
  assert.equal(cleanAbstract('   '), '');
  assert.equal(cleanAbstract('plain text &amp; more'), 'plain text & more');
  assert.equal(cleanTitle('A &lt;i&gt;new&lt;/i&gt; trial &amp; review.'), 'A new trial & review.');
});

test('研究类型分类与标题过滤规则', () => {
  assert.equal(classifyStudyType(['Randomized Controlled Trial']).id, 'rct');
  assert.equal(classifyStudyType(['Journal Article', 'Meta-Analysis']).id, 'meta_analysis');
  assert.equal(classifyStudyType(['Systematic Review']).id, 'systematic_review');
  assert.equal(classifyStudyType(['Practice Guideline']).id, 'guideline');
  assert.equal(classifyStudyType(['Observational Study']).id, 'observational');
  assert.equal(classifyStudyType(['Review']).id, 'review');
  assert.equal(classifyStudyType(['Journal Article']).id, 'original');
  assert.equal(classifyStudyType([]).id, 'other');
  assert.equal(
    classifyStudyType(
      ['Journal Article'],
      'Consensus on Revised Definition and Phenomenological Classification of Downbeat Nystagmus: A Review.',
    ).id,
    'review',
  );
  assert.equal(classifyStudyType(['Journal Article'], 'A Review of the Literature').id, 'review');
  assert.equal(classifyStudyType(['Randomized Controlled Trial'], 'Trial of a Review Strategy: A Review.').id, 'rct');
  assert.equal(classifyStudyType(['Journal Article'], 'A Trial of a Review Strategy').id, 'original');
  assert.ok(hasExcludedPublicationTypes(['Editorial']));
  assert.ok(hasExcludedPublicationTypes(['Journal Article', 'Retraction of Publication']));
  assert.ok(hasExcludedPublicationTypes(['Case Reports']));
  assert.equal(hasExcludedPublicationTypes(['Randomized Controlled Trial', 'Journal Article']), false);
  assert.ok(isNonPaperTitle('JAMA Podcast: What the Data Say'));
  assert.ok(isNonPaperTitle('Statistical issues with Santa: simulation study'));
  assert.ok(isNonPaperTitle('Correction to: A Clinical Trial'));
  assert.ok(isNonPaperTitle('What Is the Role of Aspirin?'));
  assert.ok(isNonPaperTitle('A Case Report of a Rare Disease'));
  assert.equal(isNonPaperTitle('Immune response to seasonal influenza vaccination: a randomized trial'), false);
  assert.equal(isNonPaperTitle('Clinical outcomes after cardiac surgery in older adults'), false);
});

test('评分按研究类型、期刊层次与摘要信息量排序，最多取质量最高的一批', () => {
  const base = {
    key: 'paper:base',
    publicationTypes: ['Journal Article'],
    journalTier: 2,
    published: '2026-12-29',
    summary: 'Background: Short structured abstract with 10 patients.',
  };
  const rctTier2 = { ...base, key: 'paper:rct', publicationTypes: ['Randomized Controlled Trial'] };
  const reviewTier1 = {
    ...base,
    key: 'paper:review',
    publicationTypes: ['Review'],
    journalTier: 1,
    summary: `${'Background: '.padEnd(2400, 'x')} 123`,
  };
  assert.ok(scoreCandidate(rctTier2) > scoreCandidate(reviewTier1));
  assert.equal(scoreCandidate({ ...base, journalTier: 1 }) > scoreCandidate(base), true);
  const longStructured = {
    ...base,
    key: 'paper:long',
    summary: `Background: ${'x'.repeat(2400)} 1 2 3`,
  };
  assert.ok(scoreCandidate(longStructured) > scoreCandidate(base));
  const ranked = rankCandidates([reviewTier1, rctTier2, { ...rctTier2, key: 'paper:rct-new', published: '2026-12-31' }]);
  assert.equal(ranked[0].key, 'paper:rct-new');
  assert.equal(ranked[1].key, 'paper:rct');
  assert.equal(ranked[2].key, 'paper:review');
});

// ---------------------------------------------------------------------------
// 解析与去重
// ---------------------------------------------------------------------------

test('Europe PMC 核心记录解析与 PubMed XML 解析（含 OtherAbstract 隔离）', () => {
  const fixture = pipelineFixture();
  const epmcParsed = parseEpmcPayload(fixture.epmcPayload);
  assert.equal(epmcParsed.length, 14);
  assert.equal(epmcParsed[0].pmid, '1001');
  assert.equal(epmcParsed[0].doi, '10.1000/nejm.rct');
  assert.equal(epmcParsed[0].title, 'A Randomized Trial of New Therapy.');
  assert.ok(epmcParsed[0].summary.startsWith('Background: Current treatment is inadequate.'));
  assert.ok(epmcParsed[0].summary.includes('\nMethods: The trial enrolled 500 patients.'));
  assert.ok(epmcParsed[0].journalRaw.issn === '0028-4793');
  assert.equal(epmcParsed[0].journalRaw.nlmId, '0255562');

  const pubmedParsed = parsePubMedXml(fixture.pubmedXml);
  assert.equal(pubmedParsed.length, 7);
  const onlyPlain = pubmedParsed.find((article) => article.pmid === '2002');
  assert.equal(onlyPlain.summary, '');
  const newTrial = pubmedParsed.find((article) => article.pmid === '2001');
  assert.equal(newTrial.published, '2026-12-30');
  assert.equal(newTrial.electronicPublicationDate, '2026-12-30');
  assert.equal(newTrial.summary, 'Importance: Early mobilization may improve recovery.\nResults: Recovery improved by 4.2 days.');
  const oldOnlineFirst = pubmedParsed.find((article) => article.pmid === '2003');
  assert.equal(oldOnlineFirst.published, '2025-11-20');
  assert.equal(oldOnlineFirst.publicationDate, '2026-12-29');
  const doiInArticleId = pubmedArticleXml({
    pmid: 4001,
    doi: '10.1000/article-id-only',
    title: 'Article ID DOI',
    abstract: 'Abstract text.',
    useArticleId: true,
  });
  assert.equal(parsePubMedXml(doiInArticleId)[0].doi, '10.1000/article-id-only');
});

test('PMID、DOI（大小写不敏感）与规范化标题去重合并，保留 Europe PMC 主摘要', () => {
  const epmcSummary = 'Background: Europe PMC abstract with 500 patients.';
  const merged = dedupeCandidates([
    {
      pmid: '1',
      doi: '10.1000/ABC',
      title: 'Same Paper',
      summary: epmcSummary,
      abstractSource: 'europepmc',
      publicationTypes: ['Randomized Controlled Trial'],
      authors: ['Alice Smith'],
      journalTier: 1,
      published: '2026-12-29',
      sourceIds: ['europepmc'],
    },
    {
      pmid: '1',
      doi: '10.1000/abc',
      title: 'Same Paper.',
      summary: '',
      publicationTypes: ['Journal Article'],
      authors: [],
      journalTier: 1,
      published: '2026-12-29',
      sourceIds: ['pubmed'],
    },
    {
      pmid: '2',
      doi: '10.1000/xyz',
      title: 'Different title with shared DOI',
      summary: '',
      publicationTypes: ['Journal Article'],
      journalTier: 2,
      published: '2026-12-29',
      sourceIds: ['europepmc'],
    },
    {
      pmid: '3',
      doi: '10.1000/XYZ',
      title: 'Another title with same DOI',
      summary: '',
      publicationTypes: ['Journal Article'],
      journalTier: 2,
      published: '2026-12-29',
      sourceIds: ['pubmed'],
    },
    {
      pmid: '4',
      doi: '10.1000/title-one',
      title: 'Unique Title Shared Across Sources',
      summary: '',
      publicationTypes: ['Journal Article'],
      journalTier: 2,
      published: '2026-12-29',
      sourceIds: ['europepmc'],
    },
    {
      pmid: '5',
      doi: '10.1000/title-two',
      title: 'Unique Title Shared Across Sources!',
      summary: '',
      publicationTypes: ['Journal Article'],
      journalTier: 2,
      published: '2026-12-29',
      sourceIds: ['pubmed'],
    },
  ]);
  assert.equal(merged.length, 3);
  const first = merged.find((candidate) => candidate.key === 'paper:1');
  assert.ok(first);
  assert.equal(first.title, 'Same Paper');
  assert.equal(first.summary, epmcSummary);
  assert.equal(first.abstractSource, 'europepmc');
  assert.deepEqual(first.sourceIds, ['europepmc', 'pubmed']);
  assert.ok(first.publicationTypes.includes('Randomized Controlled Trial'));
  assert.ok(first.publicationTypes.includes('Journal Article'));
  assert.equal(first.url, 'https://doi.org/10.1000/ABC');
  const doiMerged = merged.find((candidate) => candidate.key === 'paper:2');
  assert.deepEqual(doiMerged.sourceIds, ['europepmc', 'pubmed']);
  const titleMerged = merged.find((candidate) => candidate.key === 'paper:4');
  assert.equal(titleMerged.sourceIds.length, 2);
});

// ---------------------------------------------------------------------------
// 端到端：双源补漏、过滤、合并、排序与返回结构
// ---------------------------------------------------------------------------

test('collectMedical 端到端：主抓、补漏、过滤、合并与兼容字段', async () => {
  const fixture = pipelineFixture();
  const captured = [];
  const mock = makeFetchMock({ ...fixture, captured });
  const result = await collectMedical({
    date: '2026-12-31',
    now: new Date('2026-12-31T04:00:00.000Z'),
    fetchImpl: mock.fetchImpl,
    rateLimitMs: 0,
    retryBaseMs: 0,
  });

  assert.deepEqual(Object.keys(result).sort(), ['candidates', 'counts', 'date', 'diagnostics', 'generatedAt']);
  assert.equal(result.date, '2026-12-31');
  assert.equal(result.generatedAt, '2026-12-31T04:00:00.000Z');
  assert.deepEqual(result.counts, { news: 0, papers: 6 });
  assert.equal(result.candidates.length, 6);
  assert.deepEqual(result.candidates.map((candidate) => candidate.id), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']);
  assert.equal(new Set(result.candidates.map((candidate) => candidate.key)).size, 6);
  for (const candidate of result.candidates) {
    assert.equal(candidate.kind, 'paper');
    assert.ok(candidate.key.startsWith('paper:'));
    assert.ok(candidate.title);
    assert.ok(candidate.summary);
    assert.ok(candidate.url.startsWith('https://doi.org/') || candidate.url.startsWith('https://pubmed.ncbi.nlm.nih.gov/'));
    assert.ok(candidate.source);
    assert.equal(candidate.source, candidate.sourceName);
    assert.equal(candidate.source, candidate.journal);
    assert.equal(candidate.source, candidate.venue);
    assert.equal(candidate.publishedAt, `${candidate.published}T00:00:00.000Z`);
    assert.ok(candidate.kindLabel);
    assert.equal(candidate.journalId, candidate.sourceId);
    assert.ok(Array.isArray(candidate.authors));
    assert.ok(candidate.publicationTypes.length > 0);
    assert.ok(candidate.sourceIds.length > 0);
  }

  const keys = result.candidates.map((candidate) => candidate.key).sort();
  assert.deepEqual(keys, ['paper:1001', 'paper:1002', 'paper:1007', 'paper:1010', 'paper:1014', 'paper:2001']);
  const byKey = Object.fromEntries(result.candidates.map((candidate) => [candidate.key, candidate]));

  const rct = byKey['paper:1001'];
  assert.equal(rct.kindLabel, '随机对照试验');
  assert.equal(rct.studyType, 'rct');
  assert.equal(rct.title, 'A Randomized Trial of New Therapy.');
  assert.ok(rct.summary.startsWith('Background: Current treatment is inadequate.'));
  assert.ok(!rct.summary.includes('PubMed duplicate'));
  assert.equal(rct.abstractSource, 'europepmc');
  assert.deepEqual(rct.sourceIds, ['europepmc', 'pubmed']);
  assert.equal(rct.pmid, '1001');
  assert.equal(rct.doi, '10.1000/nejm.rct');
  assert.equal(rct.url, 'https://doi.org/10.1000/nejm.rct');
  assert.equal(rct.source, NEJM.name);
  assert.equal(rct.journalId, 'nejm');
  assert.equal(rct.published, '2026-12-29');
  assert.deepEqual(rct.authors, ['Alice Smith', 'Bob Jones']);

  const review = byKey['paper:1002'];
  assert.equal(review.kindLabel, '综述');
  assert.equal(review.source, LANCET.name);
  const meta = byKey['paper:1014'];
  assert.equal(meta.kindLabel, 'Meta 分析');
  assert.equal(meta.studyType, 'meta_analysis');
  assert.equal(meta.source, LANCET.name);

  const pubmedOnly = byKey['paper:2001'];
  assert.equal(pubmedOnly.studyType, 'rct');
  assert.equal(pubmedOnly.kindLabel, '随机对照试验');
  assert.equal(pubmedOnly.source, NEJM.name);
  assert.equal(pubmedOnly.published, '2026-12-30');
  assert.equal(pubmedOnly.publishedAt, '2026-12-30T00:00:00.000Z');
  assert.equal(pubmedOnly.abstractSource, 'pubmed');
  assert.deepEqual(pubmedOnly.sourceIds, ['pubmed']);
  assert.equal(pubmedOnly.summary, 'Importance: Early mobilization may improve recovery.\nResults: Recovery improved by 4.2 days.');
  assert.equal(pubmedOnly.pmid, '2001');
  assert.equal(pubmedOnly.doi, '10.1000/pubmed.new');
  assert.equal(pubmedOnly.url, 'https://doi.org/10.1000/pubmed.new');

  const noDoi = byKey['paper:1010'];
  assert.equal(noDoi.pmid, '1010');
  assert.equal(noDoi.doi, '');
  assert.equal(noDoi.url, 'https://pubmed.ncbi.nlm.nih.gov/1010/');
  assert.equal(noDoi.source, THORAX.name);
  assert.equal(noDoi.studyType, 'original');

  // 排除项：非白名单、无摘要、OtherAbstract-only、旧在线、评论/社论/撤稿/病例、标题规则。
  for (const excludedKey of [
    'paper:1003',
    'paper:1004',
    'paper:1005',
    'paper:1006',
    'paper:1008',
    'paper:1009',
    'paper:1011',
    'paper:1012',
    'paper:1013',
    'paper:2002',
    'paper:2003',
    'paper:2004',
    'paper:2005',
    'paper:3001',
  ]) {
    assert.equal(byKey[excludedKey], undefined, `${excludedKey} 不应入选`);
  }

  const epmc = result.diagnostics.find((item) => item.source === 'europepmc');
  const pubmed = result.diagnostics.find((item) => item.source === 'pubmed');
  const selection = result.diagnostics.find((item) => item.source === 'medical-selection');
  assert.equal(epmc.ok, true);
  assert.equal(epmc.items, 14);
  assert.equal(epmc.fetched, 14);
  assert.equal(epmc.candidates, 13);
  assert.equal(epmc.total, 14);
  assert.equal(epmc.requests, 1);
  assert.equal(epmc.truncated, false);
  assert.ok(epmc.query.includes('ISSN:0028-4793'));
  assert.equal(pubmed.ok, true);
  assert.equal(pubmed.items, 7);
  assert.equal(pubmed.fetched, 7);
  assert.equal(pubmed.candidates, 6);
  assert.equal(pubmed.ids, 7);
  assert.equal(pubmed.added, 4);
  assert.equal(pubmed.requests, 2);
  assert.equal(pubmed.truncated, false);
  assert.equal(selection.unique, 17);
  assert.equal(selection.eligible, 6);
  assert.equal(selection.selected, 6);
  assert.deepEqual(selection.sources, { epmcOnly: 12, pubmedOnly: 4, both: 1 });
  assert.deepEqual(selection.skipped, {
    outOfWindow: 2,
    excludedType: 4,
    reviewType: 0,
    nonPaperTitle: 3,
    noAbstract: 2,
    missingTitle: 0,
    missingId: 0,
    seen: 0,
  });
});

test('seen 去重、最多 50 条截断、id 连续且不足不凑数', async () => {
  const records = Array.from({ length: 55 }, (_, index) =>
    epmcRecord({
      pmid: 5001 + index,
      doi: `10.1000/bulk.${5001 + index}`,
      title: `A Randomized Trial of Therapy Number ${5001 + index}`,
      abstract: `Background: Trial ${5001 + index} enrolled 100 patients.<h4>Results</h4>Outcome improved by 10%.`,
      pubTypes: ['Journal Article', 'Randomized Controlled Trial'],
      date: '2026-12-29',
    }),
  );
  const payload = { version: '6.9', hitCount: records.length, resultList: { result: records } };
  const firstMock = makeFetchMock({ epmcPayload: payload });
  const capped = await collectMedical({
    date: '2026-12-31',
    fetchImpl: firstMock.fetchImpl,
    rateLimitMs: 0,
    retryBaseMs: 0,
  });
  assert.equal(capped.candidates.length, 50);
  assert.equal(capped.counts.papers, 50);
  assert.equal(capped.candidates[0].id, 'c1');
  assert.equal(capped.candidates[49].id, 'c50');
  assert.equal(capped.candidates[0].key, 'paper:5001');
  assert.equal(capped.candidates[49].key, 'paper:5050');
  const cappedSelection = capped.diagnostics.find((item) => item.source === 'medical-selection');
  assert.equal(cappedSelection.eligible, 55);
  assert.equal(cappedSelection.selected, 50);
  assert.equal(cappedSelection.maxPapers, 50);

  const secondMock = makeFetchMock({ epmcPayload: payload });
  const seenResult = await collectMedical({
    date: '2026-12-31',
    seen: new Set(['paper:5001', 'paper:5002']),
    fetchImpl: secondMock.fetchImpl,
    rateLimitMs: 0,
    retryBaseMs: 0,
    maxPapers: 3,
  });
  assert.deepEqual(
    seenResult.candidates.map((candidate) => candidate.key),
    ['paper:5003', 'paper:5004', 'paper:5005'],
  );
  assert.deepEqual(seenResult.candidates.map((candidate) => candidate.id), ['c1', 'c2', 'c3']);
  const seenSelection = seenResult.diagnostics.find((item) => item.source === 'medical-selection');
  assert.equal(seenSelection.skipped.seen, 2);
  assert.equal(seenSelection.selected, 3);
});

// ---------------------------------------------------------------------------
// 重试、限速与单源失败降级
// ---------------------------------------------------------------------------

test('Europe PMC 5xx 有限重试后成功，诊断记录请求次数', async () => {
  const validRecord = epmcRecord({
    pmid: 7001,
    doi: '10.1000/retry',
    title: 'A Trial That Succeeds on Retry',
    abstract: 'Background: Retry test enrolled 50 patients.',
    pubTypes: ['Journal Article', 'Randomized Controlled Trial'],
  });
  const mock = makeFetchMock({
    epmcPayload: { version: '6.9', hitCount: 1, resultList: { result: [validRecord] } },
    failEpmc: 2,
  });
  const sleeps = [];
  const result = await collectMedical({
    date: '2026-12-31',
    fetchImpl: mock.fetchImpl,
    attempts: 3,
    rateLimitMs: 0,
    retryBaseMs: 10,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(mock.stats.epmcCalls, 3);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].key, 'paper:7001');
  const epmc = result.diagnostics.find((item) => item.source === 'europepmc');
  assert.equal(epmc.ok, true);
  assert.equal(epmc.requests, 3);
  assert.deepEqual(sleeps, [10, 20]);
});

test('HTTP 400 不重试；PubMed 持续失败时保留 Europe PMC 结果并标记失败源', async () => {
  const validRecord = epmcRecord({
    pmid: 7002,
    doi: '10.1000/fallback',
    title: 'A Trial Available From Europe PMC Only',
    abstract: 'Background: Fallback test enrolled 80 patients.<h4>Results</h4>Outcome improved.',
    pubTypes: ['Journal Article', 'Randomized Controlled Trial'],
  });
  const epmcPayload = { version: '6.9', hitCount: 1, resultList: { result: [validRecord] } };

  let badRequestCalls = 0;
  const badRequestFetch = async (url) => {
    const parsed = new URL(String(url));
    if (parsed.hostname === 'www.ebi.ac.uk') {
      badRequestCalls += 1;
      return textResponse('bad request', 400);
    }
    return textResponse(JSON.stringify({ esearchresult: { count: '0', idlist: [] } }));
  };
  const badRequestResult = await collectMedical({
    date: '2026-12-31',
    fetchImpl: badRequestFetch,
    attempts: 3,
    rateLimitMs: 0,
    retryBaseMs: 0,
  });
  assert.equal(badRequestCalls, 1);
  const failedEpmc = badRequestResult.diagnostics.find((item) => item.source === 'europepmc');
  assert.equal(failedEpmc.ok, false);
  assert.match(failedEpmc.error, /HTTP 400/);
  assert.equal(badRequestResult.candidates.length, 0);

  const mock = makeFetchMock({
    epmcPayload,
    pubmedIds: ['8001'],
    failEsearch: 99,
  });
  const fallbackResult = await collectMedical({
    date: '2026-12-31',
    fetchImpl: mock.fetchImpl,
    attempts: 3,
    rateLimitMs: 0,
    retryBaseMs: 0,
    sleep: async () => {},
  });
  assert.equal(mock.stats.epmcCalls, 1);
  assert.equal(mock.stats.esearchCalls, 3);
  assert.equal(fallbackResult.candidates.length, 1);
  assert.equal(fallbackResult.candidates[0].key, 'paper:7002');
  assert.equal(fallbackResult.candidates[0].sourceIds[0], 'europepmc');
  const pubmed = fallbackResult.diagnostics.find((item) => item.source === 'pubmed');
  assert.equal(pubmed.ok, false);
  assert.match(pubmed.error, /HTTP 503/);
  assert.equal(pubmed.requests, 3);
});

test('请求间限速等待由注入的 sleep 控制', async () => {
  const sleeps = [];
  const mock = makeFetchMock({});
  const result = await collectMedical({
    date: '2026-12-31',
    fetchImpl: mock.fetchImpl,
    rateLimitMs: 60000,
    retryBaseMs: 0,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(result.candidates.length, 0);
  assert.equal(mock.stats.epmcCalls, 1);
  assert.equal(mock.stats.esearchCalls, 1);
  // 第一次请求后，第二次请求（PubMed esearch）前必须等待。
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] > 0);
});

test('两个来源都失败时返回空候选而不抛错', async () => {
  const fetchImpl = async (url) => {
    const parsed = new URL(String(url));
    if (parsed.hostname === 'www.ebi.ac.uk') return textResponse('down', 503);
    return textResponse(JSON.stringify({ esearchresult: { count: '1', idlist: ['9001'] } }));
  };
  const result = await collectMedical({
    date: '2026-12-31',
    fetchImpl,
    attempts: 2,
    rateLimitMs: 0,
    retryBaseMs: 0,
    sleep: async () => {},
  });
  assert.equal(result.candidates.length, 0);
  assert.deepEqual(result.counts, { news: 0, papers: 0 });
  const epmc = result.diagnostics.find((item) => item.source === 'europepmc');
  const pubmed = result.diagnostics.find((item) => item.source === 'pubmed');
  assert.equal(epmc.ok, false);
  assert.equal(pubmed.ok, false);
});
