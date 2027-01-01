from __future__ import annotations

import base64
import html as html_lib
import json
import logging
import os
import re
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import css_inline
import httpx
from markdown_it import MarkdownIt

logger = logging.getLogger(__name__)

DEFAULT_PROXY_URL = "https://aged-resonance-9dd8.devcui.workers.dev"
DEFAULT_AUTHOR = "小崔"
DEFAULT_REPO = "devcui/news"
DEFAULT_MAX_HTML_CHARS = 18000
HARD_MAX_HTML_CHARS = 20000
MAX_ARTICLES_PER_DRAFT = 8
WECHAT_API_BASE = "https://api.weixin.qq.com"

LINK_RE = re.compile(r"(?<!!)\[([^\]]+)\]\((https?://[^\s)]+)\)")
SECTION_RE = re.compile(r"(<section\b[^>]*>[\s\S]*</section>)", re.I)


class WechatError(RuntimeError):
    """WeChat API or proxy error with secrets redacted."""


def redact_secrets(text: str, secrets: list[str]) -> str:
    out = str(text)
    for sec in secrets:
        if sec:
            out = out.replace(sec, "[REDACTED]")
    return re.sub(r"(access_token=)[^&\s\"']+", r"\1[REDACTED]", out, flags=re.I)


def validate_proxy_url(proxy_url: str) -> str:
    parsed = urlparse(proxy_url.strip())
    if parsed.scheme != "https" or not parsed.netloc or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise WechatError("WECHAT_PROXY_URL must be a clean https:// URL.")
    return proxy_url.strip().rstrip("/")


def transform_external_footnotes(markdown: str) -> tuple[str, list[tuple[int, str, str]]]:
    footnotes: list[tuple[int, str, str]] = []
    url_map: dict[str, int] = {}

    def _repl(m: re.Match[str]) -> str:
        label, url = m.group(1).strip(), m.group(2).strip()
        if urlparse(url).netloc.lower().endswith("mp.weixin.qq.com"):
            return m.group(0)
        idx = url_map.get(url)
        if idx is None:
            idx = len(footnotes) + 1
            url_map[url] = idx
            footnotes.append((idx, label, url))
        return f"{label}⟦WECHAT_FN_{idx}⟧"

    return LINK_RE.sub(_repl, markdown), footnotes


def _inject_footnote_sups(html_text: str, footnotes: list[tuple[int, str, str]]) -> str:
    for idx, _, _ in footnotes:
        html_text = html_text.replace(f"⟦WECHAT_FN_{idx}⟧", f'<sup class="footnote-ref">[{idx}]</sup>')
    return html_text


def _render_footnotes_html(footnotes: list[tuple[int, str, str]]) -> str:
    if not footnotes:
        return ""
    items = "\n".join(
        f'<p class="footnote-item"><strong>[{idx}]</strong> {html_lib.escape(label)}: '
        f'<span class="footnote-url">{html_lib.escape(url)}</span></p>'
        for idx, label, url in footnotes
    )
    return f'<section class="footnotes-container"><div class="footnotes-title">📚 参考链接</div>{items}</section>'


def _clean_wechat_html(html_text: str) -> str:
    html_text = re.sub(r'\s+(?:class|id)="[^"]*"', "", html_text)
    html_text = re.sub(r"<ul([^>]*)>\s+", r"<ul\1>", html_text)
    html_text = re.sub(r"<ol([^>]*)>\s+", r"<ol\1>", html_text)
    html_text = re.sub(r"</li>\s+", "</li>", html_text)
    html_text = re.sub(r"\s+</ul>", "</ul>", html_text)
    html_text = re.sub(r"\s+</ol>", "</ol>", html_text)
    html_text = re.sub(r"<li>\s+", "<li>", html_text)
    html_text = re.sub(r"\s+</li>", "</li>", html_text)
    return re.sub(r"\n{3,}", "\n\n", html_text).strip()


def render_markdown_chunk(markdown: str, css_text: str) -> str:
    md_text, footnotes = transform_external_footnotes(markdown)
    md = MarkdownIt("commonmark", {"html": False}).enable(["table", "strikethrough"])
    body = _inject_footnote_sups(md.render(md_text), footnotes)
    fn_html = _render_footnotes_html(footnotes)
    full_doc = (
        f'<html><head><style>{css_text}</style></head>'
        f'<body><section class="markdown-body">{body}{fn_html}</section></body></html>'
    )
    inlined = css_inline.inline(full_doc)
    m = SECTION_RE.search(inlined)
    return _clean_wechat_html(m.group(1) if m else inlined)


