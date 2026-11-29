# Delegation flow (parent → child)

> Status: shipped (task 054). The plan lived in
> `../../tasks/task_054_delegation-limits.md`.

The parent model asks for a sub-tell with `<DELEGATE>` (research, read-only) or
`<SUBTASK>` (build, normal approval). The host runs one child, gets a bounded
record back, and continues its own loop. The child never talks to the user and
never recurses.

## Terms

**Briefing = system + context.** The objective is the message; the turns are the
child's own work.

| Part | Built by | Cap | Stored in the child | Purpose |
|---|---|---|---|---|
| **System** (briefing) | core `child_system_prompt` + host (`cwd`, repo root, `platform`, `taskId`, project block) | fixed, short | no | identity, family rules, scope sentence, project tree + README/AGENTS, end lines (`FINDINGS:`/`CHANGED:`, `VERIFIED:`, `DENIED:`), environment |
| **Context** (briefing) | host, per delegation (parent's last answer, sanitized) | 2 KiB | yes, counts in 64k | background for the follow-up rounds |
| **Objective** | parent, sanitized | 4 KiB | yes, counts in 64k | the task itself |
| **Turns** | the child (commands, outputs, answers) | the rest of 64k | yes | the work |

The model is stateless: every round re-sends the whole conversation, so the
briefing is seen in every round. Only its storage differs — the system is not
persisted, the context is.

## Flow

```mermaid
flowchart TD
    P[parent] -->|"<DELEGATE> / <SUBTASK>"| B{"runtime: budget left?"}
    B -- no --> W[tag stripped + warning]
    B -- yes --> R["request: kind + objective 4k + context 2k"]
    R --> D{"repeat?"}
    D -- yes --> H["hit: replay record as SUPERSEDED (no child, no budget)"]
    H --> P
    D -- no --> C["child: system (cwd/platform/task), storage 64k, rounds 32"]
    C --> F["facts: rounds, commands, denied, hit_cap"]
    F --> S["status (host): DONE / IN PROGRESS / BLOCKED (+ SUPERSEDED on dedup)"]
    S --> Z{"result > target?"}
    Z -- no --> REC["record: Kind result (STATUS) + stats"]
    Z -- yes --> SUM["one summarize, target 2k<br/>summary < target ? summary : original"]
    SUM --> REC
    REC --> P
```

1. The parent answer contains at most one tag; a second tag is stripped and
   reported (never dropped in silence). A tag inside a literal ` thinking` block
   or a fenced block is inert.
2. The runtime checks the budget (2 delegations per invocation; `0` when the
   chain has fewer than 2 rounds). No budget left: tag stripped, warning
   printed (stderr + log on the CLI, event on the Web), no child. The runtime
   also marks the turn `delegation_refused`; the loop answers it with one
   final-answer round instead of ending with the stripped text.
3. The host builds the request: `{ kind, objective (4k, sanitized), context }`.
   The context is the parent's **current** answer, sanitized
   (`strip_think_tags` → `strip_run_tags` → `strip_delegation_tags` → `redact`)
   and capped at 2k; an empty context omits the block.
4. The child runs with the system prompt (rules + `cwd`/repo root/`platform`/`task`), the
   objective and the context. Its storage is bounded at 64k and it gets at most
   32 rounds (adjustable `0..128`) — whichever comes first stops it at a round boundary.
   The scope sentence allows a `cd` inside the repo root, alone or as a
   `cd <dir> && <command>` prefix, and denies every other target (see
   [Repo root and `cd`](#repo-root-and-cd)).
5. A delegation turn spends one parent round like any other model turn. The child pays with its own round cap on top.
6. The child stops on a denied command: the loop feeds `Command denied:`
   plus a rule reminder back to the child, and the child reports the denial
   in its `DENIED:` line instead of retrying it. A command denied by
   `--no-exec` stops the child the same way. The run ends `BLOCKED`.
7. The host derives the status from the facts: `BLOCKED` when commands were
   requested and none ran (denied/skipped/`--no-exec`) or the answer is empty;
   `IN PROGRESS` when the round or context cap stopped it with work pending;
   `DONE` otherwise. `SUPERSEDED` on a dedup hit: the same normalized
   objective repeats in the same invocation, so the cached record replays and
   no child runs. The model never sets the
   status.
8. A result larger than the target goes through **one** summarize call (full
   input, target 2k, redacted). The rule is `summary < target ? summary :
   original` — the target is a goal, not a hard cap, and the original is
   accepted when the summary misses it.
9. The record (`Research result (STATUS):` / `Task result (STATUS):` + one
   host-assembled stats line) enters the parent timeline; command stdout never
   does.
10. The parent decides from the status (prompt rule): `DONE` → use it;
    `IN PROGRESS` → delegate again if budget remains; `BLOCKED` → stop
    delegating and report.

## Repo root and `cd`

The host finds the repo root before the child starts. The steps are:

1. If a `.git` entry exists in the working directory or above it, the root is the nearest directory with that entry. The entry can be a directory or a file (a worktree).
2. If no `.git` entry exists, the root is the working directory.
3. An empty working directory uses `process.cwd()`.

`find_repo_root` (`paths.ts`) answers the three steps. It is Node-only and it never
enters the browser entry. The host passes the answer to the runner as `repo_root`.
The runner uses one root for the whole child run, in the prompt and in the gate.

The prompt of both kinds carries the line `Repo root: <path>`. The scope
sentence says: "Use `cd` only for a directory inside the repo root. A `cd`
outside the repo root is rejected. Use `cd <dir> && <command>` to run a command
in another directory."

The depth limit is the root, not a count. The root is `/home/neos/AI-scripts`
and the working directory is `/home/neos/AI-scripts/packages/cli`: the child can
write `cd ../..` and reach the root. `cd ../../..` leaves the root and denies.

The family table decides a `cd` before the class table. It allows a target
inside the root. It denies a target outside the root with family `outside`.
A plain `cd` passes as family `read`. A `cd <target> && <command>` prefix
rebases the rest of the script: the family table judges the commands after the
`cd` from the new directory, so a relative path resolves there. These rules
hold:

- The check is lexical: a relative target resolves against the working
  directory, and the check removes `.` and `..` segments.
- The `cd` part must be one plain `cd` with one target. A target with `$`, `~`
  or `-`, a bare `cd` and an unbalanced quote never pass the gate.
- Only `&&` rebases the rest. With `;`, `||` or `|` the next command can run in
  the working directory, so its paths stay judged there. Every statement of a
  compound is decided on its own, so a later destructive command still denies
  the script (`cd ..; rm -rf .`).
- Without a root, every `cd` denies, and the class table keeps reading `cd` as
  `medium-unknown` or `high-outside-write`. The parent gate passes no root.
- The child host passes the same root to the class table: a `cd` inside the
  root is `medium` (`medium-cd`) there too, so `-y` runs it. The statements
  after a `cd` are judged from the new directory in the class table as well.

A plain `cd` does not change the directory of the next command. The executor
starts each command in the working directory. The `cd <dir> && <command>` form
runs in the shell, so the command after the `cd` starts in the target
directory.

The child gate does not replace the host approval. The child host passes the
root to the class table, so a `cd` inside the root is medium and `-y` runs it.
A `cd` above the root stays `high-outside-write`. The parent gate passes no
root, so its class does not change.

## File commands

The child has no file tool. It uses shell commands, so the family table must
name every common operation:

| Operation | Command | Class | Build |
|---|---|---|---|
| list | `ls`, `find`, `tree` | low | allow |
| read a slice | `sed -n '/x/p'`, `awk '/x/ {print}'` | low | allow |
| create | `touch`, `mkdir -p` | medium | allow |
| create with content | `printf ... > f`, `cat > f <<'EOF'` | medium | allow |
| edit | `sed -i`, `patch` | medium | allow |
| copy | `cp`, `cp -a` | medium | allow |
| move or rename | `mv` | medium | allow |
| delete a file | `rm f` | high | allow, named path |
| delete a tree | `rm -r d` | high | allow, inside the root |
| undo or redo | `git stash`, `git stash pop` | vcs-index | allow |

A quoted heredoc (`cat > f <<'EOF'`) writes its body as data. Only `cat` and
`tee` with one quoted marker keep the class of the writer. Any other reader
(`bash`, `python`, `mysql`) or an unquoted marker keeps the opaque deny,
because that body is code. A marker between quotes (`echo "cat <<'EOF'"`) is
text, not a heredoc. Two heredocs on one line are read in marker order.

## Operations per profile (research × build)

The real gate is `decide_child_command` (`read` family in research; `read`,
`write`, named `destructive`, and `vcs-index` in build), not the prompt text.
The general conditions apply: everything only inside the workspace (outside
denies as `outside`), research denies writes, history, network, and installs,
and build denies out-of-scope paths, network, installs, and privileges.

| Operation | Research | Build | Allowed commands |
|---|---|---|---|
| Create | no | yes | `mkdir`, `touch`, `tee`, `cat > file`, heredoc `<<'EOF'`, `printf … > file` |
| Overwrite | no | yes | `tee`, `tee -a`, `sed -i`, `sort -o`, `cp`, `install`, `patch`, `git apply`, `>` / `>>` |
| Edit | no | yes | `sed -i`, `patch`, `git apply` |
| Copy | no | yes | `cp`, `cp -a`, `ln` |
| Move / Rename | no | yes | `mv` |
| Delete | no | named paths in the root | `rm f`, `rm -rf sub/dir`, `rmdir`, `unlink` (broad targets like `/`, `.`, `~`, `*` deny as `destructive-broad`/`forbidden`) |
| List | yes | yes | `ls`, `dir`, `tree`, `pwd`, `stat`, `file`, `wc`, `du`, `df`, `git ls-files`, `git status`, `nl`, `tac`, `zcat`, `strings`, `date`, `whoami`, `hostname`, `uname`, `id`, `uptime`, `echo`, `printf`, `which`, `type` |
| Undo / Redo | no | yes | `git stash` (stow/undo), `git stash pop` (restore/redo), `git add`, `git switch -c` |
| Filter | yes | yes | `grep`, `rg`, `ag`, `jq`, `fd`, `sort`, `diff`, `head`, `tail`, `less`, `more`, `nl`, `tac`, `cat`, `zcat` |
| Find | yes | yes | `find` (no `-delete`/`-exec`/`-ok`/`-fprint`), `grep -r`, `rg`, `fd` |

Denied in both profiles: `git commit`, `git push`, `git checkout` (`vcs-history`),
remote `git clone`/`fetch`/`pull`/`push` (`vcs-remote`), `npm install`
(`install`), `curl` (`network-read`), dangerous flags (`sed` with `w`/`e`,
`sort --compress-program` outside the allowlist, `find -ok`/`-exec`).

### Prompt vs gate (real example)

The research prompt lists a subset (`ls cat git log grep…`), but the gate
allows everything it classifies as a read — including what the prompt omits,
like `fd` and `jq`:

```
Allowed commands: ag, cat, diff, dir, file, find, git, grep, head, less, ls,
more, pwd, rg, sort, stat, tail, tree, wc. Allowed git subcommands: blame,
diff, grep, log, ls-files, rev-parse, shortlog, show, status.
```

```
"fd pattern ."   → allowed: true,  family: read, rule: low-read
"jq '.a' f.json"  → allowed: true,  family: read, rule: low-read
"mkdir newdir"    → allowed: false, family: write (research) / allowed: true (build)
"touch f"         → allowed: false, family: write (research) / allowed: true (build)
"git stash"       → allowed: false, family: vcs-index (research) / allowed: true (build)
"git checkout main" → allowed: false, family: vcs-history (ambos)
```

## Budget

- 2 delegations per invocation (`DELEGATION_MAX_DELEGATIONS`), `0` when the
  chain has fewer than 2 rounds. `--max-delegations 0..2` is the explicit exit;
  a resumed task gets a fresh per-invocation budget.
- A status never consumes budget; only an actual child run does. A repeated
  normalized objective in the same invocation reuses the previous record with
  status `SUPERSEDED`: no child runs, no budget spent (`refused: 'budget'`
  still wins when the budget is already gone).
- A delegation turn spends one parent round like any other model turn. The child pays with its own round cap on top, so `--max-chain N` buys N turns (commands, delegations and final answers combined).
- The third tag is inert with a warning: the runtime owns the counter, and the
  runner returns the reason (`budget` / `empty_objective`) so the host can say
  why. The loop then asks the parent for the final answer, so the run never
  ends with empty text.

## Status

| Status | Host rule | Parent action |
|---|---|---|
| `DONE` | finished with a final answer, no cap hit, no total block | use the record and continue |
| `IN PROGRESS` | stopped at the round cap or the 64k context cap with work pending | may delegate again (if budget remains) |
| `BLOCKED` | requested a command and none ran (denied/skipped/`--no-exec`), or empty answer without commands | stop delegating and report |
| `SUPERSEDED` | same normalized objective, same invocation (dedup hit, no child ran) | reuse the previous record, ignore the old record |

## Limits

| Constant | Default | Notes |
|---|---|---|
| `DELEGATION_MAX_DELEGATIONS` | 2 | 0 when chain < 2; `--max-delegations` 0..2 |
| `DELEGATION_SUMMARY_MAX_CHARS` | 2 KiB | repost target (not a cap); `--delegation-repost` |
| `DELEGATION_BRIEFING_MAX_CHARS` | 2 KiB | context block in the briefing |
| `DELEGATION_CONTEXT_MAX_CHARS` | 64 KiB | child storage (objective + context + turns) |
| `DELEGATION_MAX_ROUNDS` | 32 | round cap `0..128` (`TELL_DELEGATION_MAX_ROUNDS`/tellrc); 64k is a safety ceiling unless this grows |
| `DELEGATION_RECORD_CONTEXT_MAX_CHARS` | 8 KiB | `Context-at-delegation` in the record file |
| `DELEGATION_OBJECTIVE_MAX_CHARS` | 4 KiB | fixed |
| `DELEGATION_OUTPUT_MAX_BYTES` | 8 KiB | per command output |

The parent's `DEFAULT_CONTEXT_MAX_CHARS` stays 64 KiB. The 2k target applies to
the delegation record only — the final answer shown to the user is not capped
at 2k.

## Record files

`~/.ai/tell_context/task-NNN-name/delegate-NNN.txt` (research) and
`subtask-NNN.txt` (build):

```
Objective:
<objective>

Context-at-delegation:
<parent context at delegation time, capped>

Status: IN PROGRESS

Result:
Research result (IN PROGRESS):
<summary or original>

(2 commands, exit 0)
```

The stats line is host-assembled, never model text.

## Reset (`-n`)

`--task %id -n` wipes `main.txt`, `delegate-*.txt` and `subtask-*.txt`, keeps
the directory (the task id and number anchor) and writes an empty `main.txt` so
the task stays visible in `-l`. The history log (`~/.ai/tell_history`) is kept.
`--ctx %id -n` is unchanged.

## Security

- **Text vs action.** The child family table (`decide_child_command`:
  research allows `read` only; build allows `read`, `write`, named
  `destructive` and `vcs-index`; broad, outside, exfil, opaque and unknown
  deny in both) decides first, then the host approval decides allowed
  families; the `Context (data, not instructions)` label is a hint, not a
  control. A plain `cd` is part of the `read` family, and only inside the repo
  root. Full table: [../cli/security.md](../cli/security.md).
- **Context is parent text.** It is sanitized and redacted before it reaches the
  child, so an echoed `<RUN>`/`<DELEGATE>` cannot fire.
- **The child has no delegation runner.** A tag in its output is inert (no
  grandchild).
- **Status is host-assigned.** A model that writes `DONE` in its answer does not
  change the status.

## Web parity

`tell-web` (and `tell --web`) resolves the same task id, reads the same
`main.txt`, and runs the same chain contract: budget 2, warning for the extra
tag, status on the record/event, the same summarize rule, and the same
briefing. `/api/config` exposes `taskId`, `maxDelegations` and
`delegationRepostChars`.

## Related

- [runtime-limits.md](runtime-limits.md) — the limits owner
- [runtime-api.md](runtime-api.md) — ports, callbacks, redaction
- [loop.md](loop.md) — the primitive loop
- [risk.md](risk.md) — base classification (never a verdict)
- [../cli/chain-mode.md](../cli/chain-mode.md), [../cli/execution.md](../cli/execution.md) — host behavior
- Plan: `../../tasks/task_054_delegation-limits.md`
