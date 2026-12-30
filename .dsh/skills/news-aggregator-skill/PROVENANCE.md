# 来源说明

- 技能：`news-aggregator-skill`
- 上游仓库：https://github.com/cclank/news-aggregator-skill
- 上游提交：`ab8735b017f3676efe65c34d3c50cb852c37e477`
- 同步方式：由项目根目录的 `scripts/update-skills.mjs` 按 `skills.lock.json` 拉取上游 `main` 的最新提交并更新；已是最新时不改写本地文件。更新后上方“上游提交”由脚本自动替换。
- 版权许可：上游仓库 README 标注 MIT，但该提交没有单独的 LICENSE 文件；此处保留上游 `README.md` 以便核对。若后续需要再分发，请先向上游确认许可证文本。
- 本仓库本地改动：不复制 `.git`、`.agent`、`.github`、`implementation_plan.md` 与 `MISTAKES.md`；加入本说明文件并在同步时保留。技能正文（`SKILL.md`）、脚本与指令文件与上方提交的上游内容一致。
- 在本项目中的用法：作为第三方主技能，复用其 Step 2 写作流程、统一模板、摘要与洞察、中文输出和反幻觉规则；抓取、保存与交互步骤由本项目程序替代。`ai-news-daily` 是薄适配层，负责最终 6 板块、100 条口径和校验约束，并在每次运行时明确禁止执行本技能的抓取脚本。
