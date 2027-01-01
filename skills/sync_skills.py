#!/usr/bin/env python3
"""Optional manual utility to refresh the 3 retained upstream skills on demand.

Never invoked in daily CI cron runs so upstream changes cannot break publishing.
Usage:
    uv run --no-project --python 3.12 skills/sync_skills.py
"""
from __future__ import annotations

import shutil
import subprocess
import tempfile
from pathlib import Path

SKILLS_ROOT = Path(__file__).resolve().parent

REPOS = {
    "sensitive-lexicon": {
        "url": "https://github.com/konsheng/Sensitive-lexicon.git",
        "branch": "main",
    },
    "classify-speech": {
        "url": "https://github.com/cyxm/classify-speech.git",
        "branch": "master",
    },
    "sepia": {
        "url": "https://github.com/Nanako0129/sepia.git",
        "branch": "main",
    },
}


def clone_repo(url: str, branch: str, dest: Path) -> str:
    subprocess.run(
        ["git", "clone", "--depth", "1", "--branch", branch, url, str(dest)],
        check=True,
    )
    proc = subprocess.run(
        ["git", "-C", str(dest), "rev-parse", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    )
    return proc.stdout.strip()


def sync_sensitive_lexicon(src: Path, dst: Path) -> None:
    vocab_dst = dst / "Vocabulary"
    if vocab_dst.exists():
        shutil.rmtree(vocab_dst)
    vocab_dst.mkdir(parents=True, exist_ok=True)
    for name in ("LICENSE", "README.md"):
        if (src / name).exists():
            shutil.copy2(src / name, dst / name)
    for txt in sorted((src / "Vocabulary").rglob("*.txt")):
        shutil.copy2(txt, vocab_dst / txt.name)


def sync_classify_speech(src: Path, dst: Path) -> None:
    dst.mkdir(parents=True, exist_ok=True)
    for name in (
        "L0-index.md",
        "L1-categories.md",
        "L2-base-dimension.md",
        "L2-history-dimension.md",
        "L3-orthogonal.md",
        "L4-judgment.md",
        "README.md",
    ):
        if (src / name).exists():
            shutil.copy2(src / name, dst / name)


def sync_sepia(src: Path, dst: Path) -> None:
    (dst / "references" / "languages").mkdir(parents=True, exist_ok=True)
    (dst / "references" / "domains").mkdir(parents=True, exist_ok=True)
    for name in ("LICENSE", "README.md"):
        if (src / name).exists():
            shutil.copy2(src / name, dst / name)
    skill_src = src / "skills" / "sepia"
    shutil.copy2(skill_src / "SKILL.md", dst / "SKILL.md")
    for rel in (
        "references/professional-pass.md",
        "references/style-pass.md",
        "references/discourse-pass.md",
        "references/languages/zh.md",
        "references/domains/journalism.md",
        "references/domains/tech-articles.md",
    ):
        shutil.copy2(skill_src / rel, dst / rel)


def main() -> None:
    handlers = {
        "sensitive-lexicon": sync_sensitive_lexicon,
        "classify-speech": sync_classify_speech,
        "sepia": sync_sepia,
    }
    with tempfile.TemporaryDirectory(prefix="sync-skills-") as tmp:
        tmp_path = Path(tmp)
        for name, cfg in REPOS.items():
            print(f"[sync_skills] Fetching {name} ({cfg['url']}@{cfg['branch']})...")
            clone_dir = tmp_path / name
            sha = clone_repo(cfg["url"], cfg["branch"], clone_dir)
            handlers[name](clone_dir, SKILLS_ROOT / name)
            print(f"[sync_skills] Updated {name} -> {sha[:12]}")


if __name__ == "__main__":
    main()
