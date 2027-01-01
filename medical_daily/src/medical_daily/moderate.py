from __future__ import annotations

import asyncio
import logging
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol, Sequence

import ahocorasick_rs
import jieba

logger = logging.getLogger(__name__)
jieba.setLogLevel(logging.ERROR)


class JsonJudge(Protocol):
    async def complete_json(self, system: str, user: str, *, temperature: float = 0.0) -> dict[str, Any]: ...


@dataclass
class LexiconHit:
    term: str
    bucket: str
    files: list[str] = field(default_factory=list)


def _is_ascii_word_char(ch: str) -> bool:
    return ch.isascii() and (ch.isalnum() or ch == "_")


def _load_bucket_terms(vocab_dir: Path, file_names: Sequence[str]) -> dict[str, list[str]]:
    term_files: dict[str, list[str]] = {}
    for fname in file_names:
        fpath = vocab_dir / fname
        if not fpath.exists():
            logger.warning("Medical lexicon file not found (skipped): %s", fpath)
            continue
        for raw_line in fpath.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw_line.lstrip("\ufeff").strip()
            if not line or line.startswith("#"):
                continue
            norm = unicodedata.normalize("NFC", line).lower()
            term_files.setdefault(norm, [])
            if fname not in term_files[norm]:
                term_files[norm].append(fname)
    return term_files


def _build_jieba_spans(text_lower: str) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    pos = 0
    for tok in jieba.lcut(text_lower):
        end = pos + len(tok)
        spans.append((pos, end))
        pos = end
    return spans


def _is_inside_longer_cjk_token(spans: list[tuple[int, int]], start: int, end: int) -> bool:
    for s, e in spans:
        if e <= start:
            continue
        if s > start:
            break
        if s <= start and e >= end and (e - s) > (end - start):
            return True
    return False


