from __future__ import annotations

import json
from pathlib import Path

import httpx
import respx

from medical_daily.wechat import WechatWorkerClient, build_articles, publish_draft_box, render_markdown_chunk


def test_grace_theme_inline_css_and_split():
    css = (Path(__file__).resolve().parents[1] / "templates" / "grace.css").read_text(encoding="utf-8")
    md = "## 本期清单\n\n### 1. [试验标题](https://doi.org/10.1000/abc)\n\n- **来源**：NEJM\n- **核心内容**：示例内容。\n"
    html = render_markdown_chunk(md, css)
    assert "style=" in html
    assert "#2d6a4f" in html or "rgb(45, 106, 79)" in html
    assert 'class="' not in html
    assert "参考链接" in html

    articles = build_articles(md, report_date="2027-01-01", css_text=css)
    assert len(articles) == 1
    assert articles[0]["title"] == "医学每日简报｜2027-01-01"
    assert articles[0]["content_source_url"].endswith("reports/medical/2027-01/2027_01_01.md")


@respx.mock
async def test_medical_worker_skip_duplicate(tmp_path):
    proxy = "https://worker.example.com"

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        if "stable_token" in body["url"]:
            return httpx.Response(200, json={"access_token": "tok_med_1"})
        if "draft/batchget" in body["url"]:
            return httpx.Response(
                200,
                json={"item": [{"media_id": "med_old_1", "content": {"news_item": [{"title": "医学每日简报｜2027-01-01"}]}}]},
            )
        return httpx.Response(500, json={"errcode": 500})

    respx.post(proxy).mock(side_effect=handler)
    report = tmp_path / "reports" / "medical" / "2027-01" / "2027_01_01.md"
    report.parent.mkdir(parents=True)
    report.write_text("# 医学每日简报｜2027-01-01\n\n### 1. [研究](https://doi.org/10.1/a)\n- **来源**：NEJM\n", encoding="utf-8")
    cover = tmp_path / "cover.png"
    cover.write_bytes(b"\x89PNG\r\n\x1a\n")
    css = Path(__file__).resolve().parents[1] / "templates" / "grace.css"

    client = WechatWorkerClient(app_id="wx1", app_secret="sec1", proxy_url=proxy)
    res = await publish_draft_box(report, report_date="2027-01-01", css_path=css, cover_path=cover, worker_client=client)
    assert res["skipped"] is True
    assert res["existing"] == ["med_old_1"]
