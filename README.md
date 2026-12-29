# magpie-pascal

> **本仓库是 [`hanpiye/magpie-pascal`](https://github.com/hanpiye/magpie-pascal) 的 fork**：在原作者版本基础上修复并补全了**图片输入（读图 / 粘贴图片）**支持。安装时请使用 `github:RAKiQWQ/magpie-pascal`；`github:hanpiye/magpie-pascal` 仍是原主未包含该修复的版本。

将 **Pascal Editor**（[`editor.pascal.app`](https://editor.pascal.app)）接入 **[Magpie](https://usemagpie.ai)**（同时兼容 OpenCode 1.x）的 Provider 插件，零第三方依赖，开箱即用。

让你在 Claude Code、Claude Desktop、Codex、OpenCode、Cline 等任意连接到 Magpie 网关的客户端中直接使用 Pascal 的 **Claude 5.6**、**Architect Pro / High** 及其他 Automations 模型，并完整支持多账号池、故障转移、1M 上下文临时文件溢出、按工作区自动隔离项目、压缩自动轮换线程与本地工具调用。

---

## 核心特性

- **双引擎路由（原生 Anthropic Messages 协议）**
  - **Saved Automations 引擎**：`claude-opus-5-6`、`claude-sonnet-5-6`、`claude-fable-5-2`、`claude-haiku-5-5`（以及可选开启的 GPT 6 / Gemini 4 / Grok 4.7 / DeepSeek V4 / GLM 5.4 / Kimi K3.1 / Amazon Ergo 等全部 Pascal Automations 模型）。
    - 自动管理 Saved Automations（60 次/小时/槽位），遇 `429` 自动轮换槽位（默认 5 槽）。
    - 对话超过 32 KB 时保留本轮内容和近期对话，较早的记录通过 Pascal 项目文件按需读取。
    - 检测到读图拒答或场景助手无法执行本地任务时，最多重试 2 次。输入 token 少不会触发重试。
  - **Architect Responses 引擎**：`claude-opus-5-6-architect-pro`、`claude-opus-5-6-architect-high`（以及 `architect-medium` / `architect-low`）。
    - 直连 `/api/v1/responses`，支持 `previous_response_id` 增量续传、实时流式输出、`turn_in_progress` 排队重试，遇到 `turn_not_found` 或 `previous_response_not_active` 时自动回放一次。
- **多账号池安全隔离**：工作区、默认项目、Automation 槽位与 Responses 线程缓存均按 API Key 隔离，可直接配置多个 Pascal 账号做负载均衡与 Failover。
- **工作区隔离与自动轮换**：根据 Magpie 的 `X-Magpie-Work-Dir` 或系统提示中的工作目录自动查找/创建私有 Pascal 项目（`cc:<项目名>`）；检测到 `/compact` 或高 Token 新会话时自动轮换到 `-r2` / `-r3` 新线程。
- **本地工具协议桥接**：自动压缩注入客户端工具目录，将 JSON 决策（及 `<tool_call>` 回退格式）还原为标准 Anthropic `tool_use` 块。
- **图片输入（读图 / 粘贴图片）** 支持 PNG、JPEG、GIF、WebP。两条引擎按内容哈希缓存图片，单次请求分批上传，每批最多 2 张。超过 6 小时未使用的图片会在后续请求时从项目删除（桥接重启前上传的旧图片不会自动清理）。
- **内部辅助请求本地放行**：默认本地响应 Claude Code 的 Auto Mode 分类器、提示建议、话题分类与标题生成请求，节省 Pascal 积分。
- **断连自动取消**：客户端取消请求时自动通知 Pascal 取消运行中的任务，避免后台继续扣费。

---

## 安装

### 方式一：通过 GitHub 直接安装（推荐）

```bash
magpie plugin add github:RAKiQWQ/magpie-pascal
```

### 方式二：通过本地目录安装

```bash
magpie plugin add ./magpie-pascal
```

或在 Magpie 桌面端打开 **Plugins → Add a plugin**，直接输入 `github:RAKiQWQ/magpie-pascal` 或选择本地 `magpie-pascal` 文件夹。

> 如果之前装过 `github:hanpiye/magpie-pascal`，请先移除旧插件再安装本仓库版本，否则 Magpie 里仍是原主不支持图片的版本。

---

## 登录与测试

1. 前往 [`https://editor.pascal.app/settings`](https://editor.pascal.app/settings) 创建 Pascal API Key（形如 `sk_live_...`），确保账号下至少已有 1 个 Pascal 项目与可用积分。
2. 在 Magpie 中登录：

```bash
magpie plugin login pascal
magpie provider test pascal
```

提供两种登录方式：
- **Pascal API 密钥**：直接填入 `sk_live_...`，工作区与默认项目自动探测。
- **Pascal API 密钥（校验并指定工作区 / 项目）**：登录时立即校验 Key，并可手动指定 `workspaceId`、`projectId` 或自定义 `origin`。

登录完成后，即可在任意 Agent 中选择 `pascal/claude-opus-5-6`、`pascal/claude-opus-5-6-architect-pro` 等模型。模型 ID 可以带 `pascal/` 前缀。无法识别的模型返回 400，避免误用其他模型。

---

## 支持的模型

| 模型 ID | 显示名称 | 引擎 | 上下文 / 输出 |
| --- | --- | --- | --- |
| `pascal/claude-opus-5-6` | Claude Opus 5.6 (Pascal) | Saved Automations | 1M / 128K |
| `pascal/claude-opus-5-6-architect-pro` | Architect Pro / Opus 5.6 (Pascal Responses) | `/api/v1/responses` | 1M / 128K |
| `pascal/claude-opus-5-6-architect-high` | Architect High (Pascal Responses) | `/api/v1/responses` | 1M / 128K |
| `pascal/claude-sonnet-5-6` | Claude Sonnet 5.6 (Pascal) | Saved Automations | 1M / 128K |
| `pascal/claude-fable-5-2` | Claude Fable 5.2 (Pascal) | Saved Automations | 1M / 128K |
| `pascal/claude-haiku-5-5` | Claude Sonnet 5.6 Fast (Pascal) | Saved Automations (`low` effort) | 1M / 128K |

在 Magpie 的 **Providers → Pascal** 中开启 **「显示全部 Pascal 模型」**（`show_all_models`），还可额外列出：`architect-medium`、`architect-low`、`gpt-6-3-astra`、`gpt-6-2-astra`、`gpt-6-2-sol`、`gpt-6-sol`、`gpt-6-1-terra`、`gpt-6-luna`、`gemini-4-neon`、`gemini-4-carbon`、`gemini-4-argon`、`gemini-helium`、`grok-4-7`、`amazon-ergo-1-0`、`glm-5-4`、`kimi-k3-1-pro`、`deepseek-v4-pro`、`deepseek-v4-1-flash`。

---

## 配置项

### Magpie 界面开关（Providers → Pascal）

| 开关 Key | 默认值 | 说明 |
| --- | --- | --- |
| `asset_overflow` | `true` | 超过 32 KB 时通过 Pascal 项目文件保留历史和过长的本轮内容。关闭后只发送能放进单次事件的内容，长消息可能被截断 |
| `auto_project_per_workspace` | `true` | 按工作区目录自动查找/创建 `cc:<项目名>` 隔离会话与并发锁 |
| `rotate_project_on_compact` | `true` | 检测到 `/compact` 或高 Token 新会话时自动轮换到 `-r2/-r3` |
| `intercept_auto_mode_classifier` | `true` | 本地放行 Claude Code Auto Mode 分类器请求 |
| `show_all_models` | `false` | 显示全部 Pascal 支持的扩展模型 |

### 高级 JSON 参数（可选）

可通过 `magpie plugin options` 调整数值参数（同时兼容原 `pascal2cc` 环境变量）：

```bash
magpie plugin options magpie-pascal '{
  "maxCredits": 300,
  "architectProMaxCredits": null,
  "maxDurationSec": 600,
  "maxSlots": 5,
  "failedRunCooldownMs": 120000,
  "maxContextChars": 2800000,
  "fullRecentToolTurns": 3,
  "autoProjectPrefix": "cc:",
  "rotateProjectTokens": 260000,
  "maxImagesPerRequest": 12
}'
```

### Saved Automations 长对话

- **本轮内容** 包括上一次助手回复之后的所有相邻消息和工具结果。启用 `asset_overflow` 时，超过 32,200 字节的对话自动分开传输。插件尽量把本轮放在事件中，额外带上最多约 8 KB 的近期对话。若本轮仍放不下，插件会要求读取本轮文件的所有分块。显式请求压缩对话时会读取所选历史全文。
- **旧记录** 按原有 `maxContextChars` 和 `fullRecentToolTurns` 配置选取。模型可按页读取需要的旧记录。同一账号、项目、模型、推理强度和会话中，插件按消息内容校验可复用的前缀。修改历史会使对应文件及后续文件失效。本轮单独超过字符上限时返回 413。文件上传失败会中止请求，避免发送残缺内容。
- **文件保留** 可复用的对话文件位于 Pascal 项目中。最后一次使用结束后，插件等待 5 分钟再请求删除，也可能因缓存容量上限提前清理。进程提前退出或删除失败时，项目中可能留下以 `pascal2cc-ctx-` 开头的文件。
- **用量** `/v1/messages/count_tokens` 在本地按新会话打包，按约 4 字符一个 token 估算指令、事件和必读文件。实际的历史索引长度、按需读取、图片处理和 Pascal 内部提示词会使结果不同。文件复用只减少重复上传，无法保证上游命中提示词缓存。实际用量以 Pascal 返回的 `usage` 为准。

### 图片分批和重试

- **转发总量** 默认保留请求中最近 12 个图片块，包含历史消息。`maxImagesPerRequest` 或 `PASCAL_MAX_IMAGES` 可设为 1–16。超出上限的旧图片会替换为提示。一次粘贴 5 张图时，默认可全部转发，无需把总量改成 2。
- **本地工具** 两条引擎每步最多发出 2 个按扩展名识别的图片 `Read` 调用（总量设为 1 时最多 1 个）。同一步还有其他文件 `Read` 时，先读其他文件。插件将暂缓的图片路径写入对话，交给模型在后续步骤重新请求。该限制不解析 Bash 脚本或其他工具的内部操作。
- **Pascal 读图** 插件用 `[image asset_...]` 标记替代图片。Automations 在 `event.data.imageAssets` 中列出本轮图片，Responses 在 `input` 中列出分组后的本轮图片 ID。两者均提示模型依次调用 `read_project_asset`，每批最多 2 张。Pascal 内部的实际调用顺序由上游控制。
- **异常回复** 当前图片上传失败时不会启动付费运行。若 Automation 明确报告图片被省略，插件返回 422 并按失败冷却时间拦截重复请求。Responses 遇到读图拒答或明确要求补发缺失内容时，最多追加一次纠正请求，可能产生额外积分。带新图的流式聊天会先等候检查结果，避免输出两份回答。

### 工具执行完后出现连接错误

使用 Saved Automations 时，可以按插件日志中的 `runId` 核对 Pascal 运行记录。若 Pascal 已把任务标为 `failed`，插件会返回上游错误码、错误信息、运行 ID 和可用的积分记录。客户端可能只显示 `Claude API connection error`。

当工具结果对应的任务失败且 Pascal 已记录积分时，同一插件实例默认在 120 秒内拦截同账号、项目、模型、推理强度及会话中消息完全相同的重试，包括从流式切换到非流式的请求。修改消息后可立即继续。此保护不跨进程或账号，重启后清空。用 `failedRunCooldownMs` 或 `PASCAL_FAILED_RUN_COOLDOWN_MS` 调整时长，设为 `0` 可关闭。

---

## 发布到 Magpie 插件发现页

根据 [Magpie 插件文档](https://usemagpie.ai/docs/plugins)，将本目录推送到公开 GitHub 仓库后，在仓库设置中为仓库添加 **`magpie-plugin`** Topic，Magpie 的 **Plugins → Discover → Unofficial, on GitHub** 会在数分钟内自动收录展示。

---

## 本地校验与测试

```bash
npm run check
npm test
```

## 致谢与许可

- 原项目：[`hanpiye/magpie-pascal`](https://github.com/hanpiye/magpie-pascal)（本仓库在其 `9df1cc5` 基础上新增图片输入支持）
- 上游桥接逻辑基于 [`pascal2cc`](https://github.com/xxzzddxzd/pascal2cc) 重构适配 Magpie 插件体系
- 基于 [MIT License](./LICENSE) 开源。
