from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import re
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import yaml

from ai_daily.collect import collect_all, enrich_github_readmes
from ai_daily.dedupe import (
    ThreeLayerDeduplicator,
    load_history,
    make_history_entries_from_report,
    save_history,
)
from ai_daily.llm import DeepSeekClient
from ai_daily.moderate import LexiconModerator
from ai_daily.models import DailyReportData
from ai_daily.render import render_report_markdown, update_readme_indexes
from ai_daily.summarize import summarize_entries
from ai_daily.wechat import publish_draft_box

logger = logging.getLogger("ai_daily")


def _today_shanghai() -> str:
    return datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()


def _project_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _repo_root() -> Path:
    return _project_root().parent


def _load_yaml(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8")) or {}


def _report_path(repo_root: Path, report_date: str) -> Path:
    ym = report_date[:7]
    fn = report_date.replace("-", "_") + ".md"
    return repo_root / "reports" / ym / fn


def _infer_date_from_report(report_path: Path) -> str:
    m = re.search(r"(\d{4})_(\d{2})_(\d{2})", report_path.stem)
    if m:
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    return _today_shanghai()


def _write_github_output(key: str, value: str) -> None:
    gh_out = os.getenv("GITHUB_OUTPUT")
    if gh_out:
        with Path(gh_out).open("a", encoding="utf-8") as f:
            f.write(f"{key}={value}\n")


async def _cmd_run(args: argparse.Namespace) -> int:
    proj = _project_root()
    repo = _repo_root()
    report_date_str = args.date or _today_shanghai()
    report_date = date.fromisoformat(report_date_str)
    out_path = _report_path(repo, report_date_str)

    if out_path.exists() and not args.force:
        logger.info("Report %s already exists; skipping generation.", out_path)
        _write_github_output("published_items", "0")
        _write_github_output("report_exists", "true")
        return 0

    sources_cfg = _load_yaml(proj / "config" / "sources.yaml")
    lexicon_cfg = _load_yaml(proj / "config" / "lexicon.yaml")
    limits = sources_cfg.get("limits") or {}
    window_days = int(limits.get("dedupe_window_days", 30))

    logger.info("Collecting AI sources for %s...", report_date_str)
    collected = await collect_all(sources_cfg, report_date)
    logger.info(
        "Collected frontier=%d, papers=%d, github=%d, vulns=%d (failed=%d)",
        len(collected.frontier),
        len(collected.papers),
        len(collected.github_items),
        len(collected.vulns),
        len(collected.failed_sources),
    )

    history_path = repo / "state" / "ai" / "history.jsonl"
    history = load_history(history_path, report_date, window_days=window_days)
    if args.force:
        history = [r for r in history if str(r.get("date", "")) != report_date_str]
    deduper = ThreeLayerDeduplicator(
        history,
        cfg=sources_cfg.get("dedupe") or {},
        authority_map=(sources_cfg.get("weights") or {}).get("source_authority") or {},
    )
    use_emb = not args.no_embeddings
    clean_frontier = deduper.dedupe_candidates(collected.frontier, use_embeddings=use_emb)
    clean_papers = deduper.dedupe_candidates(collected.papers, use_embeddings=use_emb)
    clean_github = deduper.dedupe_candidates(collected.github_items, use_embeddings=False)
    clean_vulns = deduper.dedupe_vulns(collected.vulns)

    # Researcher-first soft quotas: Papers (50) -> GitHub Top 20 (20) -> Curated AI News (30)
    target_papers = int(limits.get("target_papers", 50))
    target_github = int(limits.get("target_github", limits.get("max_github_items", 20)))
    target_frontier = int(limits.get("target_frontier", 30))
    reserve_papers = int(limits.get("reserve_papers", 15))
    reserve_github = int(limits.get("reserve_github", 10))
    reserve_frontier = int(limits.get("reserve_frontier", 15))
    max_vulns = int(limits.get("max_vulns", 20))
    reserve_vulns = int(limits.get("reserve_vulns", 10))

    paper_pool = clean_papers[: target_papers + reserve_papers]
    github_pool = clean_github[: target_github + reserve_github]
    # Allow up to +20 extra frontier candidates for weekend cross-fill when arXiv has fewer new papers
    frontier_pool = clean_frontier[: target_frontier + reserve_frontier + 20]
    vuln_pool = clean_vulns[: max_vulns + reserve_vulns]

    # Enrich GitHub READMEs ONLY for fresh post-dedupe candidates
    if github_pool:
        await enrich_github_readmes(
            github_pool,
            max_chars=int(limits.get("github_readme_max_chars", 3000)),
        )

    llm = DeepSeekClient()
    moderator = LexiconModerator(repo, lexicon_cfg)

    scan_papers = [(it.id, f"{it.title}\n{it.summary}") for it in paper_pool]
    scan_gh = [(it.id, f"{it.full_name or it.title}\n{it.summary}") for it in github_pool]
    scan_frontier = [(it.id, f"{it.title}\n{it.summary}") for it in frontier_pool]
    scan_vulns = [(v.id, f"{v.title}\n{v.summary}") for v in vuln_pool]

    kept_ids, dropped_ids = await moderator.filter_items(
        [*scan_papers, *scan_gh, *scan_frontier, *scan_vulns],
        judge=llm if llm.configured else None,
    )
    dropped_count = len(dropped_ids)

    sel_papers = [it for it in paper_pool if it.id in kept_ids][:target_papers]
    sel_github = [it for it in github_pool if it.id in kept_ids][:target_github]
    paper_shortfall = max(0, target_papers - len(sel_papers))
    frontier_budget = target_frontier + min(20, paper_shortfall)
    sel_frontier = [it for it in frontier_pool if it.id in kept_ids][:frontier_budget]
    sel_vulns = [v for v in vuln_pool if v.id in kept_ids][:max_vulns]

    total_candidates = len(sel_papers) + len(sel_github) + len(sel_frontier) + len(sel_vulns)
    if total_candidates == 0:
        logger.warning("0 surviving AI items for %s; skipping report and WeChat draft.", report_date_str)
        _write_github_output("published_items", "0")
        return 0

    logger.info(
        "Summarizing papers=%d, github=%d, frontier=%d, vulns=%d (pre-dropped=%d)...",
        len(sel_papers),
        len(sel_github),
        len(sel_frontier),
        len(sel_vulns),
        dropped_count,
    )
    sum_frontier, sum_papers, sum_gh, sum_vulns = await summarize_entries(
        llm, proj.parent, sel_frontier, sel_papers, sel_github, sel_vulns
    )

    # Post-summary strict lexicon safety sweep with classify-speech L2 context review
    post_items = [
        *((x.id, f"{x.title_zh}\n{x.summary_zh}") for x in sum_frontier),
        *((x.id, f"{x.title_zh}\n{x.summary_zh}") for x in sum_papers),
        *((x.id, f"{x.full_name}\n{x.summary_zh}") for x in sum_gh),
        *((x.id, f"{x.title_zh}\n{x.what_zh}\n{x.affected_zh}\n{x.remediation_zh}") for x in sum_vulns),
    ]
    post_kept, _ = await moderator.filter_items(
        post_items,
        judge=llm if llm.configured else None,
        strict_only=True,
    )
    sum_frontier = [x for x in sum_frontier if x.id in post_kept]
    sum_papers = [x for x in sum_papers if x.id in post_kept]
    sum_gh = [x for x in sum_gh if x.id in post_kept]
    sum_vulns = [x for x in sum_vulns if x.id in post_kept]

    report_data = DailyReportData(
        date=report_date_str,
        frontier=sum_frontier,
        papers=sum_papers,
        github_items=sum_gh,
        vulns=sum_vulns,
        failed_sources=collected.failed_sources,
        dropped_count=dropped_count,
    )
    if report_data.total_items == 0:
        logger.warning("0 summarized AI items survived for %s; skipping report write.", report_date_str)
        _write_github_output("published_items", "0")
        return 0

    markdown = render_report_markdown(report_data, proj / "templates")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(markdown, encoding="utf-8", newline="\n")
    update_readme_indexes(repo)

    # Update dedupe history with actually published items
    raw_by_id = {it.id: it for it in [*sel_frontier, *sel_papers, *sel_github]}
    vuln_by_id = {v.id: v for v in sel_vulns}
    new_records = make_history_entries_from_report(
        report_date_str,
        [(raw_by_id[x.id], x.title_zh, x.summary_zh) for x in sum_frontier if x.id in raw_by_id],
        [(raw_by_id[x.id], x.title_zh, x.summary_zh) for x in sum_papers if x.id in raw_by_id],
        [(raw_by_id[x.id], x.summary_zh) for x in sum_gh if x.id in raw_by_id],
        [(vuln_by_id[x.id], x.title_zh, x.what_zh) for x in sum_vulns if x.id in vuln_by_id],
    )
    save_history(history_path, [*history, *new_records], report_date, window_days=window_days)

    logger.info("Published %s (%d main items, %d vulns).", out_path, report_data.total_main, len(sum_vulns))
    _write_github_output("published_items", str(report_data.total_items))
    _write_github_output("report_file", str(out_path.relative_to(repo)).replace("\\", "/"))
    return 0


async def _cmd_collect(args: argparse.Namespace) -> int:
    proj = _project_root()
    report_date = date.fromisoformat(args.date or _today_shanghai())
    sources_cfg = _load_yaml(proj / "config" / "sources.yaml")
    res = await collect_all(sources_cfg, report_date)
    print(json.dumps(res.model_dump(mode="json"), ensure_ascii=False, indent=2))
    return 0


async def _cmd_wechat(args: argparse.Namespace) -> int:
    proj = _project_root()
    repo = _repo_root()
    if args.report:
        rpath = Path(args.report)
        if not rpath.is_absolute():
            rpath = repo / rpath
        report_date = args.date or _infer_date_from_report(rpath)
    else:
        report_date = args.date or _today_shanghai()
        rpath = _report_path(repo, report_date)
    if not rpath.exists():
        logger.warning("Report file not found (%s); skipping WeChat upload.", rpath)
        return 0
    res = await publish_draft_box(
        rpath,
        report_date=report_date,
        css_path=proj / "templates" / "tech.css",
        cover_path=repo / "assets" / "wechat-cover.jpg",
        dry_run=args.dry_run,
        overwrite_draft=args.overwrite_draft,
    )
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def main(argv: list[str] | None = None) -> None:
    logging.basicConfig(level=logging.INFO, format="[ai-daily] %(levelname)s %(message)s")
    parser = argparse.ArgumentParser(prog="ai-daily", description="AI Daily Briefing CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_run = sub.add_parser("run", help="Collect, dedupe, moderate, summarize, render report")
    p_run.add_argument("--date", default="", help="YYYY-MM-DD (Asia/Shanghai)")
    p_run.add_argument("--force", action="store_true", help="Overwrite existing report for date")
    p_run.add_argument("--no-embeddings", action="store_true", help="Disable FastEmbed layer")

    p_col = sub.add_parser("collect", help="Run collection only and print JSON")
    p_col.add_argument("--date", default="", help="YYYY-MM-DD")

    p_wx = sub.add_parser("wechat", help="Render HTML and save to WeChat draft box")
    p_wx.add_argument("--date", default="", help="YYYY-MM-DD")
    p_wx.add_argument("--report", default="", help="Path to Markdown report")
    p_wx.add_argument("--dry-run", action="store_true", help="Render locally without network")
    p_wx.add_argument("--overwrite-draft", action="store_true", help="Delete matching existing draft first")

    args = parser.parse_args(argv)
    if args.command == "run":
        rc = asyncio.run(_cmd_run(args))
    elif args.command == "collect":
        rc = asyncio.run(_cmd_collect(args))
    elif args.command == "wechat":
        rc = asyncio.run(_cmd_wechat(args))
    else:
        rc = 2
    raise SystemExit(rc)


if __name__ == "__main__":
    main()
