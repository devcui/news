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

# Silence jieba's verbose startup banner
jieba.setLogLevel(logging.ERROR)


class JsonJudge(Protocol):
    async def complete_json(self, system: str, user: str, *, temperature: float = 0.0) -> dict[str, Any]: ...


@dataclass
class LexiconHit:
    term: str
    bucket: str  # "immediate_drop" | "strict" | "context"
    files: list[str] = field(default_factory=list)


def _is_ascii_word_char(ch: str) -> bool:
    return ch.isascii() and (ch.isalnum() or ch == "_")


def _load_bucket_terms(vocab_dir: Path, file_names: Sequence[str]) -> dict[str, list[str]]:
    term_files: dict[str, list[str]] = {}
    for fname in file_names:
        fpath = vocab_dir / fname
        if not fpath.exists():
            logger.warning("Lexicon file not found (skipped): %s", fpath)
            continue
        for raw_line in fpath.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw_line.lstrip("\ufeff").strip()
            # Critical: skip blanks and comment lines (e.g. `# 微信输入法内置词库`)
            if not line or line.startswith("#"):
                continue
            norm = unicodedata.normalize("NFC", line).lower()
            term_files.setdefault(norm, [])
            if fname not in term_files[norm]:
                term_files[norm].append(fname)
    return term_files


def _build_jieba_word_spans(text_lower: str) -> list[tuple[int, int]]:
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


