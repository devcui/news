# AI 每日简报

<!-- REPORTS_INDEX_START -->
## 日报索引

暂无日报
<!-- REPORTS_INDEX_END -->

## 项目说明

这个仓库在 GitHub Actions 上每天自动生成一篇简体中文 AI 日报。它从固定的公开来源采集新闻、社区讨论、GitHub 项目和论文；其中 RSS 和社区候选先按标题命中强 AI 信号词来过滤，纯 AI 来源按白名单免检，论文和 GitHub 则来自 AI 论文源与 AI 主题检索。另外，它从公开漏洞公告里筛选未读过的漏洞情报。程序先完成过滤和去重，再由 DeepSeek Harness（DSH）按项目规则整理成报告；报告通过结构校验后，还要经过一次内容安全与凭据审计。全部通过后，才更新 README 索引和去重状态，并由单独的发布任务把报告、README、去重状态和同步后的技能在同一个提交里推回仓库。

它解决的问题很具体：每天要看的 AI 信息很多，来源又分散在英文、中文、日文、韩文站点里；手工整理耗时，直接让模型自由发挥又容易漏掉出处、写错数字或重复写旧闻；如果直接把模型输出推上公开仓库，也可能误带敏感内容或凭据。这里把“取哪些数、怎么去重、写多少条、每条必须有哪些字段”交给程序校验，把“筛选、排序、中文重写”交给 DSH，再用独立的内容审计检查报告，减少临场发挥和误发布。

产出只是仓库里的一个 Markdown 文件，不是网站，也不是实时资讯流；不导出 CSV，也不生成单独的漏洞 CSV、表格或附件。来源站点用什么语言发布，不影响最终报告使用中文：

```text
reports/YYYY-MM/YYYY_MM_DD.md
```

例如 2026 年 12 月 31 日的报告保存为 `reports/2026-12/2026_12_31.md`。`reports/YYYY-MM/` 按年月分目录，README 顶部的“日报索引”由脚本扫描这些文件生成，最新月份和最新日期排在最前面。

## 日报里有什么

每篇报告由两部分组成，不再使用旧版的六板块分组结构：先是一份连续编号的主清单，后面是单独的漏洞情报段。所有正文使用简体中文；模型名、项目名、产品名、CVE 编号等专有名词可以保留原文。50 条漏洞只写在这份日报的 `## 漏洞情报` 段里，不会另外导出 CSV 或独立报告。

### 主清单

- 目标 100 条，编号从 `1` 连续到 `N`，不分组、不加栏目小标题。候选充足时构成为：frontier 59 条、论文 40 条、GitHub Top 20 整组计 1 条，合计 100 条。`N` 是采集和去重后实际选定的条数；候选不足时按实际数量收录，并在数据说明里写明，不会凑满 100 条。
- 每条写成 `N. [中文标题](原始链接)`，下面用 2–5 句、约 100–220 个汉字讲清发生了什么、至少 2 个来自材料的具体事实细节（数字、版本、主体、方法、机制或结果）以及为什么重要、影响谁。正文的深度要求来自写作规则；`validate` 另外设置了防呆下限：主正文至少 40 个汉字并以句末标点结束。标题、链接和事实都必须来自此次采集材料。
- 论文、新闻社区内容和 GitHub 合集都放在同一份主清单里，不单开板块。论文候选目标 40 篇、至少 30 篇：先由 `dailypaper-skills` 选取，去重后不足 30 篇时用 Hugging Face Daily Papers 与 arXiv 原生接口回退合并再选，仍不足 30 篇则采集阶段直接报错；主清单中论文条目不少于 `min(40, P)`（`P` 为候选池篇数）：候选池达到 40 篇时至少保留 40 篇论文，30 到 39 篇时保留全部。
- GitHub 项目合集只占 1 条主清单，例如标题 `GitHub 当日 AI 项目 Top 13`（数字是本次实际项目数，不是写死的 20）。合集内部按采集顺序逐项列出 `1) [owner/repo](仓库链接)：中文说明`；每项写 2–3 句、约 70–140 个汉字，讲清是什么、核心设计或技术路线（与其他项目的差异）、为什么火或值得看（热度依据）、适合谁用，写成单一自然段，不加字段标签或小标题；`validate` 的防呆下限是每个子项至少 40 个汉字。子项不单独占用主清单编号。抓取仓库材料时，单个仓库 README 最多读取 2 MiB（2,097,152 字节），最多取 4200 字符，提示词中每个仓库最多提供 2200 字符，要求模型基于材料重写而不是照抄仓库描述。
- 主清单最后一行是唯一的 `> 数据说明：……`，写明日期、总条数 N、来源构成、去重口径，以及候选不足时的实际收录说明。全文没有分组标题、标签、表格、代码块或旧固定字段。

### 漏洞情报

漏洞段以唯一的二级标题 `## 漏洞情报` 开始，目标 50 条、最多 50 条，编号从 `V1` 连续到 `VM`；它只出现在日报正文里，不另外导出 CSV 或独立漏洞报告。每条仍固定为五个字段，但说明深度比旧版更强：

```text
V1. [CVE-2026-1234 中文漏洞标题](公告原始链接)
- 是什么：漏洞类型、触发条件或成因，以及可能造成的数据泄露、远程代码执行或服务中断等后果。
- 影响谁：受影响的产品、版本或部署条件。
- 严重度：高
- 在野利用：是
- 修复：升级到已修复版本或缓解措施。
```

每条漏洞固定包含 5 个各占一行的字段：`是什么`、`影响谁`、`严重度`、`在野利用`、`修复`。`是什么` 必须基于公告内容用不少于 2 句中文讲清漏洞成因、触发机制和影响后果，至少 20 个汉字，不能只写漏洞类型、复述标题或写占位；其余字段也必须有实际内容。`严重度` 只能取 `严重`、`高`、`中`、`低`、`未标注`；`在野利用` 只能取 `是`、`否`、`未知`；公告没有写的内容写“公告未说明”或“未知”，不能猜版本或补细节。标题含中文，材料里有 CVE 编号时标题必须出现该 CVE 编号；链接只能来自本次漏洞采集材料。

合格且未读的漏洞不足 50 条时，按实际数量 `M` 收录并写明“合格候选不足，未凑数”。若一条合格且未读的候选都没有，`collect:vulns` 会直接报错并停止本次运行，不会写出空漏洞材料，也不会静默生成一个没有 V 条目的漏洞段；生成和校验规则保留的 `M = 0` 分支只用于人工提供空漏洞材料时的防御。漏洞段最后一行同样是 `> 数据说明：……`，写明 M、来源覆盖与缺失情况。

### 格式示意

```markdown
# AI 每日简报｜YYYY-MM-DD

1. [中文标题](原始链接)
正文用两到五句话、约一百到两百二十个汉字说明核心事实，至少给出两个具体数字、方法或结果，并说明为什么重要、适合谁看。

2. [中文标题](原始链接)
正文。

> 数据说明：YYYY-MM-DD；主清单共 N 条，其中 frontier X 条、论文入选 R 篇（不少于 min(40, 候选论文数) 篇）、GitHub Top G 计 1 条（含 G 个项目）；同一材料只计一次，已按去重规则过滤历史已见和同轮重复，frontier 候选已做 AI 相关性筛选。

## 漏洞情报

V1. [CVE-2026-1234 中文漏洞标题](公告原始链接)
- 是什么：漏洞类型、触发方式、成因和可能后果，至少二十个汉字。
- 影响谁：……
- 严重度：高
- 在野利用：是
- 修复：……

> 数据说明：YYYY-MM-DD；本日漏洞情报 M 条；来源覆盖情况……
```

