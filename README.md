# AI 与医学每日简报

本仓库包含两套**完全独立**的纯 Python 3.12 自动化简报工程（由 GitHub Actions 定时运行，通过 Cloudflare Worker 转发保存至微信公众号草稿箱）：

- **`ai_daily/`**（每天北京时间 06:00）：AI 前沿动态、论文精选、GitHub 热门 AI 项目、安全与漏洞情报（CVE / GHSA / KEV / OSV）。
- **`medical_daily/`**（每天北京时间 07:00）：37 本顶刊白名单研究论文（Europe PMC / PubMed / OpenAlex）与医疗科技新闻。

<!-- AI_REPORTS_INDEX_START -->
## AI 日报索引

- **2027-01**
  - [2027_01_02](reports/2027-01/2027_01_02.md)
  - [2027_01_01](reports/2027-01/2027_01_01.md)
- **2026-12**
  - [2026_12_31](reports/2026-12/2026_12_31.md)
<!-- AI_REPORTS_INDEX_END -->

<!-- MEDICAL_REPORTS_INDEX_START -->
## 医学日报索引

- **2027-01**
  - [2027_01_02](reports/medical/2027-01/2027_01_02.md)
  - [2027_01_01](reports/medical/2027-01/2027_01_01.md)
- **2026-12**
  - [2026_12_31](reports/medical/2026-12/2026_12_31.md)
<!-- MEDICAL_REPORTS_INDEX_END -->

## 流水线架构（5 步防阻断设计）

1. **并发搜集（Collect）**：`httpx` + `tenacity` + `curl_cffi`（403 回退）+ `feedparser` + `trafilatura` 正文抽取。每个源独立超时与熔断，单源故障跳过单源。
2. **三层去重（Dedupe）**：实体主键（URL / arXiv / DOI / PMID / CVE / GHSA / GitHub Repo）→ 字面模糊（`RapidFuzz` + `MinHash`）→ 多语言语义向量聚类（`FastEmbed` + `numpy`，论文/漏洞永久去重，新闻 30 天滑动窗口），同事件只留最权威 1 条。
3. **前置审查（Moderate）**：Rust `ahocorasick_rs` 自动机 + `jieba` 中文词边界扫描 `skills/sensitive-lexicon/`，命中疑似项交由 DeepSeek 按 `skills/classify-speech/`（L0–L4 含 L2 语境校验）复核。AI 线覆盖全量 18 个词表；医学线仅扫描涉政/非法网址词表，保护正常医学术语。违规单条静默剔除，不阻断整期发布。
4. **小批次 AI 总结（Summarize）**：复用 `DSH_TOKEN` / `DEEPSEEK_API_KEY` 直连 DeepSeek API（自动兼容 OpenAI 与 Anthropic 协议端点），挂载 `skills/sepia/`（`zh.md` + `journalism.md` + `tech-articles.md`）固定系统提示词；小批次并发 + JSON 输出，遇拒答自动二分定位跳过单条。
5. **模板渲染与微信草稿箱（Render & WeChat）**：`Jinja2` 确定性渲染分栏 Markdown；`markdown-it-py` + `css-inline` 内联主题 CSS（AI: `tech.css` / 医学: `grace.css`）+ 外链转文末脚注，经 Cloudflare Worker 转发保存至草稿箱。通过微信 `draft/batchget` 实现防重复上传；手动触发 `workflow_dispatch` 时自动删除同日旧草稿后重建。

## 弹性软目标

- **AI 每日简报**：主清单上限 `100` 条（前沿动态 + 论文按权重动态竞争，GitHub 热门项目存在时占 1 条含最多 20 个仓库），另附安全漏洞上限 `30` 条。只要最终存活 `≥ 1` 条即正常归档并推送草稿。
- **医学每日简报**：总上限 `50` 条（优先 40 篇白名单顶刊论文 + 10 条医疗科技新闻，不足自动交叉补位）。只要最终存活 `≥ 1` 条即正常归档并推送草稿。

## 目录结构

```text
├── .github/workflows/
│   ├── daily.yml              # AI 日报定时与手动触发
│   └── medical-daily.yml      # 医学日报定时与手动触发
├── ai_daily/                  # 独立 Python 工程：AI 日报
├── medical_daily/             # 独立 Python 工程：医学日报
├── skills/                    # 保留的 3 套上游资产 + sync_skills.py
│   ├── sensitive-lexicon/
│   ├── classify-speech/
│   └── sepia/
├── assets/                    # 公众号封面图
├── reports/                   # 历史与每日归档报告
└── state/                     # JSONL 去重历史
```

## 本地命令

```bash
# 安装并锁定依赖
uv sync --project ai_daily --python 3.12
uv sync --project medical_daily --python 3.12

# 运行测试
uv run --project ai_daily pytest ai_daily/tests -v
uv run --project medical_daily pytest medical_daily/tests -v

# 微信排版本地演练（不联网、不需 Secret）
uv run --project ai_daily ai-daily wechat --report reports/2027-01/2027_01_01.md --dry-run
uv run --project medical_daily medical-daily wechat --report reports/medical/2027-01/2027_01_01.md --dry-run

# 手动按需刷新上游 Skills
uv run --no-project --python 3.12 skills/sync_skills.py
```

## GitHub Secrets（保持原有配置不变）

- `DSH_TOKEN`：DeepSeek API Key
- `APPID` / `APPSECRET`：微信公众号开发者凭据
- `NVD_API_KEY`：（可选）NVD 2.0 API Key
- `GITHUB_TOKEN`：仓库默认提供，用于提交报告及调用 GitHub API
