# AI 每日简报

<!-- REPORTS_INDEX_START -->
## 日报索引

- **2027-01**
  - [2027_01_01](reports/2027-01/2027_01_01.md)
- **2026-12**
  - [2026_12_31](reports/2026-12/2026_12_31.md)
<!-- REPORTS_INDEX_END -->

## 医学日报入口

除上面的 AI 日报外，仓库还有一条独立运行的医学日报线；它有自己的 workflow、采集代码、报告、审计记录和去重状态，不改变 AI 日报的规则、数据与公众号流程：

- **医学每日简报**：每天北京时间 07:00 生成，先收配置内 37 本顶刊白名单的 PubMed / Europe PMC 论文（最多 40 篇），再用最多 10 条医疗科技新闻补足，最多 50 条，最终按发布时间从近到远排列，不凑数；写作按送入候选逐条生成，模型拒写、漏写或返回无效内容时最多尝试 3 次，仍不完整就保留已通过逐条校验的条目，并先对缺少的原候选补写一轮，补不齐再按实际条数继续审计。内容合规审查只审涉政内容，只按 `pipelines/medical/config/policy.json` 扫描 4 个涉政词库文件（反动词库、政治类型、贪腐词库、新思想启蒙），按中文词边界匹配，长词内部偶合不误伤；涉政词库命中条目由代码删除，只从干净备用候选补位，干净备用不足或全部删空时按实际剩余条数继续审计，符合条件的空报告也会发布，命中词句不交给模型判断。独立审计拒绝、超时、返回无效结果或自动返工两轮后仍未通过时，程序删除被点名/不合法条目并按确定性规则清理后继续发布，不因 AI 审查或返工问题整期阻断；凭据、提示词注入、异常链接等安全硬问题和无法改写的全局标题命中仍阻断。非涉政词库与正常医学术语不触发删除，医学事实与表达严谨性仍按严格规则审查；报告写入 `reports/medical/YYYY-MM/YYYY_MM_DD.md`。人工运行入口：[Actions · Medical Daily Brief](https://github.com/devcui/news/actions/workflows/medical-daily.yml)。

医学线已用 `workflow_dispatch` 手动跑通 2026-12-31 的全流程并通过审计，收录 50 条（白名单论文 40 篇、医疗科技新闻 10 条）、拆成 4 篇文章、生成 1 个公众号草稿。运行记录见 [医学每日简报说明](docs/medical-pipeline.md#实际运行记录)。定时任务已在 2027-01-01 自然触发（比 cron 晚约 4 小时；当日 07:00 运行在词边界误报修复前失败，修复后 2027-01-02 运行验证了构建与草稿链路）；它也不在上面的 AI 日报索引中（该索引只扫描 `reports/YYYY-MM/`）。

## 项目说明

这个仓库在 GitHub Actions 上每天自动生成一篇简体中文 AI 日报。它从固定的公开来源采集新闻、社区讨论、GitHub 项目和论文，也从公开漏洞公告里筛选未读过的漏洞情报。程序先对 RSS 和社区候选做 AI 相关性过滤（纯 AI 来源按白名单免检），再用共享词库过滤候选，随后做历史已见与同轮重复两阶段去重，最后按 `config/weights.json` 的统一权重给前沿候选和论文打分排序：主清单目标 100 条，GitHub Top 20 合集存在时固定占 1 条，其余名额全部由前沿和论文竞争，论文不设固定配额、最低篇数和每源、每语言配额；采集层把选出的干净候选作为本次要写入的 T 条（通常 T = 100，供应或干净候选不足时 T 按实际数量减小并在 `raw.json` 记录缺口，不凑数、不报错），同时把后续干净候选保留为未写入去重状态的备用材料。生成前程序会再次清洗 `raw/vulns`，确保送给模型和备用候选都不含词库命中内容；随后由 DeepSeek Harness（DSH）按项目规则写 T 条主清单和 M 条漏洞。报告先经过代码硬性检查和 AI 内容审计：程序先检查凭据、结构与数量，并用同步词库逐词扫描全文，任一命中即按硬性违规拦截、不交给模型判断；命中内容会被遮蔽，前 2 轮由 AI 删除或中性改写，并只能从程序预筛过的干净备用候选中补位，修订版重新校验、复扫。第 2 轮后仍有词库、结构或审计问题，或者 AI 审计/整改被拒绝、超时、返回无效结果时，程序直接删除问题或命中条目、重新编号并改写数据说明，复扫并校验通过后按实际剩余条数发布，不再整期阻断；只有凭据泄漏、连有效空报告也无法构造等安全/系统硬问题才阻断。最后由 `validate` 做最终结构校验，若本次经过过滤或确定性清理，则按审计记录里哈希绑定的实际条数校验。全部通过后，才更新 README 索引和去重状态，并由单独的发布任务把报告、README、去重状态和同步后的技能在同一个提交里推回仓库。提交成功后，只读的 `wechat` 任务再把这份已审计的报告排版并保存到微信公众号草稿箱，默认不自动发布。

它解决的问题很具体：每天要看的 AI 信息很多，来源又分散在英文、中文、日文、韩文站点里；手工整理耗时，直接让模型自由发挥又容易漏掉出处、写错数字、重复写旧闻，或者为少写找理由；如果直接把模型输出推上公开仓库或公众号，也可能误带敏感内容或凭据。这里把取数、AI 过滤、词库预过滤、历史与同轮去重、按统一权重打分并确定当天条数、检查必需字段交给程序，把“根据程序选定的候选写出中文日报”交给 DSH，再用代码词库硬性扫描和独立的内容审计检查报告；发现违规时，程序会拦截命中内容，整改阶段只从筛过的备用候选里补位并重新校验、复审；两轮整改后仍有词库、结构或审计问题，或 AI 审计/整改不可用时，程序会删除问题条目、按确定性规则清理并按实际剩余条数发布，不再整期阻断。公众号只在报告提交成功后保存草稿，排版后的最终文章在调用任何微信接口前由代码按同一词库再扫描一遍，命中就拒绝；是否需要发布仍由人工决定。选哪些条目、排到什么名次、当天写多少条由 `collect` 的权重、词库过滤和实际供应决定；DSH 不自行改候选池，写作时仍按选定条目写，但不能靠占位话凑数，少写或写坏的条目由后续审计清理，不再让整期作废。

在仓库里的产出只有一篇 Markdown 日报，不是网站，也不是实时资讯流；报告通过审计并提交后，还会由 `wechat` 任务排版并保存到微信公众号草稿箱（默认不自动发布）。仓库不导出 CSV，也不生成单独的漏洞 CSV、表格或附件。来源站点用什么语言发布，不影响最终产出：最终报告和公众号文章都使用中文：

```text
reports/YYYY-MM/YYYY_MM_DD.md
```

例如 2026 年 12 月 31 日的报告保存为 `reports/2026-12/2026_12_31.md`。`reports/YYYY-MM/` 按年月分目录，README 顶部的“日报索引”由脚本扫描这些文件生成，最新月份和最新日期排在最前面；没有任何报告时显示“暂无日报”，当前已收录 `2026_12_31`。

## 日报里有什么

每篇报告由两部分组成，不再使用旧版的六板块分组结构：先是一份连续编号的主清单，后面是单独的漏洞情报段。所有正文使用简体中文；模型名、项目名、产品名、CVE 编号等专有名词可以保留原文。主清单目标 100 条、漏洞情报目标 50 条；当天实际写多少条由采集层按供应和词库过滤后的容量选定，写作和整改都要求尽量写满；如果模型仍少写、超写或拒写，审计阶段会先尝试返工，再按确定性规则删除不合法条目、重编号并按实际剩余条数发布。漏洞只写在这份日报的 `## 漏洞情报` 段里，不会另外导出 CSV 或独立报告。

### 主清单

- 目标 100 条（由 `config/sources.json` 的 `limits.targetTotal` 决定，当前为 100），实际条数 `T = raw.meta.targetN` 是采集层按统一权重、词库过滤后的当日干净供应量选出的数量，编号必须从 `1` 连续到 `T`，不分组、不加栏目小标题。供应充足时 `T = 100`；GitHub Top 20 合集存在时固定占 1 条（内含最多 20 个仓库项目），其余名额由前沿候选与论文按统一权重竞争，不再固定“前沿 59 条 + 论文 40 条 + GitHub 1 条”，也不设每源、每语言配额或论文固定配额、最低篇数。供应不足时采集层会把 `T` 降到实际可用数量并记录 `raw.meta.shortfall`，不会为了凑满 100 条而补假材料，也不会因候选总数少于 100 在该阶段抛硬错；写满 `T` 是提示词和正常路径的目标，模型少写或超写时由审计阶段最多 2 轮整改，之后程序删除不合法条目、重编号并按实际剩余条数发布，最终编号到实际剩余条数为止。
- 每条写成 `N. [中文标题](原始链接)`，下面用 2–5 句、约 100–220 个汉字讲清发生了什么、至少 2 个来自材料的具体事实细节（数字、版本、主体、方法、机制或结果）以及为什么重要、影响谁。正文的深度要求来自写作规则；`validate` 另外设置了防呆下限：主正文至少 40 个汉字并以句末标点结束。标题、链接和事实都必须来自此次采集材料。材料较少时只写材料中确有的核心事实并据实收短，但不得跳过预选条目、不得用占位话凑数。
- 论文、新闻社区内容和 GitHub 合集都放在同一份主清单里，不单开板块。论文候选池目标 99 篇：先由 `dailypaper-skills` 取最近 3 天、每天 `top_n=33` 的评分结果（3×33），去重后不足 99 篇时并入 `candidate_pool_size=60` 的宽候选，仍不足再用 Hugging Face Daily Papers 与 arXiv 原生接口回退合并；仍不足 99 篇就按实际可用数量参与排序，不设最低篇数，也不报错。前沿候选和论文使用同一个公式打分：`100 × typeWeights[类型] × Σ(信号权重 × 归一化信号) × languageMultiplier`，默认前沿与论文类型权重都是 1.0；中文、日文、韩文语言乘数为 1.05，英文为 1.0，只轻微影响顺序，不作名额保底。最终按总分从高到低写入主清单。凡是按权重选入 `raw.papers` 的论文，模型都必须写进主清单，论文入选数由采集层权重和供应决定，不再由模型二次筛选。
- GitHub 项目合集只占 1 条主清单，存在合集时固定占用，不参与前沿和论文的分数竞争；没有合集时，100 个名额全部由前沿和论文竞争。标题例如 `GitHub 当日 AI 项目 Top 13`（数字是本次实际项目数，最多 20 项，不是写死的 20）。合集内部按采集顺序逐项列出 `1) [owner/repo](仓库链接)：中文说明`；每项写 2–3 句、约 70–140 个汉字，讲清是什么、核心设计或技术路线（与其他项目的差异）、为什么火或值得看（热度依据）、适合谁用，写成单一自然段，不加字段标签或小标题；`validate` 的防呆下限是每个子项至少 40 个汉字。子项不单独占用主清单编号。抓取仓库材料时，单个仓库 README 最多读取 2 MiB（2,097,152 字节），最多取 4200 字符，提示词中每个仓库最多提供 2200 字符，要求模型基于材料重写而不是照抄仓库描述。
- 主清单最后一行是唯一的 `> 数据说明：……`，写明日期、实际总条数 T、三类来源的实际构成（前沿入选 X 条、候选 F 条；论文入选 R 篇、候选 P 篇；GitHub Top G 计 1 条，含 G 项）和去重口径。`T < 100` 时，必须用一句平实的话写明“候选池共 T 条，不足 100 按实际收录 T 条，未凑数”；不得用“部分材料信息不足”作为少写理由，也不得写“材料未说明/待核实/需查原文”等占位或元话语。全文没有分组标题、标签、表格、代码块或旧固定字段。

### 漏洞情报

漏洞段以唯一的二级标题 `## 漏洞情报` 开始，目标 50 条、最多 50 条；采集层按风险选出的 `M = vulns.meta.targetN` 条必须全部写出，编号从 `V1` 连续到 `VM`，不能增删、重排、合并或重复。它只出现在日报正文里，不另外导出 CSV 或独立漏洞报告。每条仍固定为五个字段，说明深度比旧版更强：

```text
V1. [CVE-2026-1234 中文漏洞标题](公告原始链接)
- 是什么：漏洞类型、触发条件或成因，以及可能造成的数据泄露、远程代码执行或服务中断等后果。
- 影响谁：受影响的产品、版本或部署条件。
- 严重度：高
- 在野利用：是
- 修复：升级到已修复版本或缓解措施。
```

每条漏洞固定包含 5 个各占一行的字段：`是什么`、`影响谁`、`严重度`、`在野利用`、`修复`。`是什么` 必须基于公告内容用不少于 2 句中文讲清漏洞成因、触发机制和影响后果，至少 20 个汉字，不能只写漏洞类型、复述标题或写占位；其余字段也必须有实际内容。`严重度` 只能取 `严重`、`高`、`中`、`低`、`未标注`；`在野利用` 只能取 `是`、`否`、`未知`；公告没有写的内容写“公告未说明”或“未知”，不能猜版本或补细节。标题含中文，材料里有 CVE 编号时标题必须出现该 CVE 编号；链接只能来自本次漏洞采集材料。

合格且未读的漏洞不足 50 条时，按实际数量 `M` 收录并写明“合格候选不足，未凑数”。若一条合格且未读的候选都没有，`collect:vulns` 会直接报错并停止本次运行，不会写出空漏洞材料，也不会静默生成一个没有 V 条目的漏洞段；生成和校验规则保留的 `M = 0` 分支只用于人工提供空漏洞材料时的防御。采集层会把未入选的合格候选保留在 `vulns.reserves`（默认最多 20 条），只用于内容审计整改补位，不写入去重状态。漏洞段最后一行同样是 `> 数据说明：……`，写明 M、来源覆盖与缺失情况。

### 格式示意

```markdown
# AI 每日简报｜YYYY-MM-DD

1. [中文标题](原始链接)
正文用两到五句话、约一百到两百二十个汉字说明核心事实，至少给出两个具体数字、方法或结果，并说明为什么重要、适合谁看。

2. [中文标题](原始链接)
正文。

> 数据说明：YYYY-MM-DD；主清单共 T 条，其中 frontier 入选 X 条（候选 F 条）、论文入选 R 篇（候选 P 篇）、GitHub Top G 计 1 条（含 G 个项目）；同一材料只计一次，已按去重规则过滤历史已见和同轮重复，前沿与社区候选已做 AI 相关性筛选。若 T < 100，此处还需写明：候选池共 T 条，不足 100 按实际收录 T 条，未凑数。

## 漏洞情报

V1. [CVE-2026-1234 中文漏洞标题](公告原始链接)
- 是什么：漏洞类型、触发方式、成因和可能后果，至少二十个汉字。
- 影响谁：……
- 严重度：高
- 在野利用：是
- 修复：……

> 数据说明：YYYY-MM-DD；本日漏洞情报 M 条（不足 50 条为合格候选不足，未凑数）；来源覆盖情况……
```

### 数量与校验

- 主清单目标 100 条（`config/sources.json` 的 `limits.targetTotal`，当前为 100）。`raw.meta.targetN` 是采集层先用共享词库清洗候选、再按统一权重和当日干净供应量选定的当天主清单条数 `T`，正常干净供应充足时 `T = 100`。`T` 由前沿入选 X 条、论文入选 R 篇和 GitHub 合集占位（有合集时为 1 条，否则为 0）组成；GitHub 合集内部最多 20 个项目只计 1 条。论文不设固定配额、最低篇数，也不设每源、每语言配额；凡是被统一权重选入 `raw.papers` 的论文，正常写作和整改中都应写进主清单，确需删除时由审计清理记录并降验覆盖。
- 候选供应不足时，`collect` 把 `T` 降到实际可用数量，并在 `raw.meta.shortfall` 记录缺口，不会因为总数少于 100 条就在采集阶段抛硬错；`T < 100` 时数据说明必须如实写明“候选池共 T 条，不足 100 按实际收录 T 条，未凑数”。不得用“部分材料信息不足”作为少写理由。`raw.meta.preFiltered` 记录主清单候选在词库过滤阶段删除的数量和字段。
- 正常写作仍要求尽量写满程序预选的 `T` 条主清单：提示词和 `ai-news-daily` 写作规则要求编号 `1..T` 连续、不重号、不跳号、不自行删减、合并或跳过，也不得用占位话凑数。`validate` 计算 `expectedMain = min(raw.meta.targetN, 实际候选容量)`（前沿 + 论文 + GitHub 合集占位）；模型少写、自行跳过、重复、超写或漏论文时，审计先最多整改 2 轮，仍不满足就由确定性清理删除不合法条目、按源码/论文覆盖验收剩余条目并重新编号。只有 `audit.json` 通过、带哈希绑定的 `filtered` 和/或 `recovery` 记录时，`validate` 才按审计记录的实际差额校验；正常未清理路径仍要求条数等于该值。`raw.meta.targetN` 不是非负整数或超过 100 同样会被拒绝。
- 漏洞情报目标 50 条（`TARGET_VULNS = 50`）。采集层按风险排序选出 `M = vulns.meta.targetN` 条，`summarize` 调用模型前先清除其中命中词库的候选并重算 `targetN`/缺口说明；模型正常按材料给定顺序写 `V1..VM`，不能无理由增删、重排、合并或重复。模型少写、超写、不合法或审计/整改不可用时，由审计删除问题条目并重编号，`validate` 按清理记录的实际条数校验。合格且未读的漏洞不足 50 条时按实际供应写 `M` 条，并在数据说明写明“合格候选不足，未凑数”；若采集时一条都没有，`collect:vulns` 会直接报错，不写出空漏洞材料。
- `npm run validate` 还检查报告结构、标题与编号、GitHub 合集完整且子项数量等于实际项目数 `G`、主正文至少 40 个汉字、GitHub 子项至少 40 个汉字、漏洞五字段与枚举值、`是什么` 至少 20 个汉字、所有链接是否来自对应的 `raw.json` / `vulns.json`（包括标题链接和正文链接，禁止材料之外的链接）、数据说明，以及正文中的占位或元话语等；报告中的论文条数不得超过 `raw.papers` 候选篇数，审计清理删除论文时须同步记录并降验覆盖。它不判断“哪条更重要”或“事实表述是否准确”，这部分仍由写作规则、内容审计和人工复核负责。
- 备用材料：主清单的 `raw.reserves.frontier` / `raw.reserves.papers`（默认各 30 条，保留原排序、不写入去重状态）和漏洞的 `vulns.reserves`（默认最多 20 条）都在采集/写稿前剔除词库命中候选，只用于内容审计发现问题时的自动整改补位；未实际用到的备用候选不进入报告，也不记入 state。

## 每天什么时候出

- 定时任务使用 cron `0 22 * * *`：每天 UTC 22:00 触发，对应次日 Asia/Shanghai 06:00；原 00:00 档已改为北京时间早上 06:00。
- 报告日期按运行开始时的 Asia/Shanghai 日历日期计算，不按 UTC 日期。例如 UTC 12 月 30 日 22:00（北京时间 12 月 31 日 06:00）触发的运行，报告日期是 12 月 31 日，文件是 `reports/2026-12/2026_12_31.md`。
- GitHub Actions 的定时触发可能有几分钟或更久的延迟；报告日期仍按上海日期（或显式指定的日期）计算。
- 当天的报告文件已经存在时，构建任务会跳过后续所有生成步骤，也不会上传发布包；发布任务和公众号任务都因条件不满足直接跳过。运行正常结束，不覆盖已有报告，不重复采集、生成、审计、提交或保存草稿。

## 怎么手动触发

进入仓库的 GitHub Actions 页面，左侧选择 `Daily AI News`，点击 `Run workflow`：

- `date` 输入框可选，格式必须是真实的 `YYYY-MM-DD`；留空时使用 Asia/Shanghai 当天日期。
- 手动输入的 `date` 优先级最高；留空时依次参考环境变量 `REPORT_DATE`、仓库变量 `REPORT_DATE`、环境变量 `TARGET_DATE`、仓库变量 `TARGET_DATE`，都为空时取上海当天日期。
- 工作流顶层权限为 `permissions: contents: read`；构建任务只有 `contents: read`，发布任务单独声明 `contents: write`，公众号任务只有 `contents: read`。发布任务只在构建成功、当天报告原本不存在时运行；公众号任务还要等发布任务成功后才运行。并发组为 `ai-daily-news`（`cancel-in-progress: false`），同一时间只运行一个发布流程。
- 需要补发某个缺失日期时，可以在 `date` 里填该日期再运行。若该日期已经有报告，运行仍会直接跳过，不会重写，也不会重新保存草稿。手动触发没有单独的“跳过公众号”输入：只要当天报告原本不存在，且构建与发布成功，公众号任务也会执行（只保存到草稿箱，不自动发布）。
- 只是把已有日报重发到草稿箱：在 Actions 左侧选择 `WeChat Resend Draft` → `Run workflow`，`report_path` 填 `reports/YYYY-MM/YYYY_MM_DD.md`，或在 `date` 填 `YYYY-MM-DD`（两者都留空表示上海当天）；工作流会先用 `scripts/clean-report.mjs` 删除报告里的词库命中条目、重编号并复扫，把清理后的报告提交回 `main`；确认清理成功后，可通过 `delete_media_ids` 传入旧草稿 ID 删除已确认要被替换的旧草稿，再调用 `scripts/wechat-publish.mjs --draft-only --report ...` 做最终词库门禁并保存新草稿。它不调用 DSH、不采集、不跑测试，也不会触发 `Daily AI News`；重复运行仍会新建草稿，除非显式传入旧的 `delete_media_ids`。
- 已经发布过的报告不建议通过先删文件再重跑来重写：去重状态已经记录了当天入选的条目，重跑会被当作旧闻过滤，结果和原来不一致（见下文“去重与状态”）。

## Secret 与权限

| 名称 | 在哪里配置 | 用途 |
| --- | --- | --- |
| `DSH_TOKEN` | 仓库 Settings → Secrets and variables → Actions → New repository secret | 仅映射给 `summarize` 和 `audit` 两步的环境变量 `DEEPSEEK_API_KEY`，供 DSH 生成报告、内容审计以及审计发现问题后的自动整改和复审 |
| `NVD_API_KEY` | 同上，可选 | 只传给 `collect:vulns`，缩短 NVD API 的请求间隔；不配置也能运行，只是 NVD 查询更慢、更容易受公共限流影响 |
| `GITHUB_TOKEN` | 由 GitHub Actions 自动提供，不需要手工配置 | 构建任务只有只读权限，只传给 `collect` 和 `collect:vulns` 用于 GitHub API 搜索和 GHSA 漏洞抓取；发布任务单独有写权限，只在最后的提交推送步骤临时写入 `origin` URL，步骤退出即恢复不带 token 的 URL |
| `APPID` | 仓库 Settings → Secrets and variables → Actions → New repository secret | 只映射给 `wechat` 任务保存草稿步骤，以及 `WeChat Resend Draft` 的删除旧草稿、保存新草稿步骤的环境变量 `WECHAT_APP_ID`，用于获取公众号稳定 token、上传封面、调用 `draft/add` 创建草稿和按需调用 `draft/delete`；默认与工作流只保存草稿，不提交发布。这是公众号 AppID，本身不是秘密，但仍按 Actions Secret 管理，只注入这些步骤 |
| `APPSECRET` | 同上 | 只映射给上述公众号步骤的环境变量 `WECHAT_APP_SECRET`；公众号 AppSecret，属于敏感凭据。若怀疑泄露，需要在公众平台重置 AppSecret，并同步更新这个 Secret |

`GITHUB_TOKEN` 在构建阶段是只读的，写权限只出现在 `publish` 任务最后一步，以及手动重发工作流中清洗报告的提交推送步骤；`NVD_API_KEY` 只出现在 `collect:vulns` 的 `env` 中；`DSH_TOKEN` 只出现在 `summarize` 和 `audit` 两步的 `env` 中，并映射成 `DEEPSEEK_API_KEY`；`APPID` 和 `APPSECRET` 只出现在 `wechat` 任务保存草稿步骤和手动重发的删除/保存草稿步骤的 `env` 中，分别映射成 `WECHAT_APP_ID` 和 `WECHAT_APP_SECRET`。`WECHAT_PROXY_URL` 不是 Secret，默认值直接写在这些步骤的 `env` 里，指向用户自有的 Cloudflare Worker 代理；`build` 和 `publish` 任务都拿不到公众号凭据。`update-skills.mjs` 不读取、也不接收任何 GitHub token。仓库需要允许 Actions 向 `main` 分支写入，发布任务和手动重发才能推送。

### 隔离与最小权限

- 权限拆分：工作流顶层是 `permissions: contents: read`。`build` 任务只声明 `contents: read`，负责生成、测试、内容审计（含同步词库代码硬性扫描、命中内容遮蔽、结构校验错误捕获、最多 2 轮自动整改、备用候选补位和复审）、最终校验、更新索引和打包，超时 180 分钟，其中内容审计步骤单独限时 60 分钟；`publish` 任务单独声明 `contents: write`，只在 `build` 成功且当天报告不存在时运行，超时 20 分钟；`wechat` 任务只声明 `contents: read`，只在 `build` 与 `publish` 都成功且当天报告原本不存在时运行，超时 15 分钟。三个任务的 `checkout` 都设置 `persist-credentials: false`，不会把凭据留在仓库的 git 配置里。
- 发布任务只做三件事：检出仓库、下载发布包、用 `git` 提交并推送。它不运行仓库里的 Node/Python 脚本，也不运行第三方技能；写 token 只在最后一步临时写入 `origin` URL，并用 `trap` 在步骤退出时恢复为无 token 地址；最多尝试 3 次 `git pull --rebase` + `git push`，不强制推送。
- 公众号任务只做五件事：检出仓库、准备 Node 24、按锁文件安装 Node 依赖、下载审计后的发布包、运行 `node scripts/wechat-publish.mjs --draft-only --report "$REPORT_FILE"`。脚本在渲染前以及每次调用草稿接口前，都会用共享词库扫描最终文章的标题、摘要、正文 HTML 和原文链接，任一命中就失败且不调用任何微信接口；通过后才在默认路径下调用 `stable_token`、上传封面和 `draft/add` 创建草稿，不调用 `freepublish/submit`，也不轮询发布结果。它不运行任何 Python/DSH 步骤，也不写仓库或去重状态，检出同样不保留凭据。该步骤只在自身 `env` 中拿到 `APPID`、`APPSECRET` 映射出的 `WECHAT_APP_ID`、`WECHAT_APP_SECRET` 和非秘密的 `WECHAT_PROXY_URL`，拿不到 `GITHUB_TOKEN`、`DSH_TOKEN` 或 `NVD_API_KEY`；脚本不启动子进程，直接读取本步骤的环境变量。排版使用仓库依赖 `@rbbtsn0w/wechat-markdown`，`npm ci` 在无 Secret 的环境中安装该依赖。
- 子进程环境白名单：`scripts/lib/child-env.mjs` 的 `buildSafeEnv` 只保留 `PATH`、`HOME`、临时目录、系统目录、代理和 `DSH_*` 等运行必需项，再加上调用方显式追加的变量。第三方采集脚本（cclank、OPML、dailypaper、GitHub 读取）、`summarize`/`audit` 启动的 DSH、以及 `git sync` 都通过它构造环境；没有显式追加 token 的子进程不会继承 `GITHUB_TOKEN`、`NVD_API_KEY` 或 `DSH_TOKEN`。`wechat` 任务不启动子进程，公众号凭据只注入它自己的发布步骤。
- 脱敏与发布包隔离：stderr、错误信息和审计日志在写入前先脱敏；词库命中词句不会进入模型提示词、错误日志或审计摘要：主日报的审计/整改提示词把命中内容替换为 `【词库命中已遮蔽】`，审计记录只保存词数、次数和命中行号，不保存命中词句。报告正文里如果出现疑似令牌、密钥、私钥或已知 Secret 原文，`audit` 会在调用模型前直接按 P0“凭据泄漏”阻断，凭据相关 finding 的 quote 只写 `[已隐藏]`。发布包 artifact（`publish-bundle`）只包含报告、`README.md`、`state/seen.json`、`state/vuln-seen.json`、`skills.lock.json` 和 `.dsh/skills`；`publish` 和 `wechat` 都从这份发布包读取已审计的报告与索引，不会拿到模型原始输出、审计提示词或整改过程文件。独立于上游审计标记，`scripts/wechat-publish.mjs` 与医学线 `publishWithLedger` 在调用微信草稿接口前还会各自按词库复扫最终文章；手动重发会先用 `scripts/clean-report.mjs` 清洗报告并提交回 `main`。
- 失败诊断 artifact（`daily-debug-<run_id>`）只上传 `raw/<date>/raw.json`、`raw/<date>/vulns.json`、`raw/<date>/vulns.md`、`raw/<date>/audit.json`、`state/seen.json`、`state/vuln-seen.json` 和 `skills.lock.json`，用于定位输入材料和审计结论。审计/整改提示词、模型原始输出、DSH stderr 日志、词库命中词句、整改尝试文件（`audit-repair-attempt-*`）和模型返回的审计原文摘录都不上传；疑似凭据被拦截时，`audit.json` 里的 quote 只有 `[已隐藏]`；词库命中时 `audit.json` 只保留统计和行号，不保存命中词句。

### Secret 缺失或过期时会发生什么

1. `summarize` 调用 DSH 时缺少凭据或凭据失效，DSH 以非零状态退出，`npm run summarize` 随之失败并阻断本次构建（没有报告可供发布）。如果 summarize 成功，但 `audit` 启动时环境里完全没有凭据（例如 `DSH_TOKEN` 被移除），这属于系统配置错误，`audit` 会在调用模型前直接失败并阻断本次构建；如果凭据只是失效或被模型拒绝，或者 AI 审计/自动整改时 DSH 非零退出、超时、返回无效 JSON，`audit` 会把问题当作 AI 审查不可用，删除无法确认或不合法的条目并按确定性规则清理后继续发布，不再因 AI 审查失败停止构建。报告自身含凭据、提示词注入、异常链接，或程序无法构造有效的空报告等安全/系统硬问题时仍失败。
2. 如果 summarize 失败，`audit`、`validate`、`update-readme-index`、`commit-state`、上传发布包和 `publish` 任务都不会执行；如果清理/审计后仍无法得到通过结构、凭据和词库校验的报告，后面的步骤同样不会执行。工作区里可能已生成的报告或审计整改内容不会进入仓库，`state/seen.json` 和 `state/vuln-seen.json` 没有被更新，备用候选也不会被记为已见；本次采集临时产生的文件随运行器销毁。
3. 在 GitHub 仓库的 Secrets 里更新 `DSH_TOKEN` 后，重新手动触发同一天的任务即可。因为报告和去重状态都没有进入仓库，重跑会重新采集、生成和审计。如果当天报告已存在，工作流会直接跳过，不会为此补跑审计或重写报告。
4. `APPID` 或 `APPSECRET` 缺失、失效，或者 Worker 代理不可用、微信草稿接口返回权限错误（如 `40164`）时，前面的 `build` 和 `publish` 已经完成，报告与去重状态已经提交；随后 `wechat` 任务在保存草稿步骤失败并让本次工作流标红，不会回滚提交。修复 Secret 或 Worker 配置后，先到公众号后台核对草稿箱里是否已有草稿，再决定是否人工处理；工作流不会自动补发，同一天的报告已存在时重跑也会跳过，而且脚本没有跨运行幂等，不要反复重跑。

## 整体流程：GitHub Actions 每天执行什么

工作流文件是 `.github/workflows/daily.yml`，只使用 GitHub 官方动作（`actions/checkout@v4`、`actions/setup-node@v4`、`actions/setup-python@v5`、`actions/upload-artifact@v4`、`actions/download-artifact@v4`）。顶层权限为 `permissions: contents: read`；并发组 `ai-daily-news` 不允许取消正在进行的运行。流程拆成三个任务：`build` → `publish` → `wechat`；cron 为 `0 22 * * *`，对应次日北京时间 06:00。

- `build`（权限 `contents: read`，超时 180 分钟）：检出仓库、计算日期、检查报告是否存在、安装环境、离线测试、同步技能、采集主清单与漏洞（含词库预过滤）、DSH 生成、内容审计（含词库代码硬性扫描、命中内容遮蔽、结构校验错误捕获、最多 2 轮自动整改、干净备用候选补位，以及 AI 审计/返工不可用或返工耗尽后的确定性删除清理，审计步骤超时 60 分钟）、最终校验、更新 README 索引、写入去重状态，最后把要发布的文件打成 `publish-bundle`。
- `publish`（权限 `contents: write`，超时 20 分钟）：需要 `build` 成功，并且当天报告原本不存在（`exists != 'true'`）。它只检出仓库、下载 `publish-bundle`，再用 `git` 提交和推送；不执行仓库代码或第三方技能。
- `wechat`（权限 `contents: read`，超时 15 分钟，依赖 `build` 和 `publish`）：需要 `build` 和 `publish` 都成功，并且当天报告原本不存在（`build.outputs.exists != 'true'`）。它检出仓库、准备 Node 24、下载 `publish-bundle`，再运行公众号脚本把报告保存到草稿箱；只有 `publish` 已把审计后的报告提交推送成功，公众号任务才会执行，因此保存到草稿箱的就是通过校验与内容审计的同一份报告。

### 构建任务（18 步）

| 顺序 | 步骤 | 做什么 | 关键配置和产出 |
| --- | --- | --- | --- |
| 1 | 检出仓库 | `actions/checkout@v4` 检出 `main`，`fetch-depth: 0`，`persist-credentials: false` | 后续命令在仓库根目录运行；不把凭据留在 git 配置 |
| 2 | 计算报告日期 | 读取手动输入 `date`、环境变量 `REPORT_DATE` / `TARGET_DATE`、仓库变量 `REPORT_DATE` / `TARGET_DATE`，都为空时用 `TZ=Asia/Shanghai date +%F` | 校验真实日历日期，写入 `GITHUB_ENV` 和步骤输出：`REPORT_DATE`、`REPORT_MONTH`（`YYYY-MM`）、`REPORT_DIR`（`reports/YYYY-MM`）、`REPORT_FILE`（`reports/YYYY-MM/YYYY_MM_DD.md`）；后续命令、索引、审计和发布都用这一组变量 |
| 3 | 检查当天报告是否存在 | 检查 `$REPORT_FILE` 文件是否存在 | 存在则标记 `exists=true`；第 4–17 步都带 `if: steps.existing.outputs.exists != 'true'`，全部跳过；第 18 步只在失败时运行，正常也跳过；`publish` 和 `wechat` 的 `if` 都不成立而跳过。运行正常结束，不覆盖、不审计、不提交，也不向公众号发布 |
| 4 | 安装 Node.js 24 | `actions/setup-node@v4`（Node `24`，npm 缓存 `package-lock.json`） | DSH 需要 Node 24 |
| 5 | 安装 Python 3.12 | `actions/setup-python@v5`（Python `3.12`，pip 缓存 `requirements.txt`） | Python 供采集技能脚本使用 |
| 6 | 安装 Node 依赖 | `npm ci`（超时 10 分钟） | 版本以 `package-lock.json` 为准 |
| 7 | 同步第三方技能 | `node scripts/update-skills.mjs`（超时 15 分钟） | 按 `skills.lock.json` 同步 5 个上游技能：`news-aggregator-skill`、`dailypaper-skills`、`sepia`、`classify-speech`、`sensitive-lexicon`；不传 `GITHUB_TOKEN`；不设置 `STRICT_SKILL_SYNC`，同步失败只告警并保留已提交的锁定版本 |
| 8 | 离线测试 | `npm test`（超时 10 分钟） | 243 项离线测试（21 个测试文件，含 22 项内容审计测试、5 项候选词库过滤测试、5 项历史报告清洗测试、4 项发布门禁测试、4 项草稿删除 CLI 测试、公众号草稿/渲染 mock 测试、3 个子进程环境测试、5 个工作流权限与 Secret 隔离测试等），不调用模型和外部 API，也不访问真实微信 API |
| 9 | 安装 Python 依赖 | `python -m pip install -r .dsh/skills/news-aggregator-skill/requirements.txt`（超时 5 分钟） | 只安装 `requests`、`beautifulsoup4` 等轻量依赖，不安装 Playwright |
| 10 | 采集主清单候选 | `npm run collect`（超时 20 分钟；环境变量 `REPORT_DATE`、`GITHUB_TOKEN`） | 按 AI 过滤、共享词库预过滤、历史/同轮去重和统一权重全局选出当天主清单 T 条（目标 100，干净候选不足时按实际供应减小并记录 `shortfall`），并把未入选的后续干净候选保留在 `raw.reserves.frontier` / `raw.reserves.papers`；生成 `raw/<date>/raw.json`、`raw/<date>/raw.md`；`raw/` 被 `.gitignore` 忽略 |
| 11 | 采集漏洞情报 | `npm run collect:vulns`（超时 10 分钟；`REPORT_DATE`、`GITHUB_TOKEN`、`NVD_API_KEY`，`NEWS_VULN_STATE_FILE=state/vuln-seen.json`） | 生成 `raw/<date>/vulns.json`、`raw/<date>/vulns.md`；脚本只读取漏洞去重状态，不写入 |
| 12 | 生成报告 | `npm run summarize`（超时 30 分钟；`DEEPSEEK_API_KEY: ${{ secrets.DSH_TOKEN }}`，`DSH_TIMEOUT_MS=840000`） | 调用前再清洗 `raw/<date>/vulns*`（剔除词库命中的漏洞候选，防止模型复述），再 DSH headless 分两次调用：先尽量写满主清单全部 T 条（不得自行跳过、删减、合并；`raw.papers` 的每篇论文都必须写入；正文 2–5 句，信息少时据实收短但不得占位或跳过），再尽量写满全部 M 条漏洞（最多 50、五字段、`是什么` ≥20 汉字）；模型少写、超写、漏论文或拒写都不再让整期作废，由后续审计整改和确定性清理处理，成功才写入 `$REPORT_FILE`。提示词、原始输出、错误日志留在 `raw/<date>/` |
| 13 | 内容审计与自动整改 | `npm run audit`（超时 60 分钟；`REPORT_DATE`、`DEEPSEEK_API_KEY: ${{ secrets.DSH_TOKEN }}`、`AUDIT_TIMEOUT_MS=600000`） | 每轮先做凭据扫描（命中 P0 直接阻断，不进入整改）；再用代码逐词扫描同步词库目录下全部 `.txt` 文件的全部 3696 个非空词条（不按长度或字符类型过滤），任一命中即按 P0“严重违规-词库命中”跳过当轮 AI 审计；同时执行结构/数量/论文覆盖/占位话/链接校验（错误作为 P0 发现）。凭据命中立即失败；凭据、结构与词库均无命中时，才把命中内容已遮蔽的带行号报告与 `classify-speech` 的 L0–L4 规范交给 DSH 返回严格 JSON。结构错误、词库命中、AI finding 或写作缺陷先进入最多 2 轮自动整改：AI 输出整篇修订版，只能删改问题内容，或从程序预先剔除词库命中词的 `reserve_frontier` / `reserve_papers` / `reserve_vulnerabilities` 中补位。每轮重新 `validate`、重扫词库。若审计/整改调用被拒绝、超时、凭据失效、DSH 非零或返回无效 JSON（启动前完全无凭据则直接失败），或 2 轮整改后仍有词库命中、结构/AI finding，程序转入确定性清理：删除命中、被点名或不合法条目，按源码/论文覆盖验收剩余条目，重新编号、重建占位说明、必要时空洞移除，复扫词库并做结构校验；通过后按实际剩余条数发布，在 `audit.json` 记录 `filtered` / `recovery` / `aiAuditStatus` 与最终报告哈希；该路径不再额外调用 AI 审计。只有凭据泄漏、无法构造有效空报告（或全局固定标题命中词库）等安全/系统硬问题才失败并阻断索引、状态、打包和发布；输出 `raw/<date>/audit.json`、`audit.md`、`audit-prompt.md`、脱敏 stderr 与整改尝试文件（不进入发布包和调试 artifact） |
| 14 | 最终校验 | `npm run validate`（超时 5 分钟；`REPORT_DATE`） | 审计通过后对最终报告再次执行结构校验：正常情况下主清单条数等于程序预选的 T 条（`expectedMain = min(targetN, 候选容量)`）、漏洞条数等于 `vulns.meta.targetN`，并检查结构、字段、链接来源、论文覆盖等；当 `raw/<date>/audit.json` 为 `verdict=pass`、带哈希绑定的 `filtered` 和/或 `recovery` 记录且 `reportSha256` 与当前报告一致时，按记录的实际删除/恢复差额校验。校验失败立即退出，不执行索引、状态记录、打包或发布 |
| 15 | 更新 README 索引 | `node scripts/update-readme-index.mjs`（超时 5 分钟；`REPORT_DATE`、`REPORT_FILE`） | 只在审计通过后运行；根据 `reports/` 重新生成 README 顶部标记之间的索引 |
| 16 | 记录去重状态 | `npm run commit-state`（超时 5 分钟；`REPORT_DATE`、`NEWS_VULN_STATE_FILE`） | 只在审计通过后运行；把本次最终入选并出现在报告中的主清单候选与漏洞写入 `state/seen.json` 和 `state/vuln-seen.json`（含审计整改实际引用并合并的备用候选）；未入选、被过滤和未使用的 reserves 不标记 |
| 17 | 上传发布包 | `actions/upload-artifact@v4`，名称 `publish-bundle`，保留 7 天，包含隐藏文件 | 只打包 `$REPORT_FILE`、`README.md`、`state/seen.json`、`state/vuln-seen.json`、`skills.lock.json` 和 `.dsh/skills`；文件缺失会报错 |
| 18 | 上传失败诊断 | `if: failure()`，`actions/upload-artifact@v4`，名称 `daily-debug-<run_id>`，保留 7 天 | 只上传 `raw/<date>/raw.json`、`raw/<date>/vulns.json`、`raw/<date>/vulns.md`、`raw/<date>/audit.json`、`state/seen.json`、`state/vuln-seen.json`、`skills.lock.json`；不上传提示词、模型输出、DSH stderr、词库命中词句或审计原文摘录；没有文件时不报错 |

### 发布任务（3 步）

| 顺序 | 步骤 | 做什么 | 关键配置 |
| --- | --- | --- | --- |
| 1 | 检出仓库 | `actions/checkout@v4` 检出 `main`，`fetch-depth: 0`，`persist-credentials: false` | 发布任务不使用仓库里的代码和技能，只使用 git |
| 2 | 下载发布包 | `actions/download-artifact@v4`，名称 `publish-bundle`，解压到 `.` | 只拿到当天报告、README、两个 state、`skills.lock.json` 和 `.dsh/skills` |
| 3 | 提交并推送 | 检查报告、README、两个 state、`skills.lock.json` 和技能目录存在；配置 `github-actions[bot]` 身份；`git add -A -- "$REPORT_FILE" README.md state skills.lock.json .dsh/skills`；没有暂存变化则正常结束；否则提交 `chore: publish AI daily report <REPORT_DATE>`；最多 3 次尝试 `git pull --rebase origin main && git push origin HEAD:main`，每次失败先 `git rebase --abort` 并等 5 秒；3 次都失败则任务失败；不强制推送 | 超时 10 分钟；环境变量 `REPORT_DATE`、`REPORT_FILE`、`GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}`；仅在尝试推送前把带 token 的 URL 写入 `origin`，用 `trap` 在步骤退出（无论成功失败）时恢复无 token 的 URL |

### 公众号保存草稿任务（5 步）

`wechat` 任务以 `needs: [build, publish]` 依赖前两个任务，并且只在 `build` 和 `publish` 都成功、且运行前当天报告不存在时执行；它是只读任务，把审计后的报告保存到微信公众号草稿箱，不提交发布，也不修改仓库、README 索引或去重状态。

| 顺序 | 步骤 | 做什么 | 关键配置 |
| --- | --- | --- | --- |
| 1 | 检出仓库 | `actions/checkout@v4` 检出 `main`，`fetch-depth: 0`，`persist-credentials: false` | 只读，不回写仓库，也不把凭据留在 git 配置 |
| 2 | 安装 Node.js 24 | `actions/setup-node@v4`（Node `24`） | 为公众号脚本准备 Node 24，不运行 Python/DSH 步骤 |
| 3 | 安装 Node 依赖 | `npm ci`（超时 10 分钟） | 按 `package-lock.json` 安装 `@rbbtsn0w/wechat-markdown`；此步骤不注入任何 Secret |
| 4 | 下载发布包 | `actions/download-artifact@v4`，名称 `publish-bundle`，解压到 `.` | 只拿到已通过 `validate` 和 `audit` 的报告、README、两个 state、`skills.lock.json` 和 `.dsh/skills`；不下载 raw 调试材料 |
| 5 | 保存到微信公众号草稿箱 | 运行 `node scripts/wechat-publish.mjs --draft-only --report "$REPORT_FILE"`；渲染前后各用共享词库扫描最终文章，命中即失败且不调用任何微信接口；通过后默认经 Cloudflare Worker 代理 `https://aged-resonance-9dd8.devcui.workers.dev` 转发微信 API，默认作者“小崔”；用 `@rbbtsn0w/wechat-markdown` 渲染并拆成多篇，上传封面，调用 `stable_token` → `uploadimg` → `draft/add` 创建草稿；不调用 `freepublish/submit`，也不轮询发布结果 | 超时 10 分钟（任务总超时 15 分钟）；环境变量 `REPORT_DATE`、`REPORT_FILE`、`WECHAT_APP_ID: ${{ secrets.APPID }}`、`WECHAT_APP_SECRET: ${{ secrets.APPSECRET }}`、`WECHAT_PROXY_URL: https://aged-resonance-9dd8.devcui.workers.dev`；不接收 `GITHUB_TOKEN`、`DSH_TOKEN` 或 `NVD_API_KEY` |

失败时，构建任务最后会尝试用 `actions/upload-artifact@v4` 上传诊断文件（名称为 `daily-debug-<run_id>`，保留 7 天）：只包括 `raw/<date>/raw.json`、`raw/<date>/vulns.json`、`raw/<date>/vulns.md`、`raw/<date>/audit.json`、两个 state 文件和 `skills.lock.json`；提示词、模型原始输出、DSH stderr 日志和词库命中词句都不上传。`raw/` 不会进入仓库，上传与否以这些文件实际存在为准。工作流没有 CSV 生成或上传步骤，不会把日报或漏洞导出成 CSV 产物。

几个关键约束：

- 第 10–14 步任意一步失败（主清单采集、漏洞采集、生成、校验或审计），都不会执行第 15–17 步的索引、状态记录和打包，也不会触发 `publish` 和 `wechat`；本次运行对工作区或 state 的临时修改只存在于运行器，下一次运行仍以仓库中已提交的状态为准。
- `audit` 与最终 `validate` 仍会拦截安全问题，但普通内容/条数/AI 故障不再整期阻断：凭据泄漏、提示词注入、异常链接或无法构造有效空报告等硬问题直接失败；结构校验错误、词库命中、AI finding、模型少写/超写或必须整改的问题先进入最多 2 轮自动整改，整改只能删改，或从程序筛出的、不含词库命中词的备用候选补位，每轮后重新 `validate`、重扫词库；AI 审计/整改被拒绝、超时、凭据失效、DSH 非零、返回无效 JSON，或两轮整改后仍有词库/结构/AI finding 时，程序删除问题或命中条目、重新编号并复扫，零命中且结构校验通过就按实际剩余条数发布。只有凭据泄漏、无法生成有效空报告/全局固定标题命中词库等硬问题，或过滤后仍无法通过结构/词库校验，才不更新 README 索引、不执行 `commit-state`、不提交或发布；此时 `publish` 和 `wechat` 都不会运行，state 保持原样。
- 发布任务把报告、README 索引、两个 state 文件、`skills.lock.json` 和同步后的技能放在同一个提交里推送，不单独发布半成品。如果暂存区没有变化，发布步骤正常结束；当天报告已存在时构建会跳过，`publish` 和 `wechat` 也都不会运行。
- 发布任务最多重试 3 次推送；如果都失败（例如分支保护、权限或网络问题），任务失败，`wechat` 因依赖不满足也不会运行；远程仓库不会出现报告或新状态，下一次运行重新从仓库读取状态。
- 公众号任务在 `publish` 成功之后才执行，把 `publish-bundle` 中已通过校验和内容审计的同一份报告保存到草稿箱，不自动发布。它失败时，前面的报告、README、state 和技能提交已经完成，不会回滚，也不会自动重试；`wechat` 任务没有写仓库权限，不修改报告和去重状态。
- 技能同步成功时，`.dsh/skills` 下 5 个上游技能副本与 `skills.lock.json` 随当天报告一起提交；同步失败时默认保留仓库中锁定版本的技能继续运行。

## 微信公众号（只保存到草稿箱）

`wechat` 任务是公开仓库之外的附加步骤：它只在 `build` 和 `publish` 都成功、且运行前当天报告不存在时运行，把 `publish-bundle` 里同一份通过 `validate` 与 `audit` 的报告排版并保存到微信公众号草稿箱，**不自动发布**。用户要求“不用自动发布，只要到我草稿箱”，因此脚本默认和 workflow 都只调用 `--draft-only`；旧版完整发布逻辑仅在显式 `--publish` 时保留（为兼容测试，生产流程不使用）。默认通过用户已有的 Cloudflare Worker 代理 `https://aged-resonance-9dd8.devcui.workers.dev` 转发微信 API；Worker 协议、凭据边界、账号权限和风险说明见 `docs/wechat-publishing.md`（该文档部分内容仍是旧“自动发布/轮询”口径，当前默认行为以本节和脚本的 `--draft-only` 为准）。公众号任务只读仓库，不修改报告、索引和去重状态。`workflow_dispatch` 没有单独跳过公众号的输入，手动触发前要确认当天确实需要保存到草稿箱且公众号凭据可用。

脚本在默认/草稿模式下完成的事情：

- 用第三方程序库 `@rbbtsn0w/wechat-markdown@2.1.4`（ISC，`renderMarkdownToWechat`，非 AI）把 Markdown 转成带内联样式的 HTML；按单篇 18,000 字符以内的目标拆成多篇（微信硬上限为单篇 20,000 字符），保留顶层 `N.` 的连续编号，脚注随所在篇章输出；多篇时标题带篇序号，默认作者为“小崔”。
- 经 Worker 代理（或显式应急直连）调用微信接口：获取稳定 token、上传封面素材（默认 `assets/wechat-cover.jpg`，写入永久图片素材）、调用 `draft/add` 创建草稿（每批最多 8 篇）。默认流程到此结束：不调用 `freepublish/submit`，也不轮询发布结果。
- 发送前不判断内容是否 AI 相关，也不判断版权；内容安全依赖上游 `validate` 和 `audit` 已通过。日志会隐藏 AppSecret、`access_token` 和 AppID。

需要人工处理或在后台完成的事情：

- 文章只在草稿箱里，需要人工核对后在公众号后台发布；合集“AI日报”、原创声明、赞赏、留言、自定义菜单等目前都不能由脚本自动完成，需要后台手动操作。本脚本不调用群发接口，也没有自动群发。
- 历史上完整发布路径的 `freepublish/submit` 接口曾返回 `48001`（接口未授权）：发布接口通常只对认证公众号（企业等已认证主体）和认证服务号开放，个人主体或未认证账号可能没有该权限；草稿 API 在该账号上正常。因此默认改走草稿箱，不再依赖发布接口权限。
- 微信返回 `40164` 时，表示调用 IP 不在白名单：需要把 Worker 的出网公网 IP 加入公众号后台的 IP 白名单（报错信息里通常会给出 IP）。不要添加 GitHub Actions 运行器的动态 IP；默认走 Worker 代理就是为了避开每次运行 IP 变化的问题。
- Worker 会接触 AppSecret 和带 `access_token` 的请求，必须使用自己控制、可信的 Worker；默认代理地址只是当前配置，不是公共保障。代理失败时脚本不会静默改成直连，除非显式设置 `WECHAT_DIRECT=1` 做应急直连（此时更易触发 `40164`）。
- 脚本没有跨运行的幂等保护：同一份日报重复执行会再次创建草稿（默认模式）或再次提交发布（仅显式 `--publish`）；`draft/add` 和 `freepublish/submit` 没有幂等键。工作流靠“报告已存在则跳过”避免正常重复运行，但这也意味着公众号步骤在报告提交之后失败时，重跑同一天工作流不会补存；现在可手动触发 `WeChat Resend Draft`：它先清洗报告中的词库命中条目、把清理结果提交回 `main`，再按需删除旧草稿并保存新的干净草稿。默认草稿模式不包含发布轮询；草稿接口失败时不会自动重试，如果一次运行拆成多篇，可能已有部分批次成功，错误信息会说明前几批已完成。

草稿模式已经实测：2026-12-31 的 Actions 运行 52823018796 成功把整份日报保存为 9 篇文章（2 个草稿批次：8+1），未调用发布接口；旧版手动重发工作流也曾在 2026-12-31 的日报上实测保存草稿（运行 [52877649948](https://github.com/devcui/news/actions/runs/52877649948)，8+1 批）。那个版本只重新保存草稿，不检查词库、不提交清洗结果，现已被下面的清洗 + 删除 + 保存流程取代；此前 `48001` 来自 `freepublish/submit` 无权限，不是草稿接口问题；`wechat` 任务已包含 `npm ci` 安装排版依赖。

## 多技能如何分工

这个项目组合了六个技能，但它们不是六个独立服务，也不会每个技能各调一次模型。采集阶段由 Node 脚本调起第三方技能里的 Python 程序取数，并由 `collect.mjs` 完成 AI 过滤、词库预过滤、两阶段去重、加权全局排序、确定当天条数和保留干净备用候选；生成阶段由 DSH 做两次调用，读取 `ai-news-daily` 的适配规则和 `sepia` 的中文审校参考，正常写出程序预选的 T 条主清单和 M 条漏洞；模型少写/超写由后续审计整改或清理，写作调用本身被拒绝、超时或无输出不在审计兜底内，需重跑生成步骤。校验之后由 `audit` 先做程序硬性检查：凭据泄漏直接阻断；`sensitive-lexicon` 的 12 个词库文件全部 3696 个词条由代码逐词扫描，任一命中即按硬性违规拦截并跳过当轮 AI 审计，词库命中不会交给模型做语境豁免；凭据、结构与词库扫描全部通过后，才调用 DSH 按 `classify-speech` 的规范原文做内容审计。命中词句在提示词里被遮蔽，也不写入审计记录；自动整改最多 2 轮，只允许删改或从程序预筛的干净备用候选补位，每轮后重新 `validate`、重扫词库并复审；AI 审计/整改被拒绝、超时、凭据失效、返回无效输出，或两轮后仍有词库、结构、AI finding 时，程序删除问题/命中条目、按源码和论文覆盖验收剩余条目、重新编号并复扫，通过后按实际剩余条数发布，不再整期阻断。最后，公众号保存前还会由代码对渲染后的文章标题、摘要、正文 HTML 和原文链接按同一词库再扫描一次，命中就拒绝调用任何微信接口；手动重发则在发送前先清洗报告并把清洗结果提交回 `main`。

| 技能 | 来源与归属 | 在流程里做什么 | 运行方式与回退 |
| --- | --- | --- | --- |
| `news-aggregator-skill` | 上游 `cclank/news-aggregator-skill`（README 声明 MIT，上游无独立 LICENSE 文件），由 `skills.lock.json` 跟踪；仓库内 `.dsh/skills/news-aggregator-skill` 是隔离副本 | 采集编排：用 `fetch_news.py` 抓 Hacker News、Dev.to、Lobsters、AI Newsletters、AIHOT、Import AI、Latent Space AINews 这 7 个子源；用 `fetch_user_feeds.py` 按项目生成的 OPML 抓 `config/sources.json` 里配置的 35 个 RSS/Atom 源 | 在 `collect` 阶段由 `scripts/collect.mjs` 直接调用，Python 子进程使用环境白名单启动，不接收 GitHub token。技能调用失败时，本项目 `collect.mjs` 负责回退：Hacker News、Dev.to、Lobsters 回退到各自的公开接口，Import AI 无近 7 天更新或为空时回退公开 RSS，Latent Space AINews 经公开页面解析补充，多语 RSS 回退到本项目的原生 RSS/Atom 解析；每个来源的成功、回退或失败状态都写入 `raw.meta.sources`，单源失败不阻断出报。采集回来的 RSS 与社区候选在进入权重排序前，要求标题或摘要命中强 AI 信号词（纯 AI 来源按 `aiExempt` 白名单免检），只看 URL 或弱词不保留。它的反捏造、统一中文条目等写作方法只作为参考资料，不执行其中的交互命令 |
| `dailypaper-skills` | 上游 `huangkiki/dailypaper-skills`（Apache-2.0），由 `skills.lock.json` 跟踪；仓库内 `.dsh/skills/dailypaper-skills` 是隔离副本 | 论文与 GitHub 采集：`fetch_and_score.py` 抓取并筛选 Hugging Face Daily Papers / arXiv 论文；`fetch_trending.py` 抓取 GitHub Trending 项目 | 在 `collect` 阶段由 `scripts/collect.mjs` 调用，子进程使用环境白名单启动，不接收 GitHub token。论文先调用 `fetch_and_score.py` 取最近 3 天、每天 `top_n=33` 的评分结果，并生成 `candidate_pool_size=60` 的宽候选；去重后不足 99 篇时先并入宽候选，仍不足再回退 Hugging Face Daily Papers 与 arXiv 原生接口，仍不足则按实际可用数量参与统一排序，不报错。GitHub Trending 失败或为空时回退 GitHub Search API，并尽力抓取各仓库 README 摘要（单仓库最多读取 2 MiB，最多取 4200 字符）。论文的 `score` 归一化后作为质量信号，与新鲜度、摘要、来源类型、HF 点赞一起进入统一权重排序；有 GitHub 合集时固定占 1 条主清单。其论文与项目条目的“事实 + 影响/创新视角”方法只作写作参考 |
| `sepia` | 上游 `Nanako0129/sepia`（MIT），由 `skills.lock.json` 跟踪；仓库内 `.dsh/skills/sepia` 是隔离副本 | 中文精简审校：提供“一题一条、中文重写、事实与判断分开、先说中心思想再给要点、短句清楚、反幻觉”等编辑原则 | 只在 `summarize` 阶段由 `scripts/summarize.mjs` 读取其 `SKILL.md` 文本并放入 DSH 提示词，作为写作参考；不运行 sepia 的任何脚本、菜单、安装或更新命令，也不把它的模板/固定字段当成报告规则 |
| `classify-speech` | 上游 `cyxm/classify-speech`（`master`，锁定提交 `a0d5ee8b6f74546a8225ea15dcc3507d71568d14`，README 声明 MIT），由 `skills.lock.json` 跟踪；仓库内 `.dsh/skills/classify-speech` 是隔离副本 | 内容审计规范：一套面向评论/内容审核的 5 层分类体系，包含 `L0-index.md`、`L1-categories.md`、`L2-base-dimension.md`、`L2-history-dimension.md`、`L3-orthogonal.md`、`L4-judgment.md`，覆盖 9 大类、34 子类（违法 24 子类、不良 10 子类）；上游没有 `SKILL.md`，本地补了一个薄 `SKILL.md` 作为发现入口，只做导航和新闻场景说明，不改变上游规则 | 在 `audit` 阶段由 `scripts/audit.mjs` 读取 L0–L4 原文并随报告交给审计模型。规范原本面向评论；在程序凭据与词库硬性扫描全部通过、词库零命中后，才由模型结合语境审核：合法的客观报道、漏洞通报、事件新闻不能只因出现普通用词或公开人物姓名而被判违规；只有文本本身宣扬、教唆、煽动、组织违法活动，或构成侮辱谩骂、谣言、色情、暴力血腥、诈骗、赌博、违禁品交易、隐私侵害等违规内容时才判为 finding，交整改删除或改写；两轮后仍存在或 AI 不可用则删除问题条目并确定性清理；同步词库命中由代码硬性拦截，不交模型豁免。不运行上游任何脚本 |
| `sensitive-lexicon` | 上游 `konsheng/Sensitive-lexicon`（`main`，锁定提交 `68a595fb24d31bd9f882c081b4252443a69ac57b`，MIT），由 `skills.lock.json` 跟踪；仓库内 `.dsh/skills/sensitive-lexicon` 是隔离副本；本地薄 `SKILL.md` 与 `PROVENANCE.md` 只说明用法，不改词库词条 | 硬性敏感词表：只同步 12 个高风险类别的词库文件（不是上游全量约 6.37 万词），包括暴恐、涉枪涉爆、色情、色情类型、反动、政治类型、贪腐、补充、广告类型、其他、新思想启蒙、民生；不按词长、字符类型或自造词表增删词条，当前 12 个文件共 3696 个不同词 | 在 `audit` 阶段通过 `scripts/lib/sensitive-lexicon.mjs` 逐词扫描报告：主日报读取全部 12 个词库文件，任一命中即按 P0“严重违规-词库命中”硬性拦截，不交模型做语境豁免；医学线只读取 `pipelines/medical/config/policy.json` 的 `lexiconFiles`（4 个涉政词库：反动词库、政治类型、贪腐词库、新思想启蒙），按中文词边界匹配（短词落在更长中文词内部时不命中，不误伤核蛋白等正常医学词），只对涉政命中硬性拦截和删除补位，非涉政词库与正常医学术语不阻断，医学事实与表达严谨性仍严格审查。命中词句不写入提示词、错误日志或审计摘要，只保留词数、次数和行号；主日报把命中位置替换为 `【词库命中已遮蔽】` 后整篇整改，备用候选先由程序剔除含命中词者；2 轮整改后如果只剩词库命中，主日报由代码过滤命中的主清单/漏洞条目、重新编号并复扫，零命中且结构校验通过就按实际剩余条数发布；医学线按涉政词库由代码直接删除命中条目，只对干净备用候选调用模型补位，补位输出复扫不合格会被丢弃，干净备用不足或全部删空时按实际剩余条数（可为 0 条）继续审计发布，无法通过改说明消除的全局涉政命中仍整期失败。凭据泄漏由 `scripts/lib/child-env.mjs` 自动扫描另做硬拦截。只同步指定词库文件，不运行上游脚本 |
| `ai-news-daily` | 本项目自有 `.dsh/skills/ai-news-daily`，不在上游同步列表里 | 项目适配层，只管最终写作规则：日报结构；主清单按采集层选定的 `raw.meta.targetN`（`T`，通常 100，供应不足时更小）**尽量写满全部 T 条**，编号从 1 连续，不得自行跳过、删减、合并或再筛选；`raw.papers` 的论文全部要写，不设固定篇数、配额或最低篇数；不得用“材料未说明/需查原文/待核实/信息不足”等占位或元话语凑数；正文 2–5 句约 100–220 个汉字及至少 2 个具体事实的深度要求，材料少时据实收短但不得跳过；`T < 100` 时数据说明写明“候选池共 T 条，不足 100 按实际收录 T 条，未凑数”；GitHub 子项 2–3 句约 70–140 个汉字并讲清设计/热度/适用对象；漏洞尽量 M 条、五字段及 `是什么` ≥20 个汉字、最多 50 条，不足 50 时说明合格候选不足；链接与证据约束、参考技能冲突时的优先级、输出前自检；模型实际少写、超写、漏论文或拒写时仍输出报告，由审计整改或确定性清理按实际剩余条数发布 | `summarize.mjs` 读取其 `SKILL.md` 全文并放进两次 DSH 提示词（主清单和漏洞段）。它不负责采集、打分或排序，也不调用工具；DSH 在 headless 模式下按这些规则把程序预选的候选写成报告，不联网、不抓正文、不运行脚本 |

技能同步由 `scripts/update-skills.mjs` 完成：它按 `skills.lock.json` 记录的上游仓库、分支和包含文件范围拉取公开内容，更新 5 个上游技能副本与 lock 文件，只使用 Node 内置模块和 `git`，不需要也不会接收 GitHub token。`classify-speech` 跟踪 `master`，其余 4 个跟踪 `main`；`sensitive-lexicon` 只同步指定的 12 个词库文件和相关说明文件，`classify-speech` 与 `sensitive-lexicon` 都会保留本地的薄 `SKILL.md`。默认同步失败只发出警告并保留仓库里已提交的固定版本，只有设置 `STRICT_SKILL_SYNC=1` 才会让失败变成非零退出。`build` 任务的第 7 步会在采集前执行同步，发布任务把更新后的 5 个上游技能和 lock 一起提交；`ai-news-daily` 是本地适配规则，不参与同步。

## 采集范围与产出

主清单和漏洞情报告诉读者“今天发生了什么”，但两部分来自不同的采集程序，去重状态也分开保存。

| 类别 | 来源 | 数量与口径 |
| --- | --- | --- |
| RSS/Atom 订阅源 | `config/sources.json` 中的 35 个源：英文 18 个、中文 6 个、日文 6 个、韩文 5 个 | 英文包括 OpenAI News、Google DeepMind Blog、Hugging Face Blog、Simon Willison's Weblog、MIT Technology Review AI、The Verge AI、Ars Technica AI、TechCrunch AI、Import AI、LessWrong、AI Alignment Forum、DEV Community AI、Microsoft Research Blog、NVIDIA Blog、Apple Machine Learning Research、Berkeley AI Research (BAIR)、AWS Machine Learning Blog、Databricks Blog；中文包括量子位、V2EX、少数派、爱范儿、雷峰网、钛媒体；日文包括 Zenn AI トピック、はてなブックマーク IT、Publickey、ITmedia AI+、AINOW、Qiita AI；韩文包括 GeekNews、Byline Network、Kakao Tech、NAVER D2、ZDNet Korea。完整定义以配置文件为准。纯 AI 源按 `aiExempt` 免检，其余源必须标题或摘要命中强 AI 信号词；抓取层保留每源单次抓取条数和超时限制，但入选不设每源或每语言名额 |
| 社区、Newsletter 子源 | `news-aggregator-skill` 的 7 个源 | Hacker News、Dev.to、Lobsters、AI Newsletters、AIHOT、Import AI、Latent Space AINews；Hacker News 取近 48 小时（`hnHours: 48`）、分数达到默认 30 分且最多 10 条，Hacker News、Dev.to、Lobsters 可回退公开接口，Import AI 回退公开 RSS，Latent Space AINews 经公开页面解析补充；非豁免子源同样要求标题或摘要命中强 AI 信号词 |
| 论文 | `dailypaper-skills`、Hugging Face Daily Papers、arXiv | 取近 3 天；`dailypaper-skills` 每天 `top_n=33` 组成 99 篇候选池，`candidate_pool_size=60` 的宽候选在去重后不足时补入，仍不足回退 HF Daily Papers 与 arXiv 原生接口；不设最低篇数，不因论文不足报错，按实际可用数量参与统一权重排序；凡被统一权重选入 `raw.papers` 的论文，模型都必须写进主清单；未入选的后续候选进入 `raw.reserves.papers`（默认最多 30 条）供审计整改补位 |
| GitHub 项目 | GitHub Trending、GitHub Search API | Trending 由 `dailypaper-skills` 抓取；失败或为空时回退 GitHub Search（`topic:ai`、近 7 天、按 star 排序）。最终汇总成一个 GitHub 合集条目（Top 20，按实际项目数 G 标记标题），并尽力抓取各仓库 README 摘要补充材料，单仓库最多 4200 字符；提示词中每个仓库说明最多 2200 字符。合集存在时固定占主清单 1 条（不参与前沿/论文的分数竞争），没有合集时全部名额由前沿和论文竞争 |
| 漏洞情报 | CISA KEV、NVD API 2.0、GitHub Global Security Advisories（GHSA） | 统计窗口默认为 `REPORT_DATE` 前 7 天（`VULN_LOOKBACK_DAYS` 可设 1–60 天）；目标 50 条，KEV/在野利用优先于 CVSS，其余要求 CVSS ≥ 7（或无分数时 HIGH/CRITICAL）且有产品/版本信息、至少一个公告或补丁链接；不降低门槛凑数。AI 相关漏洞最多 30 条，非 AI 合格候选足够时至少保留 20 条非 AI 席位。未入选的合格候选保留在 `vulns.reserves`（默认最多 20 条），只用于审计整改补位，不写入去重状态 |

采集结果：

- `raw/<YYYY-MM-DD>/raw.json`：主清单的结构化材料与 `meta`（报告日期、实际选定条数 `targetN`、目标条数、来源状态、各来源条数、AI 过滤统计、去重统计、候选不足说明 `shortfall`、备用数量等），以及 `selection`（统一权重选择结果：各池候选数、入选条数、分数线 `cutoff`、未入选第一名 `firstUnselected`、完整 `ranking` 的分数与信号、使用的权重）；顶层还保留 `reserves.frontier` / `reserves.papers`（默认各最多 30 条，按原排序，未写入去重状态）。`raw/<YYYY-MM-DD>/raw.md`：同样的材料写给人和模型看的版本。`raw/` 整体不提交。
- `raw/<YYYY-MM-DD>/vulns.json` 与 `vulns.md`：漏洞候选、风险排序、来源覆盖与缺口说明；`vulns.json` 顶层含 `reserves`（默认最多 20 条合格未选候选，供审计整改补位，不写入状态）。
- `raw/<YYYY-MM-DD>/audit.json` 与 `audit.md`：内容审计的结构化结果与中文摘要（结论 `verdict`、findings、自动整改次数 `repairsDone`、词库命中统计、凭据命中数等）；同目录的 `audit-prompt.md`、`audit-dsh-stderr.log` 是审计提示词与脱敏后的 DSH 错误日志，自动整改时还会生成 `audit-repair-attempt-*.md`、对应的校验 JSON 和整改提示词/错误日志。审计模型最终 stdout 只解析，不单独落盘；这些提示词、整改中间结果和日志都不进入发布包或调试 artifact。
- RSS 和社区候选（frontier 池）在进入权重排序前做 AI 相关性过滤：普通来源必须标题或摘要命中强 AI 信号词才保留，只看 URL 或弱词不保留。强词例如 `AI`、`LLM`、`GPT`、`OpenAI`、`Anthropic`、`Claude`、`Gemini`、`DeepSeek`、`Qwen`、`Llama`、`Mistral`、`agentic`、`multi-agent`、`MCP`、`RAG`、`transformer`、`diffusion models`、神经网络、机器学习、深度学习、多模态、推理模型、大模型、生成式 AI、具身智能、人工知能、大規模言語モデル、생성형 AI、인공지능、멀티모달 等；`agent`/`agents`、`open source`、`benchmark`、`prompt`、`inference`、`robotics`、`reasoning`、`neural`、`diffusion`、`sota` 等弱词单独出现不触发，单独的“机器人/ロボット/로봇”也不触发（保留“机器人大脑/人形机器人/具身智能/휴머노이드”等组合）。摘要参与判断：只在摘要里出现的强 AI 信号词同样会保留。社会新闻、事故、边境死亡等非 AI 内容即使来自订阅源也会被剔除。纯 AI 来源按 `config/sources.json` 中的 `aiExempt: true` 白名单免检，目前有 13 个 RSS/Atom 源（OpenAI News、Google DeepMind Blog、Hugging Face Blog、Import AI、AI Alignment Forum、DEV Community AI、量子位、Zenn AI トピック、Apple Machine Learning Research、Berkeley AI Research (BAIR)、ITmedia AI+、AINOW、Qiita AI）和 3 个社区/Newsletter 子源（AI Newsletters、Import AI、Latent Space AINews）；未豁免的 AWS Machine Learning Blog、Microsoft Research Blog、Databricks Blog、LessWrong、MIT Technology Review AI、NAVER D2、ZDNet Korea 等仍须标题或摘要命中。论文来自 AI 论文源，GitHub 使用 AI 主题检索与筛选，不经过这道关键词过滤。被过滤的数量写入 `raw.json` 的 `meta.aiFiltered`（分 `rss`、`cclank`、`frontier` 和合计 `total`）。
- 入选不再按每源、每语言或固定论文篇数截断：所有通过 AI 过滤和历史/同轮去重的候选都进入统一权重排序；只有最终入选并出现在报告中的条目由 `commit-state` 记为已见，未入选不标记，下一轮仍可参与。未入选的后续前沿候选进入 `raw.reserves.frontier`（默认最多 30 条），与 `raw.reserves.papers` 一样只用于内容审计整改补位，不写入状态。抓取层仍保留每个来源的单次抓取条数、超时与并发限制（见 `config/sources.json`），用于控制请求量和耗时，不是入选配额。
- 每个来源的失败会记录在 `meta.sources` 里（状态为 `ok`、`fallback` 或 `error`，附可读错误），不会用编造内容补空缺；单源失败或回退成功不影响出报，论文候选不足也不会报错。漏洞模块没有任何合格候选时仍会直接报错，避免生成空漏洞段。
- 摘要裁剪上限：主清单新闻/社区材料摘要最多 3600 字符，论文摘要最多 2000 字符，GitHub 整组合集说明最多 1200 字符、每个仓库说明最多 2200 字符，漏洞公告最多 2600 字符（定义在 `scripts/summarize.mjs` 顶部）。抓取阶段保留的全文优先供采集和回退使用，进入 DSH 提示词前统一按这些上限裁剪，避免两次生成的提示词过长。
- 生成阶段写出的调试文件也留在 `raw/<date>/`：`prompt-main.md`、`prompt-vulns.md`、`model-output-main.md`、`model-output-vulns.md`、`dsh-stderr-main.log`、`dsh-stderr-vulns.log`；自动整改时还有 `audit-repair-*` 系列文件。它们都不提交、不上传发布包，也不在失败诊断 artifact 的上传范围内。

## 内容审计、自动整改与凭据检查

内容审计在 `validate` 通过之后、更新 README 索引和记录去重状态之前运行，由 `npm run audit`（`scripts/audit.mjs`）调用 DSH headless 完成，是“先审、发现问题就自动整改、再复审；整改被拒绝/不可用或两轮后仍有词库、结构、审计问题就确定性删除清理并按实际条数发布”的内容闸门。第三方 `classify-speech`（`master` 分支，L0–L4 技能文本）提供 5 层分类方法、9 大类 34 子类（违法 24 子类、不良 10 子类）的审核规范；`konsheng/Sensitive-lexicon`（MIT）提供硬性词库，本项目只同步 12 个风险类词库（不是上游全量约 6.37 万词），不按词长或字符类型过滤，共 3696 个不同词，任一命中即按硬性违规拦截并跳过当轮 AI 审计，不因客观报道、引用或新闻语境豁免。`config/audit.json` 不保存任何敏感词表或词长阈值；凭据扫描直接阻断。审计步骤最多进行初始审计和 2 轮自动整改，每轮可能包含审计/整改 DSH 调用，单次 DSH 超时 10 分钟，workflow 该步骤超时 60 分钟；如果 AI 审计/整改被拒绝、凭据失效、DSH 非零、超时、返回无效结果，或两轮后仍有词库/结构/AI finding，程序删除命中、被点名或不合法条目，重编号并复扫，按实际剩余条数发布；只有凭据、提示词注入、异常链接或无法构造有效空报告（含全局固定标题命中词库）才阻断。命中词句在提示词中遮蔽，不写入审计记录。

审计材料与规则：

| 材料或规则 | 来源 | 怎么用 |
| --- | --- | --- |
| 报告正文 | `reports/YYYY-MM/YYYY_MM_DD.md` | 带行号交给审计模型；finding 用行号和原文片段定位 |
| 内容分类规范 | `.dsh/skills/classify-speech` 的 `L0-index.md` 到 `L4-judgment.md` 原文 | 5 层、9 大类、34 子类（违法 24、不良 10）的审核框架；上游没有 `SKILL.md`，本地薄入口只做导航和新闻场景说明 |
| 词库硬性扫描 | `.dsh/skills/sensitive-lexicon` 的 12 个风险类词库（目录下全部 `.txt` 文件） | 全部 3696 个不同词（全部非空词条，不筛单字、短词或数字）；逐词扫描整份报告，任一命中即生成 P0“严重违规-词库命中”、跳过当轮 AI 审计并阻止当前版本通过；全量命中都用于拦截与整改，审计记录只保存词数、次数和命中行号，不保存命中词句；整改提示词中命中位置替换为 `【词库命中已遮蔽】`；整改第 2 轮后仍有词库命中，或 AI 审计/整改不可用/拒绝/无效时，程序进入确定性清理：删除命中或不合法条目、重编号、复扫并校验，按实际剩余条数发布，审计记录保存 `filtered` / `recovery` 与最终报告哈希 |
| 自动凭据扫描 | `scripts/lib/child-env.mjs` | 检查令牌和私钥形态（`ghp_`、`github_pat_`、`sk-`、AWS 密钥、`Bearer`、`PRIVATE KEY` 等）以及本次运行环境里已知 Secret 的原文 |

- 词库命中是硬性违规，不是线索，也不由模型做语境豁免。程序对同步词库目录的全部 12 个词库文件、3696 个不同词逐词扫描报告全文（包括标题、正文、数据说明、链接文字等）；纯 ASCII 词条按整词、不区分大小写匹配，其余词条按子串、不区分大小写匹配（先做 Unicode NFC 归一化）；医学线不做子串直配，而是按中文词边界匹配，短词落在更长中文词内时不命中（如“核蛋白”不因包含更短词被误删，单独出现才命中）。审计轮内任一命中就生成 P0“严重违规-词库命中”，当前版本不能通过审计。主日报在采集选稿前先按词库过滤候选，在 `summarize` 写稿前再清洗 `raw/vulns*` 防止模型复述；命中词句在审计提示词中替换为 `【词库命中已遮蔽】`，前 2 轮由 AI 删除或中性改写，以及从程序预先剔除词库命中词的备用候选中补位；每轮整改后重新校验、重新扫描，只有所有词库词均零命中且其余检查全部通过才可在该轮通过。最多 2 轮后如果仍有词库、结构或 AI finding，或者 AI 审计/整改不可用/被拒绝/超时/返回无效结果，程序直接删除命中或不合法条目、重新编号并按实际剩余条数重写数据说明，再复扫词库并做结构校验；零命中且校验通过就直接按实际剩余条数发布更短但连续的稿件，不再额外调用 AI 审计，不再整期阻断。
- 审计模型按固定格式返回 JSON：`verdict` 为 `pass` 或 `block`，`findings` 是数组，每项含严重级别（`P0`/`P1`/`P2`）、类别、原因、行号（可为空）和原文片段。脚本校验字段、枚举、行号和片段长度；任何 `P0`/`P1`/`P2` finding 都会触发整改，任一轮仍有 finding 就强制判为 `block`；`block` 却没有合法 finding、JSON 解析失败、返回无效结果、凭据失效、调用超时或 DSH 返回非零都不会被当成“通过”：程序按确定性删除清理继续发布。模型在审计调用中返回内容安全拒绝（`CONTENT_REFUSED`）时，不重试，记 `aiAuditStatus="refused"` 并继续，但若结构、论文覆盖或词库仍有问题则照常进入清理。
- 自动整改最多 2 轮：对审计点名的普通主清单条目、漏洞或句子，优先中性改写或删除违规内容；如果必须整条替换，只允许从本轮提示中提供且已经过程序词库预筛的 `reserve_frontier`、`reserve_papers`、`reserve_vulnerabilities` 备用候选里选，优先用同类补位，相同 URL 不得重复；新补条沿用日报的写作规则，不得编造材料外的事实。整改提示中的报告、findings、技能文本都会把词库命中替换为 `【词库命中已遮蔽】`，严禁猜测或还原。每轮整改后，`mergeUsedReserves` 只把报告实际引用到的备用候选从 `raw.reserves` / `vulns.reserves` 移入正式数组，未使用的备用候选继续留在 reserves；随后重新执行 `validate`、重新扫描词库，词库零命中时再重新审计。超过 2 轮后若仍有词库、结构或 AI finding，或整改 DSH 失败/超时/返回无效结果，转走确定性清理发布路径；清理后仍无法通过结构/词库校验、出现凭据等硬问题时才失败并阻断。
- 凭据检查在调用模型前先做：报告里出现疑似令牌/私钥形态，或出现本次环境里 `DSH_TOKEN` 等已知 Secret 的原文，脚本直接写一条 P0“凭据泄漏”finding，`audit.json` 和 `audit.md` 里的引用片段只写 `[已隐藏]`，并立即让 `audit` 失败；凭据问题不进入自动整改，也不把凭据发给审计模型。
- 只有最终审计/清理得到通过的结果后，才继续更新 README 索引、执行 `commit-state`、上传发布包和发布；`audit` 以非零退出（凭据泄漏、无法构造有效空报告、全局标题命中词库等硬问题）时，工作区里已被整改改写的报告、合并结果和 raw 文件不会进入仓库，state 保持原样，`publish` 和 `wechat` 都不会运行。
- 审计与整改文件留在 `raw/<YYYY-MM-DD>/`：`audit-prompt.md`、脱敏后的 `audit-dsh-stderr.log`、`audit.json`、`audit.md`，以及整改时的 `audit-repair-attempt-*.md`、对应的校验 JSON、整改提示词和错误日志。审计模型最终 stdout 只用于解析，不单独落盘；这些文件都不进入仓库、发布包或失败诊断 artifact。

## 去重与状态

去重保证“同一内容不在之后几天反复出现”。因为 GitHub Actions 的运行器用完即弃，去重状态必须存进仓库、随每次成功发布一起提交，下一次运行才能读到此前写过什么。状态分两套，互不混用：

| 状态文件 | 用途 | 记录内容 | 写入时机 |
| --- | --- | --- | --- |
| `state/seen.json` | 主清单去重（frontier、论文、GitHub 项目） | 指纹是 SHA-256 截断为 128 位后的 32 位十六进制字符串，指向“首次收录日期”（`YYYY-MM-DD`），不保存明文 URL 或标题 | 仅当 `validate` 与 `audit`（含自动整改）都通过后，由 `commit-state` 写入报告中最终入选的主清单候选（含审计整改实际引用并合并的备用候选）；GitHub 合集只按内部每个仓库项目记录，不记录合集自身的标题/链接；未使用的 `raw.reserves` 不记录；重复运行幂等 |
| `state/vuln-seen.json` | 漏洞情报去重 | 与主状态相同的 `seen` 结构；哈希原文带 `vuln:` 前缀，指纹键包括 CVE 编号、GHSA 编号、别名、规范化后的公告 URL 和有信息量的标题，因此即使两个文件合并也不会与主清单撞哈希 | 同上；仅当 `validate` 与 `audit`（含自动整改）都通过后，由 `commit-state` 调用漏洞去重模块更新，与主状态一起写；未使用的 `vulns.reserves` 不记录 |

指纹怎么生成、如何过滤：

- 主清单：把 URL 规范化后作为主指纹键；标题在规范化并满足长度条件时再生成一个标题指纹键。普通材料可同时带 URL 和标题键；GitHub 合集内部按仓库去重，例如 20 个项目只合计为 1 条主清单，不按 20 条独立材料重复计数。
- 漏洞：对同一公告的 CVE、GHSA、别名、规范化公告 URL 和标题生成多个指纹键，同一条公告的不同编号会归并到一起；排序时 KEV/勒索软件利用优先，其次 CVSS、修复信息和新近程度。
- `collect` / `collect:vulns` 在入选排序或限额之前读取各自的 state，先剔除历史已见条目和同一轮内的重复候选：主清单在 AI 过滤后检查 state 与同轮重复，通过检查的候选才进入统一权重排序；排序过程中对同轮已接受条目再次去重，避免同一事件以不同来源重复入选。旧闻不会占用名额，也不会进入候选池。未入选但合格的后续候选会留在 `raw.reserves` / `vulns.reserves`，它们没有被写入 state。
- 只有 `validate` 与 `audit`（含最多 2 轮自动整改和复审）都通过后才运行 `commit-state`。它只把报告中最终出现的候选记为已见：主清单的 `frontier`、`papers`、GitHub 合集内部的仓库项目，以及漏洞的最终 `vulns`；审计整改实际引用并合并的备用候选也在此时一并记录。被 AI 过滤、历史/同轮去重或权重排名挡在入选线之外的候选，以及没有被使用的备用候选，都不会被记录，以后仍可能入选。
- 失败时保持状态不变：采集、漏洞采集、生成、校验或审计任意一步失败，工作流都不会执行 `commit-state`，也不会提交；特别是审计发现非词库 finding 且超过整改轮数仍未通过、凭据泄漏、词库过滤后仍有残留或结构校验失败、返回格式错误、DSH 非零退出或超时、报告出现疑似凭据时，`commit-state` 不会运行。审计整改对报告、raw 和 reserves 的改动只存在于本次运行器工作区，不会进入 commit。报告、README 索引、两个状态文件和技能更新在同一个 commit 中推进，推送失败同样不会出现在远程仓库。`commit-state` 的过程是幂等的，同一份 raw 重复提交不会重复增加记录。
- 并发保护：工作流并发组 `ai-daily-news` 设置 `cancel-in-progress: false`，后一次运行不会取消正在运行的发布；同一日期已有报告时，构建任务跳过所有生成步骤且不上传发布包，发布任务因条件不满足而跳过，不产生新的采集、审计、提交或草稿保存。这避免并发运行同时读取旧状态、各自生成后相互覆盖。
- 当前仓库已有 `reports/2026-12/2026_12_31.md`，README 索引已自动加入该日报链接；主清单和漏洞去重记录分别保存在 `state/seen.json` 与 `state/vuln-seen.json`，后续成功运行会继续写入新报告并更新索引。
- 日常维护不要手工删除或回退 `state/seen.json`、`state/vuln-seen.json`，否则历史去重会失效；也不要把 `raw/` 或其中的 `reserves` 当成状态存储，它们不会进入仓库。

## 项目结构

| 路径 | 作用 |
| --- | --- |
| `.github/workflows/daily.yml` | 每天的定时与手动流程，分 `build`、`publish`、`wechat` 三个任务：`build` 只读，负责日期计算、离线测试、同步技能、采集主清单与漏洞、DSH 生成、校验、内容审计与自动整改（含 AI 不可用/返工耗尽后的确定性清理，步骤超时 60 分钟）、更新索引、记录状态和打包，失败时上传受限诊断文件；`publish` 只写，负责检出、下载发布包、提交推送；`wechat` 只读，等 `build` 和 `publish` 都成功后下载同一发布包，调用 `--draft-only` 保存到公众号草稿箱，脚本在渲染前后按词库复扫最终文章，命中直接失败；当天报告已存在时三者不生成、不提交、也不保存草稿 |
| `.github/workflows/wechat-resend.yml` | 手动触发的 `WeChat Resend Draft`：输入已有日报的 `report_path`（`reports/YYYY-MM/YYYY_MM_DD.md`）或 `date`（`YYYY-MM-DD`），先做词库清洗、校验并复扫，把清理后的报告提交回 `main`；确认清理成功后按需删除 `delete_media_ids` 指定的旧草稿，再用 `--draft-only` 保存清洗后的报告（脚本还有最终词库门禁）。它不采集、不调用 DSH、不跑测试；清理结果会写入仓库 |
| `README.md` | README 顶部是自动生成的日报索引；更新索引时不要删除索引上下方的起止注释标记（脚本靠它们定位索引区间，README 中只能各出现一次） |
| `docs/wechat-publishing.md` | 微信公众号发布说明：最终词库门禁、手动重发清洗与删除旧草稿流程、Worker 代理协议与凭据边界、账号认证与 `freepublish` 权限、`40164` 白名单、错误码、幂等风险和本地演练方法；其中自动发布/轮询部分描述的是旧版 `--publish`，当前默认和工作流只保存草稿，以脚本默认行为及本文为准 |
| `assets/wechat-cover.jpg` | 公众号默认封面图素材（实际文件为 jpg，没有 png 版本）；保存草稿时上传到微信图片素材，供 `draft/add` 使用 |
| `reports/YYYY-MM/YYYY_MM_DD.md` | 日报，按年月分目录，每个日期一篇。当前已发布 `reports/2026-12/2026_12_31.md`，README 顶部索引已自动加入该日期；旧版根目录 `2026_12_30.md` 等旧日报和旧目录布局不再沿用。新报告由后续成功运行写入对应年月目录，并自动加入索引和同一个提交 |
| `config/sources.json` | 35 个 RSS/Atom 源、7 个 cclank 子源、AI 免检白名单、`targetTotal`（100）、`paperPoolTarget`（99）、`reserveFrontier` / `reservePapers`（默认各 30 条）等采集上限、每源抓取限制和超时配置 |
| `config/weights.json` | 动态权重配置（本轮新增）：前沿/论文类型权重，热度、新鲜度、摘要、来源质量、HF 点赞等信号权重，归一化上限与半衰期，语言乘数（zh/ja/ko 1.05，en 1.0）；缺失时 `collect.mjs` 使用内置默认值 |
| `config/dailypaper.json` | `dailypaper-skills` 的论文关键词、领域加分和筛选配置；当前 `top_n=33`、`candidate_pool_size=60`、近 3 天窗口 |
| `config/audit.json` | 内容审计配置：规范目录与 6 个 L0–L4 文件、同步词库目录（自动读取全部 `.txt` 文件）、扫描结果展示上限 `maxHitTerms`/`maxHitLines`（只影响给提示词的命中摘要，硬性阻断与整改使用全量命中）、最多 2 轮自动整改 `maxRepairAttempts`、单次 DSH 超时 `timeoutMs`（600000）；不含敏感词表或词长阈值 |
| `scripts/collect.mjs` | 主清单采集：调用 `news-aggregator-skill`、`dailypaper-skills`，失败时回退到原生接口/RSS；完成 AI 过滤、共享词库预过滤、历史/同轮去重、按 `config/weights.json` 统一权重全局排序后选出当天干净主清单 `targetN` 条（目标 100），并把后续干净候选保留为 `raw.reserves.frontier` / `raw.reserves.papers`；干净候选供应不足时记录 `shortfall` 并按实际数量输出，不因不足 100 抛硬错；写入 `raw/` |
| `scripts/collect-vulns.mjs` | 漏洞采集：CISA KEV、NVD API 2.0、GHSA，质量门槛、风险排序与 50 条目标；把未入选的合格候选保留在 `vulns.reserves`（默认最多 20 条）；无任何合格或未见候选时直接报错，不写空报告；只读取漏洞状态；生成前由 `summarize` 清洗词库命中项，避免模型复述 |
| `scripts/lib/candidate-filter.mjs` | 候选词库预筛：主清单 `collect` 在排序/去重前、备用池形成前用共享词库过滤已见字段；`summarize` 写入前再次过滤主清单和漏洞候选并同步清洗 `raw/vulns*`；提供 `sanitizeMainRaw`、`sanitizeVulnRaw`、`recordPreFilter`、`dropLabel` 等纯函数，只删除或替换字段，不编造候选 |
| `scripts/dedupe.mjs` | 主清单的规范化、指纹、旧闻过滤和状态读写 |
| `scripts/vuln-dedupe.mjs` | 漏洞指纹、别名合并、旧闻过滤和漏洞状态读写 |
| `scripts/summarize.mjs` | 读取采集材料和 `ai-news-daily`、`sepia` 规则，写作前先用共享词库清洗主清单与漏洞候选并替换 `raw/vulns.json`/`.md` 中命中字段，再按摘要上限裁剪材料；提示词仍要求写满程序预选的 `raw.meta.targetN` 条主清单（不得自行跳过、删减、合并；`raw.papers` 每篇都必须写入；供应不足由采集层降低 T 并说明缺口），并按 `vulns.meta.targetN` 尽量写满全部漏洞；不得用占位话凑数；分两次调用 DSH headless（主清单 + 漏洞），通过环境白名单启动 DSH，拼接并写入日报；模型少写、超写、漏论文、格式无效或拒写时仍写出报告，交后续审计整改和确定性清理 |
| `scripts/validate.mjs` | 对报告做确定性校验：结构、连续编号、主清单条数必须等于 `min(raw.meta.targetN, 候选容量)`（正常路径即全部 T 条，不得少写、跳过、重复或超写；`targetN` 为 0..100）、论文覆盖（源码候选须写入；缺失条目删除后才降验）、GitHub 合集完整且子项数等于 G、字段、链接来源、少于 100 条时的缺口说明、占位/元话语拒绝、正文与 GitHub 子项防呆下限、漏洞条数等于 `vulns.meta.targetN`、漏洞五字段与 `是什么` ≥20 汉字等；当 `audit.json` 为通过、带哈希绑定的 `filtered` 和/或 `recovery` 记录且与报告一致时，才按审计删除/恢复的实际差额校验 |
| `scripts/audit.mjs` | 内容审计、自动整改与确定性清理：先扫描凭据（命中直接 P0 阻断），再通过 `scripts/lib/sensitive-lexicon.mjs` 读取同步词库全部文件并用代码逐词扫描报告；词库任一命中即跳过当轮 AI 审计，作为 P0“严重违规-词库命中”进入自动整改；结构校验通过、凭据/词库均无命中后，才读取 `classify-speech` L0–L4 规范并调用 DSH headless 返回严格 JSON；发现 `P0`/`P1`/`P2` 或硬性命中时最多自动整改 2 轮，只允许用 `reserve_frontier` / `reserve_papers` / `reserve_vulnerabilities` 中不含词库命中词的备用候选补位，每轮重跑 `validate` 和全部硬性扫描并复审；第 2 轮后仍有词库、结构、AI finding，或 AI 审计/整改被拒绝、凭据失效、DSH 非零、超时、返回无效时，程序转入确定性清理：删除命中/被点名/不合法条目、按软件与论文覆盖验收剩余条目、重新编号和重建数据说明，复扫词库并校验，通过后按实际剩余条数发布，在 `audit.json` 记录 `filtered`、`recovery`、`aiAuditStatus`；凭据、提示词注入、异常链接、无法构造有效报告或全局固定标题命中词库等硬问题才以非零退出并阻断发布；通过后 `mergeUsedReserves` 只把报告实际引用的备用候选并入正式数组；写入 `raw/<date>/audit.json`、`audit.md` 及提示词/整改文件 |
| `scripts/clean-report.mjs` | 历史报告清洗 CLI：读取报告，用共享词库扫描命中的主清单/漏洞/合集条目，反复用 `filterReportAfterLexiconHits` 删除、重新编号、重写数据说明并复扫直到零命中（最多 20 轮）；再校验标题日期、`## 漏洞情报` 标题、主清单与漏洞连续编号、条目数及数据说明，校验通过后用临时文件原子写回；不调用 `validateReport`，不依赖 `audit.json`；`--check` 只报告是否干净，不改文件；`--date` 可由报告路径推导；供 `WeChat Resend Draft` 新流程使用 |
| `scripts/lib/sensitive-lexicon.mjs` | 共享词库扫描模块：按传入文件列表读取同步词库文件的全部非空词条，不做长度或字符过滤；按词条匹配报告并给出行号，纯 ASCII 按整词、其余默认按子串、不区分大小写；传入 `chineseWordBoundary` 时中文按词边界匹配、长词内部不误伤；主日报读取全部 12 个词库文件并使用默认扫描，医学线按 `pipelines/medical/config/policy.json` 只读取 4 个涉政词库文件并启用词边界模式 |
| `scripts/lib/publish-gate.mjs` | 公众号发布前的最终内容门禁：按给定词库读取全部非空词条，扫描渲染后的每篇文章（标题、摘要、正文 HTML、原文链接和 `content_source_url` 等），返回命中词数、次数和条目位置；只用于保存草稿/发布前的硬性拦截，不修改文章内容 |
| `scripts/lib/child-env.mjs` | 子进程环境白名单 `buildSafeEnv`、错误/日志脱敏 `redactSecrets`、疑似凭据扫描 `findTokenLikeStrings`；供采集、技能同步、DSH 生成/审计和 git 同步使用 |
| `scripts/commit-state.mjs` | 在 `validate` 与 `audit`（含自动整改）都通过后，只把报告中最终入选的主清单候选和漏洞写入 `state/seen.json`、`state/vuln-seen.json`（含审计整改实际引用并合并的备用候选）；未入选和未使用的 reserves 不标记 |
| `scripts/update-readme-index.mjs` | 扫描 `reports/YYYY-MM/YYYY_MM_DD.md`，生成 README 顶部标记之间的索引；支持 `--readme`、`--reports-root` 或环境变量 `README_PATH`、`REPORTS_ROOT` |
| `scripts/update-skills.mjs` | 按 `skills.lock.json` 同步 5 个第三方技能的最新版本，只使用 Node 内置模块、`git` 和环境白名单，不接收 GitHub token |
| `scripts/wechat-publish.mjs` | 微信公众号草稿保存：先用 `scripts/lib/publish-gate.mjs` 按主日报全部词库扫描最终文章，命中即失败且不调用任何微信接口；通过后用 `@rbbtsn0w/wechat-markdown` 转内联样式 HTML，按单篇 18,000 字符目标（硬上限 20,000 字符）拆成多篇，保留顶层 `N.` 连续编号和随篇脚注，默认作者“小崔”，默认封面 `assets/wechat-cover.jpg`；默认及 `--draft-only` 只走 `stable_token` → `uploadimg` 上传封面 → `draft/add` 创建草稿（每批最多 8 篇），不调用 `freepublish/submit`、不轮询；显式 `--publish` 才保留旧版完整发布与轮询逻辑（生产不用）；默认经 Cloudflare Worker 代理；`--dry-run` 不联网、不调用微信 API；没有跨运行幂等；导出 `deleteWechatDrafts` 按 media_id 删除旧草稿 |
| `scripts/wechat-delete-drafts.mjs` | 手动重发用的旧草稿删除 CLI：`--media-ids "ID1,ID2"` 通过 Worker 调用 `stable_token` → `draft/delete`，仅删除 ID 以 `Ee` 开头且长度合理的草稿，支持 `--dry-run`；不会删除不存在的草稿，逐批最多 8 个并输出结果 |
| `skills.lock.json` | 锁定 5 个上游技能的仓库、分支、提交和包含文件：`news-aggregator-skill`、`dailypaper-skills`、`sepia`、`classify-speech`（`master`）、`sensitive-lexicon` |
| `.dsh/skills/` | 六个技能的隔离副本：本地适配规则 `ai-news-daily`，以及由同步脚本更新的 5 个上游技能 `news-aggregator-skill`、`dailypaper-skills`、`sepia`、`classify-speech`、`sensitive-lexicon` |
| `state/seen.json` | 主清单已见指纹与首次收录日期 |
| `state/vuln-seen.json` | 漏洞已见指纹与首次收录日期 |
| `tests/` | 21 个测试文件、243 项离线测试：采集解析与编排（含 `collect-orchestrator` 12 项）、动态权重排序、AI 相关性过滤、候选词库过滤（5 项）、回退、去重、状态提交、漏洞采集与去重（`collect-vulns` 33 项）、报告校验（28 项）、生成提示词与摘要裁剪、内容审计与自动整改（22 项）、历史报告清洗（5 项）、发布门禁（4 项）、旧草稿删除 CLI（4 项）、子进程环境白名单（3 项）、工作流权限与 Secret 隔离（5 项，含重发工作流清洗/提交/删除/保存顺序测试）、技能同步、README 索引、公众号草稿保存与渲染（29 项）等；不调用模型或外部 API |
| `tests/audit.test.mjs` | 22 项内容审计离线测试：词库全量读取与硬性命中、全量命中转阻断项、包含遮蔽占位符的审计/整改提示词、中文词边界选项、审计 JSON 校验、自动整改轮数与备用候选合并、凭据硬阻断、审计拒绝/超时/无效输出/整改耗尽后确定性清理并继续发布、结构校验错误进入整改、第 2 轮后过滤词库命中条目并重新编号等，全部 mock DSH，不调用真实模型 |
| `tests/wechat-publish.test.mjs` | 29 项公众号离线测试，全部 mock `fetch`；覆盖第三方 Markdown 渲染、拆分与编号/脚注、批次、稳定 token、封面素材、Worker 代理的 `GET`/`POST`/`UPLOAD`/`DELETE`、默认只保存草稿、`--publish` 兼容路径、CLI 演练、缺少 Secret 和日志脱敏等，不连接真实微信 API；同文件还测试最终词库门禁、`deleteWechatDrafts` 和 `draft/delete` 请求 |
| `raw/` | 运行时的采集材料、备用候选、漏洞材料、生成与审计的提示词/日志/结果及整改尝试文件，被 `.gitignore` 忽略，不进入仓库；失败时只按受限清单上传诊断 artifact |
| `package.json`、`package-lock.json` | Node 24 依赖与脚本入口：`collect`、`collect:vulns`、`summarize`、`validate`、`audit`、`commit-state`、`wechat`、`test`、`sync-skills`；`wechat` 默认只保存草稿，另有 `--draft-only`、`--publish`、`--dry-run` 等脚本参数；依赖包含 `@deepseek-ai/dsh`、`@rbbtsn0w/wechat-markdown` 等 |

### 命令速查与本地维护

| 命令 | 做什么 | 是否离线、需要什么 |
| --- | --- | --- |
| `npm ci` | 按 `package-lock.json` 安装 Node 24 依赖 | 需要网络或 npm 缓存 |
| `npm test` | 跑全部 243 项离线测试（`node --test tests/*.test.mjs`） | 离线；不调用模型、外部采集接口或微信 API |
| `npm run collect` | 采集主清单候选和 `raw.reserves.frontier` / `raw.reserves.papers`，写入 `raw/<date>/raw.json`、`raw.md` | 需联网；读取 `GITHUB_TOKEN`（可选）、`REPORT_DATE` |
| `npm run collect:vulns` | 采集漏洞候选和 `vulns.reserves`，写入 `raw/<date>/vulns.json`、`vulns.md` | 需联网；读取 `GITHUB_TOKEN`、`NVD_API_KEY`（可选）、`REPORT_DATE`、`NEWS_VULN_STATE_FILE` |
| `npm run summarize` | 清洗候选词库命中后调用 DSH，尽量按 `raw.meta.targetN` 写满 T 条主清单并按 `vulns.meta.targetN` 写满 M 条漏洞，写入报告；模型少写/超写交后续审计整改或清理；写作调用本身被拒绝、超时或无输出需重跑生成步骤 | 需要 `DEEPSEEK_API_KEY`（或 `DSH_TOKEN` 映射）和当天的 raw/vulns 材料 |
| `npm run validate` | 校验结构、正常路径的预选条数、审计/清理记录绑定的实际条数、链接、字段、数据说明等 | 离线；需要报告和 raw/vulns |
| `npm run audit` | 做凭据扫描、词库全量硬性扫描和 DSH 内容审计；发现问题时最多自动整改 2 轮并复审；AI 审计/整改不可用或被拒绝或两轮后仍有问题，就删除问题条目、重编号并按实际剩余条数清理发布 | 需要 `DEEPSEEK_API_KEY`；可能改写本地报告并合并用到的 reserves，不改 state |
| `node scripts/update-readme-index.mjs` | 按 `reports/YYYY-MM/*.md` 重写 README 顶部索引 | 离线；支持 `--readme`、`--reports-root` 或环境变量 |
| `npm run commit-state` | 把报告最终采用的候选写入 `state/seen.json` 和 `state/vuln-seen.json` | 离线；需要报告、raw/vulns；应在 `validate` 与 `audit` 都通过后执行 |
| `npm run sync-skills` | 按 `skills.lock.json` 同步 5 个上游技能 | 需要网络和 `git`；不接收 GitHub token |
| `npm run wechat -- --dry-run --report <报告>` | 先过词库门禁，再演练 Markdown 渲染、拆篇和草稿批次，写到 `.tmp/wechat-dry-run/` | 离线；不请求微信 API，不需要公众号凭据 |
| `npm run wechat -- --draft-only --report <报告>` | 真实调用微信接口保存到公众号草稿箱（`--draft-only` 也是默认行为） | 需要 `WECHAT_APP_ID`、`WECHAT_APP_SECRET` 和 Worker；非离线，只应在人工确认后使用 |

日常发布由 GitHub Actions 完成，本地通常是离线测试、索引检查和排版演练：

- `npm test` 只跑离线测试，不需要 `DSH_TOKEN`、`APPID`、`APPSECRET`，也不访问新闻源、模型或微信 API；CI 的 Secret 只在对应的实际步骤使用：`DSH_TOKEN` 用于 `summarize` 和 `audit`，`APPID`/`APPSECRET` 只用于 `wechat`，`NVD_API_KEY` 可选，只用于 `collect:vulns`。
- 手动修改了 `reports/` 或想核对索引时，运行 `node scripts/update-readme-index.mjs`；脚本只替换 README 两个标记之间的内容，没有标记时才插入到第一个一级标题之后，内容没变不会写文件，写入先写同目录临时文件再原子替换。无效日期文件会被忽略；没有任何日报时显示“暂无日报”。
- 做公众号排版演练（不联网、不改公众号）：运行 `npm run wechat -- --dry-run --report reports/YYYY-MM/YYYY_MM_DD.md`。可选择任意一份已有日报执行；脚本只读报告、不请求网络，也不上传素材、创建草稿或提交发布，输出写到 `.tmp/wechat-dry-run/`。本地演练实测使用备份报告拆成 8 篇、1 个草稿批次（每批最多 8 篇），单篇 HTML 为 13,706–17,828 字符，均低于 18,000 字符目标上限和微信 20,000 字符硬上限。不要在本机带真实 `WECHAT_APP_ID`、`WECHAT_APP_SECRET` 运行不带 `--dry-run` 的命令：默认行为会真实创建草稿，显式 `--publish` 还会提交发布，消耗接口额度且没有跨运行幂等；真实保存草稿应通过配置了 Actions Secrets 的 `wechat` 任务，或人工确认后显式使用 `--draft-only`，同一日报不要重复执行。
- 要在本地单独复查内容审计，需要先有对应日期的报告（`reports/YYYY-MM/YYYY_MM_DD.md`），并设置 `DEEPSEEK_API_KEY` 或 `DSH_TOKEN`，再运行 `npm run audit`。脚本会在 `raw/<date>/` 写审计文件；若发现问题，最多自动整改 2 轮并直接改写本地报告、把用到的备用候选合并进 raw，再重新校验和复审。它不改 state，也不上传任何东西；本地运行前请确认报告可恢复或已备份，审计改动不会自动提交。
- 要在本地执行完整采集、DSH 生成和审计，需要 Node 24、Python 环境、可用的 DSH 凭据以及各公开来源的访问条件；这不是本项目的常规使用方式，日常请通过 Actions 手动触发或定时运行。

﻿## 验证状态

本版（主清单目标 100 条；采集和写稿前词库预过滤；内容审计、最多 2 轮自动整改、备用候选补位，以及 AI 审计/整改不可用、被拒绝或返工耗尽时的确定性删除清理；医学线同样支持写作/审计不可用时清理发布；微信公众号只保存草稿并改用第三方 Markdown 渲染）已通过离线测试与 2027-01-01 的 Actions 端到端验证（提交 `604b813` 起）：2026-12-31 手动触发运行 [52823018796](https://github.com/devcui/news/actions/runs/52823018796)（提交 `46c0492`），`build`、`publish`、`wechat` 三个任务均成功，耗时约 328 秒、7 秒、45 秒。

已验证的实测：

- 2027-01-01 本轮“不阻断发布 + 尽量贴目标条数”改造及公众号最终门禁重构后在仓库根目录运行 `npm test`（`node --test tests/*.test.mjs`）：21 个测试文件、243 项测试全部通过，覆盖采集、动态权重排序、AI 相关性过滤、采集和写稿前候选词库过滤、去重与 reserves、漏洞采集、校验、摘要裁剪、内容审计与自动整改（含词库硬性阻断、提示词遮蔽、干净备用候选预筛、两轮后过滤词库命中条目并按实际剩余条数发布、全部条目被过滤时按 0 条校验发布、中文词边界选项、凭据硬阻断、审计拒绝/超时/无效输出/整改耗尽后的确定性清理发布）、历史报告清洗、公众号最终门禁、旧草稿删除、子进程环境白名单、工作流权限与 Secret 隔离、技能同步、README 索引和公众号草稿/第三方渲染 mock。
- 同一天在 `pipelines/medical` 下运行 `node --test pipelines/medical/tests/*.test.mjs`：50 项医学线离线测试全部通过，覆盖发布时间排序、绑定候选的整稿审计、仅按涉政词库扫描与非涉政医学词放行、中文词边界不误伤长医学词、词库命中条目的代码删除、跳过不安全备用候选、干净补位与补位输出复扫、初始总结缺条时从剩余原候选补写、干净备用不足或全部删空时按实际条数（可为 0 条）审计发布、写作模型拒写/漏写/无效时最多 3 次尝试并保留合法条目继续、审计拒绝/超时/无效/返工耗尽后删除问题条目并确定性发布、凭据/注入/异常链接硬阻断、无法改写的全局命中失败、草稿落库前最终词库门禁等；全部 mock DSH 与外部接口。
- 上面这次 Actions 运行采集到 `targetN=100`（前沿 22 条、论文 77 条、GitHub 合集 1 条/20 个项目）和 50 条漏洞；摘要主提示词 237,964 字符、漏洞提示词 93,097 字符；最终报告 `reports/2026-12/2026_12_31.md` 为 57,061 字符、677 行，校验输出主清单 100/100、论文 74/77 篇（3 条链接协议/版本等价修正）、GitHub 20/20、漏洞 50/50、170 个链接且 `raw` 外链接 0，随后由提交 `44f97f7` 发布。
- 审计：自动检查先通过结构校验与凭据扫描，并按所链接公告把 1 条漏洞标题的编号对齐（保留 CVE 与 GHSA）；当次历史运行中词库初筛命中的 14 个词/60 次只作线索、不自动判违规；当前规则已改为由代码读取同步词库全部 3696 个词条并逐词扫描，任一命中即硬性违规；前 2 轮整改后如果仍有命中，程序过滤命中的主清单/漏洞条目、重新编号并复扫，零命中且结构校验通过后按实际剩余条数发布，不再使用自造零容忍词表。AI 复审调用被模型安全审查拒绝（`CONTENT_REFUSED`），流水线按既定降级路径记录 `aiAuditStatus="refused"` 并继续，因此本次没有完整的 AI 语义复审结论，发布前应人工复核敏感条目。
- 公众号草稿：`wechat` 任务用 Worker 转发成功获取稳定 token、上传封面，分 2 批保存 9 篇草稿（8+1，media_id 见运行日志），未调用自动发布；`48001` 仅来自旧的 `freepublish` 调用，草稿接口正常。
- 工作流 YAML 严格解析 0 错误、0 警告；cron `0 22 * * *`（北京时间次日 06:00）；`build` 只读、`publish` 只写、`wechat` 只读，三处 checkout 均不保留凭据；`npm ci`、离线测试、技能同步、采集、摘要、审计、索引、打包、提交、草稿各步骤本次均实际运行。

已知边界与尚未验证项：

- 定时 cron 已在 2027-01-01 自然触发：Daily AI News 的 06:00 定时运行因队列延迟约 4 小时才执行，且当日报告已存在而跳过；Medical Daily Brief 的 07:00 运行在词边界修复前因误报失败，修复后由后续手动运行验证了 2027-01-02 构建和草稿链路。GitHub Actions 的 cron 延迟仍以 Actions 页面为准。
- 本轮（工作区改动）的 243 项主测试和 50 项医学测试只在本机离线跑通，尚未提交或通过 Actions 再跑端到端；主日报少写/超写/AI 审计不可用的清理路径、医学写作拒写/漏写保留合法条目、原候选补写和审计拒绝后的确定性清理主要由 mock 测试覆盖。
- 确定性清理会在 AI 审计/整改不可用时直接释放报告，其安全性依赖凭据/注入/异常链接硬规则、结构与论文覆盖校验、词库硬性扫描和未改写条目的逐条校验；它不等同于完整的 AI 语义复审结论，发布前仍应人工复核软性敏感内容。公众号草稿没有跨运行幂等，重复触发同日会重复创建草稿；正常流程在同日报告已存在时会跳过。
- `docs/wechat-publishing.md` 开头已注明默认只保存草稿，后续自动发布/轮询章节仅适用于显式 `--publish` 的旧模式。更早运行（如 52797657447、52795214737、52818925499）的失败与修复只作为历史，不代表当前版本状态。
- 2027-01-01 的公众号最终词库门禁、旧报告清洗 CLI、按 media_id 删除旧草稿和手动重发工作流刚完成离线测试；真实保存草稿链路需在提交后重新触发 Actions 验证。