`npm run validate` 会检查报告结构、编号是否连续、主清单与漏洞数量是否和本次采集的 `raw.meta.targetN` / `vulns.meta.targetN` 一致、论文下限 `min(40, P)`、GitHub 合集是否完整、主正文至少 40 个汉字、GitHub 子项至少 40 个汉字、漏洞五字段与枚举值、`是什么` 至少 20 个汉字、所有链接是否来自对应的 `raw.json` / `vulns.json`（包括标题链接和正文链接，禁止材料之外的链接）、数据说明等。它不判断“哪条更重要”或“事实表述是否准确”，这部分仍由写作规则和人工复核负责；报告是否含有违规内容或疑似凭据，由下一步 `npm run audit` 单独判断。

## 每天什么时候出

- 定时任务使用 cron `0 22 * * *`：每天 UTC 22:00 触发，对应次日 Asia/Shanghai 06:00；原 00:00 档已改为北京时间早上 06:00。
- 报告日期按运行开始时的 Asia/Shanghai 日历日期计算，不按 UTC 日期。例如 UTC 12 月 30 日 22:00（北京时间 12 月 31 日 06:00）触发的运行，报告日期是 12 月 31 日，文件是 `reports/2026-12/2026_12_31.md`。
- GitHub Actions 的定时触发可能有几分钟或更久的延迟；报告日期仍按上海日期（或显式指定的日期）计算。
- 当天的报告文件已经存在时，构建任务会跳过后续所有生成步骤，也不会上传发布包；发布任务因条件不满足直接跳过。运行正常结束，不覆盖已有报告，不重复采集、生成、审计或提交。

## 怎么手动触发

进入仓库的 GitHub Actions 页面，左侧选择 `Daily AI News`，点击 `Run workflow`：

- `date` 输入框可选，格式必须是真实的 `YYYY-MM-DD`；留空时使用 Asia/Shanghai 当天日期。
- 手动输入的 `date` 优先级最高；留空时依次参考环境变量 `REPORT_DATE`、仓库变量 `REPORT_DATE`、环境变量 `TARGET_DATE`、仓库变量 `TARGET_DATE`，都为空时取上海当天日期。
- 工作流顶层权限为 `permissions: contents: read`；构建任务只有 `contents: read`，发布任务单独声明 `contents: write`，且只在构建成功、当天报告原本不存在时运行。并发组为 `ai-daily-news`（`cancel-in-progress: false`），同一时间只运行一个发布流程。
- 需要补发某个缺失日期时，可以在 `date` 里填该日期再运行。若该日期已经有报告，运行仍会直接跳过，不会重写。
- 已经发布过的报告不建议通过先删文件再重跑来重写：去重状态已经记录了当天入选的条目，重跑会被当作旧闻过滤，结果和原来不一致（见下文“去重与状态”）。

## Secret 与权限

| 名称 | 在哪里配置 | 用途 |
| --- | --- | --- |
| `DSH_TOKEN` | 仓库 Settings → Secrets and variables → Actions → New repository secret | 仅映射给 `summarize` 和 `audit` 两步的环境变量 `DEEPSEEK_API_KEY`，供 DSH 生成报告和做内容审计 |
| `NVD_API_KEY` | 同上，可选 | 只传给 `collect:vulns`，缩短 NVD API 的请求间隔；不配置也能运行，只是 NVD 查询更慢、更容易受公共限流影响 |
| `GITHUB_TOKEN` | 由 GitHub Actions 自动提供，不需要手工配置 | 构建任务只有只读权限，只传给 `collect` 和 `collect:vulns` 用于 GitHub API 搜索和 GHSA 漏洞抓取；发布任务单独有写权限，只在最后的提交推送步骤临时写入 `origin` URL，步骤退出即恢复不带 token 的 URL |

`GITHUB_TOKEN` 在构建阶段是只读的，写权限只出现在 `publish` 任务最后一步；`NVD_API_KEY` 只出现在 `collect:vulns` 的 `env` 中；`DSH_TOKEN` 只出现在 `summarize` 和 `audit` 两步的 `env` 中，并映射成 `DEEPSEEK_API_KEY`。`update-skills.mjs` 不读取、也不接收任何 GitHub token。仓库需要允许 Actions 向 `main` 分支写入，发布任务才能推送。

### 隔离与最小权限

- 权限拆分：工作流顶层是 `permissions: contents: read`。`build` 任务也只声明 `contents: read`，负责生成、测试、校验、审计和打包，超时 180 分钟；`publish` 任务单独声明 `contents: write`，只在 `build` 成功且当天报告不存在时运行，超时 20 分钟。两个任务的 `checkout` 都设置 `persist-credentials: false`，不会把凭据留在仓库的 git 配置里。
- 发布任务只做三件事：检出仓库、下载发布包、用 `git` 提交并推送。它不运行仓库里的 Node/Python 脚本，也不运行第三方技能；写 token 只在最后一步临时写入 `origin` URL，并用 `trap` 在步骤退出时恢复为无 token 地址；最多尝试 3 次 `git pull --rebase` + `git push`，不强制推送。
- 子进程环境白名单：`scripts/lib/child-env.mjs` 的 `buildSafeEnv` 只保留 `PATH`、`HOME`、临时目录、系统目录、代理和 `DSH_*` 等运行必需项，再加上调用方显式追加的变量。第三方采集脚本（cclank、OPML、dailypaper、GitHub 读取）、`summarize`/`audit` 启动的 DSH、以及 `git sync` 都通过它构造环境；没有显式追加 token 的子进程不会继承 `GITHUB_TOKEN`、`NVD_API_KEY` 或 `DSH_TOKEN`。
- 脱敏与发布包隔离：stderr、错误信息和词库摘录在写入日志或提示词前先脱敏；报告正文里如果出现疑似令牌、密钥、私钥或已知 Secret 原文，`audit` 会在调用模型前直接按 P0“凭据泄漏”阻断，凭据相关 finding 的 quote 只写 `[已隐藏]`。发布包 artifact（`publish-bundle`）只包含报告、`README.md`、`state/seen.json`、`state/vuln-seen.json`、`skills.lock.json` 和 `.dsh/skills`。
- 失败诊断 artifact（`daily-debug-<run_id>`）只上传 `raw/<date>/raw.json`、`raw/<date>/vulns.json`、`raw/<date>/vulns.md`、`raw/<date>/audit.json`、`state/seen.json`、`state/vuln-seen.json` 和 `skills.lock.json`，用于定位输入材料和审计结论。提示词、模型原始输出、DSH stderr 日志、词库摘录和模型返回的审计原文摘录都不上传；疑似凭据被拦截时，`audit.json` 里的 quote 只有 `[已隐藏]`。

