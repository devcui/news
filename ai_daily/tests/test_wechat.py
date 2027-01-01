from __future__ import annotations

import json
from pathlib import Path

import httpx
import respx

from ai_daily.wechat import (
    WechatWorkerClient,
    build_articles,
    publish_draft_box,
    render_markdown_chunk,
)


def test_render_markdown_chunk_inlines_css_and_footnotes():
    css = Path(__file__).resolve().parents[1] / "templates" / "tech.css"
    md = "## 一、前沿动态\n\n1. [测试新闻](https://example.com/a)\n正文内容说明。"
    html = render_markdown_chunk(md, css.read_text(encoding="utf-8"))
    assert "style=" in html
    assert 'class="' not in html
    assert "参考链接" in html
    assert "https://example.com/a" in html
    assert "<sup" in html


def test_build_articles_splits_under_limit():
    css = (Path(__file__).resolve().parents[1] / "templates" / "tech.css").read_text(encoding="utf-8")
    blocks = ["# AI 每日简报｜2027-01-01", "## 一、前沿动态"]
    for i in range(45):
        blocks.append(f"{i+1}. [新闻条目 {i+1}](https://example.com/news/{i+1})\n" + ("详细中文事实描述内容。" * 25))
    md = "\n\n".join(blocks)
    articles = build_articles(md, report_date="2027-01-01", css_text=css, max_html_chars=18000)
    assert len(articles) >= 2
    for art in articles:
        assert len(art["content"]) < 20000
        assert art["author"] == "小崔"
        assert art["content_source_url"].endswith("reports/2027-01/2027_01_01.md")


@respx.mock
async def test_worker_dedupe_and_overwrite(tmp_path):
    proxy = "https://worker.example.com"
    calls: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        calls.append(body)
        url = body["url"]
        if "stable_token" in url:
            return httpx.Response(200, json={"access_token": "tok_secret_123"})
        if "draft/batchget" in url:
            return httpx.Response(
                200,
                json={
                    "item": [
                        {
                            "media_id": "old_draft_1",
                            "content": {"news_item": [{"title": "AI 每日简报｜2027-01-01（1/2）"}]},
                        }
                    ]
                },
            )
        if "draft/delete" in url:
            return httpx.Response(200, json={"errcode": 0})
        if "add_material" in url:
            assert body["method"] == "UPLOAD"
            assert body["fileData"]
            return httpx.Response(200, json={"media_id": "thumb_99"})
        if "draft/add" in url:
            return httpx.Response(200, json={"media_id": "new_draft_2"})
        return httpx.Response(404, json={"errcode": 404})

    respx.post(proxy).mock(side_effect=handler)

    report = tmp_path / "reports" / "2027-01" / "2027_01_01.md"
    report.parent.mkdir(parents=True)
    report.write_text("# AI 每日简报｜2027-01-01\n\n## 一、前沿动态\n\n1. [示例](https://example.com/1)\n正文。\n", encoding="utf-8")
    cover = tmp_path / "cover.jpg"
    cover.write_bytes(b"\xff\xd8\xff\xe0testjpeg")
    css = Path(__file__).resolve().parents[1] / "templates" / "tech.css"

    # Without overwrite: skips duplicate
    client = WechatWorkerClient(app_id="wx1", app_secret="sec1", proxy_url=proxy)
    r1 = await publish_draft_box(report, report_date="2027-01-01", css_path=css, cover_path=cover, overwrite_draft=False, worker_client=client)
    assert r1["skipped"] is True

    # With overwrite: deletes old draft, uploads cover, adds new draft
    calls.clear()
    r2 = await publish_draft_box(report, report_date="2027-01-01", css_path=css, cover_path=cover, overwrite_draft=True, worker_client=client)
    assert r2["skipped"] is False
    assert r2["media_ids"] == ["new_draft_2"]
    assert any("draft/delete" in c["url"] for c in calls)
    assert any("add_material" in c["url"] for c in calls)
    assert any("draft/add" in c["url"] for c in calls)
