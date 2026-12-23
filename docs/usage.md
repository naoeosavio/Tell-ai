# Usage

## Quick start

```bash
npm install -g tell-ai
tell "explain this directory"
```

## Model selection

The first positional argument is auto-detected as a model alias if it matches a known shortcut. Otherwise use `-m`:

```bash
tell d "run ls -la"           # positional model alias
tell -m d "run ls -la"        # explicit model flag
tell -m deepseek:deepseek-v4-pro:medium "run ls -la"   # full spec
```

### Model aliases

```
Alias  Model
-----  ------------------------------------------------
g--    openai:gpt-6.1-sol:low
g-     openai:gpt-6.1-sol:low
g      openai:gpt-6.1-sol:medium
g+     openai:gpt-6.1-sol:high
g++    openai:gpt-6.1-sol:max
G      openai:gpt-6.1-sol:high
p      openai:gpt-6.1-sol-pro:medium
p+     openai:gpt-6.1-sol-pro:high
p++    openai:gpt-6.1-sol-pro:max
P      openai:gpt-6.1-sol-pro:high
t--    openai:gpt-5.6-terra:none
t-     openai:gpt-5.6-terra:low
t      openai:gpt-5.6-terra:medium
t+     openai:gpt-5.6-terra:high
t++    openai:gpt-5.6-terra:max
T      openai:gpt-5.6-terra:high
c--    openai:gpt-6-luna:none
c-     openai:gpt-6-luna:low
c      openai:gpt-6-luna:medium
c+     openai:gpt-6-luna:high
c++    openai:gpt-6-luna:max
C      openai:gpt-6-luna:high
e--    openai:gpt-6-astra:low
e-     openai:gpt-6-astra:low
e      openai:gpt-6-astra:medium
e+     openai:gpt-6-astra:high
e++    openai:gpt-6-astra:max
E      openai:gpt-6-astra:high
r--    openai:gpt-6-astra-pro:low
r-     openai:gpt-6-astra-pro:low
r      openai:gpt-6-astra-pro:medium
r+     openai:gpt-6-astra-pro:high
r++    openai:gpt-6-astra-pro:max
R      openai:gpt-6-astra-pro:high
s--    anthropic:claude-sonnet-5-5:none
s-     anthropic:claude-sonnet-5-5:low
s      anthropic:claude-sonnet-5-5:medium
s+     anthropic:claude-sonnet-5-5:high
s++    anthropic:claude-sonnet-5-5:max
S      anthropic:claude-sonnet-5-5:high
o--    anthropic:claude-opus-5-5:none
o-     anthropic:claude-opus-5-5:low
o      anthropic:claude-opus-5-5:medium
o+     anthropic:claude-opus-5-5:high
o++    anthropic:claude-opus-5-5:max
O      anthropic:claude-opus-5-5:high
f--    anthropic:claude-fable-5-1:none
f-     anthropic:claude-fable-5-1:low
f      anthropic:claude-fable-5-1:medium
f+     anthropic:claude-fable-5-1:high
f++    anthropic:claude-fable-5-1:max
F      anthropic:claude-fable-5-1:high
h-     anthropic:claude-haiku-5-5:low
h      anthropic:claude-haiku-5-5:medium
h+     anthropic:claude-haiku-5-5:high
h++    anthropic:claude-haiku-5-5:max
H      anthropic:claude-haiku-5-5:high
i-     google:gemini-4-argon:low
i      google:gemini-4-argon:medium
i+     google:gemini-4-argon:high
I      google:gemini-4-argon:high
j--    google:gemini-3.5-flash-lite:none
j-     google:gemini-3.5-flash-lite:low
j      google:gemini-3.5-flash-lite:medium
j+     google:gemini-3.5-flash-lite:high
J      google:gemini-3.5-flash-lite:high
l--    google:gemini-3.8-flash:none
l-     google:gemini-3.8-flash:low
l      google:gemini-3.8-flash:medium
l+     google:gemini-3.8-flash:high
l++    google:gemini-3.8-flash:max
L      google:gemini-3.8-flash:high

x--    xai:grok-4.7:none
x-     xai:grok-4.7:low
x      xai:grok-4.7:medium
x+     xai:grok-4.7:high
x++    xai:grok-4.7:xhigh
X      xai:grok-4.7:high
q      local:/root/model:none
v      vast:/root/model:none
a--    alibaba:qwen3.8-max:none
a-     alibaba:qwen3.8-max:low
a      alibaba:qwen3.8-max:medium
a+     alibaba:qwen3.8-max:high
a++    alibaba:qwen3.8-max:xhigh
A      alibaba:qwen3.8-max:high
at--   alibaba:qwen3.8-27b:none
at-    alibaba:qwen3.8-27b:low
at     alibaba:qwen3.8-27b:medium
at+    alibaba:qwen3.8-27b:high
at++   alibaba:qwen3.8-27b:xhigh
AT     alibaba:qwen3.8-27b:high

af--   alibaba:qwen3.8-flash:none
af-    alibaba:qwen3.8-flash:low
af     alibaba:qwen3.8-flash:medium
af+    alibaba:qwen3.8-flash:high
af++   alibaba:qwen3.8-flash:xhigh
AF     alibaba:qwen3.8-flash:high
d--    deepseek:deepseek-flash:none
d-     deepseek:deepseek-flash:low
d      deepseek:deepseek-flash:high
d+     deepseek:deepseek-flash:max
D--    deepseek:deepseek-v4-pro:none
D-     deepseek:deepseek-v4-pro:low
D      deepseek:deepseek-v4-pro:high
D+     deepseek:deepseek-v4-pro:max
z--    zai:glm-5.3:none
z-     zai:glm-5.3:low
z      zai:glm-5.3:medium
z+     zai:glm-5.3:high
z++    zai:glm-5.3:max
Z      zai:glm-5.3:high
zf--   zai:glm-5.3-flash:none
zf-    zai:glm-5.3-flash:low
zf     zai:glm-5.3-flash:medium
zf+    zai:glm-5.3-flash:high
zf++   zai:glm-5.3-flash:max
ZF     zai:glm-5.3-flash:high
k      moonshotai:kimi-k2.7-code:none

K-     moonshotai:kimi-k3:low
K      moonshotai:kimi-k3:high
K+     moonshotai:kimi-k3:max
m--    meta:muse-spark-1.3:none
m-     meta:muse-spark-1.3:low
m      meta:muse-spark-1.3:medium
m+     meta:muse-spark-1.3:high
m++    meta:muse-spark-1.3:max
M      meta:muse-spark-1.3:high
mc--   meta:muse-spark-1.3-contributor:none
mc-    meta:muse-spark-1.3-contributor:low
mc     meta:muse-spark-1.3-contributor:medium
mc+    meta:muse-spark-1.3-contributor:high
mc++   meta:muse-spark-1.3-contributor:max
MC     meta:muse-spark-1.3-contributor:high
mi--   xiaomi:mimo-v2.6-pro:none
mi-    xiaomi:mimo-v2.6-pro:low
mi     xiaomi:mimo-v2.6-pro:medium
mi+    xiaomi:mimo-v2.6-pro:high
mi++   xiaomi:mimo-v2.6-pro:max
MI     xiaomi:mimo-v2.6-pro:high
mif--  xiaomi:mimo-v2.6-flash:none
mif-   xiaomi:mimo-v2.6-flash:low
mif    xiaomi:mimo-v2.6-flash:medium
mif+   xiaomi:mimo-v2.6-flash:high
mif++  xiaomi:mimo-v2.6-flash:max
MIF    xiaomi:mimo-v2.6-flash:high

Full specs are also accepted: vendor:model[:thinking]
```