### Secret 缺失或过期时会发生什么

1. `summarize` 调用 DSH 时缺少凭据或凭据失效，DSH 以非零状态退出，`npm run summarize` 随之失败；如果 summarize 成功但凭据在 `audit` 阶段失效或缺失，`npm run audit` 会因缺少 `DEEPSEEK_API_KEY` 或 DSH 非零退出而失败。两种情况都会让构建任务在这一步停止。
2. `validate`（若 summarize 失败）、`audit`（若 summarize 失败）、`update-readme-index`、`commit-state`、上传发布包和 `publish` 任务都不会执行；报告没有进入仓库，`state/seen.json` 和 `state/vuln-seen.json` 没有被更新，本次采集临时产生的文件随运行器销毁。
3. 在 GitHub 仓库的 Secrets 里更新 `DSH_TOKEN` 后，重新手动触发同一天的任务即可。因为此前没有生成报告、也没有记录去重状态，重跑会重新采集和生成。如果当天报告已存在（例如旧版已发布的 `2026-12-31`），工作流会直接跳过，不会为此补跑审计或重写报告。

## 整体流程：GitHub Actions 每天执行什么

工作流文件是 `.github/workflows/daily.yml`，只使用 GitHub 官方动作（`actions/checkout@v4`、`actions/setup-node@v4`、`actions/setup-python@v5`、`actions/upload-artifact@v4`、`actions/download-artifact@v4`）。顶层权限为 `permissions: contents: read`；并发组 `ai-daily-news` 不允许取消正在进行的运行。流程拆成两个任务：

- `build`（权限 `contents: read`，超时 180 分钟）：检出仓库、计算日期、检查报告是否存在、安装环境、离线测试、同步技能、采集主清单与漏洞、DSH 生成、校验、内容审计、更新 README 索引、写入去重状态，最后把要发布的文件打成 `publish-bundle`。
- `publish`（权限 `contents: write`，超时 20 分钟）：需要 `build` 成功，并且当天报告原本不存在（`exists != 'true'`）。它只检出仓库、下载 `publish-bundle`，再用 `git` 提交和推送；不执行仓库代码或第三方技能。

### 构建任务（18 步）

| 顺序 | 步骤 | 做什么 | 关键配置和产出 |
| --- | --- | --- | --- |
| 1 | 检出仓库 | `actions/checkout@v4` 检出 `main`，`fetch-depth: 0`，`persist-credentials: false` | 后续命令在仓库根目录运行；不把凭据留在 git 配置 |
| 2 | 计算报告日期 | 读取手动输入 `date`、环境变量 `REPORT_DATE` / `TARGET_DATE`、仓库变量 `REPORT_DATE` / `TARGET_DATE`，都为空时用 `TZ=Asia/Shanghai date +%F` | 校验真实日历日期，写入 `GITHUB_ENV` 和步骤输出：`REPORT_DATE`、`REPORT_MONTH`（`YYYY-MM`）、`REPORT_DIR`（`reports/YYYY-MM`）、`REPORT_FILE`（`reports/YYYY-MM/YYYY_MM_DD.md`）；后续命令、索引、审计和发布都用这一组变量 |
| 3 | 检查当天报告是否存在 | 检查 `$REPORT_FILE` 文件是否存在 | 存在则标记 `exists=true`；第 4–17 步都带 `if: steps.existing.outputs.exists != 'true'`，全部跳过；第 18 步只在失败时运行，正常也跳过；`publish` 的 `if` 不成立而跳过。运行正常结束，不覆盖、不审计、不提交 |
| 4 | 安装 Node.js 24 | `actions/setup-node@v4`（Node `24`，npm 缓存 `package-lock.json`） | DSH 需要 Node 24 |
| 5 | 安装 Python 3.12 | `actions/setup-python@v5`（Python `3.12`，pip 缓存 `requirements.txt`） | Python 供采集技能脚本使用 |
| 6 | 安装 Node 依赖 | `npm ci`（超时 10 分钟） | 版本以 `package-lock.json` 为准 |
| 7 | 同步第三方技能 | `node scripts/update-skills.mjs`（超时 15 分钟） | 按 `skills.lock.json` 同步 5 个上游技能：`news-aggregator-skill`、`dailypaper-skills`、`sepia`、`classify-speech`、`sensitive-lexicon`；不传 `GITHUB_TOKEN`；不设置 `STRICT_SKILL_SYNC`，同步失败只告警并保留已提交的锁定版本 |
| 8 | 离线测试 | `npm test`（超时 10 分钟） | 165 项离线测试，不调用模型和外部 API |
| 9 | 安装 Python 依赖 | `python -m pip install -r .dsh/skills/news-aggregator-skill/requirements.txt`（超时 5 分钟） | 只安装 `requests`、`beautifulsoup4` 等轻量依赖，不安装 Playwright |
| 10 | 采集主清单候选 | `npm run collect`（超时 20 分钟；环境变量 `REPORT_DATE`、`GITHUB_TOKEN`） | 生成 `raw/<date>/raw.json`、`raw/<date>/raw.md`；`raw/` 被 `.gitignore` 忽略 |
| 11 | 采集漏洞情报 | `npm run collect:vulns`（超时 10 分钟；`REPORT_DATE`、`GITHUB_TOKEN`、`NVD_API_KEY`，`NEWS_VULN_STATE_FILE=state/vuln-seen.json`） | 生成 `raw/<date>/vulns.json`、`raw/<date>/vulns.md`；脚本只读取漏洞去重状态，不写入 |
| 12 | 生成报告 | `npm run summarize`（超时 30 分钟；`DEEPSEEK_API_KEY: ${{ secrets.DSH_TOKEN }}`，`DSH_TIMEOUT_MS=840000`） | DSH headless 分两次调用：先写主清单（100 条、论文 40 条目标、正文 2–5 句深度），再写漏洞段（50 条、五字段、`是什么` ≥20 汉字）；成功才写入 `$REPORT_FILE`。提示词、原始输出、错误日志留在 `raw/<date>/` |
| 13 | 校验报告 | `npm run validate`（超时 5 分钟；`REPORT_DATE`） | 校验失败立即退出，不执行审计、索引、状态记录、打包或发布 |
| 14 | 内容审计 | `npm run audit`（超时 15 分钟；`REPORT_DATE`、`DEEPSEEK_API_KEY: ${{ secrets.DSH_TOKEN }}`、`AUDIT_TIMEOUT_MS=600000`） | 读取报告、`classify-speech` 的 L0–L4 规范、`sensitive-lexicon` 12 个词库和自动凭据扫描结果，由 DSH 返回严格 JSON；任何 finding、格式错误、DSH 非零退出或超时、疑似凭据都会让这一步失败并阻断后面的索引、状态、打包和发布；输出 `raw/<date>/audit-prompt.md`、`audit-dsh-stderr.log`、`audit.json`、`audit.md`，审计模型最终 stdout 不单独落盘 |
| 15 | 更新 README 索引 | `node scripts/update-readme-index.mjs`（超时 5 分钟；`REPORT_DATE`、`REPORT_FILE`） | 只在审计通过后运行；根据 `reports/` 重新生成 README 顶部标记之间的索引 |
| 16 | 记录去重状态 | `npm run commit-state`（超时 5 分钟；`REPORT_DATE`、`NEWS_VULN_STATE_FILE`） | 只在审计通过后运行；把本次最终候选写入 `state/seen.json` 和 `state/vuln-seen.json` |
| 17 | 上传发布包 | `actions/upload-artifact@v4`，名称 `publish-bundle`，保留 7 天，包含隐藏文件 | 只打包 `$REPORT_FILE`、`README.md`、`state/seen.json`、`state/vuln-seen.json`、`skills.lock.json` 和 `.dsh/skills`；文件缺失会报错 |
| 18 | 上传失败诊断 | `if: failure()`，`actions/upload-artifact@v4`，名称 `daily-debug-<run_id>`，保留 7 天 | 只上传 `raw/<date>/raw.json`、`raw/<date>/vulns.json`、`raw/<date>/vulns.md`、`raw/<date>/audit.json`、`state/seen.json`、`state/vuln-seen.json`、`skills.lock.json`；不上传提示词、模型输出、DSH stderr、词库摘录或审计原文摘录；没有文件时不报错 |

