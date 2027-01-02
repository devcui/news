from __future__ import annotations

import asyncio
import base64
import html as html_lib
import json
import logging
import math
import os
import re
from datetime import date, datetime, time, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any
from urllib.parse import urljoin, urlparse

import feedparser
import httpx
import trafilatura

from ai_daily.http_client import fetch_json, fetch_text
from ai_daily.models import CollectionResult, RawCandidate, VulnCandidate

logger = logging.getLogger(__name__)

TAG_STRIP_RE = re.compile(r"<[^>]+>")
HREF_RE = re.compile(r'href=["\'](https?://[^"\']+)["\']', re.I)
ARXIV_ID_RE = re.compile(r"([0-9]{4}\.[0-9]{4,5}|[a-z-]+(?:\.[a-z]{2})?/[0-9]{7})(?:v\d+)?", re.I)
RESEARCH_FRONTIER_RE = re.compile(
    r"\b(?:reasoning|test-time|reinforcement learning|rlhf|rlvr|grpo|dpo|agent|agentic|multi-agent|"
    r"world model|embodied|vla|multimodal|diffusion|flow matching|mixture of experts|moe|"
    r"attention|kv cache|quantization|post-training|alignment|mechanistic|interpretability|"
    r"benchmark|evaluation|scaling law|synthetic data|theorem|formal verification|code generation|"
    r"long-context|sparse|distillation|speculative decoding|protein|scientific)\b",
    re.I,
)
STRONG_HTML_AI_RE = re.compile(r"\b(?:llm|agent|model|diffusion|benchmark|inference|mcp|rag)\b", re.I)
AI_VULN_KEYWORDS = re.compile(
    r"\b(?:llm|openai|anthropic|langchain|langgraph|litellm|llama|ollama|vllm|pytorch|tensorflow|"
    r"transformers|huggingface|gradio|streamlit|dify|comfyui|mlflow|ray|triton|onnx|chromadb|"
    r"qdrant|milvus|weaviate|open-?webui|n8n|mcp|model context protocol|codex|cursor|copilot|opik|jiuwen)\b",
    re.I,
)


def _strip_html(raw: str) -> str:
    text = TAG_STRIP_RE.sub(" ", raw or "")
    text = html_lib.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def _parse_dt(value: Any) -> datetime | None:
    if not value:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(float(value), tz=timezone.utc)
    s = str(value).strip()
    if not s:
        return None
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


def _entry_dt(entry: Any) -> datetime | None:
    for field in ("published_parsed", "updated_parsed"):
        tp = getattr(entry, field, None) or (entry.get(field) if isinstance(entry, dict) else None)
        if tp:
            try:
                return datetime(*tp[:6], tzinfo=timezone.utc)
            except Exception:
                pass
    for field in ("published", "updated"):
        raw = getattr(entry, field, None) or (entry.get(field) if isinstance(entry, dict) else None)
        dt = _parse_dt(raw)
        if dt:
            return dt
    return None


def _build_ai_matcher(cfg: dict[str, Any]) -> re.Pattern[str]:
    kw = cfg.get("ai_keywords") or {}
    ascii_terms = [re.escape(str(t)) for t in kw.get("ascii") or [] if t]
    cjk_terms = [re.escape(str(t)) for t in kw.get("cjk") or [] if t]
    parts: list[str] = []
    if ascii_terms:
        parts.append(r"(?<![A-Za-z0-9_])(?:" + "|".join(ascii_terms) + r")(?![A-Za-z0-9_])")
    if cjk_terms:
        parts.append("(?:" + "|".join(cjk_terms) + ")")
    if not parts:
        return re.compile(r"$^")
    return re.compile("|".join(parts), re.I)


def _unwrap_outbound_url(link: str, raw_summary: str, feed_host: str) -> tuple[str, str | None]:
    """Unwrap forum/aggregator links (GeekNews, Hatena, etc.) when an external URL is embedded."""
    parsed_link = urlparse(link or "")
    host = parsed_link.netloc.lower().removeprefix("www.")
    if host not in {"news.hada.io", "b.hatena.ne.jp", "news.ycombinator.com", "lobste.rs"}:
        return link, None
    for candidate in HREF_RE.findall(raw_summary or ""):
        cand_host = urlparse(candidate).netloc.lower().removeprefix("www.")
        if cand_host and cand_host != host and cand_host != feed_host:
            return candidate, link
    return link, None


def _is_within_window(dt: datetime | None, cutoff: datetime, end_dt: datetime) -> bool:
    if dt is None:
        return True
    return cutoff <= dt <= end_dt + timedelta(hours=36)


