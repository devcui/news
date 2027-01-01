from __future__ import annotations

from pathlib import Path

from medical_daily.llm import ContentRefusedError
from medical_daily.models import MedicalCandidate, MedicalReportData
from medical_daily.render import render_medical_markdown
from medical_daily.summarize import summarize_medical


class FakeMedLLM:
    async def complete_json(self, system: str, user: str, *, temperature: float = 0.2) -> dict:
        if "POISON" in user:
            raise ContentRefusedError("CONTENT_REFUSED")
        items = []
        for line in user.splitlines():
            if line.startswith("[id="):
                iid = line.split("]")[0][4:]
                items.append(
                    {
                        "id": iid,
                        "title_zh": f"临床研究中文标题-{iid}",
                        "summary_zh": "该前瞻性队列纳入 120 例患者，比较干预组与对照组的主要终点，结果具有统计学差异。",
                        "why_zh": "为后续多中心随机对照试验提供线索，但观察性设计不能证明因果关系。",
                    }
                )
        return {"items": items}


async def test_summarize_bisects_and_renders_cards():
    repo = Path(__file__).resolve().parents[2]
    proj = Path(__file__).resolve().parents[1]
    cands = [
        MedicalCandidate(id="m1", kind="paper", source_name="Lancet", journal="The Lancet", tier=1, article_type_zh="临床试验", title="Trial 1", url="https://doi.org/10.1016/1", abstract="Trial 1", published_date="2027-01-01"),
        MedicalCandidate(id="mp", kind="paper", source_name="X", journal="X", tier=2, article_type_zh="原创研究", title="POISON", url="https://doi.org/10.1016/bad", abstract="Bad", published_date="2027-01-01"),
        MedicalCandidate(id="m2", kind="news", source_name="STAT", journal="", tier=3, article_type_zh="医疗科技新闻", title="AI Diagnostics", url="https://statnews.com/1", abstract="News", published_date="2026-12-31"),
    ]
    out = await summarize_medical(FakeMedLLM(), repo, cands, batch_size=3)
    assert [x.id for x in out] == ["m1", "m2"]

    md = render_medical_markdown(MedicalReportData(date="2027-01-01", items=out, dropped_count=1), proj / "templates")
    assert "# 医学每日简报｜2027-01-01" in md
    assert "- **期刊**：The Lancet" in md
    assert "- **核心内容**：" in md
    assert "- **为什么值得关注**：" in md
    assert "https://doi.org/10.1016/bad" not in md
