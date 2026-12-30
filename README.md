# AI 每日简报

这个仓库通过 GitHub Actions 每天自动生成一份中文 AI 日报。工作流先按固定规则抓取公开来源，再调用 DSH（DeepSeek Harness）按仓库内的写作规则整理成 `YYYY_MM_DD.md`，校验通过后把日报和去重状态一起提交回 `main` 分支。

它主要解决两个问题：

- 信息分散在英文、中文、日文、韩文的网站和 API 里，每天人工翻看费时；这里把候选集中抓取，统一整理成一份固定结构的中文简报。
- 只写新内容，避免昨天已经写过的条目今天再写一遍；已经出现在成功发布日报里的条目会被记住并过滤。

项目按「每天在 GitHub 上自动运行一次」设计，使用入口是 GitHub Actions，不是本地常驻服务或网页应用。

> 当前状态：项目仍在搭建中，GitHub Actions 上的完整流程尚未验证通过。首次启用时请手动触发一次并查看运行日志。

## 运行时间与报告日期

| 项目 | 规则 |
| --- | --- |
| 定时 | 每天 UTC 16:00 运行，对应 `Asia/Shanghai` 次日 00:00；cron 为 `0 16 * * *` |
| 手动触发 | 支持 `workflow_dispatch`；用触发时的 `Asia/Shanghai` 日期作为报告日期，没有日期输入参数，不能补写过去某一天 |
| 日期计算 | 工作流第一步执行 `TZ=Asia/Shanghai date +%F`，得到 `REPORT_DATE`（如 `2026-12-31`），写入 `GITHUB_ENV` 供后续命令和提交步骤复用 |
| 输出文件名 | 仓库根目录的 `YYYY_MM_DD.md`：把 `REPORT_DATE` 中的 `-` 换成 `_`，如 `2026-12-31` 对应 `2026_12_31.md` |
| 报告标题 | 首行是 `# AI 每日简报｜YYYY-MM-DD`，标题日期仍用 `-` 分隔 |
| 时区说明 | GitHub 定时任务可能比计划时间晚几分钟启动；报告日期取工作流启动时的上海日期，后续采集、生成、校验、提交都以这个日期为准 |

## 一次运行做什么

工作流定义在 `.github/workflows/daily.yml`，步骤如下：

| 顺序 | 步骤 | 做什么 | 关键配置或产出 |
| --- | --- | --- | --- |
| 1 | 计算日期 | 按 `Asia/Shanghai` 计算 `REPORT_DATE` | 写入 `GITHUB_ENV` |
| 2 | 准备环境 | 检出 `main` 分支，安装 Node.js 24 并启用 npm 缓存，执行 `npm ci` | `actions/checkout@v4`、`actions/setup-node@v4` |
| 3 | 采集 | `npm run collect` | 环境变量 `GITHUB_TOKEN`（Actions 自动提供）；写 `raw/YYYY_MM_DD/raw.json`、`raw/YYYY_MM_DD/digest.md` |
| 4 | 生成 | `npm run summarize` | 环境变量 `DEEPSEEK_API_KEY` 来自 Secret `DSH_TOKEN`；写根目录 `YYYY_MM_DD.md` |
| 5 | 校验 | `npm run validate` | 读取当日材料和日报；通过继续，失败则退出 |
| 6 | 记录去重 | `npm run commit-state` | 把本次最终交给模型的候选指纹写入 `state/seen.json` |
| 7 | 提交推送 | 暂存日报和状态，以机器人身份提交，rebase 后推送到 `main` | 只提交这两个文件，不提交 `raw/` |

如果仓库根目录已经存在当天的 `YYYY_MM_DD.md`，工作流会在最前面检查并直接跳过其余步骤：不采集、不生成、不校验、不记录去重、不提交，也不会覆盖已发布的日报。

各步骤的具体行为：