### 发布任务（3 步）

| 顺序 | 步骤 | 做什么 | 关键配置 |
| --- | --- | --- | --- |
| 1 | 检出仓库 | `actions/checkout@v4` 检出 `main`，`fetch-depth: 0`，`persist-credentials: false` | 发布任务不使用仓库里的代码和技能，只使用 git |
| 2 | 下载发布包 | `actions/download-artifact@v4`，名称 `publish-bundle`，解压到 `.` | 只拿到当天报告、README、两个 state、`skills.lock.json` 和 `.dsh/skills` |
| 3 | 提交并推送 | 检查报告、README、两个 state、`skills.lock.json` 和技能目录存在；配置 `github-actions[bot]` 身份；`git add -A -- "$REPORT_FILE" README.md state skills.lock.json .dsh/skills`；没有暂存变化则正常结束；否则提交 `chore: publish AI daily report <REPORT_DATE>`；最多 3 次尝试 `git pull --rebase origin main && git push origin HEAD:main`，每次失败先 `git rebase --abort` 并等 5 秒；3 次都失败则任务失败；不强制推送 | 超时 10 分钟；环境变量 `REPORT_DATE`、`REPORT_FILE`、`GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}`；仅在尝试推送前把带 token 的 URL 写入 `origin`，用 `trap` 在步骤退出（无论成功失败）时恢复无 token 的 URL |

失败时，构建任务最后会尝试用 `actions/upload-artifact@v4` 上传诊断文件（名称为 `daily-debug-<run_id>`，保留 7 天）：只包括 `raw/<date>/raw.json`、`raw/<date>/vulns.json`、`raw/<date>/vulns.md`、`raw/<date>/audit.json`、两个 state 文件和 `skills.lock.json`；提示词、模型原始输出、DSH stderr 日志和词库摘录都不上传。`raw/` 不会进入仓库，上传与否以这些文件实际存在为准。工作流没有 CSV 生成或上传步骤，不会把日报或漏洞导出成 CSV 产物。

几个关键约束：

- 第 10–14 步任意一步失败（主清单采集、漏洞采集、生成、校验或审计），都不会执行第 15–17 步的索引、状态记录和打包，也不会触发 `publish`；本次运行对工作区或 state 的临时修改只存在于运行器，下一次运行仍以仓库中已提交的状态为准。
- `audit` 失败与 `validate` 失败一样是硬阻断：有 finding、返回格式错误、DSH 非零退出或超时、报告出现疑似凭据，都不会更新 README 索引、不会执行 `commit-state`，也不会提交或发布。
- 发布任务把报告、README 索引、两个 state 文件、`skills.lock.json` 和同步后的技能放在同一个提交里推送，不单独发布半成品。如果暂存区没有变化，发布步骤正常结束；当天报告已存在时构建会跳过，`publish` 也不会运行。
- 发布任务最多重试 3 次推送；如果都失败（例如分支保护、权限或网络问题），任务失败；远程仓库不会出现报告或新状态，下一次运行重新从仓库读取状态。
- 技能同步成功时，`.dsh/skills` 下 5 个上游技能副本与 `skills.lock.json` 随当天报告一起提交；同步失败时默认保留仓库中锁定版本的技能继续运行。

## 多技能如何分工

这个项目组合了六个技能，但它们不是六个独立服务，也不会每个技能各调一次模型。采集阶段由 Node 脚本调起第三方技能里的 Python 程序取数；生成阶段由 DSH 做两次调用，读取 `ai-news-daily` 的适配规则和 `sepia` 的中文审校参考，把采集结果写成报告；校验之后再调用 DSH 一次做内容审计，把 `classify-speech` 的规范原文和 `sensitive-lexicon` 的候选命中交给它判断。

