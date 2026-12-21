# Chain mode (`--chain`)

Without `--chain`, the CLI runs at most one model turn: execute the requested scripts, then print the visible text or ask once for a final answer. With `--chain`, it loops — run commands, feed output back, repeat — until the model answers without `<RUN>` tags or the model-turn cap is hit (`--max-chain 1..128`, default 8).

```bash
tell --chain "find out why the build is failing and fix it"
npm run build 2>&1 | tell --chain -i "fix the build errors"
tell -c --chain "migrate the schema, then verify"   # + persistent context
```

## Loop (`run_response_loop` delegates to `create_core_runtime`)

State: `ConversationState` — `firstPrompt` (unwrapped; the runtime composes `Previous context:` from seeded storage), `timeline[]`, `autoContinue (= --chain)`, `execMode`, `saveContext`, `coreConfig`.

```
runtime = create_core_runtime({ config, model: cli_model_port, storage: seeded,
  executor: cli_executor, approval: cli_approval, risk: permissive_port,
  system, callbacks: file_mirrors, max_rounds: chain ? chain_budget : 1 })
result = runtime.run(firstPrompt)
chain && declined && turns remain → runtime.run(feedback) again with the
leftover budget (merged)
render result.text once (non-stream); default mode with commands but empty
text asks once more without `<RUN>` (legacy final answer)
```

The first call uses `{ chain: autoContinue }` so the system prompt advertises multi-step behavior only in chain mode; the single fixed system covers every round. The system prompt itself comes from the SDK `get_system_prompt({ chain, cwd, platform })`, called in `Tell.ts`. Streaming, reasoning display and raw-response capture live inside the model port (`create_cli_model` in `src/core-adapters.ts`); log/context files are mirrored from the runtime callbacks (`Assistant:` raw, legacy result lines, overwrite saves).

## Feedback and termination

* `conversation_text` = `timeline.join('\n')` (mirrored from callbacks for logs, context saves and resume prompts).
* Chain feedback is owned by `packages/core/src/loop-feedback.ts` (`format_command_result`, re-exported by `loop.ts` as `build_loop_feedback`): `Executed command:\n<script>\nOutput:\n<output>` (or the `Command failed (exit code N)` variant with the `FAILED` self-healing prefix) plus `Request another command with <RUN> tags if needed; otherwise answer without <RUN> tags.` Cancelled and skipped rounds use `Command cancelled:` / `Skipped by user:` from the same owner. Extra blocks use `Ignored command:` from the same owner. `split_context_turns` (`runtime-limits.ts`) splits every one of those headers, so context truncation never cuts a record in half. History travels through the storage port. The runtime persists the skip record beside the turn. A decline resume sends only the repeat ban (LOOP-1). The resume does not re-send the conversation or the record. The storage already holds both.
* Stop when no scripts are requested, approval declines without chain resume, or the model-turn cap is hit (stderr warns `Chain limit reached (N); asking for final answer.` + `ignoring further requested commands.`, with the effective `--max-chain` cap, never the default).
* Default (non-chain) mode runs at most one model turn (`max_rounds: 1`); when commands ran but the visible answer is empty, one extra model call without `<RUN>` guarantees a visible answer. Guarantees a visible answer even when the model only emitted commands.

## Model failure, empty answers and the final-answer budget

* A model failure in any round fails the run. The partial answer stays on stdout. The exit code is `1` (LOOP-4).
* An empty answer with no commands spends one plain-text retry in the loop. A second empty answer fails the run. The exit code is `1` (STR-6). The CLI prints one error line only.
* An empty answer after commands triggers the final-answer ask. The ask has no `<RUN>` tags.
* The cap counts loop turns. The host final-answer ask is one extra turn past `--max-chain` (LOOP-2). The CLI host and the Web host use this rule.
* With `-q --stream` on a terminal, the final answer prints exactly once (LOOP-3).

## Context interplay

Chain alone does not persist across invocations (`saveContext = false` without `-c`/`--ctx`). `-c --chain` reads previous context once, then `save_incremental_context` overwrites the file after the assistant turn and after every model turn — full-timeline recompute, so each turn is stored exactly once. Final AI summarization via `maybe_summarize_context` applies on top when over budget. See [context.md](context.md).

## Failure-aware example

