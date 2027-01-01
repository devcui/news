# 微信公众号草稿保存与旧版自动发布说明

> **当前默认只保存到草稿箱。** `scripts/wechat-publish.mjs` 默认与 GitHub Actions 都使用 `--draft-only`，只调用稳定 token、上传封面和 `draft/add`，不调用 `freepublish/submit`，也不轮询发布。本文中涉及自动发布、`freepublish` 权限、轮询和发布终态的说明仅适用于显式传入 `--publish` 的旧模式。
>
> **保存草稿前有代码词库门禁。** `scripts/wechat-publish.mjs` 在渲染前以及每次调用草稿接口前，用 `scripts/lib/publish-gate.mjs` 按主日报全部词库扫描最终文章的标题、摘要、正文 HTML、原文链接等字段，任一命中就失败，不调用任何微信接口。它不会自动删除命中内容，也不会判断内容是否属于 AI/科技或修正事实错误；需要清洗已有报告时，应先运行 `scripts/clean-report.mjs` 或使用 `WeChat Resend Draft` 工作流。
>
> **手动重发先清洗。** `WeChat Resend Draft` 会先运行 `scripts/clean-report.mjs` 删除报告中的词库命中条目、重新编号、复扫并提交回 `main`；提交成功后，可按传入的 `delete_media_ids` 删除旧草稿，再保存清洗后的报告。旧版“不检查词库直接重发”的工作流已被替换，旧文档不再适用。

本说明对应 `scripts/wechat-publish.mjs`、`scripts/lib/publish-gate.mjs`、`scripts/clean-report.mjs` 与 `scripts/wechat-delete-drafts.mjs`。工作流中的 `wechat` job 已由仓库维护者配置；脚本本身不修改工作流、采集、总结或审计代码。

## 1. 自动化与仍需手工完成的事项

| 事项 | 状态 | 说明 |
| --- | --- | --- |
| Markdown 转公众号 HTML、样式、拆篇 | 自动 | 仅用 Node.js 内置能力；转义原始 HTML，不执行报告中的脚本，不抓取或生成正文图片 |
| 获取稳定版 `access_token` | 自动 | `POST /cgi-bin/stable_token` |
| 上传封面素材 | 自动 | `POST /cgi-bin/material/add_material?type=image`，multipart 字段名 `media` |
| 创建草稿 | 自动 | `POST /cgi-bin/draft/add`，每批最多 8 篇 |
| 最终词库门禁 | 自动 | 渲染前后都会扫描最终文章；命中则失败，不进入 `draft/add` 或 `freepublish/submit` |
| 清洗历史报告 | 自动（仅手动重发或单独运行 `clean-report.mjs`） | 删除词库命中的主清单/漏洞/合集条目，重编号、复扫并校验；`WeChat Resend Draft` 会把结果提交回 `main` |
| 删除旧草稿 | 自动（仅手动重发显式传入 `delete_media_ids`） | `POST /cgi-bin/draft/delete`；不自动猜测或清理未指定的草稿 |
| 提交发布并轮询结果 | 自动 | `POST /cgi-bin/freepublish/submit`，再轮询 `POST /cgi-bin/freepublish/get` |
| 撤稿、改稿、删除已发布文章 | 未实现 | 仅支持按 media_id 删除草稿；已发布文章需到公众号后台人工处理 |
| 设置“AI日报”合集/标签 | **不能自动，需后台手动** | 官方 `draft/add` 文档没有合集字段，未发现官方文章合集设置 API；发布后到后台手动加入合集 |
| 原创声明、赞赏 | **不能自动，需后台手动** | 官方 `draft/add` 文档没有原创或赞赏字段；不要在未声明情况下对外称“已自动声明原创” |
| 留言功能 | **未自动设置，待后台核实** | 官方留言接口文档面向“已群发文章”；本脚本不发送留言开关字段，自动发布后能否在后台开启留言需实测 |
| 自定义菜单 | 未包含在本脚本 | 自定义菜单有官方创建接口，但属于账号菜单配置，不是给某篇文章分类，本脚本不调用 |
| 群发/消息推送 | 未实现 | 发布接口与群发接口是两套能力，详见第 7 节 |
| 内容审计、合规审核、版权判断 | **只有最终词库门禁在本脚本；其余不在本脚本范围** | 上游内容审计/人工流程负责语义合规、事实和版权；脚本不能替代，也不自动修改文章 |

