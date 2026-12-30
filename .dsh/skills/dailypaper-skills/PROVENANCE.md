# 来源说明

- 技能：`dailypaper-skills`
- 上游仓库：https://github.com/huangkiki/dailypaper-skills
- 上游分支与提交：`main` @ `cf19b4e935947ac83447fa8b4b09264e4bf269f6`
- 同步方式：由项目根目录的 `scripts/update-skills.mjs` 按 `skills.lock.json` 拉取上游 `main` 的最新提交并更新；已是最新时不改写本地文件。更新后上方“上游提交”由脚本自动替换。
- 版权许可：Apache License 2.0（上游仓库 `LICENSE` 全文已一并复制到本目录的 `LICENSE`）。
- 在本项目中的用途：复用论文与 GitHub 趋势的抓取/评分脚本，作为日报候选数据的采集来源；本项目实际调用的入口为 `skills/daily-papers/fetch_and_score.py` 与 `skills/github-trending/fetch_trending.py`，两者依赖的 `skills/_shared/` 已一并同步。
- 本仓库本地改动：仅复制 `skills/_shared`、`skills/daily-papers`、`skills/github-trending`、`LICENSE` 与 `README.md`；不复制上游的其它技能目录、文档、测试、Web 界面和仓库杂项；加入本说明文件与本地 `.gitignore`（只忽略运行 Python 脚本时生成的 `__pycache__`、`*.pyc`、`*.pyo`，并在同步时保留），二者不是上游文件。上述同步文件内容与上方提交的上游内容一致，不执行上游脚本的安装步骤。
