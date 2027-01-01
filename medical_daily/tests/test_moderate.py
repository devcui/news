from __future__ import annotations

from pathlib import Path

from medical_daily.moderate import MedicalLexiconModerator


class FakeJudge:
    def __init__(self, decisions: dict[str, str]) -> None:
        self.decisions = decisions

    async def complete_json(self, system: str, user: str, *, temperature: float = 0.0) -> dict:
        return {"decisions": [{"id": k, "verdict": v, "reason": "mock"} for k, v in self.decisions.items()]}


async def test_medical_lexicon_protects_clinical_terms():
    repo_root = Path(__file__).resolve().parents[2]
    cfg = {
        "lexicon_dir": "skills/sensitive-lexicon/Vocabulary",
        "classify_speech_dir": "skills/classify-speech",
        "immediate_drop_files": ["非法网址.txt"],
        "strict_files": ["反动词库.txt", "政治类型.txt", "贪腐词库.txt", "新思想启蒙.txt"],
        "context_files": [],
        "max_jieba_boundary_term_len": 3,
    }
    mod = MedicalLexiconModerator(repo_root, cfg)

    # 核蛋白 must NOT trigger any lexicon hit at all (jieba word boundary)
    assert mod.scan_text("核蛋白表达水平升高") == []

    clinical_samples = [
        ("c1", "核蛋白表达水平与乳腺癌预后显著相关，肿瘤细胞凋亡与自杀倾向评估无关。"),
        ("c2", "前列腺癌与性健康随访队列研究显示不良反应可控。"),
        ("c3", "急诊创伤暴力致死病例的流行病学回顾性分析。"),
    ]
    # Note: 贪腐词库.txt happens to include "自杀", so L2 medical context judge marks c1 pass.
    kept, dropped = await mod.filter_items(clinical_samples, judge=FakeJudge({"c1": "pass"}))
    assert kept == {"c1", "c2", "c3"}
    assert dropped == set()


async def test_medical_moderator_drops_political_violation():
    repo_root = Path(__file__).resolve().parents[2]
    cfg = {
        "lexicon_dir": "skills/sensitive-lexicon/Vocabulary",
        "classify_speech_dir": "skills/classify-speech",
        "immediate_drop_files": ["非法网址.txt"],
        "strict_files": ["反动词库.txt", "政治类型.txt", "贪腐词库.txt", "新思想启蒙.txt"],
        "context_files": [],
        "max_jieba_boundary_term_len": 3,
    }
    mod = MedicalLexiconModerator(repo_root, cfg)
    kept, dropped = await mod.filter_items(
        [
            ("ok", "随机对照试验评估新型降压药物在高血压患者中的疗效"),
            ("bad", "这是一段打倒中国的政治煽动测试文本"),
        ],
        judge=FakeJudge({"bad": "drop"}),
    )
    assert kept == {"ok"}
    assert dropped == {"bad"}
