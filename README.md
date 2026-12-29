# magpie-pascal

本插件将 Claude Code / OpenCode 的 Anthropic Messages 请求转发到 Pascal，兼容 Magpie。需要 Node.js 18 或以上，无第三方运行时依赖。

## 路由与上下文

- 指定 `pascal/architect-pro`、`pascal/architect-high` 等固定档位时，插件向 Pascal Responses 同时发送对应的 `model` 和 `reasoning.effort`。Claude Code 的默认 medium 不会覆盖固定档位。旧的 Claude 前缀仅为兼容别名，不能保证 Architect 内部运行特定 Claude 模型。
- `pascal/deepseek-v4-1-flash` 始终走 Flash Saved Automation。`pascal/deepseek-v4-1-flash-vision` 是单独的混合路由，有新图片时走 Architect High，文字轮走 Flash。两者都只访问 Pascal 及其签名上传地址。混合路由的文字轮只能看到先前的图片描述。
- 未识别的模型直接返回 400。排查时查看日志中的 `Resolved Pascal route`、`Prepared Pascal /api/v1/responses payload` 和 `Pascal Architect route receipt`，分别核对解析结果、实际发送量、上游返回的模型。Pascal 的 Pro 响应可能显示 `xhigh`。
- Responses 保留消息角色，移除 Claude 自动插入的 `system-reminder`。会话、模型、项目、账号、历史内容及上一条助手回复一致时使用 `previous_response_id`。历史被编辑、续传失效或插件重启时重新打包，默认只保留最近一轮完整工具结果。正文超过 `responsesMaxChars` 则返回 413，避免误发超长请求。
- Saved Automation 每次独立运行。对话超过 32 KB 时，如果本轮放得下，会直接传递本轮和最近的完整消息，较早记录放在临时文件 `historyAsset` 中按需读取。如果本轮本身很大，则用 `contextAsset` 提供所需的文件分块。开启临时文件后，上传失败会报错，避免把截断的内容当成完整对话。
- `Prepared Pascal Automation input` 日志中的 `eventBytes` 是发送的事件大小，`contextAssetChars` 是包含本轮的文件字符数，`optionalHistoryChars` 是仅存放历史的文件字符数。Pascal 返回的 `input_tokens` 可包含同一任务中多次模型调用的输入，文件大小无法直接换算成该数值，也无法据此确定上下文窗口占用。
- 图片上传缓存、Responses 续传与上游提示缓存相互独立。插件保留 Pascal 返回的用量，缺失缓存字段时设置 `magpie_cache_unknown`。
- Claude Code 的权限分类请求不会自动批准。请使用手动授权。遇到上游 5xx 时插件不主动重发 Responses POST。若达到积分上限且没有输出，返回 `max_credits` 错误。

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

登录完成后，即可在任意 Agent 中选择 `pascal/claude-opus-5-6`、`pascal/claude-opus-5-6-architect-pro` 等模型。

---

## 支持的模型

| 模型 ID | 显示名称 | 引擎 | 上下文 / 输出 |
| --- | --- | --- | --- |
| `pascal/claude-opus-5-6` | Claude Opus 5.6 (Pascal) | Saved Automations | 1M / 128K |
| `pascal/deepseek-v4-1-flash` | DeepSeek V4.1 Flash | Saved Automations | 1M / 128K |
| `pascal/deepseek-v4-1-flash-vision` | Flash + Architect High | 按本轮图片路由 | 1M / 128K |
| `pascal/architect-pro`、`pascal/claude-opus-5-6-architect-pro` | Architect Pro | `/api/v1/responses` | 1M / 128K |
| `pascal/architect-high`、`pascal/claude-opus-5-6-architect-high` | Architect High (Pascal Responses) | `/api/v1/responses` | 1M / 128K |
| `pascal/claude-sonnet-5-6` | Claude Sonnet 5.6 (Pascal) | Saved Automations | 1M / 128K |
| `pascal/claude-fable-5-2` | Claude Fable 5.2 (Pascal) | Saved Automations | 1M / 128K |
| `pascal/claude-haiku-5-5` | Claude Sonnet 5.6 Fast (Pascal) | Saved Automations (`low` effort) | 1M / 128K |