## 2. 账号与接口权限

- 官方 `freepublish/submit`、`freepublish/get` 当前文档标注的适用对象为**认证公众号（仅企业主体已认证账号可调用）及认证服务号**；并提示 2025 年 7 月起个人主体账号、企业主体未认证账号及不支持认证的账号被回收发布能力接口权限。`draft/add` 文档本身只写公众号/服务号，但发布权限以上述限制为准。
- **因此，个人主体订阅号/企业未认证账号通常无法使用自动发布接口**（以账号后台和首次运行的错误码为准；官方依据：发布指南 https://developers.weixin.qq.com/doc/subscription/guide/product/publish.html ）。如果账号不符合要求，请不要反复重试接口，应考虑完成主体/认证变更或改为人工发布。
- 若调用返回 `48001`（api 功能未授权）：说明当前账号没有该接口权限，或权限被限制/收回。请到公众平台后台确认账号类型、认证状态、发布能力与管理员授权；不要仅靠反复重试解决。
- 若调用返回 `40164`：出口 IP 不在微信 IP 白名单，处理方式见第 3 节。
- 若调用返回 `40013` / `40125` / `40164` 等错误，脚本会输出可操作的中文说明，并对 AppID、AppSecret、access_token 脱敏。
- 官方参考：
  - 发布指南：https://developers.weixin.qq.com/doc/subscription/guide/product/publish.html
  - 草稿新增：https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_draft_add.md
  - 提交发布：https://developers.weixin.qq.com/doc/subscription/api/public/api_freepublish_submit.md
  - 查询发布状态：https://developers.weixin.qq.com/doc/subscription/api/public/api_freepublish_get.md
  - 接口凭证与开发设置：https://developers.weixin.qq.com/doc/subscription/guide/dev/api/

## 3. 网络路径、代理与 IP 白名单

### 3.1 默认经现有 Cloudflare Worker 转发

```text
GitHub Actions (wechat job)
  └─ HTTPS 请求（含完整微信 API URL、请求数据/封面 base64）
       └─ Cloudflare Worker: https://aged-resonance-9dd8.devcui.workers.dev
            └─ HTTPS 转发 → https://api.weixin.qq.com/...
```

- 脚本默认使用上述 Worker；不需要为 GitHub 托管 runner 配置固定出口 IP，也不需要自建 runner。
- 可用环境变量 `WECHAT_PROXY_URL` 覆盖为其他代理地址（必须是 `https://`，不能包含用户名密码、查询参数或片段）。当前工作流的 `wechat` job 已经把 `WECHAT_PROXY_URL` 设为上述默认地址；如果将来更换 Worker，需要由仓库维护者同步修改工作流里的这个环境变量或改由变量注入。
- **IP 白名单**：如果公众号后台启用了“IP 白名单”，需要把**该 Worker 的出口公网 IP** 加入白名单。实际出口 IP 由 Worker 侧控制，本项目不固定一个 GitHub runner IP。若报 `40164`，报错中通常会给出具体 IP，将该 IP 加入白名单后再试；2025 年之前那种“添加 GitHub Actions 动态 IP”的做法不可靠。
- 配置入口：公众平台后台 → 设置与开发 → 基本配置 → IP 白名单。官方说明见：https://developers.weixin.qq.com/doc/subscription/guide/dev/api/ ；错误码 40164/61004 排障：https://developers.weixin.qq.com/doc/oplatform/developers/troubleshooting/#1
- `WECHAT_DIRECT=1`（或函数参数 `direct: true`）可显式绕过代理直连微信 API，仅作应急回退。GitHub 托管 runner 没有固定出口 IP，直连更容易触发 `40164`；不要把它作为默认路径。

### 3.2 Worker 协议（项目约定，不是微信官方 API）

调用方发送 JSON 到 Worker；Worker 只允许转发 `https://api.weixin.qq.com/` 域名，最大上传 10MB：

