# 来源说明

- 词库：`Sensitive-lexicon`
- 上游仓库：https://github.com/konsheng/Sensitive-lexicon
- 上游提交：`68a595fb24d31bd9f882c081b4252443a69ac57b`
- 同步方式：由项目根目录的 `scripts/update-skills.mjs` 按 `skills.lock.json` 拉取上游 `main` 的最新提交。本文件中的上游提交由脚本在更新时自动替换。
- 版权许可：上游包含 MIT `LICENSE`，同步时一并保留。
- 本仓库本地改动：只同步内容审计所需的 12 个 `Vocabulary/` 词库文件（暴恐、涉枪涉爆、色情、反动、政治、贪腐、补充、广告类型、其他、新思想启蒙、民生），不复制超大的零时/网易/GFW/非法网址/微信输入法词表和示例文件；新增本说明，原有文件内容不变。
- 在本项目中的用法：`scripts/audit.mjs` 先做候选词扫描，再把命中词、所在行和上下文交给审计模型结合 `classify-speech` 规范复核。词库命中只作为线索，不能单凭命中认定违规；凭据泄漏由程序另做自动拦截。