- **准备环境**：DSH 依赖 Node.js 24（`@deepseek-ai/dsh 0.4.0-rc.2` 要求 `^24.22.3 || >=26.13.1`，工作流用 `node-version: '24'` 安装最新的 24.x）。DSH 从 `node_modules` 安装，不需要全局安装。工作流只使用 GitHub 官方的 `actions/checkout@v4` 和 `actions/setup-node@v4`。
- **采集（超时 15 分钟）**：抓取 26 路来源（20 个 RSS/Atom 订阅源加 6 个专用来源），过滤历史已收录条目和本轮重复条目，再按每类上限截取，生成 `raw.json`（结构化候选）和 `digest.md`（给模型阅读的材料）。`raw/` 已被 `.gitignore` 忽略，只存在于本次运行的工作区，不会进入提交。`GITHUB_TOKEN` 传给采集步骤用于 GitHub Search API 鉴权，不需要手动配置。
- **生成（超时 16 分钟）**：`scripts/summarize.mjs` 读取当天的 `digest.md`、`raw.json` 和 `ai-news-daily` 写作规则，以 headless 模式启动本地 DSH，由 DSH 把材料整理成日报。脚本内部的模型调用上限是 15 分钟，工作流多留 1 分钟让脚本收尾并保存诊断。DSH 退出码为 0 时脚本才写出日报；失败不会覆盖已有日报。脚本自身也会拒绝覆盖已存在的同名日报，避免绕过工作流跳过逻辑时误写。模型输出和 DSH 错误日志只写到 runner 的 `raw/YYYY_MM_DD/` 下，不提交。
- **校验**：`scripts/validate.mjs` 用程序规则检查日报。发现错误时退出码非 0，工作流停止，不执行后面的记录去重和提交；警告只打印，不阻断。
- **记录去重与提交**：`npm run commit-state` 只在校验通过后运行，更新 `state/seen.json`。随后提交步骤只执行 `git add` 当天日报和 `state/seen.json`；使用 `github-actions[bot]` 身份提交，提交前用 `git pull --rebase origin main` 跟上远端，再 `git push origin HEAD:main`，最多尝试 3 次，不使用强制推送。如果暂存区没有变化，则不创建空提交，直接结束。
- **时间上限**：整个 job 最多 30 分钟；采集 15 分钟，生成 16 分钟。
- **失败即停**：GitHub Actions 默认在某一步失败后跳过其余步骤。因此采集、生成、校验、记录去重任一步失败，都不会执行提交推送，远端 `state/seen.json` 和已有日报保持不变。

## 日报内容与语言

来源覆盖英文、中文、日文、韩文，但**最终日报统一用简体中文**。英文、日文、韩文的标题和要点会翻译成中文，必要的产品名、公司名、模型名保留原文；原文链接、来源名和数字保持材料中的原样。社区观察按来源语言分成中文、英语、日语、韩语四个小节。

日报只使用当天采集到的材料，模型不会联网搜索或调用新闻抓取脚本；没有材料依据的事实不写，分析性内容要明确标成判断或观察。固定结构和硬性检查如下：

| 固定章节（按顺序） | 写什么 | 校验脚本检查什么 |
| --- | --- | --- |
| 今日速览 | 当天最值得看的 5–8 条信号，按重要性排序，每条带原文链接 | 至少 3 个原文链接 |
| AI 前沿动态 | 从 `frontier` 候选中选 8–12 条，说明发生了什么、为什么重要 | 至少 8 个原文链接；超过 40 个链接给警告 |
| GitHub AI 项目 Top 20 | 用一张表写出材料里的全部 GitHub 项目；不足 20 个就写实际数量并在数据说明中说明 | 表头固定为 `#`、`项目`、`Stars`、`语言`、`是什么/为什么值得看`、`榜单依据`；行数、顺序、项目链接、Stars、语言、榜单依据必须与当日 `raw.json` 的 `githubTop20` 一致 |
| AI 论文精选 | 从 `papers` 候选中选 8–10 篇，优先与前沿动态相关、热度高或较新的论文 | 至少 8 个原文链接；超过 15 个链接给警告 |
| 多语言技术社区观察 | 依次为 `中文社区`、`英语社区`、`日语社区`、`韩语社区` 四个小节，每节 2–4 条，只用同语言条目；某语言没有条目时写「本次抓取没有可用条目」 | 四个三级标题的名称和顺序固定；有材料的语言至少 2 条带链接内容；不能为空 |
| 今日观察 | 3–5 句串联当天主线，标明是分析，不引入新事实 | 章节必须存在且顺序固定 |
| 数据说明 | 最后一行 `> 数据说明：…`，写明报告日期、抓取成功和失败的来源、GitHub 与论文数量、材料不足项；若材料提供了历史去重统计也一并写明 | 必须是最后一行，必须包含报告日期，并建议写明来源或抓取情况 |