| 字段 | 说明 |
| --- | --- |
| `url` | 完整的微信 API URL（`access_token` 保留在 query 中，按微信要求传递） |
| `method` | `GET`、`POST` 或 `UPLOAD` |
| `data` | `POST` 时的 JSON 请求体，例如 `stable_token` 参数、`draft/add` 的 `articles` |
| `fileData` | `UPLOAD` 时的封面文件 base64 字符串 |
| `fileName` | `UPLOAD` 时的文件名，例如 `wechat-cover.jpg` |
| `mimeType` | `UPLOAD` 时的文件类型，例如 `image/jpeg` |

Worker 成功时返回上游 JSON（HTTP 状态可能透传），失败时返回 `{ "error": "..." }` 或非 2xx。脚本不会在代理失败时静默回退直连。

### 3.3 代理安全边界

- 代理模式下，AppSecret 与含 `access_token` 的完整 URL 会经过该 Worker；**Worker 必须是用户自己控制、可信且不记录敏感日志的服务**。建议确认 Worker 不会把请求体、URL query 或日志持久化到可被他人访问的地方。
- 脚本不打印、不写盘 AppSecret、access_token 或带 token 的 URL；错误信息统一脱敏（AppID 也不会被主动输出）。但 Cloudflare 平台侧的日志策略由 Worker 部署者负责，本项目无法验证。
- 本次实现与测试只使用 mock fetch，**没有向真实微信 API 或真实 Worker 发送过发布请求**，也不会在本地泄露账号凭据。

## 4. GitHub Actions 配置

当前 `.github/workflows/daily.yml` 的 `wechat` job 在日报生成、审计和提交成功后运行（仅当本次生成了新日报），执行：

```bash
node scripts/wechat-publish.mjs --draft-only --report "$REPORT_FILE"
```

脚本会先按主日报全部词库扫描最终文章，命中即失败且不调用微信接口。它读取两个 GitHub Actions Secrets，名称必须与工作流一致：

| Actions Secret 名称 | 工作流中的环境变量 | 来源 |
| --- | --- | --- |
| `APPID` | `WECHAT_APP_ID` | 公众平台 → 设置与开发 → 基本配置 → 开发者ID(AppID) |
| `APPSECRET` | `WECHAT_APP_SECRET` | 同上，开发者密码(AppSecret)；忘记只能重置，重置后更新 Secret |

配置路径：GitHub 仓库 → Settings → Secrets and variables → Actions → Repository secrets。不要把 Secret 写进仓库存档、`.env`、Issue、PR 或日志；`APPID` 不是秘密但建议按工作流约定一起放 Secret。工作流已传入默认 `WECHAT_PROXY_URL` 和新的 `REPORT_DATE`、`REPORT_FILE`。

`.github/workflows/wechat-resend.yml`（`WeChat Resend Draft`）是手动触发的重发流程：

1. 解析 `report_path` 或 `date`（都为空时用上海当天），检出 `main`。
2. 运行 `scripts/clean-report.mjs` 清洗报告中的词库命中条目；若仍有残留命中或结构校验失败，流程在提交前失败。
3. 把清洗后的报告提交回 `main`（带 `contents: write` 和 `secrets.GITHUB_TOKEN`），并做一次 `git diff --quiet` 防止覆盖并发改动。
4. 如果输入了 `delete_media_ids`，调用 `scripts/wechat-delete-drafts.mjs --media-ids "$DELETE_MEDIA_IDS"` 删除旧草稿。
5. 调用 `scripts/wechat-publish.mjs --draft-only --report "$REPORT_PATH"` 做最终词库门禁并保存新草稿。

这个工作流不会自动采集、调用 DSH 或运行离线测试。定时与触发由工作流负责（当前 cron 为 UTC 22:00，即北京时间次日 06:00；以仓库实际工作流为准，GitHub Actions 的 cron 可能延迟执行）。脚本本身不修改工作流。发布失败时 Actions job 会标红；此时先看日志中的中文错误提示和批次进度，再到公众号后台核对，不要直接反复重跑。

## 5. 本地演练与 CLI

### 5.1 先演练，不联网、不发布

```powershell
# 在 D:\Projects\news\news 下执行；无需配置 Secret
npm run wechat -- --dry-run --report reports/2027-01/2027_01_01.md
```