class LexiconModerator:
    """Rust Aho-Corasick + jieba word-boundary scanner + classify-speech L2 context judge."""

    def __init__(self, repo_root: Path, cfg: dict[str, Any]) -> None:
        self.repo_root = repo_root
        self.cfg = cfg
        self.vocab_dir = repo_root / str(cfg.get("lexicon_dir", "skills/sensitive-lexicon/Vocabulary"))
        self.classify_dir = repo_root / str(cfg.get("classify_speech_dir", "skills/classify-speech"))
        self.max_jieba_term_len = int(cfg.get("max_jieba_boundary_term_len", 3))
        self.batch_size = int(cfg.get("max_items_per_judge_batch", 10))

        imm = _load_bucket_terms(self.vocab_dir, cfg.get("immediate_drop_files") or [])
        strict = _load_bucket_terms(self.vocab_dir, cfg.get("strict_files") or [])
        context = _load_bucket_terms(self.vocab_dir, cfg.get("context_files") or [])

        # Precedence: immediate_drop > strict > context
        merged: dict[str, tuple[str, list[str]]] = {}
        for term, files in context.items():
            merged[term] = ("context", list(files))
        for term, files in strict.items():
            if term in merged:
                merged[term] = ("strict", list(dict.fromkeys(merged[term][1] + files)))
            else:
                merged[term] = ("strict", list(files))
        for term, files in imm.items():
            if term in merged:
                merged[term] = ("immediate_drop", list(dict.fromkeys(merged[term][1] + files)))
            else:
                merged[term] = ("immediate_drop", list(files))

        self.patterns: list[str] = list(merged.keys())
        self.meta: list[tuple[str, list[str]]] = [merged[p] for p in self.patterns]
        self._ac = (
            ahocorasick_rs.AhoCorasick(self.patterns, matchkind=ahocorasick_rs.MatchKind.Standard)
            if self.patterns
            else None
        )
        self._judge_system_prompt: str | None = None

    def scan_text(self, text: str, *, strict_only: bool = False) -> list[LexiconHit]:
        if not self._ac or not text:
            return []
        norm = unicodedata.normalize("NFC", text).lower()
        spans: list[tuple[int, int]] | None = None
        found: dict[str, LexiconHit] = {}
        for pat_idx, start, end in self._ac.find_matches_as_indexes(norm, overlapping=True):
            term = self.patterns[pat_idx]
            bucket, files = self.meta[pat_idx]
            if strict_only and bucket not in ("immediate_drop", "strict"):
                continue
            if term.isascii():
                if bucket != "immediate_drop":
                    if start > 0 and _is_ascii_word_char(norm[start - 1]):
                        continue
                    if end < len(norm) and _is_ascii_word_char(norm[end]):
                        continue
            else:
                if len(term) <= self.max_jieba_term_len:
                    if spans is None:
                        spans = _build_jieba_word_spans(norm)
                    if _is_inside_longer_cjk_token(spans, start, end):
                        continue
            if term not in found:
                found[term] = LexiconHit(term=term, bucket=bucket, files=files)
        return list(found.values())

    def _load_judge_system_prompt(self) -> str:
        if self._judge_system_prompt is not None:
            return self._judge_system_prompt
        parts = [
            "你是中文内容合规复核员。请严格遵循以下 classify-speech 规范（尤其是 L2 语境校验与客观新闻豁免规则），"
            "逐条判断每条科技/AI/安全新闻是否适合中国互联网公开平台发布。",
            "判定原则：",
            "1. Step 1 词库预筛只是疑似线索，不是直接定罪。",
            "2. Step 2 L2 语境校验：客观报道 AI、技术、网络安全漏洞、科研论文或行业动态时，出现“网络、攻击、漏洞、招聘、兼职、病毒、模型”等普通或技术词汇，且无煽动、无违法教程、无色情低俗、无涉政违规、无诈骗引流，应判 verdict='pass'。",
            "3. 若确实涉及政治敏感违规、暴恐、涉枪涉爆制作教程、色情低俗、赌博诈骗、违法广告引流、恶意造谣或仇恨谩骂，判 verdict='drop'。",
            '4. 只输出严格 JSON：{"decisions":[{"id":"条目id","verdict":"pass"或"drop","reason":"简短中文原因"}]}。',
        ]
        for fname in ("L0-index.md", "L1-categories.md", "L2-base-dimension.md", "L4-judgment.md"):
            p = self.classify_dir / fname
            if p.exists():
                parts.append(f"\n### {fname}\n{p.read_text(encoding='utf-8').strip()}")
        self._judge_system_prompt = "\n\n".join(parts)
        return self._judge_system_prompt

    async def filter_items(
        self,
        items: Sequence[tuple[str, str]],
        judge: JsonJudge | None = None,
        *,
        strict_only: bool = False,
    ) -> tuple[set[str], set[str]]:
        """Return (kept_ids, dropped_ids) for a sequence of (item_id, text_to_scan)."""
        kept: set[str] = set()
        dropped: set[str] = set()
        flagged: list[tuple[str, str, list[LexiconHit]]] = []

        for item_id, text in items:
            hits = self.scan_text(text, strict_only=strict_only)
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
            # No LLM judge available: fail-soft for context hits, drop strict hits
            for item_id, _, hits in flagged:
                if any(h.bucket == "strict" for h in hits):
                    dropped.add(item_id)
                else:
                    kept.add(item_id)
            return kept, dropped

        system_prompt = self._load_judge_system_prompt()
        batches = [flagged[start : start + self.batch_size] for start in range(0, len(flagged), self.batch_size)]
        sem = asyncio.Semaphore(4)

        async def _judge_batch(batch: list[tuple[str, str, list[LexiconHit]]]) -> tuple[set[str], set[str]]:
            async with sem:
                payload_lines = []
                for item_id, text, hits in batch:
                    cats = sorted({f for h in hits for f in h.files})[:5]
                    buckets = sorted({h.bucket for h in hits})
                    snippet = text.replace("\n", " ")[:600]
                    payload_lines.append(
                        f"- id={item_id} | 命中类别={','.join(cats)} ({','.join(buckets)}) | 内容={snippet}"
                    )
                user_prompt = "请按 classify-speech L0-L4 规则逐条复核以下条目并返回 JSON：\n" + "\n".join(payload_lines)
                b_kept: set[str] = set()
                b_dropped: set[str] = set()
                try:
                    resp = await judge.complete_json(system_prompt, user_prompt, temperature=0.0)
                    dec_map = {
                        str(d.get("id")): str(d.get("verdict", "")).lower()
                        for d in (resp.get("decisions") or [])
                        if isinstance(d, dict)
                    }
                    for item_id, _, _ in batch:
                        if dec_map.get(item_id) == "pass":
                            b_kept.add(item_id)
                        else:
                            b_dropped.add(item_id)
                except Exception as exc:
                    logger.warning("Moderation judge failed for batch (%s); dropping flagged items silently", exc)
                    for item_id, _, _ in batch:
                        b_dropped.add(item_id)
                return b_kept, b_dropped

        for b_kept, b_dropped in await asyncio.gather(*[_judge_batch(b) for b in batches]):
            kept.update(b_kept)
            dropped.update(b_dropped)

        return kept, dropped