def split_card_units(markdown: str) -> list[str]:
    lines = markdown.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    units: list[str] = []
    current: list[str] = []

    def _flush() -> None:
        text = "\n".join(current).strip()
        if text:
            units.append(text)
        current.clear()

    for line in lines:
        if re.match(r"^###\s+\d+\.\s+\[", line) and current:
            _flush()
        current.append(line)
    _flush()
    return units


def build_articles(
    markdown: str,
    *,
    report_date: str,
    css_text: str,
    title_base: str = "医学每日简报",
    author: str = DEFAULT_AUTHOR,
    report_url: str | None = None,
    max_html_chars: int = DEFAULT_MAX_HTML_CHARS,
) -> list[dict[str, Any]]:
    units = split_card_units(markdown)
    if not units:
        raise WechatError("Medical report is empty.")
    if report_url is None:
        repo = os.getenv("GITHUB_REPOSITORY", DEFAULT_REPO)
        ym = report_date[:7]
        fn = report_date.replace("-", "_")
        report_url = f"https://github.com/{repo}/blob/main/reports/medical/{ym}/{fn}.md"

    groups: list[list[str]] = []
    current: list[str] = []
    for unit in units:
        cand = "\n\n".join([*current, unit])
        if len(render_markdown_chunk(cand, css_text)) <= max_html_chars:
            current.append(unit)
            continue
        if current:
            groups.append(current)
            current = []
        if len(render_markdown_chunk(unit, css_text)) <= max_html_chars:
            current = [unit]
        else:
            sub: list[str] = []
            for ln in unit.split("\n"):
                test = "\n".join([*sub, ln])
                if sub and len(render_markdown_chunk(test, css_text)) > max_html_chars:
                    groups.append(["\n".join(sub)])
                    sub = [ln]
                else:
                    sub.append(ln)
            if sub:
                current = ["\n".join(sub)]
    if current:
        groups.append(current)

    total = len(groups)
    articles: list[dict[str, Any]] = []
    for idx, grp in enumerate(groups, start=1):
        html = render_markdown_chunk("\n\n".join(grp), css_text)
        if len(html) >= HARD_MAX_HTML_CHARS:
            raise WechatError(f"Article {idx}/{total} exceeds WeChat hard limit ({len(html)}).")
        title = f"{title_base}｜{report_date}" if total == 1 else f"{title_base}｜{report_date}（{idx}/{total}）"
        plain = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html)).strip()
        digest = f"{title_base} {report_date}：{plain}"[:115]
        articles.append(
            {
                "article_type": "news",
                "title": title[:32],
                "author": author[:16],
                "digest": digest,
                "content": html,
                "content_source_url": report_url,
            }
        )
    return articles


