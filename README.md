# dsh-privacy-gateway

[English](README.en.md) | 简体中文

![隐私网关：密钥、凭据等敏感文本发出前换成占位符，并按目标记下本进程的出站请求](docs/assets/screenshots/0-banner.png)

DSH 的进程级脱敏网关。发给模型的文本中，命中规则且未被豁免的密钥、凭据、个人信息和自定义敏感词换成占位符；模型回复默认保留占位符，打开 `restoreLog` 才换回真值。支持 `dispatcher` 与 `llm/stream` 两种工作模式，分别在最终 JSON 请求体和 adapter 序列化前的结构化文本上脱敏。

如果你在使用**中转站**，或处理**敏感信息、线上数据**，请务必保护好信息安全。

请先了解[能力边界](#能力边界)：插件不解析附件，也不清洗已经写入会话日志的用户输入和工具输出。

## 安装

```bash
# 正式版（npm）
dsh plugin --profile web add dsh-privacy-gateway@latest

# 某个版本的 GitHub Release 附件（把 <latest> 换成版本号；预发布也发在这里）
dsh plugin --profile web add https://github.com/xbzbing/dsh-privacy-gateway/releases/download/v<latest>/dsh-privacy-gateway-<latest>.tgz
```

默认 web profile 首次安装即用，无需重启。更新已安装的插件，使用插件页的更新功能；手动替换时，先停用并卸载旧版本，再安装并启用新版本。

## 核心功能

- **出站脱敏**：使用确定性规则识别密钥、凭据及可选的个人信息，支持自定义敏感词。默认脱敏密钥与凭据，个人信息需单独开启；脱敏失败时请求不发出。
- **两种工作模式**：`dispatcher`（默认）处理最终 JSON 模型请求；`llm/stream` 处理序列化前已支持的文本字段，不受后续传输方式或 body 格式影响。
- **可选回复还原**：默认让占位符原样到达 agent 和会话日志；打开 `restoreLog` 后在工具执行和日志落盘前还原可映射的值，两者都可能拿到真值。
- **出口脱敏（单向）**：按 host 为存储或记忆服务（例如 OpenViking）再开一条路径，内容离开本机前换成不还原的出口标记；不覆盖 MCP 子进程与独立进程。
- **记录与统计**：查看替换位置、类型和异常记录；记录不保存已脱敏值的完整原文。插件详情页提供统计卡，卡里分「脱敏记录」「出站请求」两个标签页，一次看一份；也可开启会话「隐私保护」标签页。模型路径的新记录标明由哪一层处理（`dispatcher` 或 `llm/stream`），切换之后新旧记录不会混淆；升级前的旧记录没有这个字段，就不显示层名。出口记录不带层名——它在两种拦截层下都生效，行里以「出口」标出。
- **出站清单**：统计本次运行中本进程经过全局 dispatcher 的请求（含没有发出去的），按目标列出次数、声明流量、方法、最热路径、处理方式（经脱敏／出口脱敏／交由流式层／原样放行／未发出）与最近一次，另有一张「最近请求」表；会话「隐私保护」标签页显示该会话自己的那一份。目前它只做记录、不拦截请求；不保存 URL 查询串与请求内容，重启清零。

## 工作模式

在配置页的「拦截层」（`intercept`）选择模式，从下一次模型调用起生效，不用重启。**模型流量只走其中一层**，两者共用同一套规则、占位符、内存值表与记录；差别在于脱敏时机和能看到的内容，并非一层包含另一层。dispatcher 在两种模式下都保持安装：`llm/stream` 时它让所有模型请求原样通过，只留下出口脱敏（ADR-0042）。

| 维度 | `dispatcher`（默认） | `llm/stream`（`intercept: stream`） |
| --- | --- | --- |
| 脱敏位置与对象 | adapter 序列化之后，处理经过 undici 全局 dispatcher、可识别为模型请求的 POST JSON body | adapter 序列化之前，处理经过 DSH `llm/stream` 的结构化请求中已支持的文本字段 |
| adapter 新增的内容 | 最终 JSON body 中符合规则且未被豁免的内容可脱敏 | 拦截之后新增或改写的内容不在范围内 |
| 非 JSON body（multipart／表单） | 不处理，原样放行 | **支持序列化前的文本脱敏，无需额外开启**；adapter 随后生成 multipart、表单或其他非 JSON body 不影响已完成的替换，不代表解析其中的文件或任意字段 |
| 绕过全局 dispatcher 的传输（WebSocket、`node:http`、独立 HTTP 客户端） | 不覆盖这些传输上的内容 | 只要调用经过 `llm/stream`，已支持的文本字段仍会在传输前脱敏 |
| 绕过 `llm/stream` 的模型调用 | 其中仍走全局 dispatcher 的 JSON 模型请求可处理 | 不覆盖，即使之后仍用全局 `fetch()` |
| `maskKeys`（最终 JSON 键名） | 可用；协议键、工具定义与工具参数名按保护规则保留 | **该功能不适用，不是文本脱敏失效**：这一层不改结构键；消息中写成文本的 JSON 仍按内容脱敏，不区分其中的键和值 |
| `vendorView`（保留发出内容） | 可保留最终 body 的内存副本供对照 | 不适用：看不到最终 body，切换后清除已保留的副本 |
| 回复还原（需 `restoreLog`） | 处理同一请求的 SSE 或整段 JSON 响应 | 处理结构化回复块，在工具执行前还原参数 |

`llm/stream` 支持的文本包括消息与 system、工具调用参数、工具结果、工具定义及 `toolHistory` 中的相关文本、停止序列；两种模式都遵守保护与放行配置。默认保护工具定义和宿主生成的 `<env>` 块，不对这些区域脱敏。

**如何选择**：需要处理最终 JSON 内容，或覆盖绕过 `llm/stream` 的全局 JSON 模型请求，选 `dispatcher`；需要让 DSH 模型调用中的文本在 multipart／表单、`node:http` 等后续传输前完成脱敏，选 `llm/stream`。

当前 DSH 的 `llm/stream` 模式改写请求后会重走一次水瀑，上游监听器与 adapter/model 解析可能执行两次，但**厂商仍只收到一个请求**。默认保持 `dispatcher` 是出于宿主兼容，而不是它覆盖更全面。实现约束与已知限制见 [ADR-0040](docs/adr/0040-llm-stream-and-intercept-modes.md)。

## 出口脱敏

有些插件会把会话原文交给这台机器之外的存储或记忆服务，服务端往往还会再调模型分析，因此「服务端收到」等于内容已经离开本机。`egressHosts` 为这类目标开一条**单向**路径：

- **按 host 命中，不猜形状**：填 `host` 或 `host:port`（粘贴整条 URL 也可以，只取 host；不带端口表示该 host 的所有端口）；命中的 host 上任何带可读 body 的请求都处理——采集（批量与单条回退）、离线重放、召回查询、`PATCH /config` 都在内，与 `intercept` 选哪层无关，方法也不参与判断。
- **只出不进**：命中的值换成 `⟦EGRESS_REDACTED:…⟧`，不写入值表；内容里已有的 `⟦DSH_REDACTED:…⟧` 改为出口标记。回复不还原，记忆里的标记也不会在之后某个模型轮次被换回真值。
- **保留协议、去掉内容**：`role`、`type`、精确键名的 id、URI 与状态枚举按形状保留，记忆库仍能组装会话与检索；这些槽位里的值仍先过识别规则，命中就替换；其余字符串（含 JSON 键）按同一套规则脱敏。模型路径的 `allow`、`shape`、`<env>`／工具定义保护不继承。
- **失败就不发**：读不出来的 body（不是 JSON、不是有效 UTF-8）、重复键这类读不准的 JSON、超过 `egressMaxBytes`（默认 8 MiB，读取与解压都受限）、编码解不开、脱敏出错，一律不发送并留一条失败记录；`egressNonJson: 'pass'` 把「读不出来的 body」这一类改成原样发送，并在日志里为每个主机提示一次。
- **只在总开关下生效**：`enabled` 与 `/privacy off` 会关掉它；会话开关、`excludeProviders`、`excludeHosts` 不豁免出口——记忆是跨会话的。

**不覆盖**：独立 MCP 子进程（`mcp__openviking__*` 工具调用走子进程自己的 `fetch`）、`node:http`／WebSocket、URL 与查询串（只看 body）、multipart 与附件内容（默认整条请求被拒，`egressNonJson: 'pass'` 才放行且不脱敏）、本地 `~/.openviking/pending`、`hook-state` 与笔记里的原文、已经上传的历史，以及其他 harness 的进程。实现与取舍见 [ADR-0042](docs/adr/0042-egress-to-stores.md)。

### 与 OpenViking 记忆插件配合

OpenViking 插件会把会话正文采集到记忆服务，服务端往往还会再交给模型分析——这正是 `egressHosts` 的用途。

- **填它的地址**：把 OpenViking 连接配置里的 `baseUrl` 主机填进 `egressHosts`（`host` 或 `host:port`，粘整条 URL 也可以，只取主机）。采集用的 `/api/v1/sessions/<id>/messages`（单条回退）与 `/messages/batch`、离线重放与召回查询都命中同一条规则，不用按端点分别配置。
- **建议同时打开 `egressPersonal`**：默认只换密钥、凭据与自定义敏感词；打开后邮箱、手机号、身份证号与银行卡号也会换成标记。
- **记忆仍然可用**：`role`、`type`、精确键名的 id、URI 与状态枚举按形状保留，服务端仍能组装会话与检索，换掉的只是内容。
- **MCP 工具调用不在内，但可以不用它**：自动采集与自动召回走 OpenViking 插件自己的 REST（`/api/v1/sessions/…` 与检索端点），本插件已经覆盖；`mcp__openviking__*` 是 agent 主动发起的写入与查询，走 MCP 子进程自己的 `fetch`，不经过本进程的 dispatcher。不需要这类主动调用时可以把 MCP 关掉，自动链路照旧受保护。本地 `~/.openviking/pending`、`hook-state` 与笔记里的原文，以及已经上传的历史，仍不在范围内。
- **怎么确认生效**：发一条含形如 `sk-` 假值的消息，再打开统计卡的「出站请求」标签页——该主机的处理方式会显示「出口脱敏」，「脱敏记录」里也会多出一行标着「出口」的记录。
- **配置入口**：OpenViking 的连接地址与开关可以用 [dsh-openviking-manager](https://github.com/xbzbing/dsh-openviking-manager) 配置；往 `egressHosts` 里填的时候，取它配的那个地址的主机。

## 脱敏范围

两种模式使用相同规则，但只作用于各自可见且未被豁免的内容。

| 类别 | 内容 | 默认 |
| --- | --- | --- |
| 密钥与凭据 | 支持格式的 API key、token、密码、私钥与钱包导出、带提示词的英语助记词、文本中的 cookie | 开启（`secrets`） |
| 个人信息 | 邮箱、手机号及支持格式的国际号／固话、身份证号、银行卡号 | 关闭（`personal`） |
| 自定义敏感词 | 项目代号、客户名、内部术语等自行配置的词 | 配置 `words` 后生效 |

识别依赖格式、语境、校验和词表，不证明凭据真实可用，也不是完整全球号码库。未支持的格式、编码或拆分后的值可能漏检；人名和地址不自动识别，可加入 `words`。详细识别范围见 [ADR-0041](docs/adr/0041-deterministic-detection-scope.md)。

## 配置与使用

在插件页本插件的「配置」中修改日常设置，即时保存，从下一次模型调用起生效。关闭总开关、排除 provider 或关闭会话脱敏，会让相应请求原样发出、回复不还原。

| 常用项 | 默认 | 作用 |
| --- | --- | --- |
| `intercept` | `dispatcher` | 「拦截层」，选择 `dispatcher` 或 `stream`，范围见上表 |
| `enabled` | `true` | 脱敏总开关 |
| `secrets` | `true` | 脱敏密钥与凭据 |
| `personal` | `false` | 脱敏个人信息 |
| `words` | `[]` | 自定义敏感词，替换为 `TERM` 占位符 |
| `allow` | `[]` | 永不脱敏的值，整值匹配、不分大小写 |
| `restoreLog` | `false` | 将回复占位符换回真值；开启后 agent、工具及会话日志都可能拿到真值，同步、分享、备份与导出也会带走真值 |
| `restoreEdits` | `false` | 仅本地 `edit`、`write`、`apply_patch` 工具执行前还原内容字段；只还原当前会话见过的值，只允许工作区内目标；成功后工具结果列出字段、行号和占位符，未识别占位符或工作区外目标则报错不执行；其他工具参数含占位符或规则引擎识别到的敏感数据时会先询问。不改变模型请求、tool-call 占位符与日志原文边界，和 `restoreLog` 相互独立 |
| `maskKeys` | `true` | 仅 `dispatcher`：脱敏最终 JSON 中符合规则的非保护键名；不控制 `llm/stream` 的文本脱敏 |
| `excludeProviders` | `[]` | 选择不脱敏的 provider |
| `record` | `true` | 保存脱敏记录；关闭后只保留内存统计与最近记录 |
| `vendorView` | `false` | 仅 `dispatcher`：保留发出内容供对照，只留内存、不落盘 |
| `showPanel` | `false` | 在会话顶部显示「隐私保护」标签页，可查看本会话记录与切换本会话脱敏 |
| `egressHosts` | `[]` | 单向脱敏的目标 host（`host` 或 `host:port`，不区分大小写）；空即关闭 |
| `egressPersonal` | `false` | 出口也脱敏个人信息；默认只脱敏密钥、凭据与 cookie |
| `egressNonJson` | `block` | 目标 host 的非 JSON 请求：不发送，或原样发送 |
| `egressMaxBytes` | `8388608` | 出口 body 上限，读取与解压后都检查 |

`/privacy status` 查看状态，`/privacy test <文本>` 预览当前规则的替换效果。预览不是安全导出：未命中或被 `allow` 放行的原文仍可能出现在回答里。

高级配置与设计说明见 [ADR 索引](docs/adr/README.md)。需要直接改配置时，写入 profile 的 `~/.dsh/profiles/<profile>/cordis.patch.yml`，放在本插件条目的 `config` 下；不要修改插件包自带的 patch 文件。

## 能力边界

它保护的是**发往模型的文本**，以及配置为出口的 host 上的 JSON 请求体；不是所有出站流量，也不是磁盘上的静态数据。

| 场景 | 边界 |
| --- | --- |
| 用户输入、工具输出与已有历史 | 在网关脱敏前就可能写入会话日志，仍是原文；插件不清洗已落盘内容。默认不还原只约束模型回复里的占位符 |
| 文件、图片、压缩包与 base64 附件 | 不解析、不做 OCR，二进制内容可能原样到模型服务；`llm/stream` 支持 multipart／表单中的前置文本脱敏，不等于附件内容脱敏 |
| 请求头、URL 与其他出站通道 | 不改 provider 的认证头或请求 URL；普通 API、插件发消息、写文件和独立进程不在保护范围内。模型请求的传输覆盖按[工作模式](#工作模式)区分 |
| 保护与放行配置 | 工具定义、宿主 `<env>` 块、带签名的 URL 等受保护内容，以及 `allow`、排除项与关闭的类别可能原样发出 |
| 未识别内容 | 漏检和误伤都可能存在；短口令、明显占位写法、算法名及符合文件名判据的值有意不按通用凭据规则脱敏 |
| 发出内容对照 | `vendorView` 副本仍可能含豁免或未命中的敏感原文，与会话日志同等敏感，不能当作无秘密的安全数据 |
| 工具执行与合规 | 不阻止模型编写外发脚本；可选 `toolGuard` 只覆盖部分还原值外带场景，不能替代出口控制。记录证明发生过替换，不证明没有遗漏，也不构成合规认证 |
| 编辑前还原 | 覆盖代码、配置和 Markdown 等 `edit`/`write`/`apply_patch` 文本编辑；`pwsh` 写 Office 文档、MCP 和自定义工具不还原，但参数含占位符或规则引擎识别到的敏感数据时会先询问。成功提示只能事后发现字面占位符被还原；`shape` 的同形假 key 残留检查不完整；工具输出与会话日志仍可能含原文 |
| 存储／记忆服务的其他通道 | `egressHosts` 只覆盖宿主进程内经全局 dispatcher 的 HTTP 请求；MCP 子进程、`node:http`、WebSocket、附件、本地待发队列里的原文与已上传历史不在内 |
| 出口 host 同时用于模型调用 | 以出口为先：该 host 的模型请求也不再还原；`egressHosts` 只应填存储或记忆服务 |

真值与占位符的映射只留在当前进程内存，默认最多 5000 项（`maxValues`），满了淘汰较旧的一半；插件重载或进程重启后清空，界面「清空数据」不清值表。仅靠值表记忆、当前规则无法识别的值，重启后仍可能原样发出；重启后的旧占位符不能直接还原，`restoreEdits` 会报错并提示先重新读取文件——同一个值同一种 kind 会重新得到同一个占位符。日志边界见 [ADR-0003](docs/adr/0003-restore-before-session-log.md)，编辑前还原见 [ADR-0046](docs/adr/0046-file-edit-argument-restore.md)，保护区域见 [ADR-0004](docs/adr/0004-protected-regions.md)。

## 界面

| 插件配置：脱敏与拦截层 | 插件配置：记录与出口 |
| :---: | :---: |
| ![插件配置：启用脱敏、拦截层与各项脱敏开关](docs/assets/screenshots/1-plugin-config.png) | ![插件配置：记录写盘、保留天数、替换处上下文与单向脱敏目标](docs/assets/screenshots/2-plugin-config.png) |

| 会话「隐私保护」：出站请求 | 统计卡：出站请求 |
| :---: | :---: |
| ![会话「隐私保护」：本会话的出站请求，按目标列出次数、声明流量与处理方式](docs/assets/screenshots/3-privacy-panel.png) | ![统计卡：进程级出站请求，按目标列出次数、声明流量、处理方式与最近一次](docs/assets/screenshots/4-privacy-panel.png) |

## 开发

```sh
pnpm install
pnpm verify   # typecheck + test
pnpm build    # 构建 host 与 client
```

开发约定见 [AGENTS.md](AGENTS.md)，架构与发布流程见 [ADR 索引](docs/adr/README.md)。

## 致谢

- [@fansID512](https://github.com/fansID512)：[#2](https://github.com/xbzbing/dsh-privacy-gateway/issues/2) 报出占位符与模板语法冲突。
- [@xixka](https://github.com/xixka)：[#6](https://github.com/xbzbing/dsh-privacy-gateway/issues/6) 报出 YAML 多行块漏脱敏；[#11](https://github.com/xbzbing/dsh-privacy-gateway/pull/11) 贡献了 `llm/stream` 结构化拦截层的主体实现。

脱敏设计参考了 [magpie](https://github.com/yetone/magpie)，代码用 TypeScript 重写。

## 许可

[MIT](LICENSE)