其他校验规则：所有链接必须逐字来自当天的采集材料；正文中文汉字数目标为 4,500–7,000，低于 3,500 或高于 9,000 直接失败，落在目标区间外但仍在 3,500–9,000 之间只给警告；章节标题顺序和 GitHub 表格格式固定。

校验只覆盖程序能判断的规则（结构、数量、链接来源、表格字段、长度等），不判断分析质量或事实真伪。引用、数字和结论请以原文链接为准。

## 信息来源

来源和上限配置在 `config/sources.json`。

| 来源 | 采集方式 | 内容与限制 |
| --- | --- | --- |
| RSS/Atom 英文源（12 个） | 直接请求各站订阅源 | OpenAI News、Google DeepMind Blog、Hugging Face Blog、Simon Willison's Weblog、MIT Technology Review AI、The Verge AI、Ars Technica AI、TechCrunch AI、Import AI、LessWrong、AI Alignment Forum、DEV Community AI |
| RSS/Atom 中文源（3 个） | 直接请求各站订阅源 | 量子位、V2EX、少数派 |
| RSS/Atom 日文源（3 个） | 直接请求各站订阅源 | Zenn AI トピック、はてなブックマーク IT、Publickey |
| RSS/Atom 韩文源（2 个） | 直接请求各站订阅源 | GeekNews、Byline Network |
| Hacker News | Algolia API | 48 小时内、至少 30 分的热门条目，最多 10 条 |
| Qiita API | 日语技术社区文章接口 | 按 AI 标签取文章，最多 8 条 |
| GitHub Trending | 当日趋势页面 | 最多 20 个趋势项目 |
| GitHub Search API | `topic:ai`，近 7 天有推送，按 Stars 从高到低 | 最多 25 个候选；工作流用 `GITHUB_TOKEN` 鉴权 |
| Hugging Face Daily Papers | 每日论文接口 | 取报告日期及前 2 天共 3 天，最多 12 篇 |
| arXiv API | 按提交时间倒序的 AI 相关论文查询 | 最多 12 篇 |

- 各 RSS/Atom 源的回看窗口是 4–14 天，按关键词筛选 AI 相关内容，每个源有自己的条数上限。整个采集不是只看「当天零时到零时」新发布的内容，而是各来源最近窗口内、尚未被历史日报收录的候选，所以日报中可能包含最近几天内发布的条目。
- 三组必要候选：`frontier` 来自 RSS/Atom、Hacker News 和 Qiita；`githubTop20` 由 GitHub Trending 与 GitHub Search 合并去重，最多 20 个；`papers` 由 Hugging Face Daily Papers 与 arXiv 合并去重，最多 20 篇。
- 单个来源失败不会立刻中断整次采集，失败情况会记录并在日报的「数据说明」中体现；但关键候选不足时采集直接失败、不生成日报：前沿动态候选少于 10 条、没有 GitHub 项目、没有论文，或候选总数少于 20 条。

## 技能在流程中的角色

技能放在 `.dsh/skills/`。DSH 会自动发现项目根目录 `.dsh/skills` 下的技能，工作流不需要额外安装技能，也没有单独运行技能脚本的步骤。两个技能都在 `npm run summarize` 这一步内部使用，不是独立服务、独立任务或常驻进程。

| 技能 | 来源 | 作用 |
| --- | --- | --- |
| `ai-news-daily` | 本项目自定义的日报写作规则 | 规定日报的固定章节和顺序、各板块选材数量、简体中文写法、原文链接和数字必须来自材料、GitHub 表格格式、数据说明写法以及篇幅目标。`summarize.mjs` 读取该技能的 `SKILL.md` 放进提示词；`validate.mjs` 随后按程序规则检查硬性结构和数量 |
| `news-aggregator-skill` | 上游 cclank/news-aggregator-skill（commit `ab8735b017f3676efe65c34d3c50cb852c37e477`） | 作为条目写法的风格参考（标题、来源、摘要、洞察如何组织）。`ai-news-daily` 明确要求只参考写法，忽略它的抓取、运行脚本和保存到 `reports/` 等步骤；它的抓取脚本不会被执行，也不需要安装 Python 依赖 |

