from __future__ import annotations

from datetime import date

import httpx
import respx

from ai_daily.collect import collect_github_ai, collect_hackernews, collect_vulns, _build_ai_matcher


@respx.mock
async def test_collect_hackernews_filters_ai_and_unwraps():
    respx.get("https://hn.algolia.com/api/v1/search_by_date").mock(
        return_value=httpx.Response(
            200,
            json={
                "hits": [
                    {
                        "objectID": "1001",
                        "title": "New LLM quantization achieves 4x speedup",
                        "url": "https://example.org/llm-quant",
                        "points": 120,
                        "num_comments": 45,
                        "created_at": "2027-01-01T00:00:00Z",
                    },
                    {
                        "objectID": "1002",
                        "title": "Best sourdough bread recipe",
                        "url": "https://example.org/bread",
                        "points": 200,
                        "num_comments": 60,
                        "created_at": "2027-01-01T00:00:00Z",
                    },
                ]
            },
        )
    )
    from datetime import datetime, timezone

    ai_re = _build_ai_matcher({"ai_keywords": {"ascii": ["LLM", "AI"], "cjk": ["大模型"]}})
    async with httpx.AsyncClient() as client:
        _, items, err = await collect_hackernews(
            client,
            {"enabled": True, "min_points": 25, "hours": 48, "limit": 10},
            end_dt=datetime(2027, 1, 1, 12, 0, tzinfo=timezone.utc),
            ai_re=ai_re,
            timeout_s=5.0,
        )
    assert err is None
    assert len(items) == 1
    assert items[0].url == "https://example.org/llm-quant"
    assert items[0].discussion_url == "https://news.ycombinator.com/item?id=1001"


@respx.mock
async def test_collect_vulns_ghsa_tuple_params_and_kev_mirror():
    kev_route = respx.get("https://raw.githubusercontent.com/cisagov/kev-data/develop/known_exploited_vulnerabilities.json").mock(
        return_value=httpx.Response(
            200,
            json={
                "vulnerabilities": [
                    {
                        "cveID": "CVE-2027-1111",
                        "vulnerabilityName": "Test KEV AI Vuln",
                        "shortDescription": "Ollama remote bug.",
                        "vendorProject": "Ollama",
                        "product": "Ollama",
                        "requiredAction": "Upgrade.",
                        "dateAdded": "2027-01-01",
                    }
                ]
            },
        )
    )
    ghsa_route = respx.get("https://api.github.com/advisories").mock(
        return_value=httpx.Response(
            200,
            json=[
                {
                    "ghsa_id": "GHSA-1111-2222-3333",
                    "cve_id": "CVE-2027-2222",
                    "summary": "LangChain critical bug",
                    "description": "Arbitrary code execution.",
                    "severity": "critical",
                    "published_at": "2027-01-01T00:00:00Z",
                    "html_url": "https://github.com/advisories/GHSA-1111-2222-3333",
                    "vulnerabilities": [],
                }
            ],
        )
    )
    async with httpx.AsyncClient() as client:
        vulns, failed = await collect_vulns(
            client,
            {"cisa_kev": True, "ghsa": True, "nvd": False, "osv_enrich": False},
            report_date=date(2027, 1, 1),
            lookback_days=7,
            max_items=20,
            timeout_s=5.0,
        )
    assert failed == []
    assert kev_route.called
    assert ghsa_route.called
    sent_url = str(ghsa_route.calls.last.request.url)
    assert "severity=critical" in sent_url and "severity=high" in sent_url
    assert {v.cve_id for v in vulns} == {"CVE-2027-1111", "CVE-2027-2222"}


