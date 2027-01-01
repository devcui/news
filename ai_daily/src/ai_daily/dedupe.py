from __future__ import annotations

import json
import logging
import math
import os
import re
import unicodedata
from datetime import date, timedelta
from pathlib import Path
from typing import Any, Callable, Sequence
from urllib.parse import parse_qsl, unquote, urlencode, urlparse, urlunparse

import numpy as np
from datasketch import MinHash
from rapidfuzz import fuzz

from ai_daily.models import RawCandidate, VulnCandidate

logger = logging.getLogger(__name__)

TRACKING_PREFIXES = ("utm_",)
TRACKING_KEYS = {
    "fbclid", "gclid", "dclid", "msclkid", "mc_cid", "mc_eid",
    "igshid", "twclid", "yclid", "mkt_tok", "_hsenc", "_hsmi", "spm", "scm",
}
ARXIV_RE = re.compile(
    r"arxiv\.org/(?:abs|pdf|html)/([0-9]{4}\.[0-9]{4,5}|[a-z-]+(?:\.[a-z]{2})?/[0-9]{7})(?:v\d+)?(?:\.pdf)?",
    re.I,
)
HF_PAPER_RE = re.compile(r"(?:huggingface\.co|hf\.co)/papers/([0-9]{4}\.[0-9]{4,5})(?:v\d+)?", re.I)
DOI_RE = re.compile(r"(?:doi\.org/|doi:\s*)(10\.\d{4,9}/[^\s?#\]]+)", re.I)
PMID_RE = re.compile(r"pubmed\.ncbi\.nlm\.nih\.gov/(\d+)", re.I)
CVE_RE = re.compile(r"(CVE-\d{4}-\d{4,})", re.I)
GHSA_RE = re.compile(r"(GHSA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})", re.I)
GITHUB_RE = re.compile(r"github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)", re.I)
GITHUB_RESERVED = {
    "about", "collections", "codespaces", "enterprise", "events", "explore",
    "features", "issues", "login", "marketplace", "orgs", "pricing", "pulls",
    "readme", "search", "security", "settings", "signup", "sponsors", "topics", "trending",
}
MEDIA_PREFIX_RE = re.compile(r"^(?:\[[^\]]{1,16}\]|【[^】]{1,16}】)\s*")
MEDIA_SUFFIX_RE = re.compile(r"\s*[-|｜–—]\s*(?:techcrunch|the verge|ars technica|mit technology review|hacker news|量子位|爱范儿|雷峰网|钛媒体|zdnet.*|itmedia.*|ainow)\s*$", re.I)
PUNCT_SPACE_RE = re.compile(r"[\s\W_]+", re.UNICODE)

EmbedFn = Callable[[list[str]], np.ndarray]


def normalize_url(raw_url: str) -> str:
    try:
        parsed = urlparse(raw_url.strip())
    except Exception:
        return ""
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return ""
    host = parsed.netloc.lower().removeprefix("www.").rstrip(".")
    if not host:
        return ""
    qs = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=False)
        if not k.lower().startswith(TRACKING_PREFIXES) and k.lower() not in TRACKING_KEYS
    ]
    qs.sort()
    path = parsed.path.rstrip("/") or ""
    return urlunparse((parsed.scheme.lower(), host, path, "", urlencode(qs), ""))


def normalize_title(raw_title: str) -> str:
    text = unicodedata.normalize("NFKC", raw_title or "").strip()
    text = MEDIA_PREFIX_RE.sub("", text)
    text = MEDIA_SUFFIX_RE.sub("", text)
    text = text.lower()
    text = re.sub(r"['’`]", "", text)
    text = PUNCT_SPACE_RE.sub(" ", text).strip()
    return unicodedata.normalize("NFKC", text)


