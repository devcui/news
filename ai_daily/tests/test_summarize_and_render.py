from __future__ import annotations

from pathlib import Path

from ai_daily.llm import ContentRefusedError
from ai_daily.models import DailyReportData, RawCandidate, VulnCandidate
from ai_daily.render import render_report_markdown
from ai_daily.summarize import summarize_entries


class BisectingFakeLLM:
    async def complete_json(self, system: str, user: str, *, temperature: float = 0.3) -> dict:
        if "POISON_ITEM" in user:
            raise ContentRefusedError("CONTENT_REFUSED")
        items = []
        for line in user.splitlines():
            if line.startswith("[id="):
                item_id = line.split("]")[0][4:]
                if item_id.startswith("gh-"):
                    items.append({"id": item_id, "summary_zh": "这是一个高性能开源智能体框架，采用模块化设计，适合工程团队部署。"})
                elif item_id.startswith("v-"):
                    items.append({
                        "id": item_id,
                        "title_zh": "CVE-2027-0001 示例框架远程代码执行漏洞",
                        "what_zh": "解析器未校验输入长度导致越界执行，攻击者可远程执行任意命令。",
                        "affected_zh": "demo-sdk < 1.2.0",
                        "remediation_zh": "升级到 1.2.0 及以上版本。",
                    })
                else:
                    items.append({
                        "id": item_id,
                        "title_zh": f"中文标题-{item_id}",
                        "summary_zh": "这是一段包含两个具体数字 42% 和 1.5ms 的客观事实摘要，说明该技术降低了推理成本并影响开发者选型。",
                    })
        return {"items": items}


async def test_summarize_bisects_around_refused_item_and_renders_4_sections():
    repo_root = Path(__file__).resolve().parents[2]
    proj_root = Path(__file__).resolve().parents[1]

    frontier = [
        RawCandidate(id="f-1", kind="frontier", source_id="s", source_name="OpenAI", title="Good 1", url="https://openai.com/1", summary="Good news 1"),
        RawCandidate(id="f-poison", kind="frontier", source_id="s", source_name="X", title="POISON_ITEM", url="https://example.com/bad", summary="Trigger refusal"),
        RawCandidate(id="f-2", kind="frontier", source_id="s", source_name="DeepMind", title="Good 2", url="https://deepmind.google/2", summary="Good news 2"),
    ]
    papers = [
        RawCandidate(id="p-1", kind="paper", source_id="arxiv", source_name="arXiv", title="Paper 1", url="https://arxiv.org/abs/2701.00001", summary="Great paper."),
    ]
    gh = [
        RawCandidate(id="gh-1", kind="github", source_id="github", source_name="GitHub", full_name="acme/agent", title="acme/agent", url="https://github.com/acme/agent", stars=1200, language="Python", summary="Fast agent."),
    ]
    vulns = [
        VulnCandidate(id="v-1", source="kev", cve_id="CVE-2027-0001", title="RCE", url="https://nvd.nist.gov/vuln/detail/CVE-2027-0001", severity="critical", known_exploited=True, summary="RCE flaw."),
    ]

    sf, sp, sg, sv = await summarize_entries(BisectingFakeLLM(), repo_root, frontier, papers, gh, vulns, batch_size=3)
    assert [x.id for x in sf] == ["f-1", "f-2"]
    assert [x.id for x in sp] == ["p-1"]
    assert [x.id for x in sg] == ["gh-1"]
    assert [x.id for x in sv] == ["v-1"]
    assert sv[0].severity_zh == "严重"
    assert sv[0].exploited_zh == "是"

    report_data = DailyReportData(date="2027-01-01", frontier=sf, papers=sp, github_items=sg, vulns=sv, dropped_count=1)
    assert report_data.total_main == len(sp) + len(sg) + len(sf)
    md = render_report_markdown(report_data, proj_root / "templates")
    assert "## 一、前沿论文精选" in md
    assert "## 二、GitHub 热门 AI 开源项目 Top 20" in md
    assert "## 三、AI 前沿动态与产业新闻" in md
    assert "## 四、安全与漏洞情报" in md
    assert (
        md.index("## 一、前沿论文精选")
        < md.index("## 二、GitHub 热门 AI 开源项目 Top 20")
        < md.index("## 三、AI 前沿动态与产业新闻")
        < md.index("## 四、安全与漏洞情报")
    )
    assert "### 1. [" in md
    assert "### V1. [" in md
    assert "https://openai.com/1" in md
    assert "https://example.com/bad" not in md
