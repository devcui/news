# 来源说明

- 词库：`Sensitive-lexicon`
- 上游仓库：https://github.com/konsheng/Sensitive-lexicon
- 上游提交：`68a595fb24d31bd9f882c081b4252443a69ac57b`
- 同步方式：由项目根目录的 `scripts/update-skills.mjs` 按 `skills.lock.json` 拉取上游 `main` 的最新提交。本文件中的上游提交由脚本在更新时自动替换。
- 版权许可：上游包含 MIT `LICENSE`，同步时一并保留。
- 本仓库本地改动：只同步内容审计所需的 12 个 `Vocabulary/` 词库文件（暴恐、涉枪涉爆、色情、反动、政治、贪腐、补充、广告类型、其他、新思想启蒙、民生），不复制超大的零时/网易/GFW/非法网址/微信输入法词表和示例文件；新增本说明，原有文件内容不变。
- 在本项目中的用法：主日报 `scripts/audit.mjs` 通过 `scripts/lib/sensitive-lexicon.mjs` 读取全部 12 个同步词库文件并逐词扫描报告，任一命中即按硬性违规处理；医学线 `pipelines/medical/audit.mjs`、`summarize.mjs`、`validate.mjs` 按 `pipelines/medical/config/policy.json` 的 `lexiconFiles` 只读取 4 个涉政词库文件，只对涉政命中按硬性违规处理，非涉政词库不参与医学线扫描，医学事实与表达严谨性仍按医学线规则严格审查。两者都不把命中词句交给模型做语境豁免；命中词句不写入模型提示词、错误日志或审计摘要，只记录统计与行号；凭据泄漏由程序另做自动拦截。本地新增薄 `SKILL.md` 仅说明同步范围和使用规则，不修改上游词库词条。