async def collect_rss_feed(
    client: httpx.AsyncClient,
    feed_cfg: dict[str, Any],
    *,
    end_dt: datetime,
    ai_re: re.Pattern[str],
    timeout_s: float,
) -> tuple[str, list[RawCandidate], str | None]:
    feed_id = str(feed_cfg["id"])
    url = str(feed_cfg["url"])
    lookback = int(feed_cfg.get("lookback_days", 7))
    limit = int(feed_cfg.get("limit", 5))
    need_ai_filter = feed_cfg.get("filter", "none") == "ai"
    cutoff = end_dt - timedelta(days=lookback)
    feed_host = urlparse(url).netloc.lower().removeprefix("www.")

    try:
        xml_text = await fetch_text(client, url, timeout=timeout_s)
        parsed = feedparser.parse(xml_text)
        items: list[RawCandidate] = []
        for idx, entry in enumerate(parsed.entries or []):
            title = _strip_html(str(entry.get("title") or ""))
            link = str(entry.get("link") or "").strip()
            if not title or not link:
                continue
            dt = _entry_dt(entry)
            if not _is_within_window(dt, cutoff, end_dt):
                continue
            raw_sum = ""
            if entry.get("content"):
                raw_sum = str(entry["content"][0].get("value") or "")
            if not raw_sum:
                raw_sum = str(entry.get("summary") or entry.get("description") or "")
            summary = _strip_html(raw_sum)
            if need_ai_filter and not ai_re.search(f"{title} {summary[:600]}"):
                continue
            target_url, discussion_url = _unwrap_outbound_url(link, raw_sum, feed_host)
            items.append(
                RawCandidate(
                    id=f"rss-{feed_id}-{idx}",
                    kind="frontier",
                    source_id=feed_id,
                    source_name=str(feed_cfg.get("name") or feed_id),
                    source_kind=str(feed_cfg.get("kind") or "media"),
                    lang=str(feed_cfg.get("lang") or "en"),
                    title=title,
                    url=target_url,
                    discussion_url=discussion_url,
                    summary=summary[:2000],
                    published_at=dt,
                    heat=float(feed_cfg.get("quality", 0.72)) * 50.0,
                    source_type="rss",
                )
            )
            if len(items) >= limit:
                break
        return feed_id, items, None
    except Exception as exc:
        logger.warning("RSS feed %s failed: %s", feed_id, exc)
        return feed_id, [], f"rss:{feed_id}"


async def collect_hackernews(
    client: httpx.AsyncClient,
    cfg: dict[str, Any],
    *,
    end_dt: datetime,
    ai_re: re.Pattern[str],
    timeout_s: float,
) -> tuple[str, list[RawCandidate], str | None]:
    if not cfg.get("enabled", True):
        return "hackernews", [], None
    hours = int(cfg.get("hours", 48))
    min_points = int(cfg.get("min_points", 25))
    limit = int(cfg.get("limit", 30))
    since_ts = int((end_dt - timedelta(hours=hours)).timestamp())
    url = "https://hn.algolia.com/api/v1/search_by_date"
    try:
        data = await fetch_json(
            client,
            url,
            params={
                "tags": "story",
                "numericFilters": f"points>{min_points},created_at_i>{since_ts}",
                "hitsPerPage": 100,
            },
            timeout=timeout_s,
        )
        items: list[RawCandidate] = []
        for hit in data.get("hits") or []:
            title = str(hit.get("title") or "").strip()
            story_url = str(hit.get("url") or "").strip()
            obj_id = str(hit.get("objectID") or "").strip()
            discussion_url = f"https://news.ycombinator.com/item?id={obj_id}" if obj_id else None
            if not title or not (story_url or discussion_url):
                continue
            story_text = _strip_html(str(hit.get("story_text") or ""))
            if not ai_re.search(f"{title} {story_text[:400]}"):
                continue
            items.append(
                RawCandidate(
                    id=f"hn-{obj_id or len(items)}",
                    kind="frontier",
                    source_id="hackernews",
                    source_name="Hacker News",
                    source_kind="forum",
                    lang="en",
                    title=title,
                    url=story_url or discussion_url or "",
                    discussion_url=discussion_url if story_url else None,
                    summary=story_text[:2000],
                    published_at=_parse_dt(hit.get("created_at")),
                    heat=float(hit.get("points") or 0),
                    comments=int(hit.get("num_comments") or 0),
                    source_type="api",
                )
            )
            if len(items) >= limit:
                break
        return "hackernews", items, None
    except Exception as exc:
        logger.warning("Hacker News Algolia failed: %s", exc)
        return "hackernews", [], "api:hackernews"


