# Core runtime API (`@tell-ai/core`)

Injectable single-turn runtime for applications. `tell()` (in `@tell-ai/sdk`)
stays the one-shot no-exec call (`Promise<string>`); anything needing
`TellResult`, storage, an executor or approval uses `createTellRuntime` from
the core package. The runtime contract moved from `@tell-ai/sdk/runtime` to
`@tell-ai/core` (SDK left clean); the primitive exec/loop lives in the core
(`src/loop.ts`/`src/runtime.ts`). Boundary history: `packages/sdk/docs/runtime-api.md`.

## Import without running the binary

```ts
import { createTellRuntime, MemoryStorageAdapter } from '@tell-ai/core';
```

The CLI binary (`tell-ai`, `packages/cli/src/Tell.ts`) runs `main()` on load
and is never an importable library — always import `@tell-ai/core`.

## Minimal use (offline mock)

```ts
const runtime = createTellRuntime({
  model: { ask: async () => 'plain answer' }, // any AskInstance fits ModelPort
});
const result = await runtime.run('hello');
// { status: 'completed', text: 'plain answer', timeline: [...], commands: [] }
```

Effects are opt-in: without explicit `exec: true` plus an `executor` **and**
an `approval`, commands are reported and never executed.

## Execution wiring

```ts
const runtime = createTellRuntime({
  model,
  exec: true,
  storage: new MemoryStorageAdapter(), // default when omitted (per runtime)
  executor: async ({ script }) => ({ stdout: 'out', stderr: '', exit_code: 0 }),
  approval: async ({ script }) => 'approved', // 'approved' | 'denied' | 'skipped'
  risk: { assess: async (script) => ({ risky: false }) }, // composed by policy later
  redact: (value) => value.replaceAll('SECRET', '[redacted]'), // default: identity
  callbacks: {
    onThinking: (content) => {},
    onText: (text) => {},
    onCommandRequest: ({ script, risk }) => {},
    onCommandStart: ({ script }) => {},
    onCommandOutput: ({ script, output, exit_code }) => {},
    onCommandSkip: ({ script, status, reason }) => {},
    onStorageLoad: ({ key }) => {},
    onStorageSave: ({ key }) => {},
    onExecutorError: ({ script, error }) => {},
  },
});
```

Callback order per turn: `onStorageLoad → onThinking? → onText →
onCommandRequest? → (onCommandSkip | onCommandStart → onCommandOutput) →
onStorageSave`. Callbacks observe or authorize; consumer errors propagate
(nothing is swallowed). The request callback cannot widen authority: approval
returns a verdict for the exact requested script.

## Command lifecycle

`CommandStatus` is exactly
`requested | awaiting_approval | approved | skipped | denied | executed | cancelled | failed`
— no status outside this union is produced. The Web chain store
(`packages/web/src/server/chain-store.ts`) reuses this union for its run
commands; it never invents a new status.

| Situation | Command status | `TellResult.status` |
|---|---|---|
| `exec` off (default) | `denied`, `reason: 'disabled'`, `source: '--no-exec'` | `completed` |
| `exec` on, no executor | `requested` (`reason: 'no-executor'`) | `completed` |
| executor, no approval | `awaiting_approval` | `awaiting_approval` |
| approval denies / skips | `denied` / `skipped` | `completed` |
| approved, exit 0 | `executed` (+ `output`, `exit_code`) | `completed` |
| approved, exit ≠ 0 | `failed` (+ `output`, `exit_code`) | `completed` |
| executor throws | `failed` (+ redacted error) + `onExecutorError` | `failed` |
| token cancelled | `cancelled` / no commands | `cancelled` |

`no-exec` is always `denied`/`disabled` (never `reason: 'no-exec'`). Deny,
skip and pending-approval events are always recorded — never hidden. A policy
denial carries the risk rule that matched (`RiskAssessment.rules[0]`, e.g.
`shell-process-substitution`) in `RuntimeCommand.reason` and in the timeline
record (`Command denied:\n<script>\nReason: <rule>`); a user decline stays
`Skipped by user:` with no reason. A host-ignored script uses
`Ignored command:` instead. Extra `<RUN>` blocks carry reason `extra`.
Scripts displaced by a delegation carry reason `delegation-precedence`.
Ignored scripts keep status `skipped` and stay out of `commands`.

## Redaction boundary

The single injected redactor runs immediately after the executor returns
stdout/stderr, before model feedback, callbacks, logs, context/history,
cache, `TellResult` or JSON. Raw output exists only in the transient executor
scope; non-secret content is preserved by the injector. `script` goes through
the same redactor. The default is identity (preserve everything).

## Output and context caps

Two caps bound one command. Do not mix the two caps.

* The **buffer cap** (`max_buffer_bytes`, default 32 Mi) bounds the text
  the executor collects. The executor kills the process group past the
  cap. The runtime forwards this cap to the executor port as
  `max_output_bytes`. The port name is historical.
* The **delivered cap** (`max_output_bytes`, default 200 Ki) bounds the
  text that leaves the runtime. The runtime cuts the redacted output
  with `truncate_output`. The marker `[output truncated at N bytes]`
  stays in the text. Callbacks observe the capped text. The timeline
  records the capped text. The command record carries the capped text.
  The loop feeds the capped text to the model. An executor error gets
  the same cut.

The runtime reads both values from `runtime-limits.ts`. A host passes
the resolved limits. No host restates a number.

