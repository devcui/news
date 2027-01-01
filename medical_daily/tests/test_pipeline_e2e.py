from __future__ import annotations

from datetime import date

import httpx
import respx

from medical_daily.collect import collect_europe_pmc


@respx.mock
async def test_collect_europe_pmc_excludes_editorials():
    respx.get("https://www.ebi.ac.uk/europepmc/webservices/rest/search").mock(
        return_value=httpx.Response(
            200,
            json={
                "resultList": {
                    "result": [
                        {
                            "title": "Editorial on policy",
                            "abstractText": "Long enough abstract text. " * 10,
                            "pubTypeList": {"pubType": ["Editorial"]},
                            "journalInfo": {"journal": {"issn": "0028-4793"}},
                            "doi": "10.1056/ed1",
                            "firstPublicationDate": "2027-01-01",
                        },
                        {
                            "title": "Randomized trial of new vaccine",
                            "abstractText": "A double-blind randomized controlled trial of 1,000 adults showed efficacy. " * 4,
                            "pubTypeList": {"pubType": ["Randomized Controlled Trial"]},
                            "journalInfo": {"journal": {"issn": "0028-4793"}},
                            "doi": "10.1056/trial1",
                            "pmid": "12345678",
                            "firstPublicationDate": "2027-01-01",
                        },
                    ]
                }
            },
        )
    )
    journals = [{"id": "nejm", "name": "New England Journal of Medicine", "short_name": "NEJM", "issn": "0028-4793", "tier": 1}]
    async with httpx.AsyncClient() as client:
        items, err = await collect_europe_pmc(
            client,
            {"enabled": True, "url": "https://www.ebi.ac.uk/europepmc/webservices/rest/search", "page_size": 50, "max_pages": 1},
            journals,
            from_date=date(2026, 12, 20),
            to_date=date(2027, 1, 1),
            timeout_s=5.0,
        )
    assert err is None
    assert len(items) == 1
    assert items[0].article_type_zh == "临床试验"
    assert items[0].pmid == "12345678"