async def collect_lobsters(
    client: httpx.AsyncClient,
    cfg: dict[str, Any],
    *,
    ai_re: re.Pattern[str],
    timeout_s: float,
) -> tuple[str, list[RawCandidate], str | None]:
    if not cfg.get("enabled", True):
        return "lobsters", [], None
    limit = int(cfg.get("limit", 25))
    try:
        data = await fetch_json(client, "https://lobste.rs/hottest.json", timeout=timeout_s)
        items: list[RawCandidate] = []
        for idx, row in enumerate(data if isinstance(data, list) else []):
            title = str(row.get("title") or "").strip()
            story_url = str(row.get("url") or "").strip()
            disc = str(row.get("comments_url") or "").strip() or None
            tags = " ".join(str(t) for t in row.get("tags") or [])
            if not title or not (story_url or disc):
                continue
            if not ai_re.search(f"{title} {tags}"):
                continue
            items.append(
                RawCandidate(
                    id=f"lobsters-{row.get('short_id') or idx}",
                    kind="frontier",
                    source_id="lobsters",
                    source_name="Lobsters",
                    source_kind="forum",
                    lang="en",
                    title=title,
                    url=story_url or disc or "",
                    discussion_url=disc if story_url else None,
                    summary=_strip_html(str(row.get("description") or "")),
                    published_at=_parse_dt(row.get("created_at")),
                    heat=float(row.get("score") or 0),
                    comments=int(row.get("comment_count") or 0),
                    source_type="api",
                )
            )
            if len(items) >= limit:
                break
        return "lobsters", items, None
    except Exception as exc:
        logger.warning("Lobsters API failed: %s", exc)
        return "lobsters", [], "api:lobsters"


async def collect_devto(
    client: httpx.AsyncClient,
    cfg: dict[str, Any],
    *,
    timeout_s: float,
) -> tuple[str, list[RawCandidate], str | None]:
    if not cfg.get("enabled", True):
        return "devto", [], None
    limit = int(cfg.get("limit", 20))
    try:
        data = await fetch_json(
            client,
            "https://dev.to/api/articles",
            params={
                "tag": str(cfg.get("tag", "ai")),
                "top": int(cfg.get("top_days", 2)),
                "per_page": limit,
            },
            timeout=timeout_s,
        )
        items: list[RawCandidate] = []
        for row in data if isinstance(data, list) else []:
            title = str(row.get("title") or "").strip()
            url = str(row.get("canonical_url") or row.get("url") or "").strip()
            if not title or not url:
                continue
            items.append(
                RawCandidate(
                    id=f"devto-{row.get('id') or len(items)}",
                    kind="frontier",
                    source_id="devto",
                    source_name="Dev.to",
                    source_kind="forum",
                    lang="en",
                    title=title,
                    url=url,
                    summary=_strip_html(str(row.get("description") or "")),
                    published_at=_parse_dt(row.get("published_at")),
                    heat=float(row.get("positive_reactions_count") or 0),
                    comments=int(row.get("comments_count") or 0),
                    source_type="api",
                )
            )
        return "devto", items, None
    except Exception as exc:
        logger.warning("Dev.to API failed: %s", exc)
        return "devto", [], "api:devto"


async def collect_hf_papers(
    client: httpx.AsyncClient,
    cfg: dict[str, Any],
    *,
    report_date: date,
    timeout_s: float,
) -> tuple[str, list[RawCandidate], str | None]:
    if not cfg.get("enabled", True):
        return "hf-papers", [], None
    days = int(cfg.get("days", 3))
    limit = int(cfg.get("limit", 60))
    items: list[RawCandidate] = []
    seen_ids: set[str] = set()
    any_ok = False
    for offset in range(days):
        d = (report_date - timedelta(days=offset)).isoformat()
        try:
            data = await fetch_json(
                client,
                "https://huggingface.co/api/daily_papers",
                params={"date": d},
                timeout=timeout_s,
            )
            any_ok = True
            for row in data if isinstance(data, list) else []:
                paper = row.get("paper") or {}
                pid = str(paper.get("id") or "").strip()
                title = str(paper.get("title") or row.get("title") or "").strip()
                if not pid or not title or pid in seen_ids:
                    continue
                seen_ids.add(pid)
                summary = str(paper.get("summary") or row.get("summary") or "").strip()
                authors = [str(a.get("name") or "").strip() for a in paper.get("authors") or [] if isinstance(a, dict) and a.get("name")]
                upvotes = int(paper.get("upvotes") or row.get("paper", {}).get("upvotes") or 0)
                arxiv_url = f"https://arxiv.org/abs/{pid}" if ARXIV_ID_RE.fullmatch(pid) else f"https://huggingface.co/papers/{pid}"
                items.append(
                    RawCandidate(
                        id=f"hf-{pid}",
                        kind="paper",
                        source_id="hf-papers",
                        source_name="Hugging Face Daily Papers",
                        source_kind="paper",
                        lang="en",
                        title=re.sub(r"\s+", " ", title),
                        url=arxiv_url,
                        discussion_url=f"https://huggingface.co/papers/{pid}",
                        summary=re.sub(r"\s+", " ", summary)[:2500],
                        authors=authors[:8],
                        published_at=_parse_dt(paper.get("publishedAt") or row.get("publishedAt") or d),
                        hf_upvotes=upvotes,
                        heat=float(upvotes),
                        source_type="hf-daily",
                    )
                )
        except Exception as exc:
            logger.warning("HF Daily Papers failed for %s: %s", d, exc)
    items.sort(key=lambda x: x.hf_upvotes, reverse=True)
    return "hf-papers", items[:limit], None if any_ok else "api:hf-papers"