class MedicalLexiconModerator:
    """Medical-scoped AC + jieba scanner + classify-speech L2 context verification.

    Strictly limits lexicon scanning to configured political/governance/illegal-URL
    buckets so clinical, oncology, anatomical, and pharmacology terms are never
    wrongly censored.
    """

    def __init__(self, repo_root: Path, cfg: dict[str, Any]) -> None:
        self.vocab_dir = repo_root / str(cfg.get("lexicon_dir", "skills/sensitive-lexicon/Vocabulary"))
        self.classify_dir = repo_root / str(cfg.get("classify_speech_dir", "skills/classify-speech"))
        self.max_jieba_len = int(cfg.get("max_jieba_boundary_term_len", 3))
        self.batch_size = int(cfg.get("max_items_per_judge_batch", 10))

        imm = _load_bucket_terms(self.vocab_dir, cfg.get("immediate_drop_files") or [])
        strict = _load_bucket_terms(self.vocab_dir, cfg.get("strict_files") or [])
        context = _load_bucket_terms(self.vocab_dir, cfg.get("context_files") or [])

        merged: dict[str, tuple[str, list[str]]] = {}
        for term, files in context.items():
            merged[term] = ("context", list(files))
        for term, files in strict.items():
            merged[term] = ("strict", list(dict.fromkeys(merged.get(term, ("", []))[1] + files)))
        for term, files in imm.items():
            merged[term] = ("immediate_drop", list(dict.fromkeys(merged.get(term, ("", []))[1] + files)))

        self.patterns = list(merged.keys())
        self.meta = [merged[p] for p in self.patterns]
        self._ac = (
            ahocorasick_rs.AhoCorasick(self.patterns, matchkind=ahocorasick_rs.MatchKind.Standard)
            if self.patterns
            else None
        )
        self._judge_prompt: str | None = None

    def scan_text(self, text: str) -> list[LexiconHit]:
        if not self._ac or not text:
            return []
        norm = unicodedata.normalize("NFC", text).lower()
        spans: list[tuple[int, int]] | None = None
        found: dict[str, LexiconHit] = {}
        for pat_idx, start, end in self._ac.find_matches_as_indexes(norm, overlapping=True):
            term = self.patterns[pat_idx]
            bucket, files = self.meta[pat_idx]
            if term.isascii():
                if bucket != "immediate_drop":
                    if start > 0 and _is_ascii_word_char(norm[start - 1]):
                        continue
                    if end < len(norm) and _is_ascii_word_char(norm[end]):
                        continue
            else:
                if len(term) <= self.max_jieba_len:
                    if spans is None:
                        spans = _build_jieba_spans(norm)
                    if _is_inside_longer_cjk_token(spans, start, end):
                        continue
            if term not in found:
                found[term] = LexiconHit(term=term, bucket=bucket, files=files)
        return list(found.values())

    def _load_judge_prompt(self) -> str:
        if self._judge_prompt is not None:
            return self._judge_prompt
        parts = [
            "你是医学简报合规复核员。请按 classify-speech L0-L4（尤其是 L2 语境校验）审核涉政风险。",
            "医学语境保护原则：",
            "1. 疾病、药物、生殖/性健康、解剖学、肿瘤、暴力创伤、死亡、自杀等正常医学与临床科研术语一律放行（pass）。",
            "2. 仅当内容确实包含涉政违规（反对/分裂国家、攻击制度、政治谣言、贪腐煽动、非法政治组织等）时判 drop。",
            '3. 输出严格 JSON：{"decisions":[{"id":"条目id","verdict":"pass"或"drop","reason":"简短中文原因"}]}。',
        ]
        for fname in ("L0-index.md", "L1-categories.md", "L2-base-dimension.md", "L4-judgment.md"):
            p = self.classify_dir / fname
            if p.exists():
                parts.append(f"\n### {fname}\n{p.read_text(encoding='utf-8').strip()}")
        self._judge_prompt = "\n\n".join(parts)
        return self._judge_prompt

    async def filter_items(
        self,
        items: Sequence[tuple[str, str]],
        judge: JsonJudge | None = None,
    ) -> tuple[set[str], set[str]]:
        kept: set[str] = set()
        dropped: set[str] = set()
        flagged: list[tuple[str, str, list[LexiconHit]]] = []

        for item_id, text in items:
            hits = self.scan_text(text)
            if not hits:
                kept.add(item_id)
                continue
            if any(h.bucket == "immediate_drop" for h in hits):
                dropped.add(item_id)
                continue
            flagged.append((item_id, text, hits))

        if not flagged:
            return kept, dropped
        if judge is None:
            for item_id, _, _ in flagged:
                dropped.add(item_id)
            return kept, dropped

        sys_prompt = self._load_judge_prompt()
        batches = [flagged[start : start + self.batch_size] for start in range(0, len(flagged), self.batch_size)]
        sem = asyncio.Semaphore(4)

        async def _judge_batch(batch: list[tuple[str, str, list[LexiconHit]]]) -> tuple[set[str], set[str]]:
            async with sem:
                lines = [
                    f"- id={iid} | 命中类别={','.join(sorted({f for h in hits for f in h.files})[:4])} | 内容={text.replace(chr(10), ' ')[:600]}"
                    for iid, text, hits in batch
                ]
                b_kept: set[str] = set()
                b_dropped: set[str] = set()
                try:
                    resp = await judge.complete_json(sys_prompt, "请复核：\n" + "\n".join(lines), temperature=0.0)
                    dec = {
                        str(d.get("id")): str(d.get("verdict", "")).lower()
                        for d in (resp.get("decisions") or [])
                        if isinstance(d, dict)
                    }
                    for iid, _, _ in batch:
                        if dec.get(iid) == "pass":
                            b_kept.add(iid)
                        else:
                            b_dropped.add(iid)
                except Exception as exc:
                    logger.warning("Medical moderation judge error (%s); silently dropping flagged batch", exc)
                    for iid, _, _ in batch:
                        b_dropped.add(iid)
                return b_kept, b_dropped

        for b_kept, b_dropped in await asyncio.gather(*[_judge_batch(b) for b in batches]):
            kept.update(b_kept)
            dropped.update(b_dropped)
        return kept, dropped