**Thinking budgets** (suffix): none, low, medium (default), high, xhigh, max.

**Fast mode**: prefix with `.` (e.g. `.g`) to disable reasoning tokens. Append `:fast` to full specs.

Full specs use the format `vendor:model:thinking` (e.g. `openai:gpt-6.1-sol:high`).

List all aliases from the CLI:

```bash
tell -m --help
```

## Command execution

The AI can run bash commands by wrapping them in `<RUN>...</RUN>` tags. By default you confirm each command interactively.

```bash
tell d "run ls -la"        # asks before executing
tell -y d "run ls -la"     # auto-executes (high-risk still requires confirmation)
tell --no-exec d "run ls"  # never executes, shows what would run
```

**High-risk patterns** are always blocked even with `-y`: `sudo`, `rm -rf`, `mkfs`, `dd of=`, `curl|sh`, writes to system paths (`/etc`, `/boot`, `/usr`), crontab manipulation, etc. Commands time out after 120s.

## Piped input (stdin)

```bash
npm run build 2>&1 | tell -i "what should I fix first?"
git diff --staged | tell --input "review this change"
cat error.log | tell "explain this error"
```

Without `-i`, stdin is captured only when no prompt arguments are given:

```bash
echo "explain this" | tell    # stdin becomes the prompt
```

## File mentions (`@path`)