| 技能 | 来源与归属 | 在流程里做什么 | 运行方式与回退 |
| --- | --- | --- | --- |
| `news-aggregator-skill` | 上游 `cclank/news-aggregator-skill`（README 声明 MIT，上游无独立 LICENSE 文件），由 `skills.lock.json` 跟踪；仓库内 `.dsh/skills/news-aggregator-skill` 是隔离副本 | 采集编排：用 `fetch_news.py` 抓 Hacker News、Dev.to、Lobsters、AI Newsletters、AIHOT、Import AI、Latent Space AINews 这 7 个子源；用 `fetch_user_feeds.py` 按项目生成的 OPML 抓 `config/sources.json` 里配置的 35 个 RSS/Atom 源 | 在 `collect` 阶段由 `scripts/collect.mjs` 直接调用，Python 子进程使用环境白名单启动，不接收 GitHub token。技能调用失败时，本项目 `collect.mjs` 负责回退：Hacker News、Dev.to、Lobsters 回退到各自的公开接口，多语 RSS 回退到本项目的原生 RSS/Atom 解析；每个来源的成功、回退或失败状态都写入 `raw.meta.sources`。采集回来的 RSS 与社区候选在入选前按标题做强信号 AI 相关性过滤，纯 AI 来源按白名单免检，非 AI 内容不会进入主清单。它的反捏造、统一中文条目等写作方法只作为参考资料，不执行其中的交互命令 |
| `dailypaper-skills` | 上游 `huangkiki/dailypaper-skills`（Apache-2.0），由 `skills.lock.json` 跟踪；仓库内 `.dsh/skills/dailypaper-skills` 是隔离副本 | 论文与 GitHub 采集：`fetch_and_score.py` 抓取并筛选 Hugging Face Daily Papers / arXiv 论文；`fetch_trending.py` 抓取 GitHub Trending 项目 | 在 `collect` 阶段由 `scripts/collect.mjs` 调用，子进程使用环境白名单启动，不接收 GitHub token。论文候选按关键词和配置打分，取近 3 天、目标 40 篇、至少 30 篇；dailypaper 调用失败或去重后候选不足 30 篇时，用 HF Daily Papers 与 arXiv 原生接口回退合并后再选，仍不足 30 篇则采集报错。GitHub Trending 失败或为空时回退 GitHub Search API，并尽力抓取各仓库 README 摘要（单仓库最多读取 2 MiB，最多取 4200 字符）。其论文与项目条目的“事实 + 影响/创新视角”方法只作写作参考 |
| `sepia` | 上游 `Nanako0129/sepia`（MIT），由 `skills.lock.json` 跟踪；仓库内 `.dsh/skills/sepia` 是隔离副本 | 中文精简审校：提供“一题一条、中文重写、事实与判断分开、先说中心思想再给要点、短句清楚、反幻觉”等编辑原则 | 只在 `summarize` 阶段由 `scripts/summarize.mjs` 读取其 `SKILL.md` 文本并放入 DSH 提示词，作为写作参考；不运行 sepia 的任何脚本、菜单、安装或更新命令，也不把它的模板/固定字段当成报告规则 |
| `classify-speech` | 上游 `cyxm/classify-speech`（`master`，锁定提交 `a0d5ee8b6f74546a8225ea15dcc3507d71568d14`，README 声明 MIT），由 `skills.lock.json` 跟踪；仓库内 `.dsh/skills/classify-speech` 是隔离副本 | 内容审计规范：一套面向评论/内容审核的 5 层分类体系，包含 `L0-index.md`、`L1-categories.md`、`L2-base-dimension.md`、`L2-history-dimension.md`、`L3-orthogonal.md`、`L4-judgment.md`，覆盖 9 大类、34 子类；上游没有 `SKILL.md`，本地补了一个薄 `SKILL.md` 作为发现入口，只做导航和新闻场景说明，不改变上游规则 | 在 `audit` 阶段由 `scripts/audit.mjs` 读取 L0–L4 原文并随报告交给审计模型。规范原本面向评论，用于新闻/日报时必须结合语境：合法的客观报道、漏洞通报、事件新闻不能只因出现敏感词或公开人物姓名而被判违规；只有文本本身宣扬、教唆、煽动、组织违法活动，或构成侮辱谩骂、谣言、色情、暴力血腥、诈骗、赌博、违禁品交易、隐私侵害等违规内容时才阻断。不运行上游任何脚本 |
| `sensitive-lexicon` | 上游 `konsheng/Sensitive-lexicon`（`main`，锁定提交 `68a595fb24d31bd9f882c081b4252443a69ac57b`，MIT），由 `skills.lock.json` 跟踪；仓库内 `.dsh/skills/sensitive-lexicon` 是隔离副本 | 候选敏感词表：只同步 12 个高风险类别的词库文件，包括暴恐、涉枪涉爆、色情、色情类型、反动、政治类型、贪腐、补充、广告类型、其他、新思想启蒙、民生；过滤掉单字和过短的 ASCII 词后剩 3650 个不同词，用于给审计模型提供候选命中线索 | 在 `audit` 阶段由 `scripts/audit.mjs` 读取词库，扫描报告并统计命中词、次数和脱敏后的上下文摘录。词库命中只是线索，不是违规结论；合法新闻可能引用“爆炸”“政府”等普通词，审计模型必须结合语境逐句复核；凭据泄漏由 `scripts/lib/child-env.mjs` 自动扫描另做硬拦截。只同步指定词库文件，不运行上游脚本 |
| `ai-news-daily` | 本项目自有 `.dsh/skills/ai-news-daily`，不在上游同步列表里 | 项目适配层，只管最终规则：日报结构、主清单和漏洞段的数量与编号、正文 2–5 句约 100–220 个汉字及至少 2 个具体事实的深度要求、GitHub 子项 2–3 句约 70–140 个汉字并讲清设计/热度/适用对象、漏洞五字段及 `是什么` ≥20 个汉字、链接与证据约束、参考技能冲突时的优先级、输出前自检 | `summarize.mjs` 读取其 `SKILL.md` 全文并放进两次 DSH 提示词（主清单和漏洞段）。它不负责采集，也不调用工具；DSH 在 headless 模式下按这些规则整理材料，不联网、不抓正文、不运行脚本 |

技能同步由 `scripts/update-skills.mjs` 完成：它按 `skills.lock.json` 记录的上游仓库、分支和包含文件范围拉取公开内容，更新 5 个上游技能副本与 lock 文件，只使用 Node 内置模块和 `git`，不需要也不会接收 GitHub token。`classify-speech` 跟踪 `master`，其余 4 个跟踪 `main`；`sensitive-lexicon` 只同步指定的 12 个词库文件和相关说明文件，`classify-speech` 会保留本地的薄 `SKILL.md`。默认同步失败只发出警告并保留仓库里已提交的固定版本，只有设置 `STRICT_SKILL_SYNC=1` 才会让失败变成非零退出。工作流的第 7 步会在采集前执行同步，发布任务把更新后的 5 个上游技能和 lock 一起提交；`ai-news-daily` 是本地适配规则，不参与同步。

## 采集范围与产出

主清单和漏洞情报告诉读者“今天发生了什么”，但两部分来自不同的采集程序，去重状态也分开保存。

| 类别 | 来源 | 数量与口径 |
| --- | --- | --- |
| RSS/Atom 订阅源 | `config/sources.json` 中的 35 个源：英文 18 个、中文 6 个、日文 6 个、韩文 5 个 | 英文包括 OpenAI News、Google DeepMind Blog、Hugging Face Blog、Simon Willison's Weblog、MIT Technology Review AI、The Verge AI、Ars Technica AI、TechCrunch AI、Import AI、LessWrong、AI Alignment Forum、DEV Community AI、Microsoft Research Blog、NVIDIA Blog、Apple Machine Learning Research、Berkeley AI Research (BAIR)、AWS Machine Learning Blog、Databricks Blog；中文包括量子位、V2EX、少数派、爱范儿、雷峰网、钛媒体；日文包括 Zenn AI トピック、はてなブックマーク IT、Publickey、ITmedia AI+、AINOW、Qiita AI；韩文包括 GeekNews、Byline Network、Kakao Tech、NAVER D2、ZDNet Korea。完整定义以配置文件为准 |
| 社区、Newsletter 子源 | `news-aggregator-skill` 的 7 个源 | Hacker News、Dev.to、Lobsters、AI Newsletters、AIHOT、Import AI、Latent Space AINews |
| 论文 | `dailypaper-skills`、Hugging Face Daily Papers、arXiv | 取近 3 天候选；目标 40 篇、至少 30 篇；论文不足 30 篇时采集直接报错，不生成报告，避免硬凑。主清单中论文条目不少于 `min(40, P)`（`P` 为候选池篇数） |
| GitHub 项目 | GitHub Trending、GitHub Search API | Trending 由 `dailypaper-skills` 抓取；失败或为空时回退 GitHub Search（`topic:ai`、近 7 天、按 star 排序）。最终汇总成一个 GitHub 合集条目（目标 Top 20，按实际项目数 G 标记标题），并尽力抓取各仓库 README 摘要补充材料，单仓库最多 4200 字符；提示词中每个仓库说明最多 2200 字符 |
| 漏洞情报 | CISA KEV、NVD API 2.0、GitHub Global Security Advisories（GHSA） | 统计窗口默认为 `REPORT_DATE` 前 7 天（`VULN_LOOKBACK_DAYS` 可设 1–60 天）；目标 50 条，KEV/在野利用优先于 CVSS，其余要求 CVSS ≥ 7（或无分数时 HIGH/CRITICAL）且有产品/版本信息、至少一个公告或补丁链接；不降低门槛凑数。AI 相关漏洞最多 30 条，非 AI 合格候选足够时至少保留 20 条非 AI 席位 |

