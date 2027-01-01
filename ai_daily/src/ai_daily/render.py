from __future__ import annotations

import re
from pathlib import Path

from jinja2 import Environment, FileSystemLoader, select_autoescape

from ai_daily.models import DailyReportData

AI_START = "<!-- AI_REPORTS_INDEX_START -->"
AI_END = "<!-- AI_REPORTS_INDEX_END -->"
MED_START = "<!-- MEDICAL_REPORTS_INDEX_START -->"
MED_END = "<!-- MEDICAL_REPORTS_INDEX_END -->"


def render_report_markdown(data: DailyReportData, templates_dir: Path) -> str:
    env = Environment(
        loader=FileSystemLoader(str(templates_dir)),
        autoescape=select_autoescape([]),
        trim_blocks=True,
        lstrip_blocks=True,
    )
    tpl = env.get_template("report.md.j2")
    rendered = tpl.render(
        date=data.date,
        total_main=data.total_main,
        frontier=data.frontier,
        papers=data.papers,
        github_items=data.github_items,
        vulns=data.vulns,
        failed_sources=data.failed_sources,
        dropped_count=data.dropped_count,
    )
    # Normalize blank lines cleanly
    return re.sub(r"\n{3,}", "\n\n", rendered).strip() + "\n"


def _build_index_block(heading: str, report_dir: Path, rel_prefix: str, start_marker: str, end_marker: str) -> str:
    groups: dict[str, list[str]] = {}
    if report_dir.exists():
        for month_dir in sorted(report_dir.iterdir(), reverse=True):
            if not month_dir.is_dir() or not re.fullmatch(r"\d{4}-\d{2}", month_dir.name):
                continue
            files = sorted(
                (p for p in month_dir.glob("*.md") if re.fullmatch(r"\d{4}_\d{2}_\d{2}\.md", p.name)),
                reverse=True,
            )
            if files:
                groups[month_dir.name] = [f"{rel_prefix}/{month_dir.name}/{p.name}" for p in files]
    lines = [start_marker, f"## {heading}", ""]
    if not groups:
        lines.append("暂无日报")
    else:
        for month, rel_paths in groups.items():
            lines.append(f"- **{month}**")
            for rp in rel_paths:
                stem = Path(rp).stem
                lines.append(f"  - [{stem}]({rp})")
    lines.append(end_marker)
    return "\n".join(lines)


def _replace_marker_block(text: str, start: str, end: str, replacement: str) -> str:
    pattern = re.compile(re.escape(start) + r".*?" + re.escape(end), re.S)
    if pattern.search(text):
        return pattern.sub(lambda _: replacement, text, count=1)
    return text


def update_readme_indexes(repo_root: Path) -> None:
    readme = repo_root / "README.md"
    if not readme.exists():
        return
    text = readme.read_text(encoding="utf-8")
    ai_block = _build_index_block("AI 日报索引", repo_root / "reports", "reports", AI_START, AI_END)
    med_block = _build_index_block(
        "医学日报索引", repo_root / "reports" / "medical", "reports/medical", MED_START, MED_END
    )
    updated = _replace_marker_block(text, AI_START, AI_END, ai_block)
    updated = _replace_marker_block(updated, MED_START, MED_END, med_block)
    if updated != text:
        readme.write_text(updated, encoding="utf-8", newline="\n")