def extract_entity_keys(url: str, title: str = "", cve_id: str | None = None, ghsa_id: str | None = None) -> list[str]:
    keys: list[str] = []
    for m in (ARXIV_RE.search(url or ""), HF_PAPER_RE.search(url or "")):
        if m:
            keys.append(f"arxiv:{m.group(1).lower()}")
    m = DOI_RE.search(url or "")
    if m:
        raw_doi = unquote(m.group(1)).rstrip(".,;")
        while raw_doi.endswith(")") and raw_doi.count(")") > raw_doi.count("("):
            raw_doi = raw_doi[:-1]
        keys.append(f"doi:{raw_doi.lower()}")
    m = PMID_RE.search(url or "")
    if m:
        keys.append(f"pmid:{m.group(1)}")
    if cve_id:
        keys.append(f"cve:{cve_id.upper()}")
    if ghsa_id:
        keys.append(f"ghsa:{ghsa_id.upper()}")
    for pat, prefix in ((CVE_RE, "cve"), (GHSA_RE, "ghsa")):
        for hit in pat.findall(f"{title} {url}"):
            k = f"{prefix}:{hit.upper()}"
            if k not in keys:
                keys.append(k)
    m = GITHUB_RE.search(url or "")
    if m and "/advisories/" not in (url or "").lower():
        owner, repo = m.group(1).lower(), m.group(2).lower().removesuffix(".git")
        if owner not in GITHUB_RESERVED:
            keys.append(f"github:{owner}/{repo}")
    nu = normalize_url(url)
    if nu:
        keys.append(f"url:{nu}")
    return list(dict.fromkeys(keys))


def build_minhash(text: str, num_perm: int = 64) -> MinHash:
    mh = MinHash(num_perm=num_perm)
    norm = normalize_title(text).replace(" ", "")
    if len(norm) < 3:
        if norm:
            mh.update(norm.encode("utf-8"))
        return mh
    for i in range(len(norm) - 2):
        mh.update(norm[i : i + 3].encode("utf-8"))
    return mh


def _authority_score(item: RawCandidate, authority_map: dict[str, float]) -> float:
    base = authority_map.get(item.source_kind, 0.72)
    if item.kind == "paper":
        base = max(base, 0.96)
    richness = min(len(item.summary), 2000) / 2000.0 * 0.25
    heat_bonus = math.log1p(max(0.0, item.heat + item.comments * 1.5 + item.hf_upvotes * 2.0)) / 10.0 * 0.15
    return base + richness + heat_bonus


def load_history(path: Path, report_date: date, window_days: int = 30) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    cutoff = (report_date - timedelta(days=window_days)).isoformat()
    records: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, dict):
            continue
        # Keep permanent records (papers, vulns) and news/github inside rolling window
        if rec.get("permanent") or str(rec.get("date", "")) >= cutoff:
            records.append(rec)
    return records