`--dry-run` 不调用 fetch、不上传封面、不写任何线上状态；它先过词库门禁，再把每篇 HTML 与 `manifest.json` 写到 `.tmp/wechat-dry-run/`，并在 stdout 输出拆分篇数、批次、标题、HTML 字符数和摘要字数。这是唯一会写本地文件的模式；`.tmp/` 已在 `.gitignore` 中。报告有词库命中时，演练也会失败。

也可查看历史报告清洗结果；`--check` 只检查、不改文件，不加时才会就地改写报告并复核：

```powershell
node scripts/clean-report.mjs --report reports/2027-01/2027_01_01.md --check
```

删除旧草稿（仅删除明确给出的 ID；加 `--dry-run` 只打印计划）：

```powershell
node scripts/wechat-delete-drafts.mjs --media-ids "MEDIA_ID_1,MEDIA_ID_2" --dry-run
```

### 5.2 真实发布（会消耗草稿/发布接口额度）

```powershell
$env:WECHAT_APP_ID = "你的 AppID"
$env:WECHAT_APP_SECRET = "你的 AppSecret"
npm run wechat -- --draft-only --report reports/2027-01/2027_01_01.md
```

也可直接运行 `node scripts/wechat-publish.mjs ...`。不传 `--report` 时，脚本优先用 `REPORT_DATE`，否则按报告文件名或北京时间当天拼出 `reports/YYYY-MM/YYYY_MM_DD.md`。默认作者为“小崔”。

| 选项 / 环境变量 | 说明 |
| --- | --- |
| `--report <path>` | 指定已审计的 Markdown 日报路径 |
| `--draft-only` | 只保存草稿（默认行为，显式写出用于避免误用 `--publish`） |
| `--dry-run` | 只生成本地 HTML 和清单，不访问网络 |
| `--poll-attempts <n>` | 发布状态最多查询次数，默认 60 |
| `--poll-interval-ms <ms>` | 两次查询间隔，默认 5000ms（每批默认最多等待约 5 分钟） |
| `--author <name>` | 作者署名，默认“小崔”，最多 16 字 |
| `--date <YYYY-MM-DD>` | 覆盖报告日期 |
| `--report-url <url>` | 覆盖“阅读原文”链接；默认 `https://github.com/devcui/news/blob/main/reports/YYYY-MM/YYYY_MM_DD.md`，也可由 `GITHUB_REPOSITORY` 推导 |
| `--cover <path>` | 封面图，默认 `assets/wechat-cover.jpg` |
| `WECHAT_APP_ID` / `WECHAT_APP_SECRET` | 真实发布必需；缺失时明确失败且不回显值 |
| `WECHAT_PROXY_URL` | 覆盖默认 Worker 地址 |
| `WECHAT_DIRECT=1` | 显式直连微信 API，绕过代理（不推荐，GitHub 托管 runner 可能 40164） |

## 6. 内容转换、拆篇与字数限制

- **硬限制**：单篇 HTML `content` 必须 **少于 20,000 字符**；脚本还会校验 UTF-8 小于 1MB。默认目标上限为 **18,000 字符**，给平台统计差异留余量；`buildWechatArticles` 允许通过 `maxHtmlChars` 调整，但只能取 200–19,999。
- **标题**：`AI 每日简报｜YYYY-MM-DD`；多篇时为 `AI 每日简报｜YYYY-MM-DD（1/N）`，每篇不超过 32 字。**摘要**：`AI 每日简报 YYYY-MM-DD（i/N）：...`，不超过 120 字。**作者**：默认 `小崔`，不超过 16 字。**阅读原文**：每篇 `content_source_url` 指向 GitHub 报告 URL，不超过 1KB。
- **拆分策略**：按 Markdown 内容块和条目依次装箱，标题、段落、列表项、引用、表格行等尽量保持完整；超长段落/列表项/表格单元格会按字符再拆，不会截断丢内容。每个批次最多 8 篇，超过 8 篇自动分批调用 `draft/add` 与 `freepublish/submit`，每批有独立 `media_id` 和 `publish_id`。实际拆分以当天报告为准；用备份日报演练时约 8 篇、单篇最大约 1.78 万字符，属于 1 个批次。
- **支持样式**：标题、段落、粗体/斜体/删除线、有序/无序/嵌套列表、引用、链接、行内代码、代码块、简单表格、分割线；全部使用内联样式。
- **安全**：报告中的原始 HTML 一律转义为文本，不生成 `<script>` 等可执行内容；链接仅允许 `http`/`https`，`javascript:` 等危险协议会被移除；图片不会上传或生成正文图片，仅保留图片替代文字。封面固定使用 `assets/wechat-cover.jpg`。
- **外链提示**：公众号正文中的外链可能被平台过滤或限制点击（社区经验，取决于账号能力）。报告里的原文链接会保留为 `<a>`，但不要把“所有外链都可直接点击”作为平台保证；每篇的 `content_source_url` 会用于“阅读原文”。

