from __future__ import annotations

from datetime import date

import numpy as np

from ai_daily.dedupe import (
    ThreeLayerDeduplicator,
    extract_entity_keys,
    load_history,
    normalize_title,
    normalize_url,
    save_history,
)
from ai_daily.models import RawCandidate, VulnCandidate


def test_normalize_url_strips_tracking_and_fragment():
    a = normalize_url("https://www.Example.com/post/?utm_source=hn&b=2&a=1&fbclid=xyz#section")
    b = normalize_url("https://example.com/post?a=1&b=2")
    assert a == b


def test_entity_keys_unify_arxiv_and_hf_papers():
    k1 = extract_entity_keys("https://arxiv.org/abs/2612.48479v2")
    k2 = extract_entity_keys("https://arxiv.org/pdf/2612.48479.pdf")
    k3 = extract_entity_keys("https://huggingface.co/papers/2612.48479")
    assert "arxiv:2612.48479" in k1
    assert "arxiv:2612.48479" in k2
    assert "arxiv:2612.48479" in k3


def test_normalize_title_is_idempotent_and_strips_media_tags():
    raw = "[量子位] OpenAI Releases GPT-5.5 Turbo — TechCrunch"
    once = normalize_title(raw)
    twice = normalize_title(once)
    assert once == twice
    assert "量子位" not in once
    assert "techcrunch" not in once


def test_lexical_and_semantic_dedupe_keeps_highest_authority():
    # Two candidates: forum thread with short text vs official lab blog with rich text
    forum = RawCandidate(
        id="hn-1",
        source_id="hackernews",
        source_name="Hacker News",
        source_kind="forum",
        title="OpenAI launches GPT-6 with real-time reasoning",
        url="https://news.ycombinator.com/item?id=123",
        summary="Discussion about GPT-6 launch.",
    )
    lab = RawCandidate(
        id="openai-1",
        source_id="openai-news",
        source_name="OpenAI News",
        source_kind="lab",
        title="OpenAI 正式发布 GPT-6，支持实时推理",  # cross-language same event!
        url="https://openai.com/index/gpt-6",
        summary="OpenAI announces GPT-6 with real-time reasoning and benchmarks. " * 20,
    )
    unrelated = RawCandidate(
        id="other-1",
        source_id="arxiv",
        source_name="arXiv",
        source_kind="paper",
        title="A novel sparse attention kernel for robotics",
        url="https://arxiv.org/abs/2701.00001",
        summary="Sparse attention improves latency on mobile robots.",
    )

    # Fake multilingual embedder mapping both GPT-6 items to nearly identical vectors
    def fake_embed(texts: list[str]) -> np.ndarray:
        vecs = []
        for t in texts:
            if "gpt-6" in t.lower():
                vecs.append([0.99, 0.14, 0.0])
            else:
                vecs.append([0.0, 0.0, 1.0])
        return np.asarray(vecs, dtype=np.float32)

    deduper = ThreeLayerDeduplicator([], embed_fn=fake_embed)
    out = deduper.dedupe_candidates([forum, lab, unrelated], use_embeddings=True)
    ids = {x.id for x in out}
    assert "openai-1" in ids
    assert "hn-1" not in ids
    assert "other-1" in ids


def test_history_keeps_permanent_papers_and_expires_old_news(tmp_path):
    hpath = tmp_path / "history.jsonl"
    today = date(2027, 1, 1)
    records = [
        {"date": "2026-10-01", "kind": "paper", "permanent": True, "keys": ["arxiv:2601.00001"], "title": "Old Paper", "summary": ""},
        {"date": "2026-10-01", "kind": "news", "permanent": False, "keys": ["url:https://example.com/old"], "title": "Old News", "summary": ""},
        {"date": "2026-12-20", "kind": "news", "permanent": False, "keys": ["url:https://example.com/recent"], "title": "Recent News", "summary": ""},
    ]
    save_history(hpath, records, today, window_days=30)
    loaded = load_history(hpath, today, window_days=30)
    titles = {r["title"] for r in loaded}
    assert titles == {"Old Paper", "Recent News"}


def test_vuln_dedupe_by_cve():
    history = [{"date": "2026-12-31", "kind": "vuln", "permanent": True, "keys": ["cve:CVE-2026-1234"], "title": "Old", "summary": ""}]
    deduper = ThreeLayerDeduplicator(history)
    v_dup = VulnCandidate(id="v1", source="ghsa", cve_id="CVE-2026-1234", ghsa_id="GHSA-AAAA-BBBB-CCCC", title="Dup", url="https://github.com/advisories/GHSA-AAAA-BBBB-CCCC")
    v_new = VulnCandidate(id="v2", source="kev", cve_id="CVE-2027-9999", title="New", url="https://nvd.nist.gov/vuln/detail/CVE-2027-9999")
    out = deduper.dedupe_vulns([v_dup, v_new])
    assert [v.id for v in out] == ["v2"]
