# Command execution

The model proposes commands by wrapping them in `<RUN>…</RUN>` tags. The core runtime extracts the first block, confirms through the CLI approval port, runs it under `/bin/bash` via the CLI executor port, and iterates per the mode. `<think>` blocks are stripped before extraction, so commands inside reasoning never execute. Risk classification, the scrubbed environment and the ports live in `packages/cli/src/core-adapters.ts` (delegating to `@tell-ai/core`); `Tell.ts` keeps prompting, files and rendering.

## Response handling per round (`run_response_loop` over `create_core_runtime`)

1. Model port call (`Thinking...` on stderr; live tokens on stdout with `--stream`).
2. `onText` → `remember_assistant` (raw response) + optional incremental context save.
3. The wiring strips tags, extracts the first `<RUN>` script and classifies risk.
4. No script → run completes; the visible text prints once (non-stream).
5. `onCommandOutput`/`onCommandSkip` → legacy result lines (`Executed command:` / `Command failed:` / `Skipped by user:` / `Ignored command:` / `Command execution disabled — not run:`) appended to the log, mirrored to the timeline, optional context save.
6. Non-chain (`max_rounds: 1`): commands ran but visible text is empty → one more model call with tags stripped, break. Chain (`max_rounds: 8`): declined commands resume with conversation-plus-instruction feedback until clean, skipped, or capped.

`visible` is printed to stdout (protocol tag blocks are filtered by default; `--tags` shows them). Command output is embedded in the feedback string — never printed to stdout directly — and is echoed to stderr only with `--output` (dimmed when TTY); it stays in the log/context either way.

## Per-command outcomes (mirrored from runtime callbacks)

Per command (single `<RUN>` block per round; only the first block runs):

