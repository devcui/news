from __future__ import annotations

import json
import logging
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

from medical_daily.models import MedicalCandidate

logger = logging.getLogger(__name__)

TRACKING_KEYS = {
    "fbclid", "gclid", "dclid", "msclkid", "mc_cid", "mc_eid",
    "igshid", "twclid", "yclid", "mkt_tok", "_hsenc", "_hsmi", "spm", "scm",
}
DOI_RE = re.compile(r"(?:doi\.org/|doi:\s*)(10\.\d{4,9}/[^\s?#\]]+)", re.I)
PMID_RE = re.compile(r"pubmed\.ncbi\.nlm\.nih\.gov/(\d+)", re.I)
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
    qs = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=False)
        if not k.lower().startswith("utm_") and k.lower() not in TRACKING_KEYS
    ]
    qs.sort()
    path = parsed.path.rstrip("/") or ""
    return urlunparse((parsed.scheme.lower(), host, path, "", urlencode(qs), ""))


def normalize_title(raw_title: str) -> str:
    text = unicodedata.normalize("NFKC", raw_title or "").lower()
    text = re.sub(r"['’`]", "", text)
    text = PUNCT_SPACE_RE.sub(" ", text).strip()
    return unicodedata.normalize("NFKC", text)


def extract_entity_keys(url: str, *, doi: str | None = None, pmid: str | None = None) -> list[str]:
    keys: list[str] = []
    if doi:
        clean_doi = unquote(doi).strip().removeprefix("https://doi.org/").removeprefix("http://doi.org/").removeprefix("doi:").strip().lower()
        if clean_doi:
            keys.append(f"doi:{clean_doi}")
    m = DOI_RE.search(url or "")
    if m:
        raw_doi = unquote(m.group(1)).rstrip(".,;")
        while raw_doi.endswith(")") and raw_doi.count(")") > raw_doi.count("("):
            raw_doi = raw_doi[:-1]
        k = f"doi:{raw_doi.lower()}"
        if k not in keys:
            keys.append(k)
    if pmid:
        keys.append(f"pmid:{pmid.strip()}")
    m = PMID_RE.search(url or "")
    if m:
        k = f"pmid:{m.group(1)}"
        if k not in keys:
            keys.append(k)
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


def _winner_score(item: MedicalCandidate) -> float:
    # Primary journal papers ALWAYS outrank press-release news covering the same study
    kind_bonus = 10.0 if item.kind == "paper" else 0.0
    tier_bonus = 1.5 if item.tier == 1 else (0.8 if item.tier == 2 else 0.0)
    richness = min(len(item.abstract), 2500) / 2500.0
    return kind_bonus + tier_bonus + richness + item.priority * 0.05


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
        if isinstance(rec, dict) and (rec.get("permanent") or str(rec.get("date", "")) >= cutoff):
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


class MedicalDeduplicator:
    """L1 DOI/PMID/URL -> L2 RapidFuzz/MinHash -> L3 Multilingual Embedding.

    Ensures primary whitelisted journal papers win over MedTech press releases
    that summarize the same study.
    """

    def __init__(
        self,
        history: list[dict[str, Any]],
        *,
        cfg: dict[str, Any] | None = None,
        embed_fn: EmbedFn | None = None,
    ) -> None:
        cfg = cfg or {}
        self.minhash_threshold = float(cfg.get("minhash_threshold", 0.72))
        self.minhash_num_perm = int(cfg.get("minhash_num_perm", 64))
        self.rapidfuzz_threshold = float(cfg.get("rapidfuzz_threshold", 88.0))
        self.rapidfuzz_min_len = int(cfg.get("rapidfuzz_min_title_len", 12))
        self.semantic_cross_day = float(cfg.get("semantic_cross_day_threshold", 0.85))
        self.semantic_same_day = float(cfg.get("semantic_same_day_threshold", 0.83))
        self.embedding_model = str(
            cfg.get("embedding_model", "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2")
        )
        self._embed_fn = embed_fn

        self.seen_keys: set[str] = set()
        self.hist_titles: list[str] = []
        self.hist_mhs: list[MinHash] = []
        self.hist_texts: list[str] = []
        for rec in history:
            for k in rec.get("keys") or []:
                self.seen_keys.add(str(k))
            t = str(rec.get("title") or "")
            nt = normalize_title(t)
            if nt:
                self.hist_titles.append(nt)
                self.hist_mhs.append(build_minhash(nt, self.minhash_num_perm))
                self.hist_texts.append(f"{t}\n{str(rec.get('summary') or '')[:350]}")

    def _is_lexical_dup(self, nt: str, mh: MinHash, ref_titles: Sequence[str], ref_mhs: Sequence[MinHash]) -> bool:
        if len(nt) < self.rapidfuzz_min_len:
            return False
        for rt, rmh in zip(ref_titles, ref_mhs):
            if len(rt) < self.rapidfuzz_min_len:
                continue
            if nt == rt or mh.jaccard(rmh) >= self.minhash_threshold or fuzz.token_set_ratio(nt, rt) >= self.rapidfuzz_threshold:
                return True
        return False

    def dedupe(self, candidates: list[MedicalCandidate], *, use_embeddings: bool = True) -> list[MedicalCandidate]:
        survivors: list[tuple[MedicalCandidate, list[str], str, MinHash]] = []
        for item in candidates:
            keys = extract_entity_keys(item.url, doi=item.doi, pmid=item.pmid)
            if any(k in self.seen_keys for k in keys):
                continue
            nt = normalize_title(item.title)
            mh = build_minhash(nt, self.minhash_num_perm)
            if self._is_lexical_dup(nt, mh, self.hist_titles, self.hist_mhs):
                continue
            survivors.append((item, keys, nt, mh))

        # Sort so papers outrank news press releases of the same study
        survivors.sort(key=lambda t: _winner_score(t[0]), reverse=True)

        accepted: list[MedicalCandidate] = []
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
            cand_texts = [f"{c.title}\n{c.abstract[:350]}" for c in accepted]
            cand_vecs = embed_fn(cand_texts)
            if cand_vecs.size == 0:
                return accepted
            cn = np.linalg.norm(cand_vecs, axis=1, keepdims=True)
            cand_vecs = cand_vecs / np.where(cn == 0, 1.0, cn)

            keep = [True] * len(accepted)
            if self.hist_texts:
                hist_vecs = embed_fn(self.hist_texts)
                hn = np.linalg.norm(hist_vecs, axis=1, keepdims=True)
                hist_vecs = hist_vecs / np.where(hn == 0, 1.0, hn)
                max_sims = (cand_vecs @ hist_vecs.T).max(axis=1)
                for idx, sim in enumerate(max_sims):
                    if float(sim) >= self.semantic_cross_day:
                        keep[idx] = False

            final: list[MedicalCandidate] = []
            final_vecs: list[np.ndarray] = []
            for idx, item in enumerate(accepted):
                if not keep[idx]:
                    continue
                v = cand_vecs[idx]
                if any(float(np.dot(v, pv)) >= self.semantic_same_day for pv in final_vecs):
                    continue
                final.append(item)
                final_vecs.append(v)
            return final
        except Exception as exc:
            logger.warning("Medical semantic dedupe failed (%s); keeping L1+L2 results", exc)
            return accepted