上游来源、本地删除的文件和改动记录在 `.dsh/skills/news-aggregator-skill/PROVENANCE.md`。

## 去重与 `state/seen.json`

去重目标是：同一条内容只在第一次写进成功发布的日报时出现，之后的运行不再把旧条目送回模型。

- **指纹怎么来**：哈希指纹是按固定算法把一条内容算成固定长度的摘要，用来判断它是否出现过，不需要保存原文。每个条目最多生成两类指纹：一是 URL（arXiv 链接取论文编号，GitHub 链接取 `owner/repo`，其他链接去掉 `www.`、锚点、跟踪参数和末尾斜杠等再比较）；二是标题（统一全半角、忽略大小写和标点、合并空白，归一化后至少 10 个字符才计入，避免短标题误伤）。每个指纹用 SHA-256 截取前 128 位，即 32 位十六进制字符串。条目的任意一个指纹命中历史已收录或本轮已接受的条目，就按重复过滤。
- **过滤时机**：`npm run collect` 在发起任何网络请求前先读取并校验 `state/seen.json`，抓取后先去掉历史已收录条目和本轮重复条目，再应用各来源数量上限、生成 `raw.json` 和 `digest.md`。被过滤的条目不会占用候选名额，也不会出现在模型材料里；只有未被过滤且在上限内的条目会进入最终材料。
- **状态内容**：`state/seen.json` 是版本化的 JSON（`version: 1`、`updatedAt`、`seen`），`seen` 把 32 位十六进制指纹映射到首次收录的报告日期。文件只保存哈希和日期，不保存 URL 或标题原文。仓库预置一个 `seen` 为空的初始状态，第一次运行时没有历史条目可过滤；此后由 `npm run commit-state` 维护，不需要也不应该人工编辑。
- **更新时机**：只有 `npm run validate` 通过后，`npm run commit-state` 才运行。它读取当天 `raw.json`，把最终交给模型的三个候选数组（`frontier`、`githubTop20`、`papers`）中每个条目的指纹写入 `seen`，首次收录日期记为报告日期；被过滤掉或被数量上限截掉的候选不会被记录。同一批候选重复记录不会重复添加，没有新增指纹时状态文件保持不变。随后提交步骤把当天日报和状态放进同一个提交。
- **失败不推进状态**：采集、生成、校验、记录去重任一步失败，都不会产生提交，远端 `state/seen.json` 保持上一次成功时的内容。失败运行中出现的候选没有被记录，之后重跑仍可以再次入选。
- **为什么必须提交状态**：GitHub 托管 runner 每次运行都是全新检出，不会保留上一次的工作区。只有把 `state/seen.json` 随日报提交回仓库，下一次运行才知道哪些内容已经写过；如果状态只留在 runner 里，运行结束就丢失，去重不会生效。把日报和状态放在同一个提交里，也保证「已发布日报中的条目」与「被标记为已见的条目」保持一致。
- **状态缺失或损坏不会当成空历史**：如果 `state/seen.json` 不存在、不是合法 JSON、版本或结构不对，`npm run collect` 会在发起网络请求前直接报错退出，不会悄悄按「没有历史」继续抓取。遇到这种情况，从 `main` 恢复上一次提交的 `state/seen.json` 后再重跑。

需要注意的边界：

- 去重只在成功推送到远端后生效。如果提交后推送失败，远端既没有新日报也没有新状态，下次运行仍从旧状态开始，可能再次选出同一批候选；重新运行即可。
- 不要删除、清空或回退 `state/seen.json`。删掉状态文件会让后续采集直接失败；清空或把状态恢复到更早版本，会让已经写过的条目重新变成候选；如果只删除某天的日报而保留状态，这些条目仍不会再次入选。
- 去重依据是 URL 和标题的哈希指纹，不做语义判断；不同来源报道同一事件、但链接和标题都不同时，可能都进入材料，由写作规则在成文时合并成一条并并列来源链接。
- 同一时间只运行一个日报任务：工作流使用 `concurrency` 组 `ai-daily-news`，`cancel-in-progress: false`，后触发的运行会等待前一个结束而不是中途取消，避免两次运行同时读写同一份状态。