* `--no-exec`: stderr `Command execution disabled (--no-exec).`, result recorded as `Command execution disabled — not run:\n<script>`, `failed: false`. No confirmation, no process. Overrides `-y`.
* Confirmation (`confirm_command`): skip → stderr `Command skipped by user.`, result `Skipped by user:\n<script>`, `failed: false`.
* Execute (CLI executor port, `create_cli_executor` in `src/core-adapters.ts`, a thin seam over the core `create_node_executor`): `/bin/bash`, `cwd: process.cwd()`, buffer cap 32 MiB (`--max-buffer`, the internal exec buffer — the value is forwarded to the runtime so the executor really stops at it), `timeout: 120s`, allowlisted env (see [Child environment](#child-environment)). Stdout+stderr echoed to stderr. Success → `Executed command:\n<script>\nOutput:\n<output>`; failure → `Command failed (exit code N):\n<script>\nOutput:\n<output>`, `failed: true`. `SIGTERM`-on-timeout reports exit 124 with `Command timed out after 120s` (the output produced before the timeout is kept).
* Results append to the history log file; chain feedback carries the converged `Executed command:` header plus the failure directive (`packages/core/src/loop.ts`).

## Confirmation (`confirm_command` + approval port)

* Risk labels come from the core permission table (`classify_script` in `Tell.ts` with the host cwd): high or forbidden → `High-risk command requested`, outside-cwd → `Command touches paths outside the working directory`, else `Command requested`. The prompt header starts with `? `; a one-line script shares the header row (`? Command requested: echo hi`), a multi-line script keeps its own block. Authorization flows through `create_cli_approval` (allow effects run without prompting; declines record `skipped`).
* `-y` approves only non-high-risk scripts that stay inside the working directory. High-risk with `-y` still prompts.
* Outside-cwd gate (`script_touches_outside_cwd`): with `-y`, any command referencing a path that resolves outside the working directory (reads included, mirroring the `@path` mention gate) needs confirmation. Tokens matched: absolute `/…`, `~/…`, `$HOME/…`, `../…`, `./…`, bare `..`/`~`, after `=`, inside quotes; resolution reuses `is_outside_cwd` from `mentions.ts` (lexical + symlink/realpath). When cwd IS `$HOME`, `~/x` resolves inside and stays allowed.
* `--require-approval` makes the approval posture explicit: combined with `-y` the behavior is unchanged (safe commands auto-run, high-risk asks); alone every command asks, same as the default. It never weakens the gate and is forwarded by `-w`/`--web` to seed the sandbox's Require Approval toggle.
* Non-TTY stdin: always reject (return `false`) — automation cannot be tricked into approving.
* A skipped or disabled command prints the reason **and the script** (`  $ <script>`, sanitized), so the run says which command it was.
* TTY prompt `Execute this command? [o]nce / [a]lways / [N]o` accepts `o`/`once`/`y`/`yes` (case-insensitive), `a`/`always`, and anything else rejects. Auto-rejects after `EXEC_TIMEOUT` (120s).

```bash
tell d "run ls -la"        # asks before executing
tell -y d "run ls -la"     # auto-approves safe commands; high-risk and outside-cwd still ask
tell -y --require-approval d "run ls -la"  # same as -y, posture explicit (forwarded to -w)
tell --no-exec d "run ls"  # never executes
```

`-y` is for disposable/sandboxed environments. The high-risk guard is heuristic, not a sandbox. See [security.md](security.md).

## What is blocked

Core permissive classification (`assess_base_risk`, `packages/core/src/risk.ts`) normalizes backslash-newlines and whitespace, then matches: `sudo/doas/pkexec`, `rm -rf` (any `-rf` flag combo), `git clean -[xfd]`, `mkfs/shutdown/reboot`, `dd … of=`, `chmod|chown` on privileged paths (non-recursive included; recursive `-R` anywhere), `curl|wget|base64 … | sh|bash|python|perl|ruby|php|node`, process substitution `<(curl|wget|base64…)` / `sh … <(…)`, network/decode-coupled interpreter one-liners (`node|python|perl|ruby|php -e/-c/-r … http…|urllib|requests|socket|base64|eval|exec|system|popen`), `curl|wget|base64 … ;|&&|| … interpreter`, `crontab` / `systemctl --user enable`, writes/redirects into `/etc /boot /dev /proc /sys /usr /bin /sbin /lib* /var/spool/cron /etc/cron* ~/.config/autostart ~/.local/share/systemd/user` via `cp|mv|ln|sed -i|tee|>`. Full pattern table in [security.md](security.md).

Deliberately allowed is only what no rule names: `echo` in `cwd`, `git status`, a read your project owns (see [project context limits](#limits)). Every interpreter one-liner now needs confirmation, even a local-only one: `node -e "console.log(1)"` matches the `interpreter-eval` rule in the CLI profile too. [security.md](security.md) keeps the full table, and `test-tell-security.js` asserts the skip (`node -e "console.log(1)"` needs a TTY).

## Limits

* One command per round (first `<RUN>` block only). The host records each extra block as `Ignored command:`. It does not record a user skip. No prompt happened for an extra block.
* Each command: 120s timeout, 32MiB output cap.
* Chain mode: at most `--max-chain` model turns per invocation (default 8, max 128; see [chain-mode.md](chain-mode.md)).

## Child environment

The executor does not give the child process the full parent environment. The child receives only an allowlist. The list holds plain names such as `PATH`, `HOME`, `LANG`, `TERM`, `TZ` and `TMPDIR`. Names with the `LC_` or `XDG_` prefix also pass. Provider keys do not pass to the child. `CUSTOM_HEADERS` does not pass to the child. `AUTH`, `PAT`, `PASS` and `BASH_FUNC_*` do not pass either. A command does not receive other inherited variables. The host must declare each additional name as passthrough. The CLI flag `--env-passthrough FOO,BAR` gives passthrough names to the core executor. The core reference gives the full list: [../core/exec.md](../core/exec.md).

## Signal and kill limits

Ctrl-C cancels the current run token. The executor kills the child process group. The run also aborts an in-flight model call at once. The process exits with 128 + signal number. A second Ctrl-C exits the process at once.

The executor kills descendants in the process tree. A `setsid` child keeps its parent process, so the tree kill reaches it. A double-fork daemon changes its parent process. Without a cgroup, no kill path can find it. This escape is a physical limit. Background jobs at normal script exit follow the normal shell rules. The executor does not kill such jobs.

## Delegation precedence (`<DELEGATE>` / `<SUBTASK>` win over `<RUN>`)

Task-only (`-t`, `--task`): the parent prompt gains the core-owned delegation section (appended after the SDK prompt) only in task mode. Without `-t`, the prompt keeps the baseline of commit `09269bb` and an emitted tag is inert text. At most one delegation tag per answer: the first runs, and an extra tag prints a warning. Tags inside a literal `<think>` block are inert. When a delegation tag and `<RUN>` appear together, the delegation wins and the `<RUN>` is recorded `Ignored command:`, never executed.

* `<DELEGATE>` (research) uses the child family table (`decide_child_command` in `packages/core/src/delegation.ts`): research allows `read` only. `cat`, `ls`, `git log`, `git status`, `docker ps` and `npm ls` pass. `npm install`, `git add`, `git commit`, `curl` GET, writes, `vcs-remote` (even read-form `git fetch`), secrets, broad targets, outside paths and opaque parses deny with or without `-y`. The full table lives in [security.md](security.md).
* `<SUBTASK>` (build) uses the same table: build allows `read`, `write`, `destructive` (named path, inside) and `vcs-index` (`git add`, `git switch -c`). It denies install, history, remote, network, privilege (including `chown` without `-R`), exfil, broad, outside and unknown. `rm -rf dist` and `chmod -R src` pass inside. `rm -rf .`, `npm install`, `git commit`, `curl` GET and a write outside the workspace deny. The Web parks the allowed child script on a nested approval instead of denying: server chain `childPending` (confirm by decision id, same 409/403/cancel semantics as the parent slot) and the stateless `POST /api/delegate` parks on `202 awaiting_approval` (resume via `POST /api/delegate/:decisionId/confirm`, single summary at the end). Denied-with-motive (`denied`, never `skipped`) now only covers family denial, `--no-exec`, high-risk, concurrency/budget exhaustion and TTL/restart expiry.
* The parent only receives `Research result (STATUS):` / `Task result (STATUS):` (repost target 2 Ki, `--delegation-repost` adjustable; summary wins only when shorter, else the redacted original climbs) plus one host-assembled stats line. Child caps: up to 32 rounds (`TELL_DELEGATION_MAX_ROUNDS`/tellrc `delegation_max_rounds`, `0..128`), ≤8 KiB per command, 64 Ki storage, ≤4 KiB objective, 2 Ki briefing context. Parent budget: fixed 2 whenever the chain has `>= 2` rounds, else 0 (`--max-chain 1` → 0, tag stays inert; `--max-delegations 0..2` overrides, `0` disables). Status is host-assigned (`DONE` / `IN PROGRESS` / `BLOCKED`); the spent tag warns deterministically. Delegation does not wait for `PolicyDecision` (policy-sandbox exception, revocable).

Sources: `packages/cli/src/core-adapters.ts`, `packages/cli/src/Tell.ts` (`run_response_loop`), `packages/core/src/loop.ts`. Core reference: [../core/exec.md](../core/exec.md), [../core/risk.md](../core/risk.md), [../core/loop.md](../core/loop.md).