A legacy caller can pass `max_output_bytes` only. Before task 076,
that field meant the buffer cap. The runtime keeps the old meaning
for that case: the same value caps collection and delivery. A caller
that passes `max_buffer_bytes` too gets two independent caps. New
callers pass both fields.

The stored context has its own cap. Set `context_max_chars` on the
runtime. The runtime cuts the stored text on load with
`truncate_context`. The cut keeps whole newest turns. The marker
`[older context truncated]` stays at the start of the prompt. A chain
therefore re-sends a bounded history each round. It does not re-send
the full history. The default in-memory storage honors the same cap.
A host storage adapter can cap itself too. The CLI passes its resolved
context limit to its adapter. The delegation child passes its fixed
64 Ki cap.

`truncate_context` stops the selection at the first turn that does not
fit. A small old turn never replaces a newer turn. An oversized newest
turn is tail-cut. The marker stays explicit.

## Chain confirm payloads (Web)

`validate_chain_decision_payload` (`src/chain-decision.ts`) is the pure,
fail-closed gate in front of every Web chain transition: it accepts exactly
one identifier (`decisionId` or `approvalId`), a non-negative integer
`expectedVersion` and `decision: 'approve'|'skip'`. Any `script`, `command`,
`path` or other extra field is rejected — the client never supplies free
scripts. Stateful concerns (version compare, command-hash TOCTOU,
idempotency, conflicts, cancel, TTL) live in the Web-owned
`packages/web/src/server/chain-store.ts`, which the server always drives
through this validator first. Covered by `test/test-core-chain-decision.js`
(validator) plus the chain blocks in `test/test-web-backend.js` (store) and
`test/test-web-sandbox.js` (live routes).

## Approval decision ids

Each parked approval has one decision id. The id is unique per decision.
Two tasks never share one id. The server keeps the script. Confirm uses
the id only.

`create_pending_approvals` accepts a `make_id` factory. The Web server
injects `crypto.randomUUID()`. Without a factory, the core uses the
`crypto` global when the host provides it. Without the global, the core
uses a per-instance counter. The counter is a fallback only.

A duplicate id never overwrites a waiter. The core makes the id unique
before the park. An empty, non-string or throwing factory resolves the
park as `denied`. No waiter stays parked. If the request observer
throws, the core removes the waiter and resolves `denied` too. The host
can pass `on_error`. The core calls it with the cause. The verdict does
not change. Without the hook, the denial is the only signal.

The pending record also carries the approval facts. `pending()` and the
request observer event include `risk` when the runtime sends a risk
assessment. They include `escalation` when the model sends a
justification. A plain ask has neither key. The host shows both facts on
the card. The facts do not change the verdict.

## Structural contracts (no DOM, no globals)

- `StorageLike` (`getItem`/`setItem`/`removeItem`, sync) — the browser adapter
  takes it as a parameter: `createLocalStorageAdapter(storage)`. Never reads
  ambient storage; SSR-safe with no storage. `StoragePort`
  (`load`/`save`/`clear`/`appendLog`, async) is what the runtime uses.
- `FetchLike` — structural `(request) => Promise<response>` with
  package-owned request/response shapes. No global `fetch`, no DOM
  `Response`; the host provides the real implementation when a tool needs
  network.
- `CancellationToken` (`cancelled` + `on_cancel` returning unsubscribe) — no
  direct `AbortController`; core adapters translate it outside this contract.
  Helpers: `never_cancelled()`, `cancelled_token()`,
  `create_cancellation_token()`. The runtime always forwards a token to the
  executor. It forwards your token, or a never-cancelled stand-in when you
  give none. Create one token per execution when you need a mid-flight stop.
  Pass it in `ExecutorOptions.cancellation`. Call `cancel()` to stop the
  execution. The Node executor kills the process tree on cancel (cgroup
  v2 when the host allows it, then descendants, then the process group).
  The
  Web chain cancel (task_078) uses this contract per approval decision. The
  CLI SIGINT handler (task_085) will reuse the same contract.

Resolved-option precedence (applied by the caller, core): explicit options >
host environment adapter > resolved project/user config > defaults. The SDK
never reads files or environment. `createTellRuntime` is idempotent: no
filesystem, network, approval or global singleton is created in the factory.

## Monorepo split (conscious divergence from Gail's single package)

Gail proposed one package for CLI + library. The repo ships MIT
`@tell-ai/sdk`, GPL `tell-ai`, GPL `@tell-ai/web` and MIT `@tell-ai/core`:
the public runtime library is `@tell-ai/core` (this page), which also owns
the primitive loop (`src/loop.ts`) and the executable runtime
(`src/runtime.ts`); the SDK keeps `tell()`, models and providers only, and
the binary stays a binary. `tell()` keeps its signature and no-exec behavior.

## Examples and tests

Offline examples (mocked `ModelPort`, no provider/network):
`examples/core/core-node.ts`, `core-bun.ts` (env allowlist demo),
`core-browser.ts` (the full `create_core_runtime` path with an injected
`StorageLike`, no executor — commands are reported, never run),
`core-express.ts` (backend handler shape).

Suites: `bun run test:core-api` (11 tests: defaults, execution, approval,
cancellation, order, idempotence, adapters, `tell()` compat) and
`bun run test:core` (contract conformance, config/paths/context/decision and
the primitive loop). Run examples with
`bun run test:core-examples` and compile them with `bun run build:core-examples`.

Sources: `packages/core/src/runtime-api.ts`, `test/test-core-api.js`.