## 首次启用与手动触发

### 首次启用

1. 确认工作流在 GitHub 仓库 `devcui/news` 的 `main` 分支上。定时任务只在默认分支存在该工作流文件后才会按计划运行。
2. 确认 Actions 有写入权限：工作流已声明 `permissions: contents: write`。如果仓库的 Actions 设置限制了写入，或 `main` 分支有保护规则，需要允许 GitHub Actions 推送，否则最后一步提交或推送会失败。
3. 添加 Repository Secret：打开仓库 **Settings → Secrets and variables → Actions → New repository secret**，Name 填 `DSH_TOKEN`，Secret 填可用于调用模型的 DeepSeek API Token。`DSH_TOKEN` 只映射到生成步骤的 `DEEPSEEK_API_KEY`，其他步骤不注入这个密钥。`GITHUB_TOKEN` 由 Actions 每次运行自动生成，不需要手动创建或配置。
4. 确认 `state/seen.json` 已随仓库提交（初始内容为空状态 `seen: {}`）。采集依赖这个文件判断历史收录；不要把它加入 `.gitignore` 或从仓库删除。
5. 手动触发一次（见下文），确认采集、生成、校验、记录去重、推送五步都通过，并看到 `main` 上出现新的日报和 `state/seen.json` 提交。

### 手动触发

1. 打开仓库的 **Actions** 页面，选择左侧的 **Daily AI News**。
2. 点击 **Run workflow**，分支选择 `main`，再点击 **Run workflow**。
3. 运行期间可点进本次任务查看各步骤日志；完成后到仓库根目录查看当天的 `YYYY_MM_DD.md`，并确认 `main` 上有一个包含日报和 `state/seen.json` 的机器人提交。

手动触发使用触发时刻的 `Asia/Shanghai` 日期，不接受日期参数：漏跑的某一天不会自动补写，手动运行只能生成触发当天的日报。如果当天日报已经存在于 `main`，工作流不会重新生成或覆盖已发布的文件，也不会产生新提交。

生成脚本自身也有防误写保护：直接运行 `npm run summarize` 时，如果同名日报已存在，脚本会报错退出。仅本地确实需要重写某天日报时，才显式设置 `FORCE_REGENERATE=1`；工作流不会设置这个变量。

## Secret 缺失、过期或失败时

| 情况 | 会发生什么 | 处理方式 |
| --- | --- | --- |
| `DSH_TOKEN` 未配置或为空 | `npm run summarize` 拿不到 `DEEPSEEK_API_KEY`，脚本先给出缺少密钥的警告，随后 DSH 因鉴权失败退出；工作流在生成步骤失败。不写日报，不执行校验和记录去重，不提交，`state/seen.json` 不变 | 添加名为 `DSH_TOKEN` 的 Repository Secret，然后手动重新触发 |
| `DSH_TOKEN` 过期、无效、余额不足或无权限 | DSH 调用失败并返回非 0，`npm run summarize` 失败退出；工作流同样停在生成步骤，日报不发布、状态不更新。具体错误看 Actions 日志中生成步骤的输出（runner 上的 `raw/YYYY_MM_DD/dsh-stderr.log` 只保存到本次运行结束，不会提交） | 在 DeepSeek 控制台生成有效 Token（或补充额度），到 **Settings → Secrets and variables → Actions** 更新 `DSH_TOKEN`，不需要改工作流或仓库文件，然后重新触发 |
| Secret 疑似泄露 | 任务不会把密钥写进日志、日报或提交 | 立即在 DeepSeek 控制台吊销旧 Token，更新 `DSH_TOKEN`；不要把 Token 写进任何仓库文件或提交记录 |
| 校验失败 | `npm run validate` 报出具体错误并以非 0 退出；日报不提交，`state/seen.json` 不变 | 根据 Actions 日志里的「`[validate] 错误：`」定位；修正规则、模型输出或材料问题后重新触发。重跑时会重新采集和生成 |
| 采集失败 | `npm run collect` 以非 0 退出，后续步骤都不执行；不发布、状态不变 | 查看采集日志；外部来源临时故障或限流时稍后重试；关键候选不足时检查来源配置和网络 |
| `state/seen.json` 缺失或损坏 | `npm run collect` 在发起网络请求前直接报错退出，不采集、不生成、不提交 | 从 `main` 恢复上一次提交的 `state/seen.json`，不要用空对象或删除文件来处理；确认恢复后重新触发 |
| 提交或推送失败 | 提交只存在于本次 runner，任务结束后丢弃；远端日报和状态都不更新 | 检查 `main` 分支保护、Actions 写入权限和并发修改；工作流已自动 rebase 重试 3 次，仍失败时可重新触发 |
| 暂存区没有变化 | 提交步骤打印提示并正常结束，不创建空提交 | 通常无需处理；若确认当天没有生成新日报，检查是否已有同日日报被跳过 |