Mention a file or directory with `@` and its content is injected into the prompt automatically — no copy-pasting:

```bash
tell "ache o memory leak em @server.ts"
tell "liste @src e sugira onde por testes"
tell --no-exec "revise @packages/cli/src/mentions.ts"
```

Files inline as `File:` blocks (truncated at 64 KB with a `[truncated]` marker); directories inject a tree listing (3 levels, skipping `node_modules`, `.git`, `dist`, `.env`, `.tell`). Missing or binary targets print a warning and pass through untouched, never failing the prompt. `\@` is a literal `@`.

Paths resolve against the current directory. Absolute paths work, but anything outside the working directory asks for confirmation first — even with `-y`. Mentions expand inside positional text, `-i` stdin, and `--ctx` prompt text alike, and the expanded prompt is what gets logged and saved to the context.

## Chain mode (`--chain`)

The assistant can run commands, see their output, and continue with follow-up commands until it reaches a final answer. Up to `--max-chain` model turns (default 8, max 128).

```bash
tell --chain "find out why the build is failing and fix it"
npm run build 2>&1 | tell --chain -i "fix the build errors"
```

## Streaming (`--stream`, `--think`)

Print the answer token by token as the model generates it. The full text is
still accumulated for `<RUN>` extraction, logging and context — streaming only
changes when you see it. Each `--chain` round also streams.

```bash
tell --stream "explain this directory"
tell --stream --chain "find the failing test and fix it"
tell --stream --think "why does this race condition happen?"
```

`--think` prints the model reasoning dimmed on stderr and works with or without
`--stream` (without streaming, it is printed once the response arrives). Without
it, a live `Thinking...` indicator shows until the first answer token.

In chain/task mode, `--stream` shows each round when it ends: the narration
prints on stderr, one line per paragraph cut to the terminal width, and the
answer prints on stdout. `tell … > answer.txt` keeps only the answer, and
`--tags` keeps the live raw stream. The CLI removes model escape sequences
and control characters before it writes text or reasoning. It keeps newline
and tab. It drops a model carriage return. It hides an inline `<think>`
block in the stream. Saved text keeps the raw model text.

By default the live output is quiet: `<RUN>`/`<DELEGATE>`/`<SUBTASK>` blocks,
executed-command output and the child's activity/result are hidden. A delegated
child keeps one live line (`⋮ research — <objective>`) and leaves one summary
line (`✓ research — <objective> · 2 rounds · 3 commands · 12.4s`). Opt in, like
`--think`:

```bash
tell --stream --tags "..."        # show the protocol markup
tell --stream --output "..."      # show executed command output (child included)
tell -t --delegation "..."        # show the child tree + the result record
tell -t -y "..."                  # auto-run safe commands (default task mode asks)
```

The saved context, run log, model feedback and execution are never affected by
these display flags.

## Only the final answer (`--quiet`)

`-q/--quiet` keeps the terminal clean: the run shows everything live — the
stream, `Thinking...`, narration, commands and the delegation lines — and when
the final answer arrives the progress is erased, so only the answer stays.

```bash
tell -q -t -y "fix the failing test"   # full run, then only the answer
```

The run marks the cursor before it starts and writes the progress on stderr.
When the model's text begins, it returns to the mark and erases the block (the
same ANSI clear the `Thinking...` line uses); the text then streams on the
clean line. Text from a round that delegated (narration) is printed live and
dropped at the round end; the final answer streams token by token and stays.
There is no alternate screen and no reprint: the terminal keeps its own
content, and the run does not touch anything above the mark. Without a
terminal there is nothing to erase: `tell -q … > answer.txt` prints no
progress and writes exactly the final answer to the file. `--tags`, `--output` and `--delegation`
still apply during the run; they are erased with the rest. Warnings, errors
and approval prompts still work.

## Persistent context (`-c`, `--ctx`, `-n`)

Context flags are explicit — no value guessing. The first word of `--ctx` is a ref only when it is `@N` or `%id`; the rest is the prompt:

```bash
tell -c "remember that this project uses PostgreSQL"   # default context for this dir+model
tell --ctx "remember this too"                         # bare/multi-word --ctx = same as -c

tell --ctx %myproj "seed the project"                  # use-or-create id: resumes if it exists
tell --ctx %myproj "continue the project"              # ...otherwise creates it fresh
tell --ctx %myproj -n "start over"                     # explicit reset (always starts empty)
tell --ctx %myproj "focus on tests" -y                 # prompt text works as the positional prompt too

tell -l                                                # list saved contexts + conversations
tell --ctx @0 "resume the most recent one"             # recency index (must exist)
tell --ctx %a1b2c3 "resume by hash prefix"             # unique hex prefix of a saved id
```

