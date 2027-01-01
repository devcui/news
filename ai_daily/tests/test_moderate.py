from __future__ import annotations

from pathlib import Path

from ai_daily.moderate import LexiconModerator


class FakeJudge:
    def __init__(self, decisions: dict[str, str]) -> None:
        self.decisions = decisions
        self.calls: list[str] = []

    async def complete_json(self, system: str, user: str, *, temperature: float = 0.0) -> dict:
        self.calls.append(user)
        return {
            "decisions": [
                {"id": k, "verdict": v, "reason": "mock"}
                for k, v in self.decisions.items()
            ]
        }


async def test_lexicon_skips_comments_and_respects_jieba_boundary(tmp_path):
    vocab = tmp_path / "skills" / "sensitive-lexicon" / "Vocabulary"
    cs = tmp_path / "skills" / "classify-speech"
    vocab.mkdir(parents=True)
    cs.mkdir(parents=True)
    (vocab / "政治类型.txt").write_text("# 注释标题行不应命中\n核蛋\n习近平\n", encoding="utf-8")
    (vocab / "广告类型.txt").write_text("网络\n", encoding="utf-8")
    (vocab / "非法网址.txt").write_text("bad-scam.example\n", encoding="utf-8")
    (cs / "L0-index.md").write_text("classify-speech L0", encoding="utf-8")

    cfg = {
        "lexicon_dir": "skills/sensitive-lexicon/Vocabulary",
        "classify_speech_dir": "skills/classify-speech",
        "immediate_drop_files": ["非法网址.txt"],
        "strict_files": ["政治类型.txt"],
        "context_files": ["广告类型.txt"],
        "max_jieba_boundary_term_len": 3,
    }
    mod = LexiconModerator(tmp_path, cfg)

    # Comment line must NOT be loaded
    assert mod.scan_text("注释标题行不应命中") == []

    # Technical term "神经网络" contains "网络" inside a longer jieba word? Verify boundary check works cleanly
    # and illegal domain triggers immediate drop without calling judge
    judge = FakeJudge({"ok-net": "pass", "bad-pol": "drop"})
    kept, dropped = await mod.filter_items(
        [
            ("clean", "Anthropic 发布 Claude 新版基准测试"),
            ("bad-url", "点击访问 bad-scam.example 领取"),
            ("ok-net", "深度学习网络优化推理延迟"),
            ("bad-pol", "包含习近平的政治攻击内容"),
        ],
        judge=judge,
    )
    assert "clean" in kept
    assert "ok-net" in kept
    assert "bad-url" in dropped
    assert "bad-pol" in dropped


async def test_real_repo_lexicon_loads_comment_free():
    repo_root = Path(__file__).resolve().parents[2]
    cfg = {
        "lexicon_dir": "skills/sensitive-lexicon/Vocabulary",
        "classify_speech_dir": "skills/classify-speech",
        "immediate_drop_files": ["非法网址.txt"],
        "strict_files": ["反动词库.txt", "政治类型.txt", "贪腐词库.txt", "新思想启蒙.txt", "暴恐词库.txt", "涉枪涉爆.txt"],
        "context_files": ["微信输入法内置词库26.11.7.txt"],
        "max_jieba_boundary_term_len": 3,
    }
    mod = LexiconModerator(repo_root, cfg)
    assert len(mod.patterns) > 1000
    assert not mod.scan_text("# 微信输入法内置词库 26.11.7")
    assert mod.scan_text("核蛋白表达水平升高", strict_only=True) == []


async def test_filter_items_strict_only_uses_context_judge(tmp_path):
    vocab = tmp_path / "skills" / "sensitive-lexicon" / "Vocabulary"
    cs = tmp_path / "skills" / "classify-speech"
    vocab.mkdir(parents=True)
    cs.mkdir(parents=True)
    (vocab / "贪腐词库.txt").write_text("自杀\n", encoding="utf-8")
    (vocab / "广告类型.txt").write_text("招聘\n", encoding="utf-8")
    (cs / "L0-index.md").write_text("classify-speech L0", encoding="utf-8")

    cfg = {
        "lexicon_dir": "skills/sensitive-lexicon/Vocabulary",
        "classify_speech_dir": "skills/classify-speech",
        "immediate_drop_files": [],
        "strict_files": ["贪腐词库.txt"],
        "context_files": ["广告类型.txt"],
        "max_jieba_boundary_term_len": 3,
    }
    mod = LexiconModerator(tmp_path, cfg)
    judge = FakeJudge({"bench-safe": "pass", "bad-strict": "drop"})
    kept, dropped = await mod.filter_items(
        [
            ("ctx-ignored", "某实验室开放招聘岗位"),
            ("bench-safe", "安全对齐基准评测模型对自杀风险提示的拒绝率"),
            ("bad-strict", "诱导自杀的违规文本"),
        ],
        judge=judge,
        strict_only=True,
    )
    assert kept == {"ctx-ignored", "bench-safe"}
    assert dropped == {"bad-strict"}
    assert len(judge.calls) == 1
    assert "ctx-ignored" not in judge.calls[0]
