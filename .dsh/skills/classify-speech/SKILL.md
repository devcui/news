---
name: classify-speech
description: 中文评论/内容审核规范（5 层架构、9 大类 34 子类、语境校验、意图与真实性评分）。用于审计 AI 日报并过滤不该公开发布的内容。
---

# classify-speech 本地入口

上游仓库没有提供 `SKILL.md`，其 README 指定入口文件为 `L0-index.md`。本文件只是 DSH 发现技能用的薄入口，审核规则全部来自同目录下的上游原文。

- 总览与判定流程：读取 `L0-index.md`。
- 分类、语境、维度、历史轨道、正交维度与综合判定：分别读取 `L1-categories.md`、`L2-base-dimension.md`、`L2-history-dimension.md`、`L3-orthogonal.md`、`L4-judgment.md`。
- 本项目的审计实现位于 `scripts/audit.mjs`：它先由 `scripts/lib/sensitive-lexicon.mjs` 用代码逐词扫描报告；只有在词库零命中、凭据与结构检查全部通过后，才把以上原文、带行号报告和硬性扫描统计交给审计模型，只输出严格 JSON。词库扫描不依赖模型，命中词句也不放进模型提示词。
- 适配规则：这是面向评论的规范，用于新闻/日报文本时必须结合语境判断。合法的客观报道、漏洞通报、事件新闻不能仅因出现普通用词或公开人物姓名而被判违规；只有文本本身构成违规内容时才 blocking。
- 词库命中由代码按硬性违规处理，不交由模型做语境豁免；凭据泄漏由 `scripts/lib/child-env.mjs` 另做自动硬拦截。
- 医学线使用独立规则 `pipelines/medical/prompts/audit.md`，内容合规只审涉政内容，医学事实与表达严谨性仍严格审查；本目录的通用内容分类规范用于主日报，不作为医学线非涉政内容的阻断依据。
