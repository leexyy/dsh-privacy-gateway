# ADR-0045：tokenizer 字段不是 token

- 状态：Accepted（2026-12-12）
- 相关：`src/redact/checks.ts`、`src/redact/rules.ts`、ADR-0036、ADR-0038

## Context

读 ComfyUI 的 `comfy/sd.py` 时，`self.tokenizer = <类路径>` 一类赋值被 SECRET 具名规则命中：`SECRET_NAMES` 的 `token` 加上规则允许的 64 字符后缀，把 `tokenizer` 后半截 `izer` 收进了字段名；值又通过 ADR-0036 放宽后的 `namedValue`（纯字母 ≥16，或字母与数字都有），整个类路径于是进了值表。`shape` 打开时模型看到同形假类名，同一个值在 `ClipTarget(…)` 里再出现时又被 `known` 遮住——agent 读到的类不存在，照着重写代码会坏。

这不是单个类名：`tokenizer = <类路径>`、`tokenizer = <编码名>` 同样会被遮。`tokenizer` 是独立的英文词，不是 `token` 加后缀的字段名。

## Decision

- `namedAt` 在 `fieldAt` 通过后先看字段名的词（`nameWords`）：有词落在 `TOKENIZER_WORDS` 里、且其余词都不在 `SECRET_WORDS` 里时放行。字段名同时说出密语词就不放——`TOKENIZER_API_KEY`、`TOKENIZER_KEY`、`TOKENIZER_TOKEN`、`tokenizer_secret`、`tokenizer_password`、`tokenizerKey` 与 JSON 键 `tokenizer_api_key` 都仍照常脱敏。
- `TOKENIZER_WORDS` 是闭集，与 `CONTAINER_WORDS` 同样由 `test/rules.test.ts` 的精确清单断言钉住：名词 `tokenizer`／`tokenizers`／`tokeniser`／`tokenisers`、`tokenization`／`tokenizations`／`tokenisation`／`tokenisations`，动词 `tokenize`／`tokenizes`／`tokenise`／`tokenises` 与 `tokenized`／`tokenizing`／`tokenised`／`tokenising`；词尾允许数字（`tokenizer2`）。只在开头像的更长名字（`tokenizersx`、`tokeniz`）不在表里，照常脱敏。
- 用词形而不是继续放宽 `SECRET_NAMES` 的后缀：`secretKey`、`TOKEN2`、`token_v2`、`clientsecret`、`DB_PASSWORD_HASH`、`credentials_phrase` 这些真正以密语词结尾或带后缀的名字保持原样；`secretkey = …` 仍遮。
- 不动值判定（`namedValue` / ADR-0036）、容器词表（ADR-0038）与中文路径。

## Consequences

- 纯 tokenizer 字段下的值（类路径、编码名、变量引用）原样发出；`shape` 不再画假类名，`known` 也不会把类名扩散到 `ClipTarget(…)`。
- 仍然脱敏：`token`、`tokens`、`secretKey`、`TOKEN2`、`token_v2`、`clientsecret`、`DB_PASSWORD_HASH`、`credentials_phrase`，以及 `token =` 后面的点分小写口令（值判定没有放宽）。
- 复合名不放行：字段名里既有 tokenizer 词又有密语词时按密语处理（2026-12-12 对 #21 的评审必改项）；哪怕值形如类路径也照常遮。
- 残余漏报：真密钥放在纯 tokenizer 字段（`tokenizer`、`TOKENIZER_CLASS`）里会放行；与 ADR-0038 的 `allow` 兜底一致。
- 已进入进程级值表的误报不会因改配置回溯：重装插件、新引擎清空内存后，新请求不再命中；旧会话日志与脱敏记录不重写（同 ADR-0038 的 2026-12-03 更新）。
