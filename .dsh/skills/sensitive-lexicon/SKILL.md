---
name: sensitive-lexicon
description: 同步自 konsheng/Sensitive-lexicon 的硬性敏感词库说明。主日报扫描全部 12 个词库文件；医学线只扫描 policy.json 指定的 4 个涉政词库文件，仅对涉政内容按硬性违规处理，不交由模型做语境豁免。
---

# sensitive-lexicon 本地入口

- 上游词库：`konsheng/Sensitive-lexicon`，由根目录 `scripts/update-skills.mjs` 按 `skills.lock.json` 同步；只包含锁文件列出的 12 个 `Vocabulary/*.txt` 词库文件和说明文件，词条内容与上游一致。
- 同步范围与许可：见 `PROVENANCE.md`、上游 `README.md` 和 `LICENSE`。本地 `SKILL.md` 与 `PROVENANCE.md` 只说明用法，不改动词库。
- 加载与扫描：`scripts/lib/sensitive-lexicon.mjs` 读取传入词库文件的每个非空行，去掉首尾空白并按 Unicode NFC、ASCII 不区分大小写去重；不按词长、字符类型或自造规则筛选词条。纯 ASCII 词条按整词、不区分大小写匹配，其余词条按子串、不区分大小写匹配。
- 使用方与范围：主日报 `scripts/audit.mjs` 读取全部 12 个词库文件；医学线 `pipelines/medical/audit.mjs`、`summarize.mjs`、`validate.mjs` 按 `pipelines/medical/config/policy.json` 的 `lexiconFiles` 只读取 4 个涉政词库文件（反动词库、政治类型、贪腐词库、新思想启蒙），`reviewScope` 为 `politics`。
- 判定规则：主日报报告全文任一命中即按硬性违规处理；医学线只有涉政词库命中才按硬性违规处理，暴恐、涉枪涉爆、色情、补充、广告、其他、民生等非涉政词库不参与扫描，正常医学术语不因词库被遮蔽、删除或阻断，医学事实与表达严谨性仍按原有严格规则审查。两者都不把命中词句或上下文交给模型做语境豁免。命中词句不写入模型提示词、错误日志或审计摘要，只保留词数、次数和行号；主日报由程序遮蔽命中内容后进入整改，医学线由代码删除命中条目并从干净备用候选补位。
- 不要自行增删、替换或编造词条；需要更新词库时通过 `skills.lock.json` 同步上游。