async def collect_arxiv_papers(
    client: httpx.AsyncClient,
    cfg: dict[str, Any],
    *,
    timeout_s: float,
) -> tuple[str, list[RawCandidate], str | None]:
    if not cfg.get("enabled", True):
        return "arxiv", [], None
    cats = cfg.get("categories") or ["cs.AI", "cs.CL", "cs.LG"]
    max_results = int(cfg.get("max_results", 120))
    query = "+OR+".join(f"cat:{c}" for c in cats)
    url = (
        f"https://export.arxiv.org/api/query?search_query={query}"
        f"&sortBy=submittedDate&sortOrder=descending&max_results={max_results}"
    )
    try:
        xml_text = await fetch_text(client, url, timeout=max(timeout_s, 25.0), allow_cffi_fallback=False)
        parsed = feedparser.parse(xml_text)
        items: list[RawCandidate] = []
        for entry in parsed.entries or []:
            raw_id = str(entry.get("id") or entry.get("link") or "").strip()
            m = ARXIV_ID_RE.search(raw_id)
            pid = m.group(1) if m else ""
            title = re.sub(r"\s+", " ", str(entry.get("title") or "")).strip()
            summary = re.sub(r"\s+", " ", str(entry.get("summary") or "")).strip()
            if not title or not raw_id:
                continue
            authors = [str(a.get("name") or "").strip() for a in entry.get("authors") or [] if isinstance(a, dict) and a.get("name")]
            items.append(
                RawCandidate(
                    id=f"arxiv-{pid or len(items)}",
                    kind="paper",
                    source_id="arxiv",
                    source_name="arXiv",
                    source_kind="paper",
                    lang="en",
                    title=title,
                    url=f"https://arxiv.org/abs/{pid}" if pid else raw_id,
                    summary=summary[:2500],
                    authors=authors[:8],
                    published_at=_entry_dt(entry),
                    source_type="arxiv",
                )
            )
        return "arxiv", items, None
    except Exception as exc:
        logger.warning("arXiv Atom API failed: %s", exc)
        return "arxiv", [], "api:arxiv"


async def _fetch_repo_readme(
    client: httpx.AsyncClient,
    full_name: str,
    headers: dict[str, str],
    max_chars: int,
) -> str:
    try:
        data = await fetch_json(
            client,
            f"https://api.github.com/repos/{full_name}/readme",
            headers=headers,
            timeout=10.0,
        )
        encoded = data.get("content") if isinstance(data, dict) else None
        if encoded:
            raw = base64.b64decode(encoded).decode("utf-8", errors="replace")
            return re.sub(r"\s+", " ", raw).strip()[:max_chars]
    except Exception:
        pass
    return ""


async def collect_github_ai(
    client: httpx.AsyncClient,
    cfg: dict[str, Any],
    *,
    report_date: date,
    readme_max_chars: int = 3000,
    timeout_s: float = 12.0,
    ai_re: re.Pattern[str] | None = None,
) -> tuple[str, list[RawCandidate], str | None]:
    del readme_max_chars  # READMEs are enriched post-dedupe via enrich_github_readmes()
    if not cfg.get("enabled", True):
        return "github", [], None
    days = int(cfg.get("days", 14))
    extended_days = int(cfg.get("extended_days", 60))
    pushed_days = int(cfg.get("pushed_days", 7))
    candidate_limit = int(cfg.get("candidate_limit", max(int(cfg.get("limit", 20)), 120)))
    since = (report_date - timedelta(days=days)).isoformat()
    since_ext = (report_date - timedelta(days=extended_days)).isoformat()
    since_push = (report_date - timedelta(days=pushed_days)).isoformat()
    token = os.getenv("GITHUB_TOKEN", "").strip()
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "ai-daily/2.0"}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    queries = [
        (
            f'(llm OR agent OR reasoning OR multimodal OR diffusion OR transformer OR "machine learning" '
            f'OR "reinforcement learning" OR vlm OR robotics OR mcp OR rag) in:name,description,topics '
            f'created:>{since} stars:>20',
            80,
        ),
        (
            f'(llm OR agent OR reasoning OR multimodal OR diffusion OR transformer OR "machine learning" '
            f'OR "deep learning" OR robotics OR benchmark OR inference OR finetuning) in:name,description,topics '
            f'created:>{since_ext} pushed:>{since_push} stars:>80',
            60,
        ),
    ]

    by_name: dict[str, RawCandidate] = {}
    any_ok = False
    for q_str, per_page in queries:
        try:
            data = await fetch_json(
                client,
                "https://api.github.com/search/repositories",
                params={
                    "q": q_str,
                    "sort": "stars",
                    "order": "desc",
                    "per_page": per_page,
                },
                headers=headers,
                timeout=max(timeout_s, 20.0),
            )
            any_ok = True
            for repo in data.get("items") or []:
                full_name = str(repo.get("full_name") or "").strip()
                html_url = str(repo.get("html_url") or "").strip()
                if not full_name or not html_url:
                    continue
                key = full_name.lower()
                if key in by_name:
                    continue
                desc = str(repo.get("description") or "").strip()
                topics = " ".join(str(t) for t in repo.get("topics") or [])
                language = repo.get("language")
                match_blob = f"{full_name} {desc} {topics}"
                if ai_re is not None and not ai_re.search(match_blob):
                    continue
                if str(language or "").lower() == "html" and not STRONG_HTML_AI_RE.search(match_blob):
                    continue
                by_name[key] = RawCandidate(
                    id=f"gh-{full_name.replace('/', '_')}",
                    kind="github",
                    source_id="github-search",
                    source_name="GitHub Search",
                    source_kind="lab",
                    lang="en",
                    title=full_name,
                    full_name=full_name,
                    url=html_url,
                    summary=desc,
                    stars=int(repo.get("stargazers_count") or 0),
                    heat=float(repo.get("stargazers_count") or 0),
                    language=language,
                    published_at=_parse_dt(repo.get("created_at")),
                    source_type="github-api",
                )
        except Exception as exc:
            logger.warning("GitHub Search API query failed: %s", exc)

    items = sorted(by_name.values(), key=lambda x: x.stars, reverse=True)[:candidate_limit]
    if not items and not any_ok:
        return "github", [], "api:github"
    return "github", items, None if items else "api:github"


