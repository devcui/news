from __future__ import annotations

import asyncio
import logging
from collections.abc import Sequence
from typing import Any

import httpx
from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_exponential

logger = logging.getLogger(__name__)

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7,ja;q=0.6,ko;q=0.5",
}


class TransientHttpError(RuntimeError):
    """Retryable HTTP or network error."""


def _fetch_with_curl_cffi(url: str, timeout: float, headers: dict[str, str]) -> str | None:
    try:
        from curl_cffi import requests as cffi_requests  # type: ignore[import-untyped]
    except Exception:
        return None
    try:
        resp = cffi_requests.get(
            url,
            headers=headers,
            timeout=timeout,
            impersonate="chrome131",
            allow_redirects=True,
        )
        if 200 <= resp.status_code < 300:
            return resp.text
        logger.debug("curl_cffi fallback returned HTTP %s for %s", resp.status_code, url)
    except Exception as exc:
        logger.debug("curl_cffi fallback failed for %s: %s", url, exc)
    return None


@retry(
    reraise=True,
    stop=stop_after_attempt(2),
    wait=wait_exponential(multiplier=0.5, min=0.5, max=2.0),
    retry=retry_if_exception_type((httpx.TransportError, TransientHttpError)),
)
async def _get_once(
    client: httpx.AsyncClient,
    url: str,
    timeout: float,
    headers: dict[str, str],
) -> httpx.Response:
    resp = await client.get(url, headers=headers, timeout=timeout, follow_redirects=True)
    if resp.status_code in (429, 500, 502, 503, 504):
        raise TransientHttpError(f"HTTP {resp.status_code} for {url}")
    return resp


async def fetch_text(
    client: httpx.AsyncClient,
    url: str,
    *,
    timeout: float = 12.0,
    headers: dict[str, str] | None = None,
    allow_cffi_fallback: bool = True,
) -> str:
    merged_headers = {**DEFAULT_HEADERS, **(headers or {})}
    try:
        resp = await _get_once(client, url, timeout=timeout, headers=merged_headers)
        if resp.status_code == 403 and allow_cffi_fallback:
            text = await asyncio.to_thread(_fetch_with_curl_cffi, url, timeout, merged_headers)
            if text is not None:
                return text
        resp.raise_for_status()
        return resp.text
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 403 and allow_cffi_fallback:
            text = await asyncio.to_thread(_fetch_with_curl_cffi, url, timeout, merged_headers)
            if text is not None:
                return text
        raise


async def fetch_json(
    client: httpx.AsyncClient,
    url: str,
    *,
    timeout: float = 12.0,
    headers: dict[str, str] | None = None,
    params: dict[str, Any] | Sequence[tuple[str, Any]] | None = None,
) -> Any:
    merged_headers = {
        "Accept": "application/json",
        "User-Agent": DEFAULT_HEADERS["User-Agent"],
        **(headers or {}),
    }

    @retry(
        reraise=True,
        stop=stop_after_attempt(2),
        wait=wait_exponential(multiplier=0.5, min=0.5, max=2.0),
        retry=retry_if_exception_type((httpx.TransportError, TransientHttpError)),
    )
    async def _call() -> Any:
        resp = await client.get(
            url,
            params=params,
            headers=merged_headers,
            timeout=timeout,
            follow_redirects=True,
        )
        if resp.status_code in (429, 500, 502, 503, 504):
            raise TransientHttpError(f"HTTP {resp.status_code} for {url}")
        resp.raise_for_status()
        return resp.json()

    return await _call()
