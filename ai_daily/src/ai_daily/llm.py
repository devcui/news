from __future__ import annotations

import json
import logging
import os
import re
from typing import Any

import httpx
from openai import APIConnectionError, APIStatusError, APITimeoutError, AsyncOpenAI
from tenacity import retry, retry_if_exception, stop_after_attempt, wait_exponential

logger = logging.getLogger(__name__)


def _is_retryable_llm_error(exc: BaseException) -> bool:
    if isinstance(exc, (httpx.TransportError, APIConnectionError, APITimeoutError)):
        return True
    if isinstance(exc, APIStatusError):
        return exc.status_code >= 500 or exc.status_code == 429
    if isinstance(exc, httpx.HTTPStatusError):
        return exc.response.status_code >= 500 or exc.response.status_code == 429
    return False


class ContentRefusedError(RuntimeError):
    """Raised when the LLM refuses a request due to safety/content policy."""


def extract_json_object(text: str) -> dict[str, Any]:
    raw = text.strip().lstrip("\ufeff")
    m = re.match(r"^```(?:json)?\s*\n([\s\S]*?)\n```\s*$", raw, re.I)
    if m:
        raw = m.group(1).strip()
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    start = raw.find("{")
    end = raw.rfind("}")
    if start >= 0 and end > start:
        parsed = json.loads(raw[start : end + 1])
        if isinstance(parsed, dict):
            return parsed
    raise ValueError("Model response did not contain a valid JSON object")


def _looks_like_refusal(text: str) -> bool:
    low = text.lower()
    return any(
        tok in low
        for tok in (
            "content_refused",
            "content_filter",
            "content exists risk",
            "safety policy",
            "i cannot fulfill",
            "i can't fulfill",
            "无法回答",
            "无法生成",
        )
    )


class DeepSeekClient:
    """Async DeepSeek client using OpenAI SDK with automatic Anthropic endpoint fallback.

    Reads DEEPSEEK_API_KEY (or DSH_TOKEN). Automatically switches to DeepSeek's
    Anthropic-compatible /anthropic/v1/messages endpoint if the OpenAI route
    rejects the token or model with HTTP 401/403/404.
    """

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        model: str | None = None,
        timeout: float = 120.0,
    ) -> None:
        self.api_key = (api_key or os.getenv("DEEPSEEK_API_KEY") or os.getenv("DSH_TOKEN") or "").strip()
        self.base_url = (base_url or os.getenv("DEEPSEEK_BASE_URL") or "https://api.deepseek.com").rstrip("/")
        self.model = (model or os.getenv("DEEPSEEK_MODEL") or "deepseek-chat").strip()
        self.timeout = timeout
        self._mode: str = "openai"
        self._anthropic_model: str = os.getenv("DEEPSEEK_ANTHROPIC_MODEL") or self.model
        self._openai: AsyncOpenAI | None = None
        if self.api_key and not self.base_url.endswith("/anthropic"):
            self._openai = AsyncOpenAI(api_key=self.api_key, base_url=self.base_url, timeout=timeout)
        elif self.base_url.endswith("/anthropic"):
            self._mode = "anthropic"

    @property
    def configured(self) -> bool:
        return bool(self.api_key)

    async def complete_json(
        self,
        system: str,
        user: str,
        *,
        temperature: float = 0.3,
        max_tokens: int = 4096,
    ) -> dict[str, Any]:
        if not self.api_key:
            raise RuntimeError("Missing DEEPSEEK_API_KEY / DSH_TOKEN environment variable")

        if self._mode == "openai" and self._openai is not None:
            try:
                return await self._call_openai(system, user, temperature=temperature, max_tokens=max_tokens)
            except APIStatusError as exc:
                if exc.status_code in (401, 403, 404):
                    logger.warning(
                        "OpenAI endpoint returned HTTP %s; trying Anthropic-compatible DeepSeek fallback",
                        exc.status_code,
                    )
                    result = await self._call_anthropic_with_fallback(system, user, max_tokens=max_tokens)
                    self._mode = "anthropic"
                    return result
                if exc.status_code == 400 and _looks_like_refusal(str(exc)):
                    raise ContentRefusedError(str(exc)) from exc
                raise

        return await self._call_anthropic_with_fallback(system, user, max_tokens=max_tokens)

    @retry(
        reraise=True,
        stop=stop_after_attempt(2),
        wait=wait_exponential(multiplier=1.0, min=1.0, max=4.0),
        retry=retry_if_exception(_is_retryable_llm_error),
    )
    async def _call_openai(
        self,
        system: str,
        user: str,
        *,
        temperature: float,
        max_tokens: int,
    ) -> dict[str, Any]:
        assert self._openai is not None
        resp = await self._openai.chat.completions.create(
            model=self.model,
            messages=[
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            response_format={"type": "json_object"},
            temperature=temperature,
            max_tokens=max_tokens,
        )
        choice = resp.choices[0]
        if choice.finish_reason == "content_filter":
            raise ContentRefusedError("DeepSeek content_filter triggered")
        content = choice.message.content or ""
        if not content.strip():
            raise ValueError("Empty completion from DeepSeek OpenAI endpoint")
        if _looks_like_refusal(content) and "{" not in content:
            raise ContentRefusedError(content[:200])
        return extract_json_object(content)

    @retry(
        reraise=True,
        stop=stop_after_attempt(2),
        wait=wait_exponential(multiplier=1.0, min=1.0, max=4.0),
        retry=retry_if_exception(_is_retryable_llm_error),
    )
    async def _call_anthropic_with_fallback(
        self,
        system: str,
        user: str,
        *,
        max_tokens: int,
    ) -> dict[str, Any]:
        base = self.base_url if self.base_url.endswith("/anthropic") else f"{self.base_url}/anthropic"
        endpoint = f"{base}/v1/messages"
        candidates = list(dict.fromkeys([self._anthropic_model, "deepseek-chat", "deepseek-flash"]))
        last_exc: Exception | None = None
        async with httpx.AsyncClient(timeout=self.timeout) as client:
            for model in candidates:
                payload = {
                    "model": model,
                    "max_tokens": max_tokens,
                    "system": system,
                    "messages": [{"role": "user", "content": user}],
                }
                headers = {
                    "x-api-key": self.api_key,
                    "anthropic-version": "2023-06-01",
                    "content-type": "application/json",
                }
                resp = await client.post(endpoint, json=payload, headers=headers)
                if resp.status_code == 400 and _looks_like_refusal(resp.text):
                    raise ContentRefusedError(resp.text[:300])
                if resp.status_code in (400, 404) and "model" in resp.text.lower():
                    last_exc = RuntimeError(f"Model {model} rejected: HTTP {resp.status_code}")
                    continue
                resp.raise_for_status()
                data = resp.json()
                blocks = data.get("content") or []
                text = "\n".join(b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text")
                if data.get("stop_reason") == "refusal" or (_looks_like_refusal(text) and "{" not in text):
                    raise ContentRefusedError(text[:200] or "refusal")
                self._anthropic_model = model
                return extract_json_object(text)
        raise last_exc or RuntimeError("All Anthropic-compatible DeepSeek fallback models failed")
