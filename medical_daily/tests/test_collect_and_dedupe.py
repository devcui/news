from __future__ import annotations

from datetime import date

import httpx
import numpy as np
import respx

from medical_daily.collect import collect_openalex, reconstruct_openalex_abstract
from medical_daily.dedupe import MedicalDeduplicator, extract_entity_keys
from medical_daily.models import MedicalCandidate


def test_reconstruct_openalex_abstract():
    idx = {"Randomized": [0], "trial": [1], "shows": [2], "benefit.": [3]}
    assert reconstruct_openalex_abstract(idx) == "Randomized trial shows benefit."
    assert reconstruct_openalex_abstract(None) == ""


@respx.mock
async def test_collect_openalex_filters_issn_and_reconstructs():
    respx.get("https://api.openalex.org/works").mock(
        return_value=httpx.Response(
            200,
            json={
                "results": [
                    {
                        "id": "https://openalex.org/W1",
                        "title": "Phase 3 immunotherapy trial in NSCLC",
                        "type": "article",
                        "doi": "https://doi.org/10.1056/NEJMoa2700001",
                        "ids": {"pmid": "https://pubmed.ncbi.nlm.nih.gov/9990001/"},
                        "publication_date": "2027-01-01",
                        "primary_location": {"source": {"issn": ["0028-4793"], "issn_l": "0028-4793"}},
                        "abstract_inverted_index": {
                            "A": [0], "multicenter": [1], "randomized": [2], "controlled": [3],
                            "trial": [4], "enrolling": [5], "600": [6], "patients": [7], "with": [8],
                            "stage": [9], "III": [10], "non-small": [11], "cell": [12], "lung": [13],
                            "cancer": [14], "demonstrated": [15], "improved": [16], "overall": [17],
                            "survival": [18], "over": [19], "36": [20], "months": [21], "of": [22],
                            "follow-up": [23], "compared": [24], "with": [25], "placebo.": [26],
                        },
                    },
                    {
                        "id": "https://openalex.org/W2",
                        "title": "Unknown journal paper",
                        "type": "article",
                        "primary_location": {"source": {"issn": ["9999-9999"]}},
                        "abstract_inverted_index": {"Short": [0], "abstract": [1] * 100},
                    },
                ]
            },
        )
    )
    journals = [{"id": "nejm", "name": "New England Journal of Medicine", "short_name": "NEJM", "issn": "0028-4793", "eissn": "1533-4406", "tier": 1}]
    async with httpx.AsyncClient() as client:
        items, err = await collect_openalex(
            client,
            {"enabled": True, "url": "https://api.openalex.org/works", "per_page": 20},
            journals,
            from_date=date(2026, 12, 20),
            to_date=date(2027, 1, 1),
            timeout_s=5.0,
        )
    assert err is None
    assert len(items) == 1
    assert items[0].journal == "New England Journal of Medicine"
    assert items[0].pmid == "9990001"
    assert "600 patients" in items[0].abstract


def test_paper_beats_press_release_in_semantic_dedupe():
    news = MedicalCandidate(
        id="news-1",
        kind="news",
        source_name="Medical Xpress",
        tier=3,
        article_type_zh="医疗科技新闻",
        title="New drug cuts heart failure hospitalization in half",
        url="https://medicalxpress.com/news/2027-01-drug.html",
        abstract="Press release about a Nature Medicine study.",
    )
    paper = MedicalCandidate(
        id="paper-1",
        kind="paper",
        source_name="Nature Medicine",
        journal="Nature Medicine",
        tier=1,
        article_type_zh="临床试验",
        title="Novel SGLT2 modulator in chronic heart failure: a phase 3 trial",
        url="https://doi.org/10.1038/s41591-027-00001-1",
        doi="10.1038/s41591-027-00001-1",
        abstract="Phase 3 randomized controlled trial evaluating novel therapy. " * 15,
    )
    other = MedicalCandidate(
        id="paper-2",
        kind="paper",
        source_name="Cell",
        journal="Cell",
        tier=1,
        article_type_zh="原创研究",
        title="Gut microbiome regulation of CD8 T cell metabolism",
        url="https://doi.org/10.1016/j.cell.2027.0001",
        abstract="Metabolic regulation of T cells in mice.",
    )

    def fake_embed(texts: list[str]) -> np.ndarray:
        out = []
        for t in texts:
            if "heart failure" in t.lower():
                out.append([0.98, 0.19, 0.0])
            else:
                out.append([0.0, 0.0, 1.0])
        return np.asarray(out, dtype=np.float32)

    deduper = MedicalDeduplicator([], embed_fn=fake_embed)
    kept = deduper.dedupe([news, paper, other], use_embeddings=True)
    ids = {x.id for x in kept}
    assert ids == {"paper-1", "paper-2"}


def test_doi_unquote_in_entity_keys():
    k1 = extract_entity_keys("https://doi.org/10.1016/S1470-2045%2826%2900452-3")
    k2 = extract_entity_keys("https://doi.org/10.1016/s1470-2045(26)00452-3")
    assert k1[0] == k2[0] == "doi:10.1016/s1470-2045(26)00452-3"


@respx.mock
async def test_collect_openalex_chunks_all_issns_and_dedupes():
    def handler(request: httpx.Request) -> httpx.Response:
        flt = request.url.params.get("filter", "")
        if "0000-0035" in flt:
            return httpx.Response(
                200,
                json={
                    "results": [
                        {
                            "id": "https://openalex.org/WDUP",
                            "title": "Shared study across chunks",
                            "type": "article",
                            "doi": "https://doi.org/10.1000/dup1",
                            "publication_date": "2027-01-01",
                            "primary_location": {"source": {"issn": ["0000-0035"], "issn_l": "0000-0035"}},
                            "abstract_inverted_index": {f"word{i}": [i] for i in range(25)},
                        }
                    ]
                },
            )
        return httpx.Response(
            200,
            json={
                "results": [
                    {
                        "id": "https://openalex.org/WDUP",
                        "title": "Shared study across chunks",
                        "type": "article",
                        "doi": "https://doi.org/10.1000/dup1",
                        "publication_date": "2027-01-01",
                        "primary_location": {"source": {"issn": ["0000-0001"], "issn_l": "0000-0001"}},
                        "abstract_inverted_index": {f"word{i}": [i] for i in range(25)},
                    },
                    {
                        "id": "https://openalex.org/WUNIQUE",
                        "title": "Second chunk unique study",
                        "type": "article",
                        "doi": "https://doi.org/10.1000/uniq2",
                        "publication_date": "2027-01-01",
                        "primary_location": {"source": {"issn": ["0000-0001"], "issn_l": "0000-0001"}},
                        "abstract_inverted_index": {f"term{i}": [i] for i in range(25)},
                    },
                ]
            },
        )

    route = respx.get("https://api.openalex.org/works").mock(side_effect=handler)
    journals = [
        {"id": f"j{i}", "name": f"Journal {i}", "short_name": f"J{i}", "issn": f"0000-{i:04d}", "tier": 1}
        for i in range(40)
    ]
    async with httpx.AsyncClient() as client:
        items, err = await collect_openalex(
            client,
            {"enabled": True, "url": "https://api.openalex.org/works", "per_page": 200},
            journals,
            from_date=date(2026, 12, 20),
            to_date=date(2027, 1, 1),
            timeout_s=5.0,
        )
    assert err is None
    assert route.call_count == 2
    assert {x.doi for x in items} == {"10.1000/dup1", "10.1000/uniq2"}
