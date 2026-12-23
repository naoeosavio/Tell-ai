# Primitive loop + executable runtime

One loop, owned once. `run_primitive_loop` (`src/loop.ts`) iterates model turns; `create_core_runtime` (`src/runtime.ts`) injects the resolved config into the SDK ports and runs that loop. Hosts never write their own loop — the CLI chain (`--chain`) and the Web server chain both call into these.

## `run_primitive_loop` (`src/loop.ts`)

```ts
import { create_core_runtime } from '@tell-ai/core';

const runtime = create_core_runtime({ config, model, executor, approval, risk });
const result = await runtime.run('fix the failing test');
```

* Round cap: `LOOP_MAX_ROUNDS` (alias of `DEFAULT_MAX_CHAIN_STEPS`, 8). `max_rounds` overrides per run, minimum 1 — the loop enforces no upper clamp; hosts clamp (CLI accepts up to 128, the Web sandbox clamps to 8). Every model turn spends one round — command, delegation and final-answer turns alike — so a model that keeps thinking without deciding stops at the cap instead of spinning. The child pays with its own cap on top of the parent turn it cost.
* Delegation: the loop accepts at most `max_delegations` rounds (`DELEGATION_MAX_DELEGATIONS` when absent) and feeds the record back as the next message. A tag the runtime refused (`delegation_refused`) gets one final-answer round (`DELEGATION_REFUSED_FOLLOW_UP`), so the run never ends with empty text.
* Denied commands: a child run sets `retry_denied` and receives `format_denied_feedback` as the next message; the child keeps its own cap. A command denied by `--no-exec` (`reason: 'disabled'`) still stops the loop. Every other host stops on any non-executed status.
* Each round delegates to the single-turn wiring (`createTellRuntime`): storage, thinking/text callbacks, approval, executor, redaction boundary. The loop only iterates — it never duplicates turn logic.
* Stop conditions: the model answers without a `<RUN>` script; a command is not executed (`denied` / `skipped` / `awaiting_approval` / `cancelled`); the token is cancelled; the model-turn cap is hit (records `CHAIN_LIMIT_NOTICE`, then returns).
* Feedback between rounds is built by `format_command_feedback` (see [loop-feedback.md](loop-feedback.md)): `Executed command:` header (or the `Command failed` variant with the `FAILED` self-healing preamble) plus the continuation instruction. History itself travels through the storage port, so only the new feedback becomes the next message. Raw output never reaches here — the redaction boundary already ran.
* Executor failures self-heal through the `FAILED` feedback variant. No `PolicyDecision` is fabricated: without an explicit approval the single-turn wiring already fails closed (`awaiting_approval`) and the loop stops on that status.
* Timeline merge: round timelines append; only round one keeps its `User:` line.
* Model failure: the loop catches a throwing turn. The loop adds a `Model error:` line to the timeline. The loop sets the typed `error` field on the result. The loop returns status `failed`. The text, the timeline and the commands stay complete. A host reads `error`, not the timeline. A host prints the partial text. The loop does not retry a provider failure. A host may add a retry policy later.
* Empty answer: an empty answer with no commands and no delegations spends one charged plain-text retry. The retry message is `FINAL_ANSWER_INSTRUCTION`. A second empty answer returns status `failed` with `error` set. The timeline gets a `Model error: empty response` line. An empty answer after commands or delegations returns `completed`. The host final-answer rule then runs. See `needs_final_answer`.
* Final-answer budget: the cap counts loop turns only. Loop turns include command turns, delegation turns and the loop delegation-refused final turn. The host final-answer ask is one extra turn past the cap. The CLI host and the Web host use this same rule. The host spends at most one extra turn.
* Child failure: a `failed` child result maps to a `BLOCKED` delegation outcome. The runner reads the typed `error` field. The runner redacts the reason. The parent run continues.

## `create_core_runtime` (`src/runtime.ts`)

Input (`CoreRuntimeInput`): resolved `CoreConfig` plus injected ports — `model` (required), `storage`, `executor`, `approval`, `risk`, `cwd`, `platform`, `context`, `system`, `env`, `cancellation`, `redact`, `callbacks`, `max_rounds`. Returns `{ run(message, override?) }`.

Wiring: `exec: config.exec_enabled`, `timeout_ms: config.exec_timeout_ms`, `max_output_bytes` (delivered cap, default `DEFAULT_OUTPUT_MAX_BYTES` — the runtime cuts redacted output with `truncate_output`, marker included), `max_buffer_bytes` (executor collection cap, default `CORE_MAX_OUTPUT_BYTES`, the 32 Mi internal buffer alias). `context_max_chars` caps the stored context on load via `truncate_context`. All values come from `runtime-limits.ts`; assessors pass the resolved `build_execution_options` fields. Contract types (`TellResult`, ports, callbacks) are reused from the runtime contract, never redefined. The factory creates no filesystem, network, approval or singleton — ports are stored and used per `run()` call. `override.cancellation` replaces the token for one run.

CLI use (see `../cli/chain-mode.md`): `run_response_loop` builds the config via `resolve_cli_core_config`, seeds storage with the loaded context, and calls `run()` with `max_rounds: 1` (one-shot) or 8 (`--chain`).

## Offline examples (mocked `ModelPort`, no provider/network)

`examples/core/core-node.ts`, `core-bun.ts` (env allowlist demo), `core-browser.ts` (injected `StorageLike`/`FetchLike`, no executor), `core-express.ts` (backend handler shape). Run with `bun run test:core-examples`, compile with `bun run build:core-examples`.

Sources: `packages/core/src/loop.ts`, `src/runtime.ts`, `src/index.ts:29-30,70-71`, `packages/cli/src/core-adapters.ts`, `test/test-core-loop-feedback.js` (feedback wording), `test/test-core-runtime.js`.
