# 来源说明

- 技能：`classify-speech`
- 上游仓库：https://github.com/cyxm/classify-speech
- 上游提交：`a0d5ee8b6f74546a8225ea15dcc3507d71568d14`
- 同步方式：由项目根目录的 `scripts/update-skills.mjs` 按 `skills.lock.json` 拉取上游 `master` 的最新提交。本文件中的上游提交由脚本在更新时自动替换。
- 版权许可：上游 README 声明 MIT，但该提交没有单独的 LICENSE 文件；同步时保留上游 `README.md` 以便核对。
- 本仓库本地改动：不复制 `examples/`、`.git` 等与审计运行无关的内容；新增薄入口 `SKILL.md` 和本说明。六个规则文件 `L0-index.md` 至 `L4-judgment.md`、`README.md` 均与上游提交一致。
- 在本项目中的用法：`scripts/audit.mjs` 先由代码完成凭据检查与同步词库硬性扫描；在词库零命中、凭据与结构检查全部通过后，才把六层原文交给审计模型，用于复核 AI 日报并过滤不应公开的内容。词库命中按硬性违规处理，不交由模型做语境豁免。