在 Magpie 的 **Providers → Pascal** 中开启 **「显示全部 Pascal 模型」**（`show_all_models`），还可额外列出：`architect-medium`、`architect-low`、`gpt-6-3-astra`、`gpt-6-2-astra`、`gpt-6-2-sol`、`gpt-6-sol`、`gpt-6-1-terra`、`gpt-6-luna`、`gemini-4-neon`、`gemini-4-carbon`、`gemini-4-argon`、`gemini-helium`、`grok-4-7`、`amazon-ergo-1-0`、`glm-5-4`、`kimi-k3-1-pro`、`deepseek-v4-pro`。

---

使用 Gemini Helium Low 时开启「显示全部 Pascal 模型」，选择 `pascal/gemini-helium` 并将推理强度设为 `low`。图片请求可能需要 Pascal 通过 `read_project_asset` 读取项目文件。文字追问可以直接利用前一轮的图片描述。

## 配置项

### Magpie 界面开关（Providers → Pascal）

| 开关 Key | 默认值 | 说明 |
| --- | --- | --- |
| `asset_overflow` | `true` | 超过 32 KB 时将较早的对话转成按需读取的临时文件，本轮过长时传递所需分块 |
| `auto_project_per_workspace` | `true` | 按工作区目录自动查找/创建 `cc:<项目名>` 隔离会话与并发锁 |
| `rotate_project_on_compact` | `true` | 检测到 `/compact` 或高 Token 新会话时自动轮换到 `-r2/-r3` |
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
  "fullRecentToolTurns": 1,
  "nativeImages": true,
  "responsesMaxChars": 160000,
  "autoProjectPrefix": "cc:",
  "rotateProjectTokens": 260000,
  "maxImagesPerRequest": 12
}'
```

`maxContextChars` 控制 Automation 临时文件允许的最大字符数，超出时返回 413。Architect 的正文上限取它与 `responsesMaxChars` 的较小值。两者均不限制 Pascal 内部调用合计的 token 数。

### 图片分批和重试

- **转发总量** 默认保留请求中最近 12 个图片块，包含历史消息。`maxImagesPerRequest` 或 `PASCAL_MAX_IMAGES` 可设为 1–16。超出上限的旧图片会替换为提示。一次粘贴 5 张图时，默认可全部转发，无需把总量改成 2。
- **本地工具** 两条引擎每步最多发出 2 个按扩展名识别的图片 `Read` 调用（总量设为 1 时最多 1 个）。同一步还有其他文件 `Read` 时，先读其他文件。插件将暂缓的图片路径写入对话，交给模型在后续步骤重新请求。该限制不解析 Bash 脚本或其他工具的内部操作。
- **Pascal 读图** Responses 默认通过 `input_image` 直接发送图片。设 `nativeImages: false` 可恢复项目资产方式。混合路由固定使用原生图片。Automations 通过 `read_project_asset` 读取上传的文件，复用同账号和项目内相同图片的上传结果。若 Pascal 明确返回图片被省略，插件会报告 422 并抑制重复计费，不会自行切换模型。
- **积分** `architectProMaxCredits` 默认未设置。Pro 会在执行前检查最坏情况下的费用，额度太低可能不会启动。其他档位使用 `maxCredits`，Pascal 文档说明非 Pro 可能在完成一轮调用后才检查上限。
- **异常回复** 不再根据输入量、回答语言或长度要求 Pascal 重跑。明确的读图失败或场景助手拒答等情况最多追加一次纠正请求，可能产生额外积分。旧图片保留引用，不再附带要求每轮重新打开的指令。

### 工具执行完后出现连接错误

使用 Saved Automations 时，可以按插件日志中的 `runId` 核对 Pascal 运行记录。若 Pascal 已把任务标为 `failed`，插件会返回上游错误码、错误信息、运行 ID 和可用的积分记录。客户端可能只显示 `Claude API connection error`。

当图片或工具结果对应的任务失败且 Pascal 已记录积分时，同一插件实例默认在 120 秒内拦截同账号、项目、模型、推理强度及会话中消息完全相同的重试，包括从流式切换到非流式的请求。修改消息后可立即继续。此保护不跨进程或账号，重启后清空。用 `failedRunCooldownMs` 或 `PASCAL_FAILED_RUN_COOLDOWN_MS` 调整时长，设为 `0` 可关闭。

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
