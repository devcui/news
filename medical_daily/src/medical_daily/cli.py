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

from medical_daily.collect import collect_all_medical
from medical_daily.dedupe import MedicalDeduplicator, extract_entity_keys, load_history, save_history
from medical_daily.llm import DeepSeekClient
from medical_daily.moderate import MedicalLexiconModerator
from medical_daily.models import MedicalReportData
from medical_daily.render import render_medical_markdown, update_readme_indexes
from medical_daily.summarize import summarize_medical
from medical_daily.wechat import publish_draft_box

logger = logging.getLogger("medical_daily")


def _today_shanghai() -> str:
    return datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()


def _project_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _repo_root() -> Path:
    return _project_root().parent


def _load_yaml(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8")) or {}


def _report_path(repo_root: Path, report_date: str) -> Path:
    return repo_root / "reports" / "medical" / report_date[:7] / f"{report_date.replace('-', '_')}.md"


def _infer_date(report_path: Path) -> str:
    m = re.search(r"(\d{4})_(\d{2})_(\d{2})", report_path.stem)
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}" if m else _today_shanghai()


def _write_gh_output(key: str, value: str) -> None:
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
        logger.info("Medical report %s already exists; skipping.", out_path)
        _write_gh_output("published_items", "0")
        _write_gh_output("report_exists", "true")
        return 0

    sources_cfg = _load_yaml(proj / "config" / "sources.yaml")
    lexicon_cfg = _load_yaml(proj / "config" / "lexicon.yaml")
    limits = sources_cfg.get("limits") or {}
    window_days = int(limits.get("dedupe_window_days", 30))

    logger.info("Collecting medical sources for %s...", report_date_str)
    collected = await collect_all_medical(sources_cfg, report_date)
    logger.info(
        "Collected papers=%d, news=%d (failed=%d)",
        len(collected.papers),
        len(collected.news),
        len(collected.failed_sources),
    )

    history_path = repo / "state" / "medical" / "history.jsonl"
    history = load_history(history_path, report_date, window_days=window_days)
    if args.force:
        history = [r for r in history if str(r.get("date", "")) != report_date_str]
    deduper = MedicalDeduplicator(history, cfg=sources_cfg.get("dedupe") or {})

    # Dedupe papers + news TOGETHER so primary journal papers beat press-release duplicates!
    combined = deduper.dedupe([*collected.papers, *collected.news], use_embeddings=not args.no_embeddings)
    clean_papers = [x for x in combined if x.kind == "paper"]
    clean_news = [x for x in combined if x.kind == "news"]

    target_total = int(limits.get("target_total", 50))
    target_papers = int(limits.get("target_papers", 40))
    target_news = int(limits.get("target_news", 10))
    reserve = int(limits.get("reserve_total", 20))

    # Dynamic soft allocation: papers priority up to 40, news up to 10, cross-fill up to 50
    sel_papers = clean_papers[:target_papers]
    sel_news = clean_news[:target_news]
    if len(sel_papers) < target_papers:
        extra_news = clean_news[target_news : target_news + (target_papers - len(sel_papers))]
        sel_news = [*sel_news, *extra_news]
    elif len(sel_news) < target_news:
        extra_papers = clean_papers[target_papers : target_papers + (target_news - len(sel_news))]
        sel_papers = [*sel_papers, *extra_papers]

    pool_ids = {x.id for x in [*sel_papers, *sel_news]}
    reserves = [x for x in combined if x.id not in pool_ids][:reserve]
    pool = [*sel_papers, *sel_news, *reserves]

    llm = DeepSeekClient()
    moderator = MedicalLexiconModerator(repo, lexicon_cfg)
    kept_ids, dropped_ids = await moderator.filter_items(
        [(x.id, f"{x.title}\n{x.abstract}") for x in pool],
        judge=llm if llm.configured else None,
    )
    dropped_count = len(dropped_ids)

    surviving = [x for x in pool if x.id in kept_ids][:target_total]
    surviving.sort(key=lambda x: (x.published_date or "", 1 if x.kind == "paper" else 0), reverse=True)

    if not surviving:
        logger.warning("0 surviving medical items for %s; skipping.", report_date_str)
        _write_gh_output("published_items", "0")
        return 0

    summarized = await summarize_medical(llm, repo, surviving)
    # Post-summary safety sweep with classify-speech L2 medical context protection
    post_kept, _ = await moderator.filter_items(
        [(x.id, f"{x.title_zh}\n{x.summary_zh}\n{x.why_zh}") for x in summarized],
        judge=llm if llm.configured else None,
    )
    summarized = [x for x in summarized if x.id in post_kept]
    if not summarized:
        logger.warning("0 summarized medical items survived for %s; skipping.", report_date_str)
        _write_gh_output("published_items", "0")
        return 0

    report_data = MedicalReportData(
        date=report_date_str,
        items=summarized,
        failed_sources=collected.failed_sources,
        dropped_count=dropped_count,
    )
    markdown = render_medical_markdown(report_data, proj / "templates")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(markdown, encoding="utf-8", newline="\n")
    update_readme_indexes(repo)

    raw_by_id = {x.id: x for x in surviving}
    new_records = []
    for item in summarized:
        raw = raw_by_id.get(item.id)
        if not raw:
            continue
        new_records.append(
            {
                "date": report_date_str,
                "kind": item.kind,
                "permanent": item.kind == "paper",
                "keys": extract_entity_keys(raw.url, doi=raw.doi, pmid=raw.pmid),
                "title": item.title_zh,
                "summary": item.summary_zh[:400],
            }
        )
    save_history(history_path, [*history, *new_records], report_date, window_days=window_days)

    logger.info("Published %s (%d items: %d papers, %d news).", out_path, len(summarized), report_data.paper_count, report_data.news_count)
    _write_gh_output("published_items", str(len(summarized)))
    _write_gh_output("report_file", str(out_path.relative_to(repo)).replace("\\", "/"))
    return 0


async def _cmd_collect(args: argparse.Namespace) -> int:
    proj = _project_root()
    report_date = date.fromisoformat(args.date or _today_shanghai())
    res = await collect_all_medical(_load_yaml(proj / "config" / "sources.yaml"), report_date)
    print(json.dumps(res.model_dump(mode="json"), ensure_ascii=False, indent=2))
    return 0


async def _cmd_wechat(args: argparse.Namespace) -> int:
    proj = _project_root()
    repo = _repo_root()
    if args.report:
        rpath = Path(args.report)
        if not rpath.is_absolute():
            rpath = repo / rpath
        report_date = args.date or _infer_date(rpath)
    else:
        report_date = args.date or _today_shanghai()
        rpath = _report_path(repo, report_date)
    if not rpath.exists():
        logger.warning("Medical report not found (%s); skipping WeChat upload.", rpath)
        return 0
    res = await publish_draft_box(
        rpath,
        report_date=report_date,
        css_path=proj / "templates" / "grace.css",
        cover_path=repo / "assets" / "medical-wechat-cover.png",
        dry_run=args.dry_run,
        overwrite_draft=args.overwrite_draft,
    )
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def main(argv: list[str] | None = None) -> None:
    logging.basicConfig(level=logging.INFO, format="[medical-daily] %(levelname)s %(message)s")
    parser = argparse.ArgumentParser(prog="medical-daily", description="Medical Daily Briefing CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_run = sub.add_parser("run", help="Collect, dedupe, moderate, summarize, render medical report")
    p_run.add_argument("--date", default="", help="YYYY-MM-DD (Asia/Shanghai)")
    p_run.add_argument("--force", action="store_true", help="Overwrite existing report")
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