## 7. 发布与群发、合集、原创、赞赏

### 7.1 发布不等于群发

官方把“发布”接口（`freepublish/submit`）和“群发”接口（`message/mass/*`）分开描述。本脚本使用的是**发布**，不是群发：

- 发布接口不需要选择粉丝分组，也不会消耗每日群发额度；群发额度按账号类型受限（认证订阅号通常每日 1 次，服务号每月 4 次，以官方群发文档为准）。
- 官方文档没有承诺 API 发布后向粉丝推送消息；社区经验认为 API 发布的文章不会出现在历史消息列表、不会主动推送，需要靠合集、菜单、页面模板或分享链接访问。该行为与账号类型/平台策略有关，**未用你的账号验证**，请首次发布后在后台与手机端确认。
- 如果用户期望“每天早上向粉丝推送一条消息”，仅靠本脚本不够，需要另行评估群发接口及群发额度；本脚本未实现群发。
- 参考：群发指南 https://developers.weixin.qq.com/doc/subscription/guide/product/message/Batch_Sends.html

### 7.2 合集/标签/菜单

- **合集**：官方 `draft/add` 字段没有合集/标签参数；未发现官方提供的“设置文章合集”API（社区官方回复也称接口不能设置）。因此“AI日报”合集必须在发布后到公众号后台手动加入。
- **标签**：若“标签”指用户标签管理，该 API 是给粉丝打标签，不是文章分类，不能用于“AI日报”文章归类；若指平台图文标签/话题，同样没有在本脚本中实现，需以后台实际功能为准。
- **自定义菜单**：官方有创建自定义菜单接口（认证公众号），可把菜单指向已发布文章或合集链接；但本脚本不会自动创建或更新菜单。配置菜单属于一次性后台/API 操作，且 2025 年后菜单能力有变化，使用前需以官方文档和账号实际权限为准。
- **替代落地**：首次自动发布后，由管理员在公众号后台把当天文章逐篇加入“AI日报”合集；若后续平台提供可授权的合集接口，再评估接入。不要依赖未公开字段（例如社区曾流传的 `album_id` 等）——这些未在官方 `draft/add` 文档中确认，可能无效或导致接口报错。

### 7.3 原创、赞赏、留言

- 脚本不发送原创声明、赞赏、留言或合集字段；`draft/add` 请求体只有 `articles`，每篇包含 `article_type: "news"`、`title`、`author`、`digest`、`content`、`content_source_url` 和封面 `thumb_media_id`。
- 官方文档中未发现原创声明和赞赏的设置接口；社区回复也表明通过草稿接口不能设置原创/来源/合集，**需后台手动**。不要宣称脚本已自动声明原创。
- 留言开关字段在官方 `draft/add` 文档中存在，但本脚本不设置；且官方留言接口文档面向“已群发文章”。自动发布文章是否可在后台开启留言，请发布后实测，当前标记为**未验证**。

## 8. 幂等、失败处理与重试