Context files live at `~/.ai/tell_context/`. Without any context flag, each invocation starts fresh and the default context is cleared. Context is automatically truncated at 64K characters by `truncate_context` (whole `User:`/`Assistant:` turns, balanced `<think>`/`<RUN>` blocks, `[older context truncated]` marker; tune with `--context-max-chars` / `TELL_CONTEXT_MAX_CHARS`). Stdin (`--stdin-timeout`/`--no-stdin-timeout`, `--stdin-max-bytes`), execution (`--exec-timeout`, `--max-chain`, `--max-buffer`, `--output-max-bytes`) and exit codes (`2` bad limit, `124` timeout, `125` overflow) follow the same `flag > env > tellrc > default` contract — see [cli-reference](cli/cli-reference.md).

**Refs vs prompt text:** naming a context always requires the `%` prefix. A single bare token is prompt text, but only when there is no positional prompt:

```bash
tell d --ctx ola                # "ola" = PROMPT text on the default context
tell d --ctx ola "say hello"    # single bare token + positional prompt → error (use %ola)
tell d --ctx %ola "say hello"   # context "ola" + prompt "say hello"
tell d --ctx @0 "follow up"     # context @0 + prompt "follow up"
tell d -c ola                   # one-word prompt on the default context
tell d --ctx "say hello"        # multi-word value = prompt on the default context
```

## Flag interactions

How `-c` (default context) and `--chain` (multi-step loop) combine:

| Flags | Reads context? | Deletes? | Writes? | Loop? |
|-------|--------|---------|--------|------|
| *(none)* | no | yes | no | no |
| `-c` | yes | no | yes (final) | no |
| `--chain` | no | yes | no | yes (8 rounds) |
| `-c --chain` | yes | no | yes (incremental) | yes (8 rounds) |

Without any flag, context is deleted on start (one-shot execution, no history kept).  
`-c` loads the previous conversation and appends the result at the end.  
`--chain` loops up to 8 rounds feeding command outputs to the model, but does not persist context across invocations.  
`-c --chain` reads previous context, loops up to 8 rounds, and writes incrementally — each round's output is appended to the context file.

## Web sandbox (`-w` / `--web`)

Launch the interactive Tell Web sandbox in your browser:

```bash
tell --web                       # open the sandbox at http://localhost:3000
tell -w --cwd /path/to/project   # run in another working directory (created if missing)
tell -w --no-exec "ola"          # start the chat pre-seeded with "ola", auto-execution off
tell -w -m g --chain -y "refactor"  # pick model, chain mode, auto-confirm execution
tell -w --stream --think "debug"    # stream tokens + reasoning header in the browser
```

Options:

- `--cwd <path>` — working directory for the sandbox. If it does not exist it is created
  and a warning is shown. Defaults to the current working directory.
- A trailing prompt (e.g. `"ola"`) pre-seeds the first chat message.
- `--no-exec` — disables automatic execution of AI-generated commands in the sandbox.
- `-y` / `--yes` — auto-confirm command execution (turns on auto-execution in the sandbox).
- `--chain` — multi-step mode: keep going after command output until the AI gives a final answer.
- `--stream` — stream responses token by token in the browser (NDJSON); the reasoning
  header ticks live and collapses to `Thought for N seconds` when done.
- `--think` — start reasoning headers expanded (collapsed by default; manual
  expand/collapse persists for future messages).
- `-m` / `--model <model>` — set the sandbox model (shortcode or full spec).

The project context (directory tree + README/AGENTS system prompt) is always generated
by default in the sandbox — no separate flag needed.

The web server runs in the selected working directory. If the `tell-web` binary is
not installed, install it with `npm i -g --ignore-scripts=false @tell-ai/web` —
the flag keeps the install script of the native `node-pty` module enabled, without
which the terminal panes fail to load.

> Full guide with deployment scenarios, real-world examples and security notes:
> [Web Sandbox](web-sandbox.md).

### Auto-generated system prompt

The sandbox generates a persistent system prompt from the project itself:

- Directory tree up to 4 levels deep (skipping `node_modules`, `.git`, `dist`, `.env`, `.tell`)
- `README.md` contents if present
- `AGENTS.md` / `agent.md` contents if present
- Platform, working directory, timestamp, and the `<RUN>` execution protocol

You can still edit the prompt in the Settings panel; "Reset" restores the generated one.