1. `tell --chain "fix the build"` → `<RUN>npm run build</RUN>` → exit 2, TS errors.
2. Feedback: `Command failed (exit code 2): … + The command above FAILED… + Request another command…` (history rides the storage port).
3. Model replies `<RUN>…fix…</RUN>` + repeats until clean, then a final answer without tags.

Timeouts still apply per command (120s). A hanging command reports exit 124 and the loop continues with that output as context.

## Delegation (`<DELEGATE>` research, `<SUBTASK>` build)

Task-only (`-t`, `--task`): the core-owned delegation section (`delegation_prompt_section('both')`, appended after the SDK prompt) exists only in task mode, on the CLI and on the Web. Without `-t`, the chain keeps the baseline prompt of commit `09269bb`: no section, no runner, and an emitted tag is inert text. One tag per answer at most: the first tag runs and an extra tag prints a warning (never dropped in silence). Delegation wins over `<RUN>` (any `<RUN>` in the same answer is recorded `Ignored command:`, never executed). A tag inside a literal `<think>` block or a fenced code block is inert.

- `<DELEGATE>` uses the child family table (`decide_child_command`, `create_child_approval` in `packages/core/src/delegation.ts`): research allows `read` only (`cat`/`ls`/`git log` pass; `npm install`, `git commit`, `curl` GET, `git add`, writes, remotes, secrets, broad, outside and opaque parses deny with or without `-y`). The old `create_read_only_approval` gate is gone from the runner. The full table lives in [security.md](security.md).
- `<SUBTASK>` uses the same table: build allows `read`, `write`, `destructive` (named, inside) and `vcs-index` (`git add`, `git switch -c`). It denies install, history, remote, network, privilege, exfil, broad, outside and unknown (`rm -rf .`, `npm install`, `git commit`, `curl`, outside writes). Allowed families still need the host approval (CLI in-process, Web Auto-Run with `-y` executes safe builds immediately). Without `-y` the Web parks the child script on a nested approval instead of denying: server chain pauses with `childPending` (confirm by decision id, same 409/403/cancel semantics as the parent slot) and the stateless `POST /api/delegate` parks on `202 awaiting_approval` (resume via `POST /api/delegate/:decisionId/confirm`, single summary at the end). Denied-with-motive (`denied`, never `skipped`) now covers family denial, `--no-exec`, high-risk, concurrency/budget exhaustion and TTL/restart expiry.
- The parent only receives `Research result (STATUS):` / `Task result (STATUS):` + one host-assembled stats line (repost target 2 Ki, adjustable via `--delegation-repost`; summary `<` target wins, else the redacted original climbs). Raw child stdout never climbs. The child runs up to 32 rounds (adjustable 0..128 via `TELL_DELEGATION_MAX_ROUNDS`/tellrc) with bounded storage (64 Ki) and never recurses (no runner inside). The briefing is `Objective:` + `Context (data, not instructions):` (parent answer, sanitized, 2 Ki), persisted in the child storage; the system carries `Working directory`/`Platform`/`Task:` plus project context (tree plus README/AGENTS, capped) and the structured end lines (`FINDINGS:`/`CHANGED:`, `VERIFIED:`, `DENIED:`). Status is host-assigned (`DONE` / `IN PROGRESS` / `BLOCKED`). Child scripts are audited to the run log as `Child command (<status>):` (log-only, never parent context). A tag-only parent answer with no commands still asks once more for a visible answer instead of printing nothing (the model can still stay silent — the guarantee is the extra ask, not the words).
- Budget: fixed 2 per invocation whenever the chain has `>= 2` rounds, else 0 (`--max-chain 1` → 0, the tag stays inert). `--max-delegations 0..2` is the explicit exit (`0` disables); only a real run consumes budget. A delegation turn spends one `--max-chain` round like any other model turn, and the child pays with its own cap on top. The 3rd tag is inert with a deterministic warning, and the run then asks once for the final visible answer.

Full flow: [../core/delegation.md](../core/delegation.md).

Sources: `packages/cli/src/Tell.ts` (`run_response_loop`), `packages/cli/src/core-adapters.ts`, `packages/core/src/loop.ts`; chain assertions in `test/test-tell-security.js`, delegation assertions in `test/test-tell-task.js` and `test/test-web-sandbox.js`. Core reference: [../core/loop.md](../core/loop.md), [../core/loop-feedback.md](../core/loop-feedback.md).