- **脚本没有跨运行去重**：重复执行同一份报告会再次创建草稿（或显式 `--publish` 时再次提交发布），可能产生重复文章/重复草稿；`draft/add` 和 `freepublish/submit` 也没有可用于此场景的幂等键。需要替换旧草稿时，由操作者在 `WeChat Resend Draft` 的 `delete_media_ids` 中明确列出旧 ID，或使用 `wechat-delete-drafts.mjs` 手动删除；脚本不会自动猜测哪些草稿需要删除。
- **词库门禁失败时**：`wechat-publish.mjs` 在渲染前或调用草稿接口前发现命中就会报错退出，不调用 `stable_token`、`uploadimg`、`draft/add` 或 `freepublish/submit`。应先用 `clean-report.mjs` 清洗报告并提交，再重发；不要跳过门禁。
- **自动重试范围有限**：只有轮询 `freepublish/get` 遇到临时网络/上游临时错误时会在本次运行内重试。获取 token、上传封面、`draft/add`、`freepublish/submit` 失败会直接停止，不会自动重试，以免在请求可能已被微信受理时重复创建。
- **终态处理**：`publish_status=0` 成功；`1` 继续轮询；`2` 原创声明失败、`3` 常规失败、`4` 平台审核失败、`5` 被删除、`6` 系统封禁，均为失败并退出。输出包含 `publish_id`、`fail_idx`（如有）和可操作建议；状态码 5/6 发生在发布成功之后，需后台处理。
- **轮询超时**：默认 60 次 × 5 秒，超时报错并提示任务可能仍在处理；**不要直接重跑**，先到公众号后台核对。
- **分批发布部分失败**：脚本按批顺序执行；若前 N 批成功、后续批失败，错误信息会写“前 N/总批数批已发布成功”，并尽量保留已完成结果。此时不要盲目重跑整个流程；先到后台确认已发布篇目，再决定是否只补发剩余内容。
- **失败后的操作建议**：看日志中的中文提示（`40164`、`48001`、`45009` 等）、到后台草稿箱和发表记录核对；修复权限/白名单/内容后，确认没有重复提交再人工重试。本次首次真实发布前建议先 `--dry-run` 检查拆分与标题，并先发一篇测试或选非高峰时间确认账号权限。

## 9. 风险与合规提醒

- **账号安全**：不要在本地、CI 日志、Issue、PR、聊天记录中粘贴 AppSecret 或 access_token；如果曾泄露，立即在公众平台重置 AppSecret 并更新 Actions Secret。脚本脱敏不能防止运行环境本身被入侵或 Worker 侧记录日志。
- **代理信任**：Worker 会接触 AppSecret 与 access_token；只使用自己控制的 Worker，确认域名、部署者和日志策略。脚本拒绝非 HTTPS、带凭据或带查询参数的代理 URL，并拒绝转发到非 `api.weixin.qq.com` 的目标。
- **内容与版权**：日报中的新闻摘要、论文、漏洞信息必须经过上游审计与版权合规检查；本脚本只做词库门禁，不抓取、不改写、不核实事实、不自动删除正文片段，也不自动声明原创或赞赏。账号运营安全取决于内容质量与合规，审计未通过时不要开启自动发布。
- **审核与平台规则**：发布后可能遇到平台审核不通过（状态 4）、删除（5）、封禁（6）；需按平台规则处理。不要用脚本绕过审核、伪造原创或群发权限。
- **额度与频率**：草稿、发布、素材上传、稳定 token 均有接口配额/频率限制；一次日报通常 1 批（最多 8 篇），但重复运行或大批量会增加消耗。错误 `45009` 表示频率/额度超限，应按提示和后台配额处理。
- **手动项**：合集、原创、赞赏、留言、菜单等如未自动完成，必须在后台补齐；本说明和脚本不会伪造这些状态。

## 10. 本地验证与测试

```powershell
node --test tests/wechat-publish.test.mjs
node --test tests/publish-gate.test.mjs tests/wechat-delete-drafts.test.mjs
node --test tests/clean-report.test.mjs tests/workflow-security.test.mjs
npm test
node scripts/wechat-publish.mjs --help
```

测试全部使用 mock fetch，不访问真实微信 API；覆盖 Markdown 转义/拆分、8 篇分批、代理 GET/POST/UPLOAD/DELETE、代理错误与非法地址、直连模式、发布轮询成功/失败/超时、CLI dry-run、Secret 缺失和脱敏，以及最终词库门禁、旧草稿删除、历史报告清洗和工作流权限/步骤顺序。真实发布前请先 `--dry-run`，再按第 4 节确认 Actions Secrets 与 Worker/IP 白名单。本次重构的清洗、删除、门禁和重发工作流目前只完成离线 mock 测试，尚未在真实微信账号上重新运行；真实重跑以 Actions 运行记录为准。