class WechatWorkerClient:
    """Standalone Cloudflare Worker proxy client matching the deployed Worker contract."""

    def __init__(
        self,
        *,
        app_id: str,
        app_secret: str,
        proxy_url: str = DEFAULT_PROXY_URL,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        if not app_id or not app_secret:
            raise WechatError("Missing WECHAT_APP_ID / WECHAT_APP_SECRET.")
        self.app_id = app_id
        self.app_secret = app_secret
        self.proxy_url = validate_proxy_url(proxy_url)
        self._secrets = [app_id, app_secret]
        self._client = http_client

    async def _forward(
        self,
        *,
        step: str,
        url: str,
        method: str = "POST",
        data: dict[str, Any] | None = None,
        file_bytes: bytes | None = None,
        file_name: str | None = None,
        mime_type: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"url": url, "method": method.upper()}
        if method.upper() == "POST":
            payload["data"] = data or {}
        elif method.upper() == "UPLOAD":
            assert file_bytes is not None
            payload["fileData"] = base64.b64encode(file_bytes).decode("ascii")
            payload["fileName"] = file_name or "cover.png"
            payload["mimeType"] = mime_type or "image/png"

        try:
            if self._client is not None:
                resp = await self._client.post(self.proxy_url, json=payload, timeout=35.0)
            else:
                async with httpx.AsyncClient() as c:
                    resp = await c.post(self.proxy_url, json=payload, timeout=35.0)
        except Exception as exc:
            raise WechatError(redact_secrets(f"{step} network error: {exc}", self._secrets)) from exc

        body = resp.json()
        if not isinstance(body, dict):
            raise WechatError(f"{step} returned invalid JSON.")
        if int(body.get("errcode") or 0) != 0:
            raise WechatError(redact_secrets(f"{step} failed (errcode={body.get('errcode')}): {body.get('errmsg', '')}", self._secrets))
        if body.get("error"):
            raise WechatError(redact_secrets(f"{step} proxy error: {body['error']}", self._secrets))
        return body

    async def get_stable_token(self) -> str:
        res = await self._forward(
            step="stable_token",
            url=f"{WECHAT_API_BASE}/cgi-bin/stable_token",
            method="POST",
            data={"grant_type": "client_credential", "appid": self.app_id, "secret": self.app_secret},
        )
        token = str(res.get("access_token") or "")
        if not token:
            raise WechatError("stable_token missing access_token.")
        self._secrets.append(token)
        return token

    async def list_drafts_by_prefix(self, token: str, title_prefix: str) -> list[str]:
        res = await self._forward(
            step="draft/batchget",
            url=f"{WECHAT_API_BASE}/cgi-bin/draft/batchget?access_token={token}",
            method="POST",
            data={"offset": 0, "count": 20, "no_content": 1},
        )
        out: list[str] = []
        for item in res.get("item") or []:
            mid = str(item.get("media_id") or "")
            ni = (item.get("content") or {}).get("news_item") or []
            if mid and ni and str(ni[0].get("title") or "").startswith(title_prefix):
                out.append(mid)
        return out

    async def delete_draft(self, token: str, media_id: str) -> None:
        await self._forward(
            step="draft/delete",
            url=f"{WECHAT_API_BASE}/cgi-bin/draft/delete?access_token={token}",
            method="POST",
            data={"media_id": media_id},
        )

    async def upload_cover(self, token: str, cover_path: Path) -> str:
        mime = "image/png" if cover_path.suffix.lower() == ".png" else "image/jpeg"
        res = await self._forward(
            step="material/add_material",
            url=f"{WECHAT_API_BASE}/cgi-bin/material/add_material?access_token={token}&type=image",
            method="UPLOAD",
            file_bytes=cover_path.read_bytes(),
            file_name=cover_path.name,
            mime_type=mime,
        )
        mid = str(res.get("media_id") or "")
        if not mid:
            raise WechatError("material/add_material missing media_id.")
        return mid

    async def add_draft(self, token: str, articles: list[dict[str, Any]], thumb_media_id: str) -> str:
        payload_articles = [{**art, "thumb_media_id": thumb_media_id} for art in articles]
        res = await self._forward(
            step="draft/add",
            url=f"{WECHAT_API_BASE}/cgi-bin/draft/add?access_token={token}",
            method="POST",
            data={"articles": payload_articles},
        )
        return str(res.get("media_id") or "")


async def publish_draft_box(
    report_path: Path,
    *,
    report_date: str,
    css_path: Path,
    cover_path: Path,
    dry_run: bool = False,
    overwrite_draft: bool = False,
    dry_run_dir: Path | None = None,
    worker_client: WechatWorkerClient | None = None,
) -> dict[str, Any]:
    markdown = report_path.read_text(encoding="utf-8")
    css_text = css_path.read_text(encoding="utf-8")
    articles = build_articles(markdown, report_date=report_date, css_text=css_text)
    batches = [articles[i : i + MAX_ARTICLES_PER_DRAFT] for i in range(0, len(articles), MAX_ARTICLES_PER_DRAFT)]

    if dry_run:
        out_dir = dry_run_dir or (report_path.parents[3] / ".tmp" / "wechat-medical-dry-run")
        out_dir.mkdir(parents=True, exist_ok=True)
        manifest = []
        for idx, art in enumerate(articles, start=1):
            html_file = out_dir / f"article_{idx:02d}.html"
            html_file.write_text(art["content"], encoding="utf-8")
            manifest.append(
                {
                    "index": idx,
                    "title": art["title"],
                    "html_chars": len(art["content"]),
                    "digest_chars": len(art["digest"]),
                    "file": html_file.name,
                }
            )
        (out_dir / "manifest.json").write_text(
            json.dumps({"date": report_date, "batches": len(batches), "articles": manifest}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return {"dry_run": True, "articles": len(articles), "batches": len(batches), "out_dir": str(out_dir)}

    client = worker_client or WechatWorkerClient(
        app_id=os.getenv("WECHAT_APP_ID", "").strip(),
        app_secret=os.getenv("WECHAT_APP_SECRET", "").strip(),
        proxy_url=os.getenv("WECHAT_PROXY_URL", DEFAULT_PROXY_URL).strip() or DEFAULT_PROXY_URL,
    )
    token = await client.get_stable_token()
    prefix = f"医学每日简报｜{report_date}"
    existing = await client.list_drafts_by_prefix(token, prefix)
    if existing and not overwrite_draft:
        logger.info("Medical drafts already exist for %s; skipping duplicate.", prefix)
        return {"skipped": True, "existing": existing, "articles": len(articles)}
    if existing and overwrite_draft:
        for mid in existing:
            await client.delete_draft(token, mid)

    thumb_id = await client.upload_cover(token, cover_path)
    media_ids = [await client.add_draft(token, b, thumb_id) for b in batches]
    return {"skipped": False, "media_ids": media_ids, "articles": len(articles), "batches": len(batches)}