def save_history(path: Path, records: list[dict[str, Any]], report_date: date, window_days: int = 30) -> None:
    cutoff = (report_date - timedelta(days=window_days)).isoformat()
    kept = [r for r in records if r.get("permanent") or str(r.get("date", "")) >= cutoff]
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8", newline="\n") as f:
        for rec in kept:
            f.write(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n")
    tmp.replace(path)


def make_fastembed_fn(model_name: str, cache_dir: str | None = None) -> EmbedFn | None:
    try:
        from fastembed import TextEmbedding

        cache = cache_dir or os.getenv("FASTEMBED_CACHE_PATH") or None
        embedder = TextEmbedding(model_name=model_name, cache_dir=cache)

        def _embed(texts: list[str]) -> np.ndarray:
            if not texts:
                return np.zeros((0, 0), dtype=np.float32)
            vecs = np.asarray(list(embedder.embed(texts)), dtype=np.float32)
            norms = np.linalg.norm(vecs, axis=1, keepdims=True)
            norms = np.where(norms == 0, 1.0, norms)
            return vecs / norms

        return _embed
    except Exception as exc:
        logger.warning("FastEmbed unavailable (%s); continuing with L1+L2 dedupe", exc)
        return None


class ThreeLayerDeduplicator:
    """L1 Entity ID -> L2 RapidFuzz/MinHash -> L3 Multilingual Embedding Clustering."""

    def __init__(
        self,
        history: list[dict[str, Any]],
        *,
        cfg: dict[str, Any] | None = None,
        authority_map: dict[str, float] | None = None,
        embed_fn: EmbedFn | None = None,
    ) -> None:
        cfg = cfg or {}
        self.history = history
        self.minhash_threshold = float(cfg.get("minhash_threshold", 0.72))
        self.minhash_num_perm = int(cfg.get("minhash_num_perm", 64))
        self.rapidfuzz_threshold = float(cfg.get("rapidfuzz_threshold", 88.0))
        self.rapidfuzz_min_len = int(cfg.get("rapidfuzz_min_title_len", 12))
        self.semantic_cross_day = float(cfg.get("semantic_cross_day_threshold", 0.86))
        self.semantic_same_day = float(cfg.get("semantic_same_day_threshold", 0.84))
        self.embedding_model = str(
            cfg.get("embedding_model", "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2")
        )
        self.authority_map = authority_map or {"lab": 1.0, "paper": 1.0, "newsletter": 0.88, "media": 0.85, "blog": 0.82, "forum": 0.70}
        self._embed_fn = embed_fn

        self.seen_keys: set[str] = set()
        self.hist_titles: list[str] = []
        self.hist_minhashes: list[MinHash] = []
        self.hist_texts: list[str] = []
        for rec in history:
            for k in rec.get("keys") or []:
                self.seen_keys.add(str(k))
            t = str(rec.get("title") or "")
            nt = normalize_title(t)
            if nt:
                self.hist_titles.append(nt)
                self.hist_minhashes.append(build_minhash(nt, self.minhash_num_perm))
                self.hist_texts.append(f"{t}\n{str(rec.get('summary') or '')[:350]}")

    def _is_lexical_dup(self, title_norm: str, mh: MinHash, ref_titles: Sequence[str], ref_mhs: Sequence[MinHash]) -> bool:
        if not title_norm or len(title_norm) < self.rapidfuzz_min_len:
            return False
        for rt, rmh in zip(ref_titles, ref_mhs):
            if len(rt) < self.rapidfuzz_min_len:
                continue
            if title_norm == rt:
                return True
            if mh.jaccard(rmh) >= self.minhash_threshold:
                return True
            if fuzz.token_set_ratio(title_norm, rt) >= self.rapidfuzz_threshold:
                return True
        return False

    def dedupe_candidates(self, candidates: list[RawCandidate], *, use_embeddings: bool = True) -> list[RawCandidate]:
        # L1 + L2 against history first, then sort best-first so winner survives intra-day dedupe
        survivors: list[tuple[RawCandidate, list[str], str, MinHash]] = []
        for item in candidates:
            keys = extract_entity_keys(item.url, item.title)
            if any(k in self.seen_keys for k in keys):
                continue
            nt = normalize_title(item.title)
            mh = build_minhash(nt, self.minhash_num_perm)
            if self._is_lexical_dup(nt, mh, self.hist_titles, self.hist_minhashes):
                continue
            survivors.append((item, keys, nt, mh))

        survivors.sort(key=lambda tup: _authority_score(tup[0], self.authority_map), reverse=True)

        # Intra-day L1 + L2
        accepted: list[RawCandidate] = []
        acc_keys: set[str] = set()
        acc_titles: list[str] = []
        acc_mhs: list[MinHash] = []
        for item, keys, nt, mh in survivors:
            if any(k in acc_keys for k in keys):
                continue
            if self._is_lexical_dup(nt, mh, acc_titles, acc_mhs):
                continue
            accepted.append(item)
            acc_keys.update(keys)
            if nt:
                acc_titles.append(nt)
                acc_mhs.append(mh)

        if not use_embeddings or not accepted:
            return accepted

        embed_fn = self._embed_fn or make_fastembed_fn(self.embedding_model)
        if embed_fn is None:
            return accepted

        try:
            cand_texts = [f"{c.title}\n{c.summary[:350]}" for c in accepted]
            cand_vecs = embed_fn(cand_texts)
            if cand_vecs.size == 0:
                return accepted

            # Normalize defensively in case custom embed_fn didn't normalize
            cnorms = np.linalg.norm(cand_vecs, axis=1, keepdims=True)
            cand_vecs = cand_vecs / np.where(cnorms == 0, 1.0, cnorms)

            # L3 cross-day against history
            keep_mask = [True] * len(accepted)
            if self.hist_texts:
                hist_vecs = embed_fn(self.hist_texts)
                hnorms = np.linalg.norm(hist_vecs, axis=1, keepdims=True)
                hist_vecs = hist_vecs / np.where(hnorms == 0, 1.0, hnorms)
                sims = cand_vecs @ hist_vecs.T
                max_sims = sims.max(axis=1)
                for idx, sim in enumerate(max_sims):
                    if float(sim) >= self.semantic_cross_day:
                        keep_mask[idx] = False

            # L3 intra-day greedy clustering (accepted is already sorted best-first!)
            final: list[RawCandidate] = []
            final_vecs: list[np.ndarray] = []
            for idx, item in enumerate(accepted):
                if not keep_mask[idx]:
                    continue
                vec = cand_vecs[idx]
                is_dup = False
                for prev in final_vecs:
                    if float(np.dot(vec, prev)) >= self.semantic_same_day:
                        is_dup = True
                        break
                if not is_dup:
                    final.append(item)
                    final_vecs.append(vec)
            return final
        except Exception as exc:
            logger.warning("Semantic dedupe step failed (%s); keeping L1+L2 results", exc)
            return accepted

    def dedupe_vulns(self, vulns: list[VulnCandidate]) -> list[VulnCandidate]:
        kept: list[VulnCandidate] = []
        run_keys: set[str] = set()
        for v in vulns:
            keys = extract_entity_keys(v.url, v.title, cve_id=v.cve_id, ghsa_id=v.ghsa_id)
            if any(k in self.seen_keys or k in run_keys for k in keys):
                continue
            kept.append(v)
            run_keys.update(keys)
        return kept


def make_history_entries_from_report(
    report_date: str,
    frontier: Sequence[tuple[RawCandidate, str, str]],
    papers: Sequence[tuple[RawCandidate, str, str]],
    github_items: Sequence[tuple[RawCandidate, str]],
    vulns: Sequence[tuple[VulnCandidate, str, str]],
) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    for raw, title_zh, summary_zh in frontier:
        records.append({
            "date": report_date,
            "kind": "news",
            "permanent": False,
            "keys": extract_entity_keys(raw.url, raw.title),
            "title": title_zh or raw.title,
            "summary": (summary_zh or raw.summary)[:400],
        })
    for raw, title_zh, summary_zh in papers:
        records.append({
            "date": report_date,
            "kind": "paper",
            "permanent": True,
            "keys": extract_entity_keys(raw.url, raw.title),
            "title": title_zh or raw.title,
            "summary": (summary_zh or raw.summary)[:400],
        })
    for raw, summary_zh in github_items:
        records.append({
            "date": report_date,
            "kind": "github",
            "permanent": False,
            "keys": extract_entity_keys(raw.url, raw.full_name or raw.title),
            "title": raw.full_name or raw.title,
            "summary": (summary_zh or raw.summary)[:400],
        })
    for v, title_zh, what_zh in vulns:
        records.append({
            "date": report_date,
            "kind": "vuln",
            "permanent": True,
            "keys": extract_entity_keys(v.url, v.title, cve_id=v.cve_id, ghsa_id=v.ghsa_id),
            "title": title_zh or v.title,
            "summary": (what_zh or v.summary)[:400],
        })
    return records