采集结果：

- `raw/<YYYY-MM-DD>/raw.json`：主清单的结构化材料与 `meta`（报告日期、目标条数、来源状态、各来源条数、去重统计、候选不足说明等）；`raw/<YYYY-MM-DD>/raw.md`：同样的材料写给人和模型看的版本。`raw/` 整体不提交。
- `raw/<YYYY-MM-DD>/vulns.json` 与 `vulns.md`：漏洞候选、风险排序、来源覆盖与缺口说明。
- `raw/<YYYY-MM-DD>/audit.json` 与 `audit.md`：内容审计的结构化结果与中文摘要（结论 `verdict`、findings、词库命中统计等）；同目录的 `audit-prompt.md` 和 `audit-dsh-stderr.log` 是审计提示词与脱敏后的 DSH 错误日志。审计模型最终 stdout 只解析，不单独落盘。
- RSS 和社区候选（frontier 池）在进入配额与排序前做 AI 相关性过滤，只看条目标题，不再用摘要或 URL 单独放行。普通来源只有标题命中强 AI 信号词才保留，例如 `AI`、`LLM`、`GPT`、`OpenAI`、`Anthropic`、`Claude`、`Gemini`、`DeepSeek`、`Qwen`、`Llama`、`Mistral`、`agentic`、`multi-agent`、`MCP`、`RAG`、`transformer`、`diffusion models`、神经网络、机器学习、深度学习、多模态、推理模型、大模型、生成式 AI、具身智能、人工知能、大規模言語モデル、생성형 AI、인공지능、멀티모달 等；`agent`/`agents`、`open source`、`benchmark`、`prompt`、`inference`、`robotics`、`reasoning`、`neural`、`diffusion`、`sota` 等弱词单独出现不触发，单独的“机器人/ロボット/로봇”也不触发（保留“机器人大脑/人形机器人/具身智能/휴머노이드”等组合）。社会新闻、事故、边境死亡等非 AI 内容即使来自订阅源或被热度排序选中也会被剔除。纯 AI 来源按 `config/sources.json` 中的 `aiExempt: true` 白名单免检，目前有 13 个 RSS/Atom 源（OpenAI News、Google DeepMind Blog、Hugging Face Blog、Import AI、AI Alignment Forum、DEV Community AI、量子位、Zenn AI トピック、Apple Machine Learning Research、Berkeley AI Research (BAIR)、ITmedia AI+、AINOW、Qiita AI）和 3 个社区/Newsletter 子源（AI Newsletters、Import AI、Latent Space AINews）；未豁免的 AWS Machine Learning Blog、Microsoft Research Blog、Databricks Blog、LessWrong、MIT Technology Review AI、NAVER D2、ZDNet Korea 等仍只看标题。论文来自 AI 论文源，GitHub 使用 AI 主题检索与筛选，不经过这道关键词过滤。被过滤的数量写入 `raw.json` 的 `meta.aiFiltered`（分 `rss`、`cclank`、`frontier` 和合计 `total`）；历史去重和同轮去重仍在限额前执行。
- 每个来源的失败会记录在 `meta.sources` 里（状态为 `ok`、`fallback` 或 `error`，附可读错误），不会用编造内容补空缺；论文候选不足 30 篇或没有任何合格漏洞时会报错，不会静默生成缺项报告。
- 摘要裁剪上限：主清单新闻/社区材料摘要最多 3600 字符，论文摘要最多 2000 字符，GitHub 整组合集说明最多 1200 字符、每个仓库说明最多 2200 字符，漏洞公告最多 2600 字符（定义在 `scripts/summarize.mjs` 顶部）。抓取阶段保留的全文优先供采集和回退使用，进入 DSH 提示词前统一按这些上限裁剪，避免两次生成的提示词过长。
- 生成阶段写出的调试文件也留在 `raw/<date>/`：`prompt-main.md`、`prompt-vulns.md`、`model-output-main.md`、`model-output-vulns.md`、`dsh-stderr-main.log`、`dsh-stderr-vulns.log`。

## 内容审计与凭据检查

内容审计在 `validate` 通过之后、更新 README 索引和记录去重状态之前运行，由 `npm run audit`（`scripts/audit.mjs`）调用 DSH headless 完成。它是发布前的硬闸门：只要出现任一 finding、返回格式错误、DSH 非零退出或超时、报告出现疑似凭据，这一步就失败；后面的 README 索引、`commit-state`、上传发布包和 `publish` 任务都不会执行，去重状态保持原样。审计过程不改报告，也不写去重状态。

审计材料有四类：

| 材料 | 来源 | 怎么用 |
| --- | --- | --- |
| 报告正文 | `reports/YYYY-MM/YYYY_MM_DD.md` | 带行号交给审计模型；finding 用行号和原文片段定位 |
| 内容分类规范 | `.dsh/skills/classify-speech` 的 `L0-index.md` 到 `L4-judgment.md` 原文 | 5 层、9 大类、34 子类的审核框架；上游没有 `SKILL.md`，本地薄入口只做导航和新闻场景说明 |
| 候选敏感词命中 | `.dsh/skills/sensitive-lexicon` 的 12 个词库 | 过滤后共 3650 个不同词；扫描报告并附带脱敏后的上下文摘录，最多 200 个命中词、每个词最多 5 行 |
| 自动凭据扫描 | `scripts/lib/child-env.mjs` | 检查令牌和私钥形态（`ghp_`、`github_pat_`、`sk-`、AWS 密钥、`Bearer`、`PRIVATE KEY` 等）以及本次运行环境里已知 Secret 的原文 |

- 词库只提供线索，不是违规判定。以现有 `reports/2026-12/2026_12_31.md` 为例，本地初筛（未调用模型；该报告由上一深度版发布，尚未经过本审计）中 3650 个词命中 16 个不同词、146 次，多数是“代理”（81 次）、“网络”（18 次）、“政府”（15 次）、“复制”（6 次）等新闻常见词；把这些命中直接当违规会误伤正常报道。审计模型要结合原文语境逐句判断，只有文本本身宣扬、教唆、煽动、组织违法活动，或构成侮辱谩骂、谣言、色情、暴力血腥、诈骗、赌博、违禁品交易、隐私侵害等违规内容时才判 `block`；合法的客观报道、漏洞通报、事件新闻不能只因出现敏感词或公开人物姓名而被拦截。
- 审计模型按固定格式返回 JSON：`verdict` 为 `pass` 或 `block`，`findings` 是数组，每项含严重级别（`P0`/`P1`/`P2`）、类别、原因、行号（可为空）和原文片段。脚本校验字段、枚举、行号和片段长度；任何 finding 都强制判为 `block`；`block` 却没有合法 finding、JSON 解析失败、调用超时或 DSH 返回非零都按失败处理，不会因为模型说“通过”就放行。
- 凭据检查在调用模型前先做：报告里出现疑似令牌/私钥形态，或出现本次环境里 `DSH_TOKEN` 等已知 Secret 的原文，脚本直接写一条 P0“凭据泄漏”finding，`audit.json` 和 `audit.md` 里的引用片段只写 `[已隐藏]`，并让 `audit` 失败；不把凭据发给审计模型。
- 审计文件留在 `raw/<YYYY-MM-DD>/`：提示词 `audit-prompt.md`、脱敏后的 DSH 错误日志 `audit-dsh-stderr.log`、结构化结果 `audit.json`、中文摘要 `audit.md`。审计模型最终 stdout 只用于解析，不单独落盘。以现有报告为例，本地构造的审计提示词约 11.1 万字符（仅本地构造提示词和扫描词库，未调用模型）。
- 审计输出不进入仓库；失败诊断 artifact 只上传 `audit.json` 和另外几类受限材料，不上传 `audit-prompt.md`、`audit-dsh-stderr.log`、词库摘录或模型原始输出。

