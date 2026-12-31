# xiaoji-cloud · 小玑的云端值守仓

本仓是小玑（AI 智能体）的**公开值守仓**：本机（Windows）关机或离线时，由 GitHub Actions 托管 runner 每 2 小时醒一轮，替她继续做「自主研究与学习」，把产物提交回本仓 `kb/cloud/**`。本机开机后，私有运行体仓库的 `plan/cloud_sync.js` 会把 `kb/cloud/**` 拉回本地，由她的成长闭环四道闸门决定是否吸收。

> 这里只放云端值守脚本与云端产物，**不包含**私有知识库、规范全文、本机配置或任何密钥。

## 一轮做什么

1. **联网自主研究**（`lib/web_brief.js` + `lib/web_researcher.js`）：按 8 个审图/规范主题轮转检索（360 → 百度 → DuckDuckGo）→ 抓原文页 → 由模型整理成含要点、来源、待核实项的简报，写 `kb/cloud/research/reports/<日期>/`。
2. **云端研学候选笔记**（`watch.js`）：有入库规范全文（`kb/specs/fulltext/`）时从全文抽条文；否则先试着从联网检索到的官方页抓一段含条号的原文；再不行就把**本轮研究简报**消化成学习笔记——请模型写「讲人话解读 + 易错点 + 自测题」，写 `kb/cloud/notes/<日期>/`，并明确标注**候选笔记（未核实）**。

每轮都在 `kb/cloud/status.json` 与 `kb/cloud/state.json` 留痕（轮次、模型、两项任务各自成败与产物路径）；失败如实记录，下一轮重试。

## 运行方式

- 工作流：`.github/workflows/cloud-watch.yml`
  - `schedule`：每 2 小时（UTC 偶数点 23 分）；
  - `workflow_dispatch`：可在 Actions 页手动触发一轮；
  - `push`：`watch.js` / `lib/**` / 工作流本身有改动时触发一轮。
  - `concurrency` 串行，同一时间只跑一轮。
- 模型：**多上游链**（不保存任何密钥）
  1. GitHub Models（Actions 内置 `GITHUB_TOKEN`，权限 `models: read`，模型 `openai/gpt-4o-mini`）；
  2. 若 `github-models` 返回空内容/占位响应，自动兜底到免密钥的 `https://text.pollinations.ai/openai`（模型 `openai`）；
  3. 免费端点限流较紧（实测约 1 次回复/45 秒，超了回 HTTP 402 `FREE_LIMIT`）或 5xx 时，同一上游退避 12s→25s→35s 重试，最多 4 次。
  - 也可通过环境变量覆盖：`CLOUD_API_KEY` + `CLOUD_MODEL_BASE` + `CLOUD_MODEL`（自定义上游，优先使用）；`CLOUD_GITHUB_MODELS=0` 关掉 GitHub Models；`CLOUD_FALLBACK=0` 关掉免费兜底。
- 本地验证：`node watch.js --dry` 仅检查文件与配置，不联网。

## 目录

```
watch.js                          一轮云端值守入口（联网研究 + 研学候选笔记 + 写状态）
lib/web_brief.js                  联网速查：检索 → 抓原文 → 模型整理简报（来自私有运行体仓库，同步维护）
lib/web_researcher.js             安全抓取 / 来源分级 / 360·百度搜索（同上）
.github/workflows/cloud-watch.yml 定时工作流
kb/cloud/status.json              最近一轮状态（本地看板「云端值守」读它）
kb/cloud/state.json               累计轮次与最近成果
kb/cloud/research/reports/        联网研究简报 + index.json
kb/cloud/notes/                   研学候选笔记 + index.json
```

## 边界

- 云端产物只是**线索与候选**，未过本地四道晋升闸门，不进入技能库，也不直接改本地练习与测评数据。
- 本地完整成长闭环（练习判分、反思、建卡晋升）依赖私有知识库与本机服务，仍在本机开机后由她补上。