async def enrich_github_readmes(
    items: list[RawCandidate],
    *,
    max_chars: int = 3000,
    concurrency: int = 5,
) -> None:
    targets = [it for it in items if it.full_name]
    if not targets:
        return
    token = os.getenv("GITHUB_TOKEN", "").strip()
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "ai-daily/2.0"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    sem = asyncio.Semaphore(concurrency)
    async with httpx.AsyncClient(follow_redirects=True) as client:
        async def _enrich(repo_item: RawCandidate) -> None:
            assert repo_item.full_name is not None
            async with sem:
                readme = await _fetch_repo_readme(client, repo_item.full_name, headers, max_chars)
                if readme:
                    repo_item.summary = f"{repo_item.summary}\nREADME: {readme}".strip()[:max_chars]

        await asyncio.gather(*[_enrich(it) for it in targets], return_exceptions=True)


def _cvss_severity(score: float | None, raw: str = "") -> str:
    low = (raw or "").lower()
    if low in ("critical", "high", "medium", "low"):
        return low
    if score is None:
        return "unknown"
    if score >= 9.0:
        return "critical"
    if score >= 7.0:
        return "high"
    if score >= 4.0:
        return "medium"
    return "low"


def _vuln_priority(v: VulnCandidate) -> float:
    score = 0.0
    if v.known_exploited:
        score += 100.0
    if v.is_ai_related:
        score += 40.0
    sev_w = {"critical": 35.0, "high": 20.0, "medium": 8.0, "low": 2.0}.get(v.severity, 0.0)
    score += sev_w
    if v.cvss_score is not None:
        score += v.cvss_score * 2.0
    return score


async def _enrich_with_osv(client: httpx.AsyncClient, vuln: VulnCandidate) -> None:
    if len(vuln.summary) >= 180 and vuln.affected:
        return
    vid = vuln.ghsa_id or vuln.cve_id
    if not vid:
        return
    try:
        data = await fetch_json(client, f"https://api.osv.dev/v1/vulns/{vid}", timeout=8.0)
        if not isinstance(data, dict):
            return
        details = str(data.get("details") or data.get("summary") or "").strip()
        if len(details) > len(vuln.summary):
            vuln.summary = details[:2000]
        if not vuln.affected:
            aff: list[str] = []
            for entry in data.get("affected") or []:
                pkg = entry.get("package") or {}
                eco = pkg.get("ecosystem") or ""
                name = pkg.get("name") or ""
                if name:
                    aff.append(f"{eco}:{name}" if eco else name)
            vuln.affected = aff[:6]
    except Exception:
        pass


