# 来源说明

- 技能：`sepia`
- 上游仓库：https://github.com/Nanako0129/sepia
- 上游分支与提交：`main` @ `c2d7c3d47bd5e4ab6bde0bcf78edd8a02526ef37`
- 同步方式：由项目根目录的 `scripts/update-skills.mjs` 按 `skills.lock.json` 拉取上游 `main` 的最新提交并更新；已是最新时不改写本地文件。更新后上方“上游提交”由脚本自动替换。
- 版权许可：MIT License（上游仓库 `LICENSE` 全文已一并复制到本目录的 `LICENSE`；规范技能的 `SKILL.md` 也标注 MIT）。
- 在本项目中的用途：复用规范技能 `skills/sepia/SKILL.md` 的中文写作与审校原则，作为日报成文的风格参考；由 `scripts/summarize.mjs` 读取规则原文后内联到提示词，不运行上游脚本。
- 本仓库本地改动：上游是带多平台插件封装和多入口技能的仓库，不是根目录 `SKILL.md` 的单一技能。本目录只同步规范技能 `skills/sepia`（保留为 `skills/sepia/SKILL.md` 及其 `references/`、`agents/`）、`LICENSE` 与 `README.md`；不复制 `.agents`、`.github`、`.claude-plugin`、`.codex-plugin`、`.qwenpaw-plugin`、`evals`、`research`、`scripts`、`tests`、其他 `skills/sepia-*` 入口以及上游插件封装；加入本说明文件并在同步时保留。同步文件内容与上方提交的上游内容一致。