## 测试与本地检查

`npm test` 运行 `tests/` 下的离线测试。测试不访问模型或外部 API，不需要 `DSH_TOKEN`，也不会修改仓库里的 `state/seen.json` 或历史日报。CI 里的 Secret 只用于实际执行生成步骤，测试和校验步骤不需要模型密钥。

日常使用入口是 GitHub Actions；本地只用于开发调试，不是本地常驻产品或服务。

## 项目结构

```text
.
├─ .github/workflows/daily.yml      # 每日任务：日期 → 安装 → 采集 → 生成 → 校验 → 记录去重 → 提交推送
├─ .dsh/skills/
│  ├─ ai-news-daily/                # 本项目日报写作规则（DSH 在 summarize 步骤使用）
│  └─ news-aggregator-skill/        # 上游风格参考；PROVENANCE.md 记录来源和改动，脚本不执行
├─ config/
│  └─ sources.json                  # 20 个 RSS/Atom 源、时区与各板块数量上限
├─ scripts/
│  ├─ collect.mjs                   # 抓取、筛选、过滤已见与同轮重复，生成 raw.json 和 digest.md
│  ├─ summarize.mjs                 # 读取材料和技能规则，调用 DSH headless 生成日报
│  ├─ validate.mjs                  # 校验日报结构、章节、链接来源、GitHub 表格和篇幅
│  ├─ dedupe.mjs                    # 条目归一化、SHA-256 指纹、去重状态读写与候选筛选（collect 和 commit-state 共用）
│  └─ commit-state.mjs              # 校验通过后把 raw.json 里的最终候选写入 state/seen.json
├─ tests/                           # 离线测试（不调用模型或外部 API）
├─ state/seen.json                  # 去重状态：初始为空 seen，之后保存已收录条目的哈希指纹与首次收录日期
├─ YYYY_MM_DD.md                    # 每日日报；首次成功运行后出现在仓库根目录
├─ package.json                     # npm 命令：collect / summarize / validate / commit-state / test
├─ package-lock.json                # 锁定依赖，工作流使用 npm ci 安装
└─ README.md
```

其中 `YYYY_MM_DD.md` 由首次成功运行生成并提交；`state/seen.json` 随仓库预置为空状态，并在每次成功发布后更新提交；`raw/`、`node_modules/`、`.env`、`.tmp/` 已在 `.gitignore` 中忽略，不会进入版本库。

## 已知边界

- 项目仍在搭建中，GitHub Actions 上的完整流程尚未验证通过；在首次手动运行成功之前，不要把它当作已经稳定运行的每日服务。
- 外部来源可能限流、改版或临时不可用；单个来源失败会被记录，关键候选不足时当天不发布日报，也不会留下半成品。
- 日报由模型根据抓取材料生成，程序校验只能保证结构、数量、来源链接和篇幅符合规则，不能保证每条摘要都准确；引用和数据以原文链接为准。
- 去重依赖 `state/seen.json` 被成功提交并推送到 `main`；回退状态、删除状态或长期推送失败都会影响去重的连续性。
