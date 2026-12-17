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

## 更新（2026-12-17，第二次）：诊断、会话隔离与覆盖边界

本节取代上文关于错误文案和失败保护位置的细节。

- **详细拒绝**：未还原检查移到工具包装层；错误逐个列出 `edit.old_string`、`write.content`、`apply_patch.input` 等字段、1 起始的行列、完整占位符和原因（当前会话值表没有映射，或 `EGRESS_REDACTED` 是永不还原的单向标记），最多 5 条；并明确 `no file was changed`。占位符可以显示，真值不显示；`engine.restoreEditArg(text, session?)` 只负责还原，不再抛错。
- **成功与残缺提示**：成功还原通过原工具定义的 `finalizeContent` 在工具结果追加清单（字段、行列、占位符；不显示真值），让“字面占位符被误还原”能在提交前被发现。文本里仍残留 `DSH_REDACTED:`/`EGRESS_REDACTED:` 这种像占位符但不完整的片段时，追加警告而不阻止；`shape` 等无法列出的还原给一条通用提示，说明同形假 key 的残留检查不完整。
- **会话隔离**：`ValueTable` 记录 placeholder → session 集合；`maskRequest` 的 `trueforms` 与 stream 结构化脱敏的 `meta.session` 在成功 masking 后记录 session。`restoreEditArg` 只允许当前 session 见过的 placeholder；origin 未知（历史项）或调用没有 session 时保持旧行为。该集合随值表项淘汰；同一值同 kind 重复 masking 仍是同一 placeholder、同一表项。
- **工作区边界**：只有本次调用确实发生还原时才检查目标。`edit`/`write` 取 `file_path`，`apply_patch` 取 patch 头里的 Add/Update/Delete/Move 路径，必须位于 `workingDirectory.get(agent.session)` 的当前工作区内；无法确定工作区，或 `exec.host` 指向非本地 host 时拒绝并明确说明。未发生还原时包装器不改变宿主自己的路径策略。
- **未覆盖工具**：`tools/pre-execute` 监听器对 `edit`/`write`/`apply_patch` 以外的工具扫描所有字符串参数；发现完整占位符时返回 `ask`，中英文 `displayReason` 列出字段、行列和占位符；没有占位符时再用 `engine.preview()` 按当前规则扫描敏感值，发现时只列字段与 kind、不显示原值，同样返回 `ask`。用户批准后才运行（运行的是原参数，占位符不会还原）。因此 `pwsh` 写 Office 文档、MCP 或自定义编辑工具不会被静默放过；但只能检查工具参数里的内容，无法证明脚本内部或外部文件里的内容。
- **明确未解决**：工具输出/session log 仍可能保留原文；`shape` 的同形假 key 在残留检查之外；任意不完整/截断文本只能启发式提示；`bash`/`pwsh`/MCP 的实际文件改写不会自动还原。这些在配置提示与 README 中写明。
- **实机验证（2026-12-17）**：刷新 desktop profile 并重载后，读取随机合成的 `appSerect` 文件得到占位符，随后 `edit` 成功；成功结果末尾出现带 `edit.old_string: line 1, column 12` 和占位符的还原提示（不含真值）。同一占位符用于工作区外的目标时被拒绝并列出目标与工作区根；`write.content` 含未映射占位符时错误列出 `write.content: line 1, column 12`、占位符和原因，且目标文件未创建。会话隔离与未覆盖工具的 `ask` 决策由单测覆盖；未在真实 UI 上点击批准询问。

## 更新（2026-12-17，第三次）：重启后的恢复指引

拒绝信息现在明确提示先重新读取文件。HMAC key 已持久化，因此同一个值、同一种 kind 在重新读取时会重新得到同一个占位符并重新进入值表；如果文件已被手动改成新值，重新读取会得到新值的占位符，旧占位符不会自动更新。旧占位符直接用于 `new_string`/`write` 仍可能写出旧值；当前没有文件路径/版本绑定，这一点仍是已知限制。默认仍不把值表或真值写入磁盘。