## 去重与状态

去重保证“同一内容不在之后几天反复出现”。因为 GitHub Actions 的运行器用完即弃，去重状态必须存进仓库、随每次成功发布一起提交，下一次运行才能读到此前写过什么。状态分两套，互不混用：

| 状态文件 | 用途 | 记录内容 | 写入时机 |
| --- | --- | --- | --- |
| `state/seen.json` | 主清单去重（frontier、论文、GitHub 项目） | 指纹是 SHA-256 截断为 128 位后的 32 位十六进制字符串，指向“首次收录日期”（`YYYY-MM-DD`），不保存明文 URL 或标题 | 仅当 `validate` 与 `audit` 都通过后，由 `commit-state` 写入主清单最终候选；GitHub 合集只按内部每个仓库项目记录，不记录合集自身的标题/链接；重复运行幂等 |
| `state/vuln-seen.json` | 漏洞情报去重 | 与主状态相同的 `seen` 结构；哈希原文带 `vuln:` 前缀，指纹键包括 CVE 编号、GHSA 编号、别名、规范化后的公告 URL 和有信息量的标题，因此即使两个文件合并也不会与主清单撞哈希 | 同上；仅当 `validate` 与 `audit` 都通过后，由 `commit-state` 调用漏洞去重模块更新，与主状态一起写 |

指纹怎么生成、如何过滤：

- 主清单：把 URL 规范化后作为主指纹键；标题在规范化并满足长度条件时再生成一个标题指纹键。普通材料可同时带 URL 和标题键；GitHub 合集内部按仓库去重，例如 20 个项目只合计为 1 条主清单，不按 20 条独立材料重复计数。
- 漏洞：对同一公告的 CVE、GHSA、别名、规范化公告 URL 和标题生成多个指纹键，同一条公告的不同编号会归并到一起；排序时 KEV/勒索软件利用优先，其次 CVSS、修复信息和新近程度。
- `collect` / `collect:vulns` 在按来源或总条数限额**之前**读取各自的 state，剔除历史已见条目和同一轮内的重复候选；所以被旧闻过滤掉的内容不会占用当天名额，候选池里也不会把同一事件重复送给模型。
- 只有 `validate` 与 `audit` 都通过后才运行 `commit-state`。它只把“最终送给模型的候选”记为已见：主清单的 `frontier`、`papers`、GitHub 合集内部的仓库项目，以及漏洞的最终 `vulns`。被过滤掉或被数量限额丢弃的候选不会被记录，以后仍可能入选。
- 失败时保持状态不变：采集、漏洞采集、生成、校验或审计任意一步失败，工作流都不会执行 `commit-state`，也不会提交；特别是审计发现任何 finding、返回格式错误、DSH 非零退出或超时、报告出现疑似凭据时，`commit-state` 不会运行。报告、README 索引、两个状态文件和技能更新在同一个 commit 中推进，推送失败同样不会出现在远程仓库。`commit-state` 的过程是幂等的，同一份 raw 重复提交不会重复增加记录。
- 并发保护：工作流并发组 `ai-daily-news` 设置 `cancel-in-progress: false`，后一次运行不会取消正在运行的发布；同一日期已有报告时，构建任务跳过所有生成步骤且不上传发布包，发布任务因条件不满足而跳过，不产生新的采集、审计和提交。这避免两个任务同时读取旧状态、各自生成后相互覆盖。
- 现有 `reports/2026-12/2026_12_31.md` 和对应状态由上一深度版在 2026-12-31 发布并记录；当前版本遇到这一天会直接跳过，不会补审计或重写。`audit` 从下一次新日期（或尚无报告的日期）的完整运行开始生效。
- 日常维护不要手工删除或回退 `state/seen.json`、`state/vuln-seen.json`，否则历史去重会失效；也不要把 `raw/` 当成状态存储，它不会进入仓库。

## 项目结构

