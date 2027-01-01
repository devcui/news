from __future__ import annotations

import asyncio
import html as html_lib
import logging
import re
import xml.etree.ElementTree as ET
from datetime import date, datetime, time, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any

import feedparser
import httpx
import trafilatura

from medical_daily.http_client import fetch_json, fetch_text
from medical_daily.models import MedicalCandidate, MedicalCollectionResult

logger = logging.getLogger(__name__)

TAG_RE = re.compile(r"<[^>]+>")
NON_RESEARCH_TYPES = {
    "editorial", "comment", "letter", "news", "erratum", "corrigendum",
    "published erratum", "retraction", "retracted publication", "expression of concern",
    "interview", "biography", "historical article",
}


def _strip_html(raw: str) -> str:
    return re.sub(r"\s+", " ", html_lib.unescape(TAG_RE.sub(" ", raw or ""))).strip()


def _parse_dt(value: Any) -> datetime | None:
    if not value:
        return None
    s = str(value).strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return datetime.fromisoformat(s).replace(tzinfo=timezone.utc)
    try:
        iso = s[:-1] + "+00:00" if s.endswith("Z") else s
        dt = datetime.fromisoformat(iso)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(s)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except Exception:
        return None


def reconstruct_openalex_abstract(inverted_index: dict[str, list[int]] | None) -> str:
    """Reconstruct plain-text abstract from OpenAlex abstract_inverted_index."""
    if not inverted_index or not isinstance(inverted_index, dict):
        return ""
    pos_map: dict[int, str] = {}
    for word, positions in inverted_index.items():
        if not isinstance(positions, list):
            continue
        for pos in positions:
            if isinstance(pos, int) and pos >= 0:
                pos_map[pos] = word
    if not pos_map:
        return ""
    return " ".join(pos_map[i] for i in sorted(pos_map)).strip()


def _classify_article_type(pub_types: list[str], title: str) -> str | None:
    lower_types = {t.lower().strip() for t in pub_types if t}
    if lower_types and lower_types.issubset(NON_RESEARCH_TYPES):
        return None
    if any(t in lower_types for t in ("erratum", "corrigendum", "retraction", "published erratum", "retracted publication")):
        return None
    title_low = title.lower()
    if re.match(r"^(?:correction|erratum|retraction|corrigendum|editorial|author correction|publisher correction)\b", title_low):
        return None
    if any("meta-analysis" in t for t in lower_types) or "meta-analysis" in title_low:
        return "荟萃分析"
    if any("systematic review" in t for t in lower_types):
        return "系统综述"
    if any("randomized controlled trial" in t or "clinical trial" in t for t in lower_types):
        return "临床试验"
    if any("review" in t for t in lower_types):
        return "综述"
    return "原创研究"


def _build_journal_lookup(journals: list[dict[str, Any]]) -> tuple[dict[str, dict[str, Any]], list[str]]:
    by_issn: dict[str, dict[str, Any]] = {}
    all_issns: list[str] = []
    for j in journals:
        for field in ("issn", "eissn"):
            val = str(j.get(field) or "").strip().upper()
            if val:
                by_issn[val] = j
                by_issn[val.replace("-", "")] = j
                if val not in all_issns:
                    all_issns.append(val)
    return by_issn, all_issns


