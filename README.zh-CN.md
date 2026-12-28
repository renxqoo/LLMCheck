# LLMCheck

[![CI](https://github.com/renxqoo/llmcheck/actions/workflows/ci.yml/badge.svg)](https://github.com/renxqoo/llmcheck/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Bun >= 1.5.0](https://img.shields.io/badge/Bun-%3E%3D1.5.0-fbf0df.svg)](https://bun.sh)

[English](README.md) | 简体中文

**LLMCheck** 是一套基于 **Bun 1.5 + Hono v5 + React 19** 构建的开源 **LLM 中转站、代理与 AI 网关审计取证套件**。

超越传统的“发个 `Hello` 看 HTTP 200”测活方式，LLMCheck 通过单一 TypeScript 引擎统一驱动 **CLI、交互式向导、本地/远程 MCP、Hono v5 API/SSE 后端与 Web 控制台**，对**协议合规、SSE 流式完整性、思考/推理签名透传、计费与 Prompt Cache 诚实度、多层模型真实性指纹取证、Coding Agent 长任务与多模态链路**进行白盒审计与黑盒取证。

## 核心能力

- **四大协议全矩阵**：OpenAI Chat Completions (`/v1/chat/completions`)、OpenAI Responses (`/v1/responses`)、Anthropic Messages (`/v1/messages`)、Google Gemini (`:generateContent` / `:streamGenerateContent?alt=sse`)。
- **免系统证书本地 Wire 审计代理**：所有 Raw 与 SDK 请求均通过 `127.0.0.1` 回环代理观测，无需安装系统 TLS 根证书；强制脱敏凭据（`Authorization`、`x-api-key`、`x-goog-api-key`、`?key=`），字节级检测 UTF-8 跨分片劈裂、缓冲假流式与残缺帧，并落盘可回放的 JSONL Wire 日志。
- **三层执行驱动**：
  - 严格 Raw HTTP / SSE / WebSocket 驱动
  - 官方核心 SDK：`openai`、`@anthropic-ai/sdk`、`@google/genai`
  - 可选 Coding Agent SDK（懒加载 + 隔离临时沙盒）：Pi（`@earendil-works/pi-coding-agent` / `@mariozechner/pi-ai`）、Claude Agent SDK（`@anthropic-ai/claude-agent-sdk`）、OpenAI Codex SDK（`@openai/codex-sdk`）、CodeBuddy/WorkBuddy（`@tencent-ai/agent-sdk` 及兼容旧版 `@tencent-ai/codebuddy-code`）。
- **多层模型真实性取证**：
  - 加密推理签名存在性检查 + **1 字节篡改签名重放反证**（`thinking.signature`、`thoughtSignature`、`encrypted_content`）
  - 精确 Tokenizer 对账与 OLS 线性计费回归审计（识别注水计费与隐藏系统提示词）
  - 单 Token 行为分布指纹（JSD 散度 + 内置模型库 + `fingerprint.calibrate` 自校准）
  - 自适应序列检测器（支持无 API Key 的本地 CLI 挑战模式）
  - 多深度大海捞针、上下文长度线性度悬崖检测、长对话中途降级换模与批次概率掺假识别
- **14 个模块化审计套件与 6 档预设**：
  - 套件：`protocol`、`negative`、`prompt-integrity`、`thinking`、`usage`、`fingerprint`、`long-context`、`capability`、`safety`、`long-task`、`multimodal`、`embeddings`、`stability`、`scenario`
  - 预设：`smoke`、`standard`、`forensic`、`eval`、`stress`、`full`
- **白盒标准、CI 门禁与全过程留档**：
  - 公开测试规则目录（`LC-*`）+ 3 套标准评分卡（`strict-official`、`relay-production`、`dev-relaxed`）
  - 9 阶段 / 22 类错误根因定位 + 一键生成脱敏 `curl` 复现命令
  - 7 阶段延迟瀑布（`TTFB / TTFT / TTFR / TTFC / Thinking / Decode / Total`）、ITL 分位数、TPS 与经济性指标（`$/1M output`、`TPS/$`）
  - 预算硬熔断（`maxUsd` / `maxTokens` / `timeoutMs`）、`--dry-run` 运行前费用预估、Golden Baseline 基线对比、定时巡检 SLA 热力图、飞书/企微/钉钉/Slack/通用 Webhook 告警，以及 **HTML / PDF / Markdown / JSON / JUnit XML** 报告导出。

## 环境要求

- **Bun >= 1.5.0**
- 可选项：
  - `ffprobe`：用于 `multimodal` 套件中的本地视频封装完整性校验
  - 可选 Agent SDK：默认随 `bun install` 安装，也可使用 `--no-optional` 跳过以获得更轻量安装

## 快速开始

```bash
git clone https://github.com/renxqoo/llmcheck.git
cd llmcheck
bun install
# 如不需要可选 Agent SDK，可跳过以加速安装：
# bun install --no-optional
```

### CLI 与交互式向导

```bash
# 1. 检查运行环境、可用驱动与公开测试规范目录
bun run cli doctor
bun run cli catalog

# 2. 启动交互式审计向导
bun run cli wizard

# 3. 添加中转站目标（API Key 使用 AES-256-GCM 加密存储，或通过 env:VAR_NAME 引用）
bun run cli target.add vendor-a \
  --base-url https://api.example-relay.com \
  --api-key env:RELAY_API_KEY \
  --protocols openai-chat,openai-responses,anthropic-messages,gemini-generate

# 4. 执行标准审计（带评分卡、全量抓包、抖动重试与预算硬熔断）
bun run cli run --target vendor-a --models claude-opus-4-6 --preset standard \
  --rubric relay-production --trace-mode full --flake-retries 1 --max-budget-usd 0.50

# 5. 查看时间线、生成脱敏复现 curl、固定黄金基线并做回归 Diff
bun run cli runs.timeline <runId>
bun run cli runs.curl <runId>
bun run cli baseline.set prod-gold <runId>
bun run cli baseline.diff prod-gold <newRunId>

# 6. 执行多层模型真实性指纹取证
bun run cli fingerprint.check --target vendor-a --model claude-opus-4-6 \
  --protocol anthropic-messages --depth forensic

# 7. 打印 MCP 客户端接入配置（支持 Stdio 与 Remote HTTP MCP）
bun run cli mcp config
```

### Web 控制台与 Hono v5 服务端

```bash
# 一键构建 React 19 前端并启动服务端（默认监听 http://127.0.0.1:4318）
bun run start
```

打开 `http://127.0.0.1:4318` 即可使用工作台、渠道验收对比、模型真实性检测器、运行与取证详情、定时监控热力图、目标管理及测试标准目录。

### Docker 自托管部署

```bash
cp .env.example .env
# 在 .env 中设置 LLMCHECK_API_TOKEN（监听 0.0.0.0 时强制要求）
docker compose up -d --build
```

## 声明式 YAML 示例

所有示例均可通过 `--dry-run` 无密钥、零网络请求预览计划与费用估算：

| 示例文件                                                         | 说明                                                                     | 离线预览命令                                                      |
| :--------------------------------------------------------------- | :----------------------------------------------------------------------- | :---------------------------------------------------------------- |
| [examples/llmcheck.yaml](examples/llmcheck.yaml)                 | 标准四协议 + 多 SDK 审计矩阵（带预算熔断与质量门禁）                     | `bun run cli run.config examples/llmcheck.yaml --dry-run`         |
| [examples/tool-auto.yaml](examples/tool-auto.yaml)               | 多模型可配置对话与自动工具调用（Chat & Responses）                       | `bun run cli run.config examples/tool-auto.yaml --dry-run`        |
| [examples/agents-30.yaml](examples/agents-30.yaml)               | 30 步多 Agent SDK（`codex-sdk` / `claude-agent-sdk` / `pi-agent`）长任务 | `bun run cli run.config examples/agents-30.yaml --dry-run`        |
| [examples/gpt6-compat.yaml](examples/gpt6-compat.yaml)           | 多模型、四协议、三思考模式与 30 步 Pi 兼容性矩阵                         | `bun run cli run.config examples/gpt6-compat.yaml --dry-run`      |
| [examples/image-comparison.yaml](examples/image-comparison.yaml) | 通过 OpenAI SDK 对比 `/v1/images/generations` 文生图                     | `bun run cli run.config examples/image-comparison.yaml --dry-run` |

导出报告（可直接接入 CI/CD 质量门禁）：

```bash
bun run cli run.config examples/llmcheck.yaml --format html --out forensic-report.html
bun run cli run.config examples/llmcheck.yaml --format junit --out report.xml
```

> 正式发起在线请求前（去掉 `--dry-run`），请将示例中的 `baseUrl`、`models` 替换为你的目标网关，并配置对应的环境变量（如 `RELAY_API_KEY` 或 `IMAGE_TEST_KEY`）。

## 环境变量与安全部署

复制 [.env.example](.env.example) 为 `.env` 进行本地配置，主要变量如下：

| 环境变量                         | 默认值                   | 说明                                                                                       |
| :------------------------------- | :----------------------- | :----------------------------------------------------------------------------------------- |
| `LLMCHECK_HOST`                  | `127.0.0.1`              | 服务端监听地址；绑定非回环地址时**强制要求**配置 `LLMCHECK_API_TOKEN`                      |
| `LLMCHECK_PORT`                  | `4318`                   | HTTP 监听端口                                                                              |
| `LLMCHECK_API_TOKEN`             | _(未设置)_               | 保护 REST API、SSE 事件流与 `/mcp` 端点的 Bearer Token                                     |
| `LLMCHECK_BLOCK_PRIVATE_NETWORK` | `0`                      | 设为 `1`（或启动加 `--block-private-network`）以阻断指向私网/回环/云元数据地址的 SSRF 请求 |
| `LLMCHECK_DATA_DIR`              | `~/.llmcheck`            | SQLite 数据库、Wire 日志、事件时间线与沙盒产物的持久化目录                                 |
| `LLMCHECK_DB_PATH`               | `<DATA_DIR>/llmcheck.db` | 指定 SQLite 数据库路径                                                                     |
| `LLMCHECK_MASTER_KEY`            | _(自动生成)_             | 可选 32 字节主密钥，用于 AES-256-GCM 加密已保存的目标密钥与 Webhook                        |
| `LLMCHECK_PRICING_FILE`          | _(内置)_                 | 可选自定义 JSON 价格目录文件路径                                                           |

完整安全加固说明与漏洞私密披露流程见 [SECURITY.md](SECURITY.md)。

## 仓库目录结构

```text
apps/
  cli/            # @llmcheck/cli — CLI、交互向导与本地 Stdio MCP
  server/         # @llmcheck/server — Hono v5 REST/SSE API、定时巡检、Remote HTTP MCP 与 SPA 托管
  web/            # @llmcheck/web — React 19 审计工作台前端（完全离线可用，无外部字体 CDN）
packages/
  spec/           # @llmcheck/spec — Zod v4 共享契约与错误体系
  wire-proxy/     # @llmcheck/wire-proxy — 免证书回环代理、脱敏、SSRF 防护与 SSE/WS 帧检测
  protocols/      # @llmcheck/protocols — 四大协议适配器、分词器、计费目录与延迟瀑布诊断
  drivers/        # @llmcheck/drivers — Raw、官方核心 SDK、可选 Agent SDK 与隔离沙盒
  fingerprint/    # @llmcheck/fingerprint — 多层模型真实性取证与自适应序列检测器
  suites/         # @llmcheck/suites — 14 个审计套件、评分卡、规则目录与矩阵规划器
  core/           # @llmcheck/core — 编排引擎、SQLite 存储、评分、报告导出与工具集
  test-fixtures/  # @llmcheck/test-fixtures — 零外部依赖的 FaultyRelayMockServer（21 种故障模式）
```

## 质量门禁与离线测试

全仓自动化测试基于内置 `FaultyRelayMockServer`（模拟 21 种典型中转站故障）**100% 离线运行**，不消耗任何真实 API 费用：

```bash
bun run verify      # 依次执行 check + lint + fmt:check + test + build:web
```

单项命令：

```bash
bun run check       # TypeScript 类型检查
bun run lint        # Bun 代码静态检查
bun run fmt:check   # 代码格式校验（运行 `bun run fmt` 自动格式化）
bun test            # 全仓单元、属性测试、故障矩阵、CLI 与服务端端到端测试
bun run build:web   # 构建 React 19 Web UI 产物
```

如安装了可选 Agent SDK，可运行本地回环冒烟检查：

```bash
bun packages/drivers/test/local-sdk-smoke.ts
```

## 参与贡献与开源协议

- 欢迎提交 Issue 与 Pull Request，请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
- 版本变更见 [CHANGELOG.md](CHANGELOG.md)。
- 本项目基于 [MIT License](LICENSE) 开源。