@respx.mock
async def test_collect_vulns_kev_fallback_to_cisa_gov():
    respx.get("https://raw.githubusercontent.com/cisagov/kev-data/develop/known_exploited_vulnerabilities.json").mock(
        return_value=httpx.Response(503)
    )
    fallback = respx.get("https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json").mock(
        return_value=httpx.Response(
            200,
            json={
                "vulnerabilities": [
                    {
                        "cveID": "CVE-2027-3333",
                        "vulnerabilityName": "Fallback KEV",
                        "shortDescription": "Desc.",
                        "dateAdded": "2027-01-01",
                    }
                ]
            },
        )
    )
    async with httpx.AsyncClient() as client:
        vulns, failed = await collect_vulns(
            client,
            {"cisa_kev": True, "ghsa": False, "nvd": False, "osv_enrich": False},
            report_date=date(2027, 1, 1),
            lookback_days=7,
            max_items=10,
            timeout_s=5.0,
        )
    assert failed == []
    assert fallback.called
    assert [v.cve_id for v in vulns] == ["CVE-2027-3333"]


@respx.mock
async def test_collect_github_ai_dedupes_filters_and_sorts():
    call_count = {"n": 0}
    seen_queries: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        call_count["n"] += 1
        seen_queries.append(request.url.params.get("q", ""))
        if call_count["n"] == 1:
            return httpx.Response(
                200,
                json={
                    "items": [
                        {
                            "full_name": "org/image-viewer",
                            "html_url": "https://github.com/org/image-viewer",
                            "description": "Fast desktop image viewer written in Rust",
                            "stargazers_count": 999,
                            "language": "Rust",
                            "topics": ["desktop", "viewer"],
                            "created_at": "2027-01-01T00:00:00Z",
                        },
                        {
                            "full_name": "org/agent-kit",
                            "html_url": "https://github.com/org/agent-kit",
                            "description": "Multi-agent LLM workflow framework",
                            "stargazers_count": 500,
                            "language": "Python",
                            "topics": ["llm", "agent"],
                            "created_at": "2027-01-01T00:00:00Z",
                        },
                        {
                            "full_name": "org/cost-sheet",
                            "html_url": "https://github.com/org/cost-sheet",
                            "description": "Simple calculator sheet for video costs",
                            "stargazers_count": 850,
                            "language": "HTML",
                            "topics": ["ai"],
                            "created_at": "2027-01-01T00:00:00Z",
                        },
                    ]
                },
            )
        if call_count["n"] == 2:
            return httpx.Response(
                200,
                json={
                    "items": [
                        {
                            "full_name": "org/agent-kit",
                            "html_url": "https://github.com/org/agent-kit",
                            "description": "Multi-agent LLM workflow framework",
                            "stargazers_count": 500,
                            "language": "Python",
                            "topics": ["llm", "agent"],
                            "created_at": "2026-12-10T00:00:00Z",
                        },
                        {
                            "full_name": "org/reasoning-lab",
                            "html_url": "https://github.com/org/reasoning-lab",
                            "description": "Open-weight reasoning benchmark and GRPO trainer",
                            "stargazers_count": 1200,
                            "language": "Python",
                            "topics": ["reasoning", "grpo", "llm"],
                            "created_at": "2026-12-01T00:00:00Z",
                        },
                    ]
                },
            )
        return httpx.Response(200, json={"items": []})

    respx.get("https://api.github.com/search/repositories").mock(side_effect=handler)
    ai_re = _build_ai_matcher({"ai_keywords": {"ascii": ["AI", "LLM", "agent", "reasoning", "GRPO"], "cjk": []}})
    async with httpx.AsyncClient() as client:
        _, items, err = await collect_github_ai(
            client,
            {"enabled": True, "days": 14, "extended_days": 60, "pushed_days": 7, "limit": 20},
            report_date=date(2027, 1, 2),
            ai_re=ai_re,
            timeout_s=5.0,
        )
    assert err is None
    assert call_count["n"] == 3
    assert all(q.count(" OR ") <= 5 for q in seen_queries)
    assert [it.full_name for it in items] == ["org/reasoning-lab", "org/agent-kit"]