async def collect_europe_pmc(
    client: httpx.AsyncClient,
    cfg: dict[str, Any],
    journals: list[dict[str, Any]],
    *,
    from_date: date,
    to_date: date,
    timeout_s: float,
) -> tuple[list[MedicalCandidate], str | None]:
    if not cfg.get("enabled", True):
        return [], None
    by_issn, issns = _build_journal_lookup(journals)
    if not issns:
        return [], None
    url = str(cfg.get("url", "https://www.ebi.ac.uk/europepmc/webservices/rest/search"))
    page_size = int(cfg.get("page_size", 200))
    max_pages = int(cfg.get("max_pages", 4))
    issn_expr = " OR ".join(f'ISSN:"{i}"' for i in issns)
    query = f"({issn_expr}) AND FIRST_PDATE:[{from_date.isoformat()} TO {to_date.isoformat()}] AND HAS_ABSTRACT:Y"
    cursor = "*"
    items: list[MedicalCandidate] = []
    try:
        for _ in range(max_pages):
            data = await fetch_json(
                client,
                url,
                params={
                    "query": query,
                    "format": "json",
                    "resultType": "core",
                    "pageSize": page_size,
                    "cursorMark": cursor,
                    "sort": "FIRST_PDATE_D desc",
                },
                timeout=max(timeout_s, 25.0),
            )
            results = (data.get("resultList") or {}).get("result") or []
            if not results:
                break
            for row in results:
                title = _strip_html(str(row.get("title") or ""))
                abstract = _strip_html(str(row.get("abstractText") or ""))
                if not title or len(abstract) < 80:
                    continue
                pt_list = (row.get("pubTypeList") or {}).get("pubType") or []
                if isinstance(pt_list, str):
                    pt_list = [pt_list]
                atype = _classify_article_type([str(x) for x in pt_list], title)
                if atype is None:
                    continue
                jinfo = row.get("journalInfo") or {}
                j_obj = jinfo.get("journal") or {}
                j_issn = str(j_obj.get("issn") or j_obj.get("essn") or "").upper()
                j_essn = str(j_obj.get("essn") or "").upper()
                matched = by_issn.get(j_issn) or by_issn.get(j_essn) or by_issn.get(j_issn.replace("-", ""))
                if not matched:
                    continue
                doi = str(row.get("doi") or "").strip() or None
                pmid = str(row.get("pmid") or "").strip() or None
                link = f"https://doi.org/{doi}" if doi else (f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/" if pmid else "")
                if not link:
                    continue
                pub_str = str(row.get("firstPublicationDate") or "")
                pub_dt = _parse_dt(pub_str)
                items.append(
                    MedicalCandidate(
                        id=f"epmc-{pmid or doi or len(items)}",
                        kind="paper",
                        source_name=str(matched.get("name") or matched.get("short_name")),
                        journal=str(matched.get("name") or ""),
                        tier=int(matched.get("tier", 2)),
                        article_type_zh=atype,
                        title=title,
                        url=link,
                        doi=doi,
                        pmid=pmid,
                        abstract=abstract[:2500],
                        published_at=pub_dt,
                        published_date=pub_str[:10] if pub_str else "",
                        priority=2.0 if int(matched.get("tier", 2)) == 1 else 1.0,
                    )
                )
            next_cursor = data.get("nextCursorMark")
            if not next_cursor or next_cursor == cursor:
                break
            cursor = next_cursor
        return items, None
    except Exception as exc:
        logger.warning("Europe PMC failed: %s", exc)
        return items, "api:europe_pmc"


async def collect_pubmed(
    client: httpx.AsyncClient,
    cfg: dict[str, Any],
    journals: list[dict[str, Any]],
    *,
    from_date: date,
    to_date: date,
    timeout_s: float,
) -> tuple[list[MedicalCandidate], str | None]:
    if not cfg.get("enabled", True):
        return [], None
    base = str(cfg.get("base_url", "https://eutils.ncbi.nlm.nih.gov/entrez/eutils")).rstrip("/")
    max_ids = int(cfg.get("max_ids", 200))
    batch_size = int(cfg.get("fetch_batch", 100))
    ta_map = {str(j.get("pubmed_ta") or "").lower().replace(".", ""): j for j in journals if j.get("pubmed_ta")}
    term_journals = " OR ".join(f'"{j["pubmed_ta"]}"[ta]' for j in journals if j.get("pubmed_ta"))
    term = f"({term_journals}) AND ({from_date.strftime('%Y/%m/%d')}[pdat] : {to_date.strftime('%Y/%m/%d')}[pdat]) AND hasabstract[text]"
    items: list[MedicalCandidate] = []
    try:
        esearch = await fetch_json(
            client,
            f"{base}/esearch.fcgi",
            params={
                "db": "pubmed",
                "term": term,
                "retmode": "json",
                "retmax": max_ids,
                "sort": "pub_date",
                "tool": "medical-daily-brief",
            },
            timeout=max(timeout_s, 20.0),
        )
        pmids = (esearch.get("esearchresult") or {}).get("idlist") or []
        for start in range(0, len(pmids), batch_size):
            chunk = pmids[start : start + batch_size]
            xml_text = await fetch_text(
                client,
                f"{base}/efetch.fcgi",
                params={"db": "pubmed", "id": ",".join(chunk), "retmode": "xml", "tool": "medical-daily-brief"},
                timeout=max(timeout_s, 25.0),
                allow_cffi_fallback=False,
            )
            root = ET.fromstring(xml_text)
            for art in root.findall(".//PubmedArticle"):
                pmid = (art.findtext(".//MedlineCitation/PMID") or "").strip()
                title = _strip_html("".join(art.find(".//ArticleTitle").itertext())) if art.find(".//ArticleTitle") is not None else ""
                abs_parts = ["".join(n.itertext()).strip() for n in art.findall(".//Abstract/AbstractText")]
                abstract = _strip_html(" ".join(abs_parts))
                if not pmid or not title or len(abstract) < 80:
                    continue
                pub_types = [n.text.strip() for n in art.findall(".//PublicationTypeList/PublicationType") if n.text]
                atype = _classify_article_type(pub_types, title)
                if atype is None:
                    continue
                ta = (art.findtext(".//MedlineJournalInfo/MedlineTA") or "").lower().replace(".", "").strip()
                matched = ta_map.get(ta)
                if not matched:
                    continue
                doi = None
                for aid in art.findall(".//PubmedData/ArticleIdList/ArticleId"):
                    if aid.attrib.get("IdType") == "doi" and aid.text:
                        doi = aid.text.strip()
                        break
                year = art.findtext(".//Journal/JournalIssue/PubDate/Year") or ""
                month = art.findtext(".//Journal/JournalIssue/PubDate/Month") or "01"
                day = art.findtext(".//Journal/JournalIssue/PubDate/Day") or "01"
                pub_str = f"{year}-{month}-{day}" if year.isdigit() else ""
                pub_dt = _parse_dt(pub_str)
                items.append(
                    MedicalCandidate(
                        id=f"pmid-{pmid}",
                        kind="paper",
                        source_name=str(matched.get("name") or matched.get("short_name")),
                        journal=str(matched.get("name") or ""),
                        tier=int(matched.get("tier", 2)),
                        article_type_zh=atype,
                        title=title,
                        url=f"https://doi.org/{doi}" if doi else f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/",
                        doi=doi,
                        pmid=pmid,
                        abstract=abstract[:2500],
                        published_at=pub_dt,
                        published_date=pub_dt.date().isoformat() if pub_dt else "",
                        priority=2.0 if int(matched.get("tier", 2)) == 1 else 1.0,
                    )
                )
        return items, None
    except Exception as exc:
        logger.warning("PubMed E-utilities failed: %s", exc)
        return items, "api:pubmed"


async def collect_openalex(
    client: httpx.AsyncClient,
    cfg: dict[str, Any],
    journals: list[dict[str, Any]],
    *,
    from_date: date,
    to_date: date,
    timeout_s: float,
) -> tuple[list[MedicalCandidate], str | None]:
    if not cfg.get("enabled", True):
        return [], None
    by_issn, issns = _build_journal_lookup(journals)
    if not issns:
        return [], None
    url = str(cfg.get("url", "https://api.openalex.org/works"))
    per_page = min(int(cfg.get("per_page", 200)), 200)
    chunks = [issns[i : i + 35] for i in range(0, len(issns), 35)]
    items: list[MedicalCandidate] = []
    seen_work_ids: set[str] = set()
    any_ok = False
    last_exc: Exception | None = None

    async def _fetch_chunk(issn_chunk: list[str]) -> list[dict[str, Any]]:
        issn_filter = "|".join(issn_chunk)
        data = await fetch_json(
            client,
            url,
            params={
                "filter": f"primary_location.source.issn:{issn_filter},from_publication_date:{from_date.isoformat()},to_publication_date:{to_date.isoformat()},has_abstract:true",
                "select": "id,doi,ids,title,type,publication_date,primary_location,abstract_inverted_index",
                "sort": "publication_date:desc",
                "per-page": per_page,
                "mailto": "news-bot@github.com",
            },
            timeout=max(timeout_s, 25.0),
        )
        return list(data.get("results") or [])

    chunk_results = await asyncio.gather(*[_fetch_chunk(ch) for ch in chunks], return_exceptions=True)
    for res in chunk_results:
        if isinstance(res, BaseException):
            last_exc = res if isinstance(res, Exception) else Exception(str(res))
            logger.warning("OpenAlex chunk failed: %s", res)
            continue
        any_ok = True
        for row in res:
            work_id = str(row.get("id") or "")
            if work_id and work_id in seen_work_ids:
                continue
            if work_id:
                seen_work_ids.add(work_id)
            title = _strip_html(str(row.get("title") or ""))
            abstract = reconstruct_openalex_abstract(row.get("abstract_inverted_index"))
            if not title or len(abstract) < 80:
                continue
            wtype = str(row.get("type") or "")
            if wtype.lower() in ("editorial", "erratum", "letter", "paratext"):
                continue
            atype = _classify_article_type([wtype] if wtype else [], title)
            if atype is None:
                continue
            src = ((row.get("primary_location") or {}).get("source") or {})
            src_issns = [str(x).upper() for x in (src.get("issn") or [])]
            if src.get("issn_l"):
                src_issns.append(str(src["issn_l"]).upper())
            matched = next((by_issn[i] for i in src_issns if i in by_issn), None)
            if not matched:
                continue
            doi_raw = str(row.get("doi") or "").strip()
            doi = doi_raw.removeprefix("https://doi.org/").removeprefix("http://doi.org/") if doi_raw else None
            ids = row.get("ids") or {}
            pmid_raw = str(ids.get("pmid") or "").strip()
            pmid = pmid_raw.rstrip("/").split("/")[-1] if pmid_raw else None
            link = f"https://doi.org/{doi}" if doi else str(row.get("id") or "")
            if not link:
                continue
            pub_str = str(row.get("publication_date") or "")
            items.append(
                MedicalCandidate(
                    id=f"oa-{pmid or doi or len(items)}",
                    kind="paper",
                    source_name=str(matched.get("name") or matched.get("short_name")),
                    journal=str(matched.get("name") or ""),
                    tier=int(matched.get("tier", 2)),
                    article_type_zh=atype,
                    title=title,
                    url=link,
                    doi=doi,
                    pmid=pmid,
                    abstract=abstract[:2500],
                    published_at=_parse_dt(pub_str),
                    published_date=pub_str[:10],
                    priority=1.8 if int(matched.get("tier", 2)) == 1 else 0.9,
                )
            )
    if not any_ok and last_exc is not None:
        logger.warning("OpenAlex failed: %s", last_exc)
        return items, "api:openalex"
    return items, None


async def collect_news_feed(
    client: httpx.AsyncClient,
    src_cfg: dict[str, Any],
    *,
    from_date: date,
    to_date: date,
    timeout_s: float,
) -> tuple[list[MedicalCandidate], str | None]:
    sid = str(src_cfg["id"])
    url = str(src_cfg["url"])
    cutoff = datetime.combine(from_date, time.min, tzinfo=timezone.utc)
    end_dt = datetime.combine(to_date, time.max, tzinfo=timezone.utc)
    try:
        xml_text = await fetch_text(client, url, timeout=timeout_s)
        parsed = feedparser.parse(xml_text)
        items: list[MedicalCandidate] = []
        for idx, entry in enumerate(parsed.entries or []):
            title = _strip_html(str(entry.get("title") or ""))
            link = str(entry.get("link") or "").strip()
            if not title or not link:
                continue
            dt = None
            for f in ("published_parsed", "updated_parsed"):
                tp = entry.get(f)
                if tp:
                    dt = datetime(*tp[:6], tzinfo=timezone.utc)
                    break
            if dt is None:
                dt = _parse_dt(entry.get("published") or entry.get("updated"))
            if dt is not None and not (cutoff <= dt <= end_dt + timedelta(hours=36)):
                continue
            summary = _strip_html(str(entry.get("summary") or entry.get("description") or ""))
            items.append(
                MedicalCandidate(
                    id=f"mednews-{sid}-{idx}",
                    kind="news",
                    source_name=str(src_cfg.get("name") or sid),
                    journal="",
                    tier=3,
                    article_type_zh="医疗科技新闻",
                    title=title,
                    url=link,
                    abstract=summary[:2000],
                    published_at=dt,
                    published_date=dt.date().isoformat() if dt else "",
                    priority=float(src_cfg.get("priority", 7)) / 10.0,
                )
            )
            if len(items) >= 12:
                break
        return items, None
    except Exception as exc:
        logger.warning("Medical RSS %s failed: %s", sid, exc)
        return [], f"rss:{sid}"


async def enrich_news_bodies(
    client: httpx.AsyncClient,
    news: list[MedicalCandidate],
    *,
    min_chars: int = 350,
    max_chars: int = 3000,
    timeout_s: float = 10.0,
    concurrency: int = 6,
) -> None:
    targets = [n for n in news if len(n.abstract) < min_chars and n.url.startswith("http")]
    if not targets:
        return
    sem = asyncio.Semaphore(concurrency)

    async def _one(item: MedicalCandidate) -> None:
        async with sem:
            try:
                html_text = await fetch_text(client, item.url, timeout=timeout_s)
                extracted = await asyncio.to_thread(
                    trafilatura.extract,
                    html_text,
                    include_comments=False,
                    include_tables=False,
                )
                if extracted and len(extracted.strip()) > len(item.abstract):
                    item.abstract = re.sub(r"\s+", " ", extracted).strip()[:max_chars]
            except Exception:
                pass

    await asyncio.gather(*[_one(n) for n in targets], return_exceptions=True)


async def collect_all_medical(cfg: dict[str, Any], report_date: date) -> MedicalCollectionResult:
    limits = cfg.get("limits") or {}
    timeout_s = float(limits.get("request_timeout_s", 15.0))
    paper_from = report_date - timedelta(days=int(limits.get("paper_lookback_days", 14)) - 1)
    news_from = report_date - timedelta(days=int(limits.get("news_lookback_days", 7)) - 1)
    journals = cfg.get("journals") or []
    apis = cfg.get("apis") or {}
    failed: list[str] = []

    async with httpx.AsyncClient(follow_redirects=True) as client:
        epmc_res, pubmed_res, oa_res, news_results = await asyncio.gather(
            collect_europe_pmc(client, apis.get("europe_pmc") or {}, journals, from_date=paper_from, to_date=report_date, timeout_s=timeout_s),
            collect_pubmed(client, apis.get("pubmed") or {}, journals, from_date=paper_from, to_date=report_date, timeout_s=timeout_s),
            collect_openalex(client, apis.get("openalex") or {}, journals, from_date=paper_from, to_date=report_date, timeout_s=timeout_s),
            asyncio.gather(
                *[
                    collect_news_feed(client, ns, from_date=news_from, to_date=report_date, timeout_s=timeout_s)
                    for ns in (cfg.get("news_sources") or [])
                ],
                return_exceptions=True,
            ),
        )

        papers: list[MedicalCandidate] = []
        for items, err in (epmc_res, pubmed_res, oa_res):
            papers.extend(items)
            if err:
                failed.append(err)

        news: list[MedicalCandidate] = []
        for res in news_results:
            if isinstance(res, BaseException):
                failed.append("rss:exception")
                continue
            items, err = res
            news.extend(items)
            if err:
                failed.append(err)

        await enrich_news_bodies(
            client,
            news,
            min_chars=int(limits.get("readability_min_chars", 350)),
            max_chars=int(limits.get("readability_max_chars", 3000)),
            timeout_s=float(limits.get("readability_timeout_s", 10.0)),
            concurrency=int(limits.get("readability_concurrency", 6)),
        )

    papers.sort(key=lambda x: (x.published_date or "", 1 if x.tier == 1 else 0, len(x.abstract)), reverse=True)
    news.sort(key=lambda x: (x.published_date or "", x.priority), reverse=True)
    return MedicalCollectionResult(
        date=report_date.isoformat(),
        papers=papers,
        news=news,
        failed_sources=list(dict.fromkeys(failed)),
    )