### Console Interface (real PTY)

Each pane is a real pseudo-terminal (`node-pty` + WebSocket + xterm.js). Commands run
in a persistent interactive bash session with a real TTY, so `tmux`, `vim`, `htop`,
`codex`, `opencode`, `claude-code`, and `tell-ai` work as in your local shell.
Tabs and splits support up to 4 tabs / 4 panes each.

### Session persistence (`.tell/`)

The sandbox auto-saves its state to a hidden `.tell/` directory in the project root:

```
.tell/session.json                 # current state (atomic write, debounced)
.tell/history/<timestamp>.json     # snapshots
.tell/latest -> history/...        # symlink to most recent snapshot
```

Restored on the next visit: chat messages, system prompt, selected model, terminal
tabs/panes and scrollback. The server also tracks `keysUsed` (provider names only —
**never the key values**), `filesChanged` (editor saves + `git status`), and usage
stats. "Snapshot Now" in the Settings panel forces a snapshot.

## Logging

Conversations are logged to `~/.ai/tell_history/` with timestamps.

## Environment variables

| Variable          | Description                    | Default |
|-------------------|--------------------------------|---------|
| `TELL_MODEL`      | Default model alias            | `g`     |
| `TELL_SYSTEM`     | Custom instructions (tellrc env layer) | unset |
| `TELL_SYSTEM_FILE` | File with custom instructions (tellrc env layer) | unset |
| `TELL_TEMPERATURE` | Sampling temperature 0..2 (tellrc env layer) | unset |
| `TELL_PROFILE`    | Tellrc profile: `node`, `security`, `devops` | unset |
| `DEBUG`           | Enable debug output            | unset   |
| `CUSTOM_BASE_URL` | Base URL for the `custom` vendor | unset |
| `CUSTOM_API_KEY`  | Key for the `custom` vendor (or `~/.config/custom.token`) | unset |
| `CUSTOM_MODEL`    | Default model id when the spec is just `custom` | unset |
| `CUSTOM_API`      | Pin the custom wire: `chat`, `responses` or `messages` | inferred |
| `CUSTOM_HEADERS`  | JSON object of extra headers for the custom endpoint | `{}` |

## Self-hosted models

```bash
export VAST_BASE_URL="http://..."
tell v "summarize this file"

export LOCAL_OPENAI_BASE_URL="http://localhost:8080/v1"
tell q "explain this code"
```

## Custom endpoints

Any OpenAI- or Anthropic-shaped endpoint — OpenRouter, vLLM, Ollama, HuggingFace, Fireworks, LiteLLM, an internal proxy — works through the generic `custom` vendor:

```bash
export CUSTOM_BASE_URL="https://gateway.internal/v1"
export CUSTOM_API_KEY="sk-..."
export CUSTOM_MODEL="kimi-k3"          # optional: lets the spec be just `custom`
export CUSTOM_API="chat"               # optional: pin the wire
export CUSTOM_HEADERS='{"x-tenant":"acme"}'   # optional: extra headers

tell --models                          # what the endpoint serves, grouped by wire
tell -m custom:kimi-k3 "explain this repo"
CUSTOM_MODEL=kimi-k3 tell -m custom "hi"
```

The protocol is picked from the model id (`gpt-`/`grok-`/`muse-` → Responses, `claude-` → Messages, everything else → Chat Completions) unless `CUSTOM_API` says otherwise. Full rules: [sdk/models.md](sdk/models.md#custom-vendor-custom) and [cli/env-config.md](cli/env-config.md).

## Building with the libraries

The CLI is a thin adapter — the same pieces are importable libraries:

```bash
npm i @tell-ai/sdk @tell-ai/core
```

```ts
import { create_ask_ai, tell } from '@tell-ai/sdk';
import { create_core_runtime, resolve_core_config } from '@tell-ai/core';

// One-shot, no exec (same as `tell --no-exec`):
const answer = await tell('summarize this repo', { keys: { openai: process.env.OPENAI_API_KEY } });

// Exec loop with your own ports (same engine as `tell --chain`):
const runtime = create_core_runtime({
  config: resolve_core_config({ host: 'cli', env: { model: 'g' } }),
  model: create_ask_ai('g', { keys: { openai: process.env.OPENAI_API_KEY } }),
  executor: async ({ script }) => ({ stdout: 'out', stderr: '', exit_code: 0 }),
  approval: async () => 'approved',
});
const result = await runtime.run('list the test files');
```

SDK surface: [sdk/](sdk/README.md). Runtime contract, ports and callbacks: [core/](core/README.md).
