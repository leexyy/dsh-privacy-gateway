# ADR-0046：本地文件编辑工具的执行前参数还原

- 状态：Accepted（2026-12-17）
- 相关：`src/edit-restore.ts`、`src/index.ts`、`src/engine.ts`、`src/config.ts`、`src/client/fields.ts`、ADR-0003、ADR-0014
- 验证环境：DSH 0.3.0-rc.3（2026-12-17 实测，见文末）

## Context

ADR-0003 的 `restoreLog` 是回复方向的唯一还原点：打开它，占位符在回复进入 session log 之前换回真值，工具参数和日志同时拿到真值；关闭它（默认），agent 只能看到占位符，因此拿占比符去 `edit` 一个含密钥的配置文件时，模型既找不到旧值，也只能把占位符写回文件。

需要一种只服务本地文件编辑的还原：工具执行前看到真值，而模型请求、assistant 的 tool-call 块与回复仍保留占位符（工具输出在会话日志中仍可能含原文，见文末边界）。DSH 0.3.0-rc.3 的 Tool 契约没有可改写入参的执行前扩展点：`tools/pre-execute` 的 `PreToolDecision` 只有放行、拒绝、取消和询问；`tools/execute` 水瀑明确只允许改 `exec.signal`，并且入参在进入 policy 前已深冻结。另一方面，ToolsService 的按 Agent scope 可注册同名工具并遮蔽继承的同名工具（`tools.register()` 与 `getAll(scope)` 的决议顺序），`Agent.ctx` 正是 Agent 局部的上下文；工具定义来自该 Agent 自己选择的工具根，而不是 unscoped 的 `get(name)` 视图。这提供了不动模型回复与日志结构的官方注册入口。

## Decision

- **独立开关**：新增 volatile `restoreEdits`（默认 `false`），不改变 `restoreLog` 的默认值与语义。界面放在脱敏组，并同步中英文案；`LIVE_FIELDS`、`defaults`、`resolveConfig`、`PrivacyGatewayConfig` 都有该项，`current()` 的 live mark 变化会调用 `engine.reconfigure()`。
- **按 Agent 遮蔽三个本地编辑工具**：`installEditRestore()` 取得 root 的 `edit`、`write`、`apply_patch` 定义，给每个 Agent 的 scope 注册一个同名的定义克隆。克隆保留原定义的全部字段（schema、output、presentation、guidance、timeout 等），只把 `execute()` 换成：只取该工具的内容字段（`edit` 的 `old_string`/`new_string`、`write` 的 `content`、`apply_patch` 的 `input`）交给 `engine.restoreEditArg()`，再调用原 `execute()`。`file_path`、`justification`、`sandbox_permissions` 等控制字段不还原，审批/路径检查与工具执行看到同一份值。Restorer 使用 `restoreText(text, false)`；此处不套用面向外部主机的 `toolGuard`，因为目标是本地文件工具。
- **生命周期**：经 `ctx.inject(['tools', 'agents'])` 安装；加载时包装 `agents.list()` 已有 Agent，之后由 `agent/created` 包装新 Agent，`agent/disposed` 或插件 effect 释放时调用 tools `register()` 返回的 disposer。没有 tools/agents 服务、root 无定义或同 scope 冲突时该能力不生效，不影响网关其他路径。没有修改工具定义原对象，也没有复用一个全局工具名占位。
- **只改工具实际执行入参**：模型的 assistant tool-call block、`ToolStep` 声明、session `tool/result` 与回复体都没有被改写；gateway 的 `restoreLog` 仍为 `false`，`restoreBody`、`restoreJSON`、`restoreTool` 等回复还原路径不因 `restoreEdits` 打开。模型下一轮请求中如果出现真值，仍按既有网关规则重新打码。只覆盖这三个本地编辑工具；`bash`/shell、MCP、HTTP 等不获得参数还原，也没有把 `toolGuard` 的覆盖扩到新路径。
- **边界说明**：`restoreEdits` 不让用户输入或工具输出变成安全数据；read/edit 工具的输出、diff meta 在宿主写入 session log 前仍可能含原文（ADR-0003 的既有边界）。它只避免把「因为占位符而写错文件」当作默认结果，不代表文件写入获得出口控制。值表仍然只在进程内存，重启即清空。

## Consequences

- 默认安装行为不变；打开 `restoreEdits` 后，只要值仍能由当前规则识别或在值表中，模型可以拿原始值编辑本地文件，而它发出的模型上下文（含 tool-call 块）仍只见占位符。关闭开关后下一次工具调用立即只走原文不变路径。
- 依赖 DSH 的 Agent-scoped tool registration（当前目标版本 0.3.0-rc.3 已存在且经真实实例验证）；若未来宿主修改同一 scope 遮蔽语义或工具名，本能力需要随宿主升级复核。`edit`/`write`/`apply_patch` 以外的本地编辑工具（第三方注册的自定义名字）不在覆盖范围。
- 在模型与工具之间多一层参数克隆；输入若不是无损 JSON（宿主在进入工具前已拒绝）不会走到该包装。还原后仍有未识别占位符时，`engine.restoreEditArg()` 在调用原 `execute()` 前抛错，文件不会被改动（见下方更新）。
- **真实链路验证（2026-12-17）**：在运行中的 DSH 0.3.0-rc.3、`profile=desktop` 安装本次构建后，读取随机合成的 `appSerect` 测试文件时模型只拿到占位符；用该占位符作为 `edit` 的 `old_string` 后，文件成功改成目标标记。同一占位符经 `write` 写出的文件不再含占位符，`apply_patch` 也能用占位符匹配并改动它。会话日志中的 `tool/call` 仍是占位符且 `restoreLog` 未打开；工具结果仍可能含工具输出原文，这是 ADR-0003 的既有边界。验证文件已删除，不留在仓库中。

## 更新（2026-12-17）：失败保护与字段范围

- **只还原内容字段**：`edit` 只还原 `old_string`/`new_string`，`write` 只还原 `content`，`apply_patch` 只还原 `input`。`file_path`、`justification`、`sandbox_permissions` 等控制字段保持原样，避免审批或路径检查看到的参数与工具实际执行的不同；占位符若出现在 `file_path`，不会还原，按普通路径失败处理。
- **未还原即拒绝**：还原后 `bodies()` 仍能识别出网关占位符（包括 `EGRESS_REDACTED` 单向标记、重启或值表淘汰后的旧占位符、拼错的哈希）时，`engine.restoreEditArg()` 在原工具执行前抛错，错误说明未还原数量且**没有文件被改动**。即使占位符在 `new_string`、`content` 或 `apply_patch` 的新增行里，也不会被静默写入。
- 该检查只在 `restoreEdits` 打开时生效；关闭时保持透传。它按占位符形状判断，因此也会拒绝有意写入文件的占位符样式文本（误报）；不构成合法占位符形状的残缺文本则检测不到。这两点是 fail-closed 的已知取舍，使用说明与配置提示写明“未识别占位符会报错且不执行编辑”。
- **失败保护的实机验证（2026-12-17）**：安装新构建后，`write` 的 `content` 含未映射占位符时返回错误且目标文件不存在；`edit` 的 `new_string` 含未映射占位符时返回错误且原文件保持原样；同一轮中用映射成功的占位符做 `edit` 仍能正常改动文件。
