# dsh-privacy-gateway

[简体中文](README.md) | English

![Privacy Gateway: secrets and credentials become placeholders before they leave, and the process's outbound requests are recorded per destination](docs/assets/screenshots/0-banner-en.png)

A process-level redaction gateway for DSH. Matched, non-exempt secrets, credentials, personal data and custom terms in text sent to models become placeholders. Replies keep placeholders by default; enable `restoreLog` to restore real values. Two working modes, `dispatcher` and `llm/stream`, mask the final JSON request body or structured text before adapter serialization, respectively.

If you use an **API relay** or handle **sensitive information or production data**, please be sure to keep that information secure.

Read the [capability boundaries](#capability-boundaries) first: the plugin does not parse attachments or sanitize user input and tool output already written to session logs.

## Install

```bash
# Stable (npm)
dsh plugin --profile web add dsh-privacy-gateway@latest

# A specific version as a GitHub Release asset (replace <latest> with the version; prereleases get one too)
dsh plugin --profile web add https://github.com/xbzbing/dsh-privacy-gateway/releases/download/v<latest>/dsh-privacy-gateway-<latest>.tgz
```

The first install in the default web profile works without a restart. Use the plugin page's update feature for an installed plugin; when replacing it manually, disable and remove the old version, then install and enable the new one.

## Core features

- **Outbound redaction**: deterministic rules recognize secrets, credentials and optional personal data, with custom sensitive terms supported. Secrets and credentials are masked by default; personal data requires a separate switch. Masking failures stop the request.
- **Two working modes**: `dispatcher` (default) handles final JSON model requests; `llm/stream` handles supported text fields before serialization, independently of the transport or body format used afterwards.
- **Optional reply restoration**: placeholders reach the agent and session log unchanged by default. With `restoreLog` on, mapped values are restored before tool execution and logging, and both may receive real values.
- **One-way egress masking**: per-host masking for storage or memory services (for example OpenViking) so content is replaced with non-restorable egress markers before it leaves this machine; MCP child processes and separate processes are not covered.
- **Records and statistics**: inspect replacement locations, types and anomalies without storing the complete originals of masked values. The plugin detail page shows a statistics card whose two tabs — masking records and outbound requests — show one list at a time, with an optional session Privacy tab. A new record on the model path names the layer that handled it (`dispatcher` or `llm/stream`), so records from before and after a switch are never mixed up; a record written before the field existed shows no layer. Egress records carry no layer — that path runs under either layer — and name themselves “egress”.
- **Outbound inventory**: counts the requests that pass through the global dispatcher during the current run, those never sent included, and per destination lists count, declared traffic, methods, hottest paths, handling (masked path / egress masked / handed to the stream layer / passed through / not sent) and the last one, plus a latest-requests table; a session's Privacy tab shows that session's own share. For now it only records; it does not block a request. Query strings and request content are not kept, and a restart starts it over.

## Working mode

Choose “Layer” (`intercept`) on the configuration page. Changes apply from the next model call without a restart. The modes are **mutually exclusive** and share rules, placeholders, an in-memory value table and records. They differ in when masking happens and what content is visible; neither contains the other.

| Dimension | `dispatcher` (default) | `llm/stream` (`intercept: stream`) |
| --- | --- | --- |
| Masking point and input | After adapter serialization: recognizable POST JSON model bodies through the undici global dispatcher | Before adapter serialization: supported text fields in structured calls through DSH `llm/stream` |
| Adapter-added content | Matched, non-exempt content in the final JSON body can be masked | Content added or rewritten after interception is outside this layer |
| Non-JSON bodies (multipart / forms) | Not processed; passed through unchanged | **Pre-serialization text masking is supported without an extra switch**. A subsequent multipart, form or other non-JSON body does not affect completed substitutions; this does not mean parsing its files or arbitrary fields |
| Transports bypassing the global dispatcher (WebSocket, `node:http`, independent HTTP clients) | Content on these transports is not covered | Supported text fields are still masked before transport if the call passes through `llm/stream` |
| Model calls bypassing `llm/stream` | JSON model requests among them that still use the global dispatcher can be processed | Not covered, even if they later use the global `fetch()` |
| `maskKeys` (final JSON key names) | Available; protocol keys, tool definitions and argument names follow protection rules | **This feature is inapplicable, not text redaction being disabled**: structural keys are not rewritten here. JSON written as text in a message is still masked by content, without distinguishing its keys from values |
| `vendorView` (keep sent content) | Can keep an in-memory copy of the final body for comparison | Inapplicable: the final body is not visible; switching clears retained copies |
| Reply restoration (requires `restoreLog`) | Handles SSE or whole JSON responses to the same request | Handles structured reply chunks and restores arguments before tools run |

Supported `llm/stream` text includes messages and system prompts, tool-call arguments, tool results, relevant tool-definition and `toolHistory` text, and stop sequences. Both modes honor protection and opt-out settings. Tool definitions and host-generated `<env>` blocks are protected by default and are not masked.

**Choosing a mode**: use `dispatcher` for final JSON content or global JSON model requests bypassing `llm/stream`; use `llm/stream` to mask text in DSH model calls before transports such as multipart / forms or `node:http`.

With current DSH, rewriting a request in `llm/stream` mode runs the waterfall again. Upstream listeners and adapter/model resolution may execute twice, but **the vendor still receives only one request**. The default remains `dispatcher` for host compatibility, not because it covers everything more completely. See [ADR-0040](docs/adr/0040-llm-stream-and-intercept-modes.md) for implementation constraints and known limits.

## Egress masking

Some plugins hand the session's text to a storage or memory service on another machine, which then runs a model over it, so “the server received it” means the content has left this machine. `egressHosts` opens a **one-way** path for those targets:

- **Matched by host, not by shape**: list a `host` or `host:port` (a whole URL works too; only its host is kept, and no port means every port of that host); every request with a readable body to that host is handled — capture (batch and single fallback), offline replay, recall queries and `PATCH /config` included — whichever layer `intercept` selects, whatever the method.
- **Outbound only**: matched values become `⟦EGRESS_REDACTED:…⟧` and are never written to the value table; an existing `⟦DSH_REDACTED:…⟧` in the same content moves to the egress namespace. Replies are not restored, and a stored marker cannot be turned back into its value in a later model turn.
- **Keep the protocol, drop the content**: `role`, `type`, exact-name ids, URIs and status enums are kept by shape so the store can still assemble sessions and search; every other string, JSON keys included, goes through the same rules. The model path's `allow`, `shape`, `<env>` and tool-definition protection do not carry over.
- **Fail closed**: a body that is not JSON or not valid UTF-8, JSON that cannot be read unambiguously (duplicate keys), exceeds `egressMaxBytes` (8 MiB by default, enforced while reading and inside decompression), has an unreadable content coding, or fails to mask is not sent. `egressNonJson: 'pass'` turns those unreadable bodies — not JSON, or not valid UTF-8 — into sending them as they arrived, with one log line per host.
- **Under the master switch only**: `enabled` and `/privacy off` turn it off; per-session switches, `excludeProviders` and `excludeHosts` do not exempt egress — memory is shared across sessions.

**Not covered**: the separate MCP child process (`mcp__openviking__*` tool calls use its own `fetch`), `node:http` / WebSocket, URLs and query strings (bodies only), multipart and attachment contents (the whole request is refused by default; `egressNonJson: 'pass'` lets it through unmasked), the originals in the local `~/.openviking/pending`, `hook-state` and note files, history already uploaded, and other harnesses' processes. See [ADR-0042](docs/adr/0042-egress-to-stores.md).

### With the OpenViking memory plugin

The OpenViking plugin captures session text into a memory service, which then runs a model over it — the case `egressHosts` exists for.

- **Point it at the service**: put the host from OpenViking's `baseUrl` into `egressHosts` (a `host` or `host:port`; a whole URL works too, only its host is kept). The capture calls — `/api/v1/sessions/<id>/messages` (single fallback) and `/messages/batch` — offline replay and recall queries all match the same rule, so there is nothing to configure per endpoint.
- **Turn on `egressPersonal` as well**: by default only secrets, credentials and your own words are replaced; with it on, emails, phone numbers, ID and bank card numbers become markers too.
- **Memory keeps working**: `role`, `type`, exact-name ids, URIs and status enums are kept by shape, so the service can still assemble sessions and search; only the content is replaced.
- **MCP tool calls are outside, and optional**: automatic capture and recall go over the OpenViking plugin's own REST (`/api/v1/sessions/…` and the search endpoints), which this plugin covers. `mcp__openviking__*` tools are agent-initiated writes and queries that use the MCP child process's own `fetch` and never reach this process's dispatcher; if those calls are not needed, turn the MCP off and the automatic path stays protected. The originals in the local `~/.openviking/pending`, `hook-state` and note files, and history already uploaded, remain outside either way.
- **How to confirm**: send a message containing a fake value shaped like `sk-`, then open the statistics card's outbound tab — that host shows “Egress masked”, and the masking-records tab gains a row marked “egress”.
- **Where to configure it**: OpenViking's own connection settings and switches are set with [dsh-openviking-manager](https://github.com/xbzbing/dsh-openviking-manager); use the host it configures when filling `egressHosts`.

## What is masked

Both modes use the same rules, applied only to content visible to that layer and not exempted.

| Category | Content | Default |
| --- | --- | --- |
| Secrets and credentials | Supported API keys, tokens, passwords, private keys and wallet exports, labelled English mnemonic phrases, and cookies appearing in text | On (`secrets`) |
| Personal data | Email addresses, mobile and supported international/landline numbers, ID card and bank card numbers | Off (`personal`) |
| Custom sensitive terms | Project codenames, customer names, internal terms and other configured words | Active when `words` is configured |

Recognition uses formats, context, checksums and word lists. It does not prove a credential is real or usable, nor provide a complete worldwide numbering-plan database. Unsupported formats, encoded values and split fragments may be missed. Names and addresses are not recognized automatically; add them to `words`. See [ADR-0041](docs/adr/0041-deterministic-detection-scope.md) for detailed recognition boundaries.

## Configuration and usage

Edit everyday settings on this plugin's Configure page. Changes are saved immediately and apply from the next model call. Disabling the master switch, excluding a provider or disabling masking for a session sends the corresponding requests unchanged and leaves replies unrestored.

| Common setting | Default | Purpose |
| --- | --- | --- |
| `intercept` | `dispatcher` | “Layer”: choose `dispatcher` or `stream`; see the comparison above |
| `enabled` | `true` | Master redaction switch |
| `secrets` | `true` | Mask secrets and credentials |
| `personal` | `false` | Mask personal data |
| `words` | `[]` | Custom terms replaced with `TERM` placeholders |
| `allow` | `[]` | Values never masked; case-insensitive whole-value matching |
| `restoreLog` | `false` | Restore reply placeholders to real values. Enabling it can expose real values to the agent, tools and session log, and therefore to sync, sharing, backups and exports |
| `restoreEdits` | `false` | Restore content fields only in local `edit`, `write` and `apply_patch` arguments before those tools run. Only values seen in the current session are restored, and only targets inside the workspace are allowed. After a successful restore the tool result lists field, line and placeholder; an unresolved placeholder or an outside-workspace target refuses the edit with no file changed. Other tools ask first when their arguments contain a placeholder or sensitive-looking data the rule engine finds. The model request, tool-call placeholders and the log's plaintext boundary stay unchanged; independent of `restoreLog` |
| `maskKeys` | `true` | `dispatcher` only: mask matching, unprotected keys in the final JSON body; does not control `llm/stream` text redaction |
| `excludeProviders` | `[]` | Select providers whose requests are not masked |
| `record` | `true` | Save redaction records; when off, retain only in-memory statistics and recent records |
| `vendorView` | `false` | `dispatcher` only: keep sent content for comparison, in memory rather than on disk |
| `showPanel` | `false` | Show the session Privacy tab for records and a per-session redaction switch |
| `egressHosts` | `[]` | One-way masking targets (`host` or `host:port`, case-insensitive); empty turns it off |
| `egressPersonal` | `false` | Mask personal data on egress too; secrets, credentials and cookies are masked either way |
| `egressNonJson` | `block` | A non-JSON request to a target: do not send, or send as it is |
| `egressMaxBytes` | `8388608` | Egress body limit, checked while reading and after decoding |

Use `/privacy status` for status and `/privacy test <text>` to preview substitutions under current rules. A preview is not a safe export: unmatched or allow-listed originals may still appear in the answer.

See the [ADR index](docs/adr/README.md) for advanced settings and design notes. For direct configuration, write under this plugin entry's `config` in the profile's `~/.dsh/profiles/<profile>/cordis.patch.yml`, not in the patch file shipped inside the plugin package.

## Capability boundaries

The gateway protects **the text sent to a model**, plus JSON request bodies to hosts configured for egress; not all outbound traffic or data at rest.

| Case | Boundary |
| --- | --- |
| User input, tool output and existing history | May be logged as originals before masking. The plugin does not sanitize data already on disk; default non-restoration only constrains placeholders in model replies |
| Files, images, archives and base64 attachments | Not parsed or OCR'd; binary content may reach the model unchanged. Pre-serialization text masking for multipart / forms in `llm/stream` does not redact attachment contents |
| Headers, URLs and other outbound channels | Provider authentication headers and request URLs are not rewritten. Ordinary APIs, plugin messages, file writes and separate processes are outside scope; model transport coverage depends on [working mode](#working-mode) |
| Protection and opt-outs | Protected content such as tool definitions, host `<env>` blocks and signed URLs, plus `allow` entries, exclusions and disabled categories, may go out unchanged |
| Unrecognized content | Misses and false positives are possible. Short passwords, obvious template values, algorithm names and values meeting the filename criteria are deliberately excluded from generic credential rules |
| Sent-content comparison | `vendorView` copies can still contain exempt or unmatched sensitive originals and are as sensitive as session logs, not secret-free data |
| Tool execution and compliance | Does not stop a model writing exfiltration scripts. Optional `toolGuard` covers only some restored-value exfiltration cases and is not egress control. Records prove a substitution happened, not that nothing was missed, and are not a compliance certification |
| Restore before edits | Covers `edit`/`write`/`apply_patch` text edits of code, config and Markdown. `pwsh` writing Office documents, MCP and custom editing tools do not restore placeholders, but ask first when their arguments contain a placeholder or sensitive-looking data the rule engine finds. The success notice is only after the fact for literal placeholder text; `shape` keys cannot be checked completely for leftovers; tool output and session logs may still contain originals |
| Other channels to a storage or memory service | `egressHosts` covers HTTP requests in the host process through the global dispatcher only; the MCP child process, `node:http`, WebSocket, attachments, originals in the local pending queue and uploaded history are outside it |
| An egress host that also serves model calls | Egress wins: model requests to it are not restored either. List storage or memory services only |

Mappings between real values and placeholders stay in the current process's memory, capped at 5000 entries by default (`maxValues`); at the cap the older half is dropped. A plugin reload or process restart clears the table, while the page's Clear data button does not. A value remembered only by the table, but unrecognizable by current rules, may go out unchanged after a restart; old placeholders cannot be restored directly then, and `restoreEdits` reports an error and suggests re-reading the file first — the same value and kind get the same placeholder again. See [ADR-0003](docs/adr/0003-restore-before-session-log.md) for logging boundaries, [ADR-0046](docs/adr/0046-file-edit-argument-restore.md) for restore-before-edit, and [ADR-0004](docs/adr/0004-protected-regions.md) for protected regions.

## Screens

The screenshots show the Chinese interface.

| Plugin configuration: masking and intercept layer | Plugin configuration: records and egress |
| :---: | :---: |
| ![Plugin configuration: master switch, intercept layer and masking options](docs/assets/screenshots/1-plugin-config.png) | ![Plugin configuration: record writing, retention, replacement context and one-way egress targets](docs/assets/screenshots/2-plugin-config.png) |

| Session Privacy tab: outbound requests | Statistics card: outbound requests |
| :---: | :---: |
| ![Session Privacy tab: this session's outbound requests by destination, volume and handling](docs/assets/screenshots/3-privacy-panel.png) | ![Statistics card: process-wide outbound requests per destination with volume, handling and the last one](docs/assets/screenshots/4-privacy-panel.png) |

## Development

```sh
pnpm install
pnpm verify   # typecheck + test
pnpm build    # build host and client
```

See [AGENTS.md](AGENTS.md) for development conventions and the [ADR index](docs/adr/README.md) for architecture and release processes.

## Acknowledgements

- [@fansID512](https://github.com/fansID512): reported the placeholder/template syntax conflict in [#2](https://github.com/xbzbing/dsh-privacy-gateway/issues/2).
- [@xixka](https://github.com/xixka): reported the YAML multiline redaction gap in [#6](https://github.com/xbzbing/dsh-privacy-gateway/issues/6) and contributed the main `llm/stream` structured interception implementation in [#11](https://github.com/xbzbing/dsh-privacy-gateway/pull/11).

The redaction design follows [magpie](https://github.com/yetone/magpie), rewritten in TypeScript.

## License

[MIT](LICENSE)