async def collect_vulns(
    client: httpx.AsyncClient,
    cfg: dict[str, Any],
    *,
    report_date: date,
    lookback_days: int,
    max_items: int,
    timeout_s: float,
) -> tuple[list[VulnCandidate], list[str]]:
    cutoff = datetime.combine(report_date - timedelta(days=lookback_days), time.min, tzinfo=timezone.utc)
    end_dt = datetime.combine(report_date, time.max, tzinfo=timezone.utc)
    failed: list[str] = []
    by_key: dict[str, VulnCandidate] = {}

    def _merge(v: VulnCandidate) -> None:
        key = (v.cve_id or v.ghsa_id or v.url).upper()
        if key in by_key:
            existing = by_key[key]
            if v.known_exploited:
                existing.known_exploited = True
            if len(v.summary) > len(existing.summary):
                existing.summary = v.summary
            if not existing.affected and v.affected:
                existing.affected = v.affected
            if not existing.remediation and v.remediation:
                existing.remediation = v.remediation
            if existing.cvss_score is None and v.cvss_score is not None:
                existing.cvss_score = v.cvss_score
                existing.severity = _cvss_severity(existing.cvss_score, existing.severity)
            existing.is_ai_related = existing.is_ai_related or v.is_ai_related
        else:
            by_key[key] = v

    async def _cisa_kev() -> None:
        if not cfg.get("cisa_kev", True):
            return
        try:
            try:
                data = await fetch_json(
                    client,
                    "https://raw.githubusercontent.com/cisagov/kev-data/develop/known_exploited_vulnerabilities.json",
                    timeout=max(timeout_s, 20.0),
                )
            except Exception as mirror_exc:
                logger.debug("CISA KEV GitHub mirror failed (%s); falling back to cisa.gov", mirror_exc)
                raw_text = await fetch_text(
                    client,
                    "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json",
                    timeout=max(timeout_s, 20.0),
                    allow_cffi_fallback=True,
                )
                data = json.loads(raw_text)
            for row in data.get("vulnerabilities") or []:
                added = _parse_dt(row.get("dateAdded"))
                if not added or added < cutoff or added > end_dt:
                    continue
                cve = str(row.get("cveID") or "").strip().upper() or None
                title = str(row.get("vulnerabilityName") or cve or "").strip()
                desc = str(row.get("shortDescription") or "").strip()
                vendor = str(row.get("vendorProject") or "").strip()
                product = str(row.get("product") or "").strip()
                action = str(row.get("requiredAction") or "").strip()
                text_blob = f"{title} {desc} {vendor} {product}"
                _merge(
                    VulnCandidate(
                        id=f"kev-{cve or len(by_key)}",
                        source="cisa-kev",
                        cve_id=cve,
                        title=title,
                        url=f"https://nvd.nist.gov/vuln/detail/{cve}" if cve else "https://www.cisa.gov/known-exploited-vulnerabilities-catalog",
                        summary=desc[:2000],
                        severity="high",
                        known_exploited=True,
                        affected=[f"{vendor} {product}".strip()] if (vendor or product) else [],
                        remediation=action,
                        published_at=added,
                        is_ai_related=bool(AI_VULN_KEYWORDS.search(text_blob)),
                    )
                )
        except Exception as exc:
            logger.warning("CISA KEV failed: %s", exc)
            failed.append("vuln:cisa-kev")

    async def _ghsa() -> None:
        if not cfg.get("ghsa", True):
            return
        token = os.getenv("GITHUB_TOKEN", "").strip()
        headers = {"Accept": "application/vnd.github+json", "User-Agent": "ai-daily/2.0"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            data = await fetch_json(
                client,
                "https://api.github.com/advisories",
                params=[("type", "reviewed"), ("severity", "critical"), ("severity", "high"), ("per_page", 60)],
                headers=headers,
                timeout=max(timeout_s, 18.0),
            )
            for row in data if isinstance(data, list) else []:
                pub = _parse_dt(row.get("published_at"))
                if not pub or pub < cutoff or pub > end_dt:
                    continue
                ghsa_id = str(row.get("ghsa_id") or "").strip().upper() or None
                cve_id = str(row.get("cve_id") or "").strip().upper() or None
                title = str(row.get("summary") or ghsa_id or cve_id or "").strip()
                desc = str(row.get("description") or "").strip()
                cvss = row.get("cvss") or {}
                score = float(cvss["score"]) if isinstance(cvss, dict) and cvss.get("score") is not None else None
                aff: list[str] = []
                patched: list[str] = []
                for vinfo in row.get("vulnerabilities") or []:
                    pkg = vinfo.get("package") or {}
                    name = pkg.get("name") or ""
                    eco = pkg.get("ecosystem") or ""
                    vr = vinfo.get("vulnerable_version_range") or ""
                    if name:
                        aff.append(f"{eco}:{name} {vr}".strip())
                    pf = vinfo.get("first_patched_version")
                    if pf:
                        patched.append(f"{name} >= {pf}")
                blob = f"{title} {desc} {' '.join(aff)}"
                _merge(
                    VulnCandidate(
                        id=f"ghsa-{ghsa_id or cve_id or len(by_key)}",
                        source="ghsa",
                        cve_id=cve_id,
                        ghsa_id=ghsa_id,
                        title=title,
                        url=str(row.get("html_url") or f"https://github.com/advisories/{ghsa_id}"),
                        summary=desc[:2000],
                        severity=_cvss_severity(score, str(row.get("severity") or "")),
                        cvss_score=score,
                        affected=aff[:6],
                        remediation="; ".join(patched[:4]),
                        published_at=pub,
                        is_ai_related=bool(AI_VULN_KEYWORDS.search(blob)),
                    )
                )
        except Exception as exc:
            logger.warning("GitHub GHSA failed: %s", exc)
            failed.append("vuln:ghsa")

    async def _nvd() -> None:
        if not cfg.get("nvd", True):
            return
        headers: dict[str, str] = {}
        nvd_key = os.getenv("NVD_API_KEY", "").strip()
        if nvd_key:
            headers["apiKey"] = nvd_key
        try:
            data = await fetch_json(
                client,
                "https://services.nvd.nist.gov/rest/json/cves/2.0",
                params={
                    "pubStartDate": cutoff.strftime("%Y-%m-%dT%H:%M:%S.000"),
                    "pubEndDate": end_dt.strftime("%Y-%m-%dT%H:%M:%S.000"),
                    "cvssV3Severity": "CRITICAL",
                    "resultsPerPage": 40,
                },
                headers=headers,
                timeout=20.0,
            )
            for item in data.get("vulnerabilities") or []:
                cve_obj = item.get("cve") or {}
                cve_id = str(cve_obj.get("id") or "").strip().upper()
                if not cve_id:
                    continue
                descs = cve_obj.get("descriptions") or []
                desc = next((d.get("value", "") for d in descs if d.get("lang") == "en"), "")
                metrics = cve_obj.get("metrics") or {}
                score = None
                for mk in ("cvssMetricV31", "cvssMetricV30", "cvssMetricV40"):
                    arr = metrics.get(mk) or []
                    if arr and isinstance(arr[0], dict):
                        score = arr[0].get("cvssData", {}).get("baseScore")
                        break
                _merge(
                    VulnCandidate(
                        id=f"nvd-{cve_id}",
                        source="nvd",
                        cve_id=cve_id,
                        title=f"{cve_id}: {desc[:90].strip()}",
                        url=f"https://nvd.nist.gov/vuln/detail/{cve_id}",
                        summary=desc[:2000],
                        severity=_cvss_severity(float(score) if score is not None else None, "critical"),
                        cvss_score=float(score) if score is not None else None,
                        published_at=_parse_dt(cve_obj.get("published")),
                        is_ai_related=bool(AI_VULN_KEYWORDS.search(desc)),
                    )
                )
        except Exception as exc:
            logger.warning("NVD API unavailable (skipped): %s", exc)
            failed.append("vuln:nvd")

    await asyncio.gather(_cisa_kev(), _ghsa(), _nvd())
    vulns = list(by_key.values())
    for v in vulns:
        v.priority_score = _vuln_priority(v)
    vulns.sort(key=lambda x: x.priority_score, reverse=True)
    vulns = vulns[:max_items]

    if cfg.get("osv_enrich", True) and vulns:
        sem = asyncio.Semaphore(5)

        async def _enrich(v: VulnCandidate) -> None:
            async with sem:
                await _enrich_with_osv(client, v)

        await asyncio.gather(*[_enrich(v) for v in vulns], return_exceptions=True)

    return vulns, failed


async def enrich_article_bodies(
    client: httpx.AsyncClient,
    items: list[RawCandidate],
    *,
    min_chars: int = 350,
    max_chars: int = 3500,
    timeout_s: float = 10.0,
    concurrency: int = 8,
) -> None:
    targets = [it for it in items if it.kind == "frontier" and len(it.summary) < min_chars and it.url.startswith("http")]
    if not targets:
        return
    sem = asyncio.Semaphore(concurrency)

    async def _one(item: RawCandidate) -> None:
        async with sem:
            try:
                raw_html = await fetch_text(client, item.url, timeout=timeout_s)
                extracted = await asyncio.to_thread(
                    trafilatura.extract,
                    raw_html,
                    include_comments=False,
                    include_tables=False,
                )
                if extracted and len(extracted.strip()) > len(item.summary):
                    item.summary = re.sub(r"\s+", " ", extracted).strip()[:max_chars]
            except Exception as exc:
                logger.debug("trafilatura skip %s: %s", item.url, exc)

    await asyncio.gather(*[_one(it) for it in targets], return_exceptions=True)


def score_candidates(items: list[RawCandidate], cfg: dict[str, Any], *, now: datetime) -> list[RawCandidate]:
    w = cfg.get("weights") or {}
    type_w = w.get("type_weights") or {"frontier": 1.0, "paper": 1.0}
    fs = w.get("frontier_signals") or {"heat": 0.34, "freshness": 0.24, "summary": 0.22, "source_quality": 0.20}
    ps = w.get("paper_signals") or {
        "hf_upvotes": 0.25,
        "source_type": 0.15,
        "freshness": 0.25,
        "research_signal": 0.20,
        "summary": 0.15,
    }
    lang_m = w.get("language_multipliers") or {"en": 1.0, "zh": 1.05, "ja": 1.05, "ko": 1.05}
    hl = w.get("freshness_half_life_hours") or {"frontier": 30.0, "paper": 48.0}
    feed_q = {f["id"]: float(f.get("quality", 0.72)) for f in cfg.get("feeds") or []}
    for name, val in (cfg.get("structured_sources") or {}).items():
        if isinstance(val, dict) and "quality" in val:
            feed_q[name] = float(val["quality"])

    for item in items:
        age_hours = 24.0
        if item.published_at is not None:
            dt = item.published_at if item.published_at.tzinfo else item.published_at.replace(tzinfo=timezone.utc)
            age_hours = max(0.0, (now - dt).total_seconds() / 3600.0)
        if item.kind == "paper":
            up_n = math.log1p(min(item.hf_upvotes, 100)) / math.log1p(100) if item.hf_upvotes > 0 else 0.0
            st_n = 1.0 if item.source_type == "hf-daily" else 0.0
            fresh_n = 2.0 ** (-age_hours / float(hl.get("paper", 48.0)))
            sum_n = min(1.0, len(item.summary) / 1200.0)
            hits = {m.lower() for m in RESEARCH_FRONTIER_RE.findall(f"{item.title} {item.summary}")}
            research_n = min(1.0, len(hits) / 3.0)
            raw_score = (
                ps.get("hf_upvotes", 0.25) * up_n
                + ps.get("source_type", 0.15) * st_n
                + ps.get("freshness", 0.25) * fresh_n
                + ps.get("research_signal", 0.20) * research_n
                + ps.get("summary", 0.15) * sum_n
            )
            item.score = 100.0 * float(type_w.get("paper", 1.0)) * raw_score
        else:
            engagement = max(0.0, item.heat + item.comments * 1.5)
            heat_n = math.log1p(min(engagement, 300.0)) / math.log1p(300.0)
            fresh_n = 2.0 ** (-age_hours / float(hl.get("frontier", 30.0)))
            sum_n = min(1.0, len(item.summary) / 800.0)
            q_n = feed_q.get(item.source_id, 0.70)
            raw_score = (
                fs.get("heat", 0.34) * heat_n
                + fs.get("freshness", 0.24) * fresh_n
                + fs.get("summary", 0.22) * sum_n
                + fs.get("source_quality", 0.20) * q_n
            )
            item.score = 100.0 * float(type_w.get("frontier", 1.0)) * raw_score * float(lang_m.get(item.lang, 1.0))

    items.sort(key=lambda x: x.score, reverse=True)
    return items


async def collect_all(cfg: dict[str, Any], report_date: date) -> CollectionResult:
    limits = cfg.get("limits") or {}
    timeout_s = float(limits.get("request_timeout_s", 12.0))
    end_dt = datetime.combine(report_date, time.max, tzinfo=timezone.utc)
    ai_re = _build_ai_matcher(cfg)
    structured = cfg.get("structured_sources") or {}
    failed: list[str] = []

    async with httpx.AsyncClient(follow_redirects=True) as client:
        tasks = [
            collect_rss_feed(client, f, end_dt=end_dt, ai_re=ai_re, timeout_s=timeout_s)
            for f in cfg.get("feeds") or []
        ]
        tasks.append(collect_hackernews(client, structured.get("hackernews") or {}, end_dt=end_dt, ai_re=ai_re, timeout_s=timeout_s))
        tasks.append(collect_lobsters(client, structured.get("lobsters") or {}, ai_re=ai_re, timeout_s=timeout_s))
        tasks.append(collect_devto(client, structured.get("devto") or {}, timeout_s=timeout_s))
        paper_tasks = [
            collect_hf_papers(client, structured.get("hf_papers") or {}, report_date=report_date, timeout_s=timeout_s),
            collect_arxiv_papers(client, structured.get("arxiv") or {}, timeout_s=timeout_s),
        ]
        github_task = collect_github_ai(
            client,
            structured.get("github") or {},
            report_date=report_date,
            readme_max_chars=int(limits.get("github_readme_max_chars", 3000)),
            timeout_s=timeout_s,
            ai_re=ai_re,
        )
        vuln_task = collect_vulns(
            client,
            structured.get("vulns") or {},
            report_date=report_date,
            lookback_days=int(limits.get("vuln_lookback_days", 7)),
            max_items=int(limits.get("max_vulns", 30)) + int(limits.get("reserve_vulns", 15)),
            timeout_s=timeout_s,
        )

        frontier_results, paper_results, github_result, vuln_result = await asyncio.gather(
            asyncio.gather(*tasks, return_exceptions=True),
            asyncio.gather(*paper_tasks, return_exceptions=True),
            github_task,
            vuln_task,
        )

        frontier: list[RawCandidate] = []
        for res in frontier_results:
            if isinstance(res, BaseException):
                failed.append("frontier:exception")
                continue
            _, items, err = res
            frontier.extend(items)
            if err:
                failed.append(err)

        papers: list[RawCandidate] = []
        for res in paper_results:
            if isinstance(res, BaseException):
                failed.append("paper:exception")
                continue
            _, items, err = res
            papers.extend(items)
            if err:
                failed.append(err)

        _, github_items, gh_err = github_result
        if gh_err:
            failed.append(gh_err)

        vulns, vuln_failed = vuln_result
        failed.extend(vuln_failed)

        await enrich_article_bodies(
            client,
            frontier,
            min_chars=int(limits.get("readability_min_chars", 350)),
            max_chars=int(limits.get("readability_max_chars", 3500)),
            timeout_s=float(limits.get("readability_timeout_s", 10.0)),
            concurrency=int(limits.get("readability_concurrency", 8)),
        )

    score_candidates(frontier, cfg, now=end_dt)
    score_candidates(papers, cfg, now=end_dt)

    return CollectionResult(
        date=report_date.isoformat(),
        frontier=frontier,
        papers=papers,
        github_items=github_items,
        vulns=vulns,
        failed_sources=list(dict.fromkeys(failed)),
    )
