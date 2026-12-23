# Node executor + environment allowlist

`create_node_executor` (`src/exec.ts`) is the runtime `CommandExecutor` port both hosts execute through. It runs the approved script through the explicit shell in the canonical cwd, with timeout, output cap, process-group kill, structural cancellation and a scrubbed environment. Raw `stdout`/`stderr` return untouched here — the single redaction boundary in `createTellRuntime` masks them immediately after, before feedback, callbacks, logs, context, cache, `TellResult` or JSON.

## Execution

* Shell: `EXEC_SHELL` (`/bin/bash`), spawned as `bash -c <script>` with `detached: true` so the whole process group can be killed (`SIGTERM`, then `SIGKILL` after `EXEC_KILL_GRACE_MS` = 2 s). The kill walks layers: a probed cgroup v2 `cgroup.kill` when the host allows it, then every descendant from `/proc` (deepest first — this reaches a `setsid` escapee, which keeps its `ppid`), then the process group. A python3 launcher can also mark the leader shell as a child subreaper before it execs the shell. Orphaned descendants then reparent to the leader. The tree kill then reaches a double-fork daemon without a cgroup. Hosts can disable this layer with `subreaper: false`. Hosts can set `cgroup_root` in the executor defaults. Use it for a delegated subtree. Tests use it for a fake root.
* cwd: `resolve_exec_cwd` (defaults to `process.cwd()`), resolved to its realpath, fail-closed when missing or not a directory.
* Timeout: per-call `timeout_ms`, else the host default, else `EXEC_DEFAULT_TIMEOUT_MS` (120 s, alias of the limits owner). Expiry reports exit `EXEC_TIMEOUT_EXIT_CODE` (124) with `format_timeout_message(script, timeout_ms)` — the script travels with the message because it becomes model context. See [runtime-limits.md](runtime-limits.md).
* Buffer: per-call `max_output_bytes`, else the host default, else `EXEC_MAX_OUTPUT_BYTES` (32 Mi, the internal accumulation cap — not the delivered-output cap). Overflow kills the group and finishes with exit 1 plus an `output exceeded N bytes` note.
* Cancel: a cancelled `CancellationToken` rejects with `cancelled` (exit `EXEC_CANCELLED_EXIT_CODE` = 130 when the process already died from the kill); `close` with null code also maps to 130.
* Model calls: the runtime bridges the run token to an `AbortSignal` at the ask site. The signal travels in the `ModelPort` options. Cancel aborts the provider call at once. An abort with a cancelled token returns `cancelled`, not a model error. Hosts forward the signal to the provider. The SDK option `AskOptions.signal` reaches `generateText` and `streamText` as `abortSignal`.
* Pre-cancelled token throws before spawning — no process is ever created.

## Child environment (allowlist)

The executor gives the child process a small, fixed environment. Only the names in `SAFE_ENV_NAMES` pass to the child. Names with the `LC_` or `XDG_` prefix also pass. The host can add plain names with `env_passthrough` (executor defaults, the CLI seam `create_cli_executor`, the `--env-passthrough` CLI flag, or the `sanitize_exec_env` parameter). Passthrough cannot pass a secret-shaped name. The executor drops secret-shaped names always. Examples of dropped names are `CUSTOM_HEADERS`, `AUTH`, `PAT`, `PASS`, `BASH_FUNC_*`, `*_API_KEY`, `*_TOKEN` and loader variables such as `LD_PRELOAD`. Entries with `undefined` values do not pass. Merge order per call: `process.env` < executor defaults < call options. The allowlist filter runs after the merge.

`collect_exec_secrets` collects the values of secret-shaped names only. It does not collect values of plain names that the allowlist drops. Both hosts build the redactor from the pre-scrub environment and inject it as the runtime `redact` port.

## Redaction

`create_secret_redactor(secrets)` masks each secret value with `EXEC_REDACTED_MARKER` (`[redacted]`). Values shorter than `EXEC_MIN_SECRET_LENGTH` do not get a mask. Values with 8 or more characters also mask their base64, base64url and hex forms. If the squashed text contains a squashed secret or a squashed encoded form, the redactor masks the whole text. This catches line-wrapped base64, space-separated hex and `0x`-prefixed hex. A long secret (16 or more characters) also masks a prefix alone. The masked prefix has 8 to 16 characters. The prefix is the shortest one that identifies only that secret. The prefix must mix two character classes. Short or dictionary-like prefixes do not mask. A secret with one junk character between each pair of consecutive characters also masks the whole text. The redactor downsamples the raw text at both parities for this check. A secret with variable gaps between its characters still escapes. Such text holds the secret only as a subsequence, not as a substring.

Candidate volume is capped in caller order: `EXEC_REDACT_MAX_SECRETS` (2048) secret values and `EXEC_REDACT_MAX_MASKS` (8192) masks. Hosts pass environment and config secrets first, so hosts keep priority. Matching uses one Aho-Corasick pass per text. Cost grows linearly with the output size. Cost does not grow with the mask count.

## Host wiring

* CLI: `create_cli_executor(defaults)` in `packages/cli/src/core-adapters.ts` — a thin seam over `create_node_executor`; the VM harnesses pin it through a recording stand-in so no command ever runs for real in tests.
* Web: the server executes through the same transport; PTY panes and `/api/execute` inherit the scrubbed environment.

Sources: `packages/core/src/exec.ts`, `src/runtime-api.ts:580-583` (redaction boundary), `packages/cli/src/core-adapters.ts`, `test/test-core-exec.js`.