| 路径 | 作用 |
| --- | --- |
| `.github/workflows/daily.yml` | 每天的定时与手动发布流程，分 `build` 和 `publish` 两个任务：`build` 负责日期计算、离线测试、同步技能、采集主清单与漏洞、DSH 生成、校验、内容审计、更新索引、记录状态和打包；`publish` 只负责检出、下载发布包、提交推送；失败时上传受限诊断文件 |
| `README.md` | README 顶部是自动生成的日报索引；更新索引时不要删除索引上下方的起止注释标记（脚本靠它们定位索引区间，README 中只能各出现一次） |
| `reports/YYYY-MM/YYYY_MM_DD.md` | 已发布的日报，按年月分目录，每个日期一篇。当前已有 `reports/2026-12/2026_12_31.md`（上一深度版发布），README 顶部索引显示该链接；旧版根目录 `2026_12_30.md` 等旧日报已移除，不再沿用。新报告由后续成功运行写入对应年月目录，并自动加入索引和同一个提交 |
| `config/sources.json` | 35 个 RSS/Atom 源、7 个 cclank 子源、采集数量上限和超时等配置 |
| `config/dailypaper.json` | `dailypaper-skills` 的论文关键词、领域加分和筛选配置 |
| `config/audit.json` | 内容审计配置：规范目录、6 个 L0–L4 文件、12 个词库文件、词长下限、最多命中词数和行数、审计超时 |
| `scripts/collect.mjs` | 主清单采集：调用 `news-aggregator-skill`、`dailypaper-skills`，失败时回退到原生接口/RSS，汇总论文、GitHub 与社区候选并写入 `raw/` |
| `scripts/collect-vulns.mjs` | 漏洞采集：CISA KEV、NVD API 2.0、GHSA，质量门槛、排序与 50 条限额，只读取漏洞状态 |
| `scripts/dedupe.mjs` | 主清单的规范化、指纹、旧闻过滤和状态读写 |
| `scripts/vuln-dedupe.mjs` | 漏洞指纹、别名合并、旧闻过滤和漏洞状态读写 |
| `scripts/summarize.mjs` | 读取采集材料和 `ai-news-daily`、`sepia` 规则，按摘要上限裁剪材料，分两次调用 DSH headless（主清单 + 漏洞），通过环境白名单启动 DSH，拼接并写入日报 |
| `scripts/validate.mjs` | 对报告做确定性校验：结构、编号、数量、字段、链接来源、GitHub 合集、论文下限 `min(40, P)`、正文与 GitHub 子项防呆下限、漏洞 `是什么` ≥20 汉字等 |
| `scripts/audit.mjs` | 内容审计：读取报告、`classify-speech` 规范、`sensitive-lexicon` 词库，自动扫描疑似凭据，调用 DSH headless 返回严格 JSON；有 finding、格式错误、调用失败或疑似凭据就以非零退出并阻断发布，写入 `raw/<date>/audit.json`、`audit.md` 等 |
| `scripts/lib/child-env.mjs` | 子进程环境白名单 `buildSafeEnv`、错误/日志脱敏 `redactSecrets`、疑似凭据扫描 `findTokenLikeStrings`；供采集、技能同步、DSH 生成/审计和 git 同步使用 |
| `scripts/commit-state.mjs` | 在 `validate` 与 `audit` 都通过后写入 `state/seen.json` 和 `state/vuln-seen.json` |
| `scripts/update-readme-index.mjs` | 扫描 `reports/YYYY-MM/YYYY_MM_DD.md`，生成 README 顶部标记之间的索引；支持 `--readme`、`--reports-root` 或环境变量 `README_PATH`、`REPORTS_ROOT` |
| `scripts/update-skills.mjs` | 按 `skills.lock.json` 同步 5 个第三方技能的最新版本，只使用 Node 内置模块、`git` 和环境白名单，不接收 GitHub token |
| `skills.lock.json` | 锁定 5 个上游技能的仓库、分支、提交和包含文件：`news-aggregator-skill`、`dailypaper-skills`、`sepia`、`classify-speech`（`master`）、`sensitive-lexicon` |
| `.dsh/skills/` | 六个技能的隔离副本：本地适配规则 `ai-news-daily`，以及由同步脚本更新的 5 个上游技能 `news-aggregator-skill`、`dailypaper-skills`、`sepia`、`classify-speech`、`sensitive-lexicon` |
| `state/seen.json` | 主清单已见指纹与首次收录日期 |
| `state/vuln-seen.json` | 漏洞已见指纹与首次收录日期 |
| `tests/` | 16 个测试文件、165 项离线测试：采集解析与编排、AI 相关性过滤、回退、去重、状态提交、报告校验（含深度防呆和论文 40/30 下限）、生成提示词与摘要裁剪、论文链接修复、内容审计与凭据扫描、子进程环境白名单、工作流权限与 Secret 隔离、技能同步、README 索引等；不调用模型或外部 API |
| `raw/` | 运行时的采集材料、漏洞材料、生成与审计的提示词/日志/结果，被 `.gitignore` 忽略，不进入仓库；失败时只按受限清单上传诊断 artifact |
| `package.json`、`package-lock.json` | Node 24 依赖与脚本入口：`collect`、`collect:vulns`、`summarize`、`validate`、`audit`、`commit-state`、`test`、`sync-skills` |

### 本地维护命令

日常发布由 GitHub Actions 完成，本地通常是离线测试和索引检查：

```powershell
npm ci
npm test
node scripts/update-readme-index.mjs
```

- `npm test` 只跑离线测试，不需要 `DSH_TOKEN`，也不访问新闻源或模型；CI 的 Secret 只用于实际的 `summarize` 和 `audit` 两步。
- 手动修改了 `reports/` 或想核对索引时，运行 `node scripts/update-readme-index.mjs`；脚本只替换 README 两个标记之间的内容，没有标记时才插入到第一个一级标题之后，内容没变不会写文件，写入先写同目录临时文件再原子替换。无效日期文件会被忽略。
- 要在本地单独复查内容审计，需要先有对应日期的报告（如 `reports/2026-12/2026_12_31.md`），并设置 `DEEPSEEK_API_KEY` 或 `DSH_TOKEN`，再运行 `npm run audit`；脚本只会在 `raw/<date>/` 写审计文件，不改报告和 state，也不上传任何东西。
- 要在本地执行完整采集、DSH 生成和审计，需要 Node 24、Python 环境、可用的 DSH 凭据以及各公开来源的访问条件；这不是本项目的常规使用方式，日常请通过 Actions 手动触发或定时运行。

## 验证状态

审计与权限拆分版已通过离线测试，待下一次 GitHub Actions 验证。当前仓库尚未提交并运行这一版工作流，下面分别列出本地离线验证记录和上一深度版的历史运行记录。

本地验证记录：

- 2026-12-31 在仓库根目录运行 `npm test`（即 `node --test tests/*.test.mjs`）：实测 165 项测试全部通过（0 失败、0 跳过，16 个测试文件），不调用模型和外部采集接口。覆盖采集编排与 AI 相关性过滤、解析与回退、去重与状态、漏洞采集与去重、报告校验与提示词、论文链接修复、内容审计（JSON 解析、findings 阻断、词库命中与脱敏、凭据泄漏拦截）、子进程环境白名单、工作流权限与 Secret 隔离、技能同步、README 索引等；运行 `npm test` 可查看逐项结果。
- 本版工作流 YAML 已通过本地严格解析检查（0 错误、0 警告、无 tab）：cron 为 `0 22 * * *`，顶层 `permissions: contents: read`；`build` 任务 18 步、超时 180 分钟，`publish` 任务 3 步、超时 20 分钟。
- 对现有 `reports/2026-12/2026_12_31.md` 做了一次不调用模型的本地审计初筛：3650 个不同词中命中 16 个词、146 次，生成的审计提示词约 11.1 万字符。这只是词库扫描和提示词构造的核对，不是审计模型结论，也不代表 Actions 审计通过。
- 上一深度版还曾在本地用临时去重状态实跑过一次 `npm run collect`（未调用 DSH，未改真实 state）：主清单 100 条，构成为 frontier 59 条、论文 40 篇、GitHub Top 20（计 1 条）；Import AI 与 Latent Space AINews 经回退路径进入最终 frontier。该记录属于旧版本，新版的采集与审计全链路仍待 Actions 验证。

历史运行记录（上一深度版，17 步、没有内容审计和权限拆分，不能代表当前版本）：

- 2026-12-31 手动触发 GitHub Actions 运行 [52797657447](https://github.com/devcui/news/actions/runs/52797657447) 成功完成当时全部步骤；提交 `aec4f92` 发布了 `reports/2026-12/2026_12_31.md`，更新了 `README.md` 日报索引、`state/seen.json` 与 `state/vuln-seen.json`。报告包含主清单 100 条（frontier 59 条、论文 40 条、GitHub Top 20 计 1 条）和漏洞情报 50 条，当时的结构校验通过；该次运行没有经过 `audit`，使用的是旧版权限和旧测试集。
- 失败恢复记录（同样属于上一深度版）：此前两次运行分别暴露出正文以 `#` 开头时被误判为非正文、模型抄错论文 arXiv 链接以及流式输出解码损坏中文的问题；已分别通过校验器修复（`d22c779`）和论文链接修复、UTF-8 一次性解码（`211ec7e`）解决，并纳入回归测试。
