# Tell Web Sandbox

The **Tell Web Sandbox** (`tell -w` / `tell --web`) turns the `tell` CLI
into a full browser-based development console. It mirrors your real shell through
pseudo-terminals (PTY), gives the AI an auto-generated system prompt built from the
project itself, and persists your session in a hidden `.tell/` folder.

You can use it to drive a project, a repository, or an entire server — right from a
browser tab, no SSH client or local terminal needed.

---

## Table of contents

- [What you get](#what-you-get)
- [Quick start (local)](#quick-start-local)
- [Where to use it](#where-to-use-it)
  - [1. Your own machine](#1-your-own-machine)
  - [2. Manage a repo from anywhere](#2-manage-a-repo-from-anywhere)
  - [3. Manage an online server](#3-manage-an-online-server)
  - [4. Via a website / hosted instance](#4-via-a-website--hosted-instance)
- [Real-world examples](#real-world-examples)
- [Execution modes](#execution-modes)
- [Server-side chain (`/api/chain`)](#server-side-chain-apichain)
- [Session persistence (`.tell/`)](#session-persistence-tell)
- [Authentication (`TELL_TOKEN`)](#authentication-tell_token)
- [Security notes](#security-notes)
- [Troubleshooting](#troubleshooting)

---

## What you get

| Feature | What it does |
|---------|--------------|
| **Console Interface (real PTY)** | Each pane is a persistent interactive bash session with a real TTY. `tmux`, `vim`, `htop`, `codex`, `opencode`, `claude-code`, `tell-ai` all work as in your local shell. Up to 4 tabs / 4 panes each. |
| **AI Chat & Workspace** | General chat that manages the session: ask questions, request changes, and let the AI run commands through the `<RUN>` bridge (`/api/execute`). |
| **File Explorer & Editor** | Browse the project tree and open/edit files directly in the browser. The explorer and the settings panes each collapse to their own title bar (chevron), so you can fold one without losing the other; the choice persists. |
| **Auto-generated system prompt** | The sandbox builds a persistent system prompt from the project: directory tree (up to 4 levels), `README.md`, and `AGENTS.md`/`agent.md` if present. |
| **Session persistence** | Auto-saved to `.tell/` (chat, model, prompt, tabs/panes, scrollback, keys used, files changed, stats) and restored on your next visit. |

---

## Quick start (local)

```bash
npm install -g tell-ai
npm i -g --ignore-scripts=false @tell-ai/web   # the web sandbox server (tell-web)

cd /path/to/your/project
tell --web                       # open http://localhost:3000
```

> `--ignore-scripts=false` is required: `node-pty` is native and its install script
> builds the binary. With scripts disabled the install still "succeeds" and every
> PTY terminal fails to load.

> `tell --web` sets `NODE_ENV=production` for the child. Running the published
> `tell-web --cwd <project>` directly also serves the built client: the server
> uses Vite only when `dist/index.html` is absent (source/dev runs), so
> `NODE_ENV` is not required. `tell-web --help` lists the flags; the access
> token comes from `TELL_TOKEN`, not a `--token` flag.

> `-w` / `--web` enables the auto-generated project context. You can run the sandbox
> in another directory with `--cwd <path>` (created with a warning if it does not
> exist) and fill the chat inbox by passing a prompt, e.g.
> `tell -w --no-exec "ola"` (never auto-sent and never a chat message).
> Unsent inbox text is kept in the persisted session, so a reload restores
> what you typed; a fresh boot `--prompt` takes over the box.

Open **http://localhost:3000**. You get a dashboard with three areas:

1. **AI Chat & Workspace** — the general chat that manages the session.
2. **Console Interface** — the mirror of your shell (click the tab or the
   *Console Interface* button to maximize it).
3. **File explorer + editor** — browse and edit files on disk.

Click into any pane and run anything you would type in your own terminal:

```bash
tmux new-session -d -s work && tmux attach
codex                          # interactive CLI AI engine
opencode                       # another one
claude-code                    # and another
```

---

## Where to use it

The sandbox runs wherever you can run `node` and has access to a working directory.
That makes it useful in several very different situations.

### 1. Your own machine

The simplest case: a nicer UI for your local shell, with the AI assistant attached.

```bash
cd ~/my-project
tell --web
```

Use the panes for long-running interactive work (servers, dev servers, `tmux`
sessions) while the chat handles questions and edits. Sessions survive page reloads
via `.tell/`.

### 2. Manage a repo from anywhere

Run the sandbox **on the machine that holds the repository** (or on any machine you
have shell access to), then drive it from a browser on another device. You get full
git operations without installing anything on your laptop:

```bash
# On the server / machine that owns the repo:
cd /srv/git/my-repo
tell --web --model g

# From your browser anywhere: review the diff, edit files, commit and push.
# In a pane:
git status
git diff
git add -A && git commit -m "fix: typo in docs" && git push
```

The file explorer and editor are great for quick fixes; the panes give you a real
shell for `git`, `npm`, build tools, and migrations.

### 3. Manage an online server

Run it on a VPS / cloud instance to administer it with a graphical terminal instead
of remembering SSH flags. Useful for servers that lack a desktop:

```bash
# On the VPS, inside a tmux session so it survives disconnects:
tmux new -s tell
cd /opt/my-app
tell --web --model g
# detach with Ctrl-b d

# Reconnect to your work anytime:
tmux attach -t tell
```

Day-to-day ops become point-and-click:

- Read the config tree and edit files (e.g. `nginx.conf`, `.env`, `systemd` units)
- Tail logs live: `tail -f /var/log/my-app/app.log`
- Restart services: `systemctl restart my-app`
- Run one-off maintenance: `npm run migrate`, `docker compose up -d`

### 4. Via a website / hosted instance

Expose the sandbox so you can reach it from any browser, through a tunnel or a
reverse proxy. Pick the option that fits your setup.

> Whenever the sandbox is reachable from another device, start it with a token:
> `TELL_TOKEN=$(openssl rand -hex 32) tell --web` — see
> [Authentication](#authentication-tell_token).

**A. SSH reverse tunnel (no extra software on the server):**

```bash
# Server:
tell --web

# Your laptop:
ssh -L 3000:localhost:3000 user@your-server
# now open http://localhost:3000
```

**B. Cloudflare Tunnel (public URL):**

```bash
# Server:
tell --web
cloudflared tunnel --url http://localhost:3000
# Cloudflare prints something like https://random-words.trycloudflare.com
```

**C. ngrok:**

```bash
ngrok http 3000
```

For tunnel or reverse-proxy hostnames, set the public hostname explicitly
(e.g. `TELL_ALLOWED_HOSTS=random-words.trycloudflare.com`) so DNS-rebinding
protection does not reject the forwarded `Host` header.

**D. Systemd + reverse proxy (Nginx/Caddy) — always-on:**

`/etc/systemd/system/tell-web.service`:

```ini
[Unit]
Description=Tell Web Sandbox
After=network.target

[Service]
WorkingDirectory=/opt/my-app
Environment=PORT=3000
Environment=TELL_MODEL=g
# Generate once with `openssl rand -hex 32`; clients paste it in the browser prompt.
Environment=TELL_TOKEN=replace-with-generated-token
# Public proxy hostname, required when the browser does not use localhost/IP.
Environment=TELL_ALLOWED_HOSTS=tell.example.com
# Optional: per-pane terminal scrollback budget in chars (default 262144 = 256KB).
Environment=TELL_SCROLLBACK_MAX=262144
ExecStart=/usr/bin/tell --web
Restart=always

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now tell-web
```

Then put Nginx/Caddy in front with a real domain and **TLS**. Exposing a shell on the
public internet without authentication is dangerous — see
[Security notes](#security-notes).

---

## Real-world examples

**Example 1 — Fix a bug from a phone.**

You are away from your desk. Open the tunnel URL, go to the repo tab, search the
failing file, edit it in the browser, then in a pane run:

```bash
npm test
git add -A && git commit -m "fix: offset bug" && git push
```

**Example 2 — Run interactive AI CLIs in panes.**

Give each pane a different engine and let the general chat coordinate:

```bash
# pane 1
codex
# pane 2
opencode
# pane 3
claude-code
# pane 4 (or the chat) — tell-ai
tell -m d "review the current diff"
```

Each pane is a real terminal, so these tools render their full interactive UIs,
spinners, and prompts correctly.

**Example 3 — Keep long tasks alive with tmux.**

Start a build or a test server, detach, and come back later — the PTY session stays
alive even after you close the browser. An idle shell is garbage-collected after
~5 minutes without a connection, but panes running a program (`htop`, `opencode`,
`vim`, background jobs) are kept while the process is detected (Linux procfs);
explicitly closing the pane/tab still kills it immediately. Your scrollback is
saved (budget per pane: `TELL_SCROLLBACK_MAX`, default 256KB):

```bash
tmux new -s build
npm run dev
# Ctrl-b d to detach, close the browser, come back:
tmux attach -t build
```

**Example 4 — Admin an online service end-to-end.**

Edit `nginx.conf`, reload it, watch the log, and restart — all in parallel panes:

```bash
# pane 1
vim /etc/nginx/sites-available/my-site
# pane 2
sudo nginx -t && sudo systemctl reload nginx
# pane 3
tail -f /var/log/nginx/access.log
```

> `sudo` is blocked by the safety guard, so run Nginx under a user that owns the
> config, or run the whole sandbox with the privileges you need.

**Example 5 — Let the AI manage the repo through the chat.**

In the chat: *"run the linters, fix whatever fails, and commit the changes"*. The AI
drafts `<RUN>` commands, you authorize them (or enable Auto-Run), and each command
runs through the sandbox bridge with output fed back to the model.

---

## Execution modes

The chat header controls how AI-requested commands run:

- **Chain Mode** (seeded by `--chain`) — iterate through `<RUN>` steps until
  the final answer, feeding each command's output back to the model.
- **Auto-Run** (seeded by `-y`/`--yes`) — scripts execute immediately.
- **Require Approval** — risky commands show a confirmation card first; safe ones
  follow Auto-Run (run directly when on, confirmation card when off). Combine
  both toggles for "auto the safe, approve the risky". With `--chain`, each
  held command pauses for your approval. Booted with `--require-approval`,
  asking is server-enforced: high-risk commands park on a pending approval
  showing the risk reason instead of being blocked (approve runs the
  server-kept script, skip continues without it). `/api/execute` still blocks
  high-risk outright — asking lives in the chain/chat flow only.
- **No-Exec** (seeded by `--no-exec`) — nothing executes; confirming a command
  just records what would have run and the chain continues with that feedback.

Command output crosses the redaction boundary before it reaches the client or
the next model turn: provider keys and the values in credential-named workspace
files (`.env*`, `*.key`, `*.pem`, `id_*`; bounded scan) appear as `[redacted]`.
This covers glob/loop reads the lexical classifier cannot resolve (`cat sec*`,
`grep -r`). An **explicitly approved** high-risk script is user consent and its
output is shown as executed (the confirm card already carried the risk reason).
Encoding or transforming the value remains the documented limit of the
name-based guard.

Reasoning headers (🧠) are collapsed by default; `--think` starts them expanded
and any manual expand/collapse persists for future messages.

The reply transport has its own toggle in **Settings → Agent Runtime**
(`Stream` / `No Stream`). The client sends `stream: <boolean>` on `/api/tell`
and the server honors it per request; `--stream` only seeds the toggle on the
first visit and stays the fallback when the field is absent. Both modes produce
the same accumulated text — the toggle changes the transport (NDJSON vs one
JSON body), so logs, context and `<RUN>` extraction stay identical.

The navbar notification belongs to the **Agent** button: `!` means a command is
waiting for authorization, and a number is the count of retained Agent Feed
errors. The badge disappears while the Agent view is active. In **Settings →
Appearance & Theme → Custom layout**, the Agent Feed can be docked `Top`,
`Bottom`, `Left`, `Right`, or set to `Hidden`; `Hidden` suppresses the panel
without clearing its lines or the notification, so switching back to a visible
position restores the same log.

Precedence: `No-Exec` > per-command risk gate. These are client-side toggles
whose last choice is remembered in `localStorage` (survives page reloads;
`localStorage` → first-visit only, server flags like `-y`/`--no-exec` seed the
default); high-risk commands (`sudo`, `rm -rf`, `curl|sh`, …) are blocked
server-side unless the server booted with `--require-approval`, which parks
them on a pending approval instead — see [Security notes](#security-notes).

---

## Server-side chain (`/api/chain`)

In Chain Mode the App submits to `/api/chain` instead of looping in the
browser: the model loop (up to 8 model turns — every turn spends one round,
command, delegation and final answer alike; the sandbox cap stays 8 by
design even when the CLI forwarded a bigger `--max-chain-steps`, which
clamps down instead of failing the boot), the pending script and the approval
state all stay on the server. The client renders the sequenced events and
answers approvals by decision id; the local loop remains as the offline
fallback, and `/api/tell`, `/api/execute` and `/api/risk-check` stay stable
beside the chain routes.

A completion with empty visible text and no visible event content fails
the run (`Model error: empty response`). The store enforces this rule in
`completeRun`. Every completion path funnels through that one method.
A run with a denial explanation or an executed command completes normally.

When a turn ends after commands or delegations with empty visible
text, the server asks once for the final visible answer before
completing. Every completion exit uses this same finish path: no
script, denial, delegation refused (foreground and background), and
the cap. If that ask also comes back empty and no denial or
delegation record is visible, the run fails instead of completing
empty after work.

The local fallback is not a second implementation: it runs on the core's
primitive loop (`run_primitive_loop`, browser entry of `@tell-ai/core`) with
an injected turn that talks to this server — the round cap, the feedback
wording, the fail-closed stops and the feedback-card vocabulary are the
core's, so the browser fallback and the server chain speak one protocol. The
provider keys stay on the server either way: the browser never calls a
model directly.

- `POST /api/chain` — same payload shape as `/api/tell` (`messages`,
  `modelAlias?`, `systemPrompt?`, same limits). Answers with the run snapshot:
  `{runId, status, version, rounds, text, events, pending}`. `pending` carries
  only `{decisionId, script, expectedVersion}` for display — the script is
  server-kept — plus an optional `risk` reason when the script is high-risk
  and the server booted with `--require-approval` (the confirm card shows it;
  safe pendings omit the line).
- `GET /api/chain/:runId` — replays the event sequence (`seq` is monotonic,
  so clients render incrementally). Unknown ids and TTL-expired runs (15 min
  idle) read as 404; a restart drops every run.
- `POST /api/chain/:runId/confirm` — `{decisionId|approvalId,
  expectedVersion, decision: 'approve'|'skip'}`. Any `script`/`command`/`path`
  field is rejected with 400 before any state transition. Retrying the same
  decision id with the same verdict replays the stored result without
  re-executing; a different verdict, a stale `expectedVersion` or an unknown
  id is 409; high-risk scripts and `--no-exec` answer 403 without executing
  (without `--require-approval`: with the flag, high-risk parks on a pending
  approval instead and approve runs the server-kept script);
  a cancel that lands mid-flight wins and the run stays cancelled.
- `POST /api/chain/:runId/cancel` — invalidates the run and its pending
  approval (idempotent). It also aborts the in-flight execution token. The
  core executor then kills the whole process group at once. An approved long
  command stops now; it does not run to its timeout. No event follows the
  `cancelled` event.

Robustness rules (task_081): The server runs at most two commands at the same time. All execution paths use the same counter. A command stops at the counter. The server gives the command a busy error. The run keeps the error record. A script with more than 65536 characters does not run. The server records a denied event. The event text gives the limit. The model gets the same text. The model can send a shorter command. A run keeps its final status. A completed run does not become running again. The TTL does not delete a run with a confirm in flight. The server deletes the run after the confirm ends. Each run has one completed event. A failed final call fails the run. The client can read the failed run with GET.

`no-exec` denies carry `reason: 'disabled'` with `source: '--no-exec'`
(never `reason: 'no-exec'`). An edited command in the confirm card never
enters the server confirm path: the client cancels the run and executes
locally instead — and the client No-Exec toggle cancels the run rather than
approving it.

The confirm gate is the pure core validator `validate_chain_decision_payload`
(`packages/core/src/chain-decision.ts`) — see [core/chain-decision.md](core/chain-decision.md).
The loop wording, project scan, path checks and risk base come from the core
([core/loop-feedback.md](core/loop-feedback.md),
[core/project-context.md](core/project-context.md),
[core/paths.md](core/paths.md), [core/risk.md](core/risk.md)).

---

## Session persistence (`.tell/`)

Everything auto-saves to a hidden folder in the working directory:

```
.tell/session.json                 # current state (atomic writes, debounced ~1.5s)
.tell/history/<timestamp>.json     # snapshots ("Snapshot Now" button in Settings)
.tell/latest -> history/...        # symlink to the most recent snapshot
```

Restored on your next visit: chat messages, selected model, system prompt, terminal
tabs/panes and their scrollback. The server additionally tracks:

- **Keys used** — provider names only, **never the actual key values**.
- **Files changed** — files edited via the browser editor plus `git status --porcelain`
  collected at snapshot time.
- **Usage stats** — commands run, AI turns, snapshots.

The *Session & History* panel in Settings shows stats, keys, changed files, and the
history list.

---

## Authentication (`TELL_TOKEN`)

The workspace `.env` is ignored unless `TELL_TRUST_WORKSPACE_ENV=true` is set
before startup. Only enable this for a trusted workspace: otherwise a cloned
repository could redirect provider URLs or change security-sensitive settings.

By default the sandbox binds to `127.0.0.1` (localhost only) and needs no
authentication. To make it reachable from other devices, expose the port
explicitly **and** protect it with a token:

```bash
# 1. Generate a strong token
openssl rand -hex 32
# or, without openssl:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 2. Start the sandbox with it (bind on all interfaces)
TELL_TOKEN=<generated-token> tell --web --host 0.0.0.0
```

With `TELL_TOKEN` set:

- Every `/api/*` endpoint requires `Authorization: Bearer <token>`.
  Only `GET /api/auth/status` (tells the login page whether a token is
  needed) and `POST /api/auth/verify` (checks the token) are public —
  `GET /api/config` also requires auth so it can't leak `cwd`/model info.
- The terminal WebSocket requires the same token (`?token=` on the upgrade
  request) and only accepts same-origin connections. Public tunnel/proxy
  hostnames must be listed in `TELL_ALLOWED_HOSTS`; `localhost` and IP literals
  are accepted by default.
- The command bridge enforces limits even with a valid token: 10 commands/min
  per IP, max 2 concurrent commands, 200 KB output truncation (explicit
  `[truncated]` marker), per-command timeout (`--exec-timeout`, default 120 s).
  `tell --web` forwards resolved runtime limits to the sandbox
  (`--max-chain-steps`, `--max-buffer-bytes`, `--context-chars`,
  `--stdin-timeout-ms`, `--exec-timeout`; explicit CLI flags/env win over
  tellrc, absent layers keep server defaults): the exec buffer and the
  server-side chain round cap (clamped to the core `1..8` contract, notice
  reports the effective cap; the sandbox cap stays 8 even when a bigger
  `--max-chain-steps` arrives — accepted divergence, the CLI owns higher
  caps) follow the override, `/api/config` exposes them
  under `limits`, and `/api/chain` + approval state stay server-side — the
  browser never runs a second loop. `--stdin-max-bytes`/`--output-max-bytes`
  are CLI-only (the web has no stdin; delivered output uses the local
  200 KB cap). Custom system text crosses fully resolved (`tell --web`
  composes top-level system, `--system-file` and profile data into one
  text); the sandbox never receives a path, and
  `tell -w --cwd /other --system-file ./SYS.md` reads `./SYS.md` from the
  CLI working directory — `--cwd` only sets the sandbox directory; pass
  `--system-file /other/SYS.md` for the other file. In task mode the sandbox
  reads the saved `main.txt` and never writes task context into it (the CLI
  owns the task context); `--task-reset` wipes `main.txt` plus every
  `delegate-NNN.txt`/`subtask-NNN.txt` record through the core task store.

**Logging in from the browser:** open the page and a dedicated login screen
asks for the token (animated Tell logo included). The main environment —
chat, files, terminal — only loads after a successful login. The token is
never written to `localStorage`, `sessionStorage` or cookies. REST requests
send it in the `Authorization` header; the terminal WebSocket carries it in
the upgrade query string, so avoid exposing query strings in proxy logs.

- Wrong or rotated token? The login shows a generic `Invalid token` — just
  paste the correct one. After 3 failures the form waits 5 s (30 s after 5),
  and the server blocks the IP with `429` after 5 attempts in 15 minutes.
- To log out: click **Sair** in the top bar (wipes the token from memory and
  returns to the login screen). Any `401` mid-session (rotated token) does
  the same automatically.
- `curl`/API clients: `-H "Authorization: Bearer <token>"`.

> `TELL_TOKEN` also blocks read/write access to secret-looking files
> independently: `.env*`, `.tell/**`, `.git/**`, `*.key` and `*.pem` always
> answer `403`, even for authenticated clients.

---

## Security notes

- **It is a shell in a browser.** Anyone who reaches the port can run commands as the
  user running `tell-web`. By default the server listens only on `127.0.0.1`;
  use `--host 0.0.0.0` (plus `TELL_TOKEN`) only when you really need remote
  access, and keep TLS in front (reverse proxy or tunnel). See
  [Authentication](#authentication-tell_token).
- **High-risk and obfuscated commands are blocked** by the sandbox guard (the
  core owner `assess_base_risk(script, 'strict')`): `sudo`,
  `rm -rf`, writes to system paths (`/etc`, `/boot`, `/usr`), network clients
  (`curl`, `wget`, `ssh`), `printenv`, shell `-c`, crontab manipulation, `mkfs`,
  `dd of=`, interpreter eval (`python/node/deno/bun/perl/ruby/php/lua
  -c/-e/-r/--eval`), `env`-launched
  commands, `base64 -d` payloads, shell expansion (`${…}`, `$(…)`, backticks
  with pipes), and credential-file reads (`cat .env`, tokens, keys,
  `.git/**`, `.tell/**` — the same rule the CLI enforces via confirmation).
  This is a heuristic, not a security boundary — treat it as
  best-effort.
- **Sensitive files are never served** through the file API (`.env*`, `.tell/`,
  `.git/`, `*.key`, `*.pem`) and cannot be overwritten via the editor API.
  The deny applies to the lexical name before existence is checked, so a
  missing `absent.key` answers `403` exactly like a present one (no oracle).
- **The static layer never serves `.tell/`.** The server answers `404` for a
  `.tell` path in dev mode and in production. A valid token does not change
  the answer. The Vite dev server also denies `**/.tell/**`. Encoded paths
  get the same deny. Legitimate files and the SPA index keep serving.
- **A child approval waits in the run snapshot.** The snapshot field
  `childPending` shows the script, the risk reason, and the escalation
  justification. The client holds one `GET /api/chain/:runId` request
  while the run advances. The server answers when the run changes. The
  card shows at once. A request with no `wait` value gets the snapshot
  at once. A short proxy timeout can sever the held request. The client
  asks again. Set the proxy timeout above 20 seconds when you can. After
  15 minutes with no answer, the client stops asking. One confirm route
  answers the child card and the parent card.
- **The model list shows the custom endpoint.** With `CUSTOM_BASE_URL`
  and `CUSTOM_API_KEY` set, the list adds one entry per endpoint model.
  Each entry selects `custom:<model>`. The same specs work in the CLI.
  A down endpoint does not hide the built-in models.
- **One approval authorizes an escalated script.** An escalation parks once,
  with or without `--require-approval`. Approve executes the server-kept
  script one time. Skip continues the run. A forbidden script never parks.
- **A delegation refusal names the cause.** The cause can be a busy server,
  `--no-exec`, a spent delegation budget, or an empty objective. A retry of
  a delegate confirm returns the stored terminal result. A client
  disconnect does not delete the decision.
- **API keys come from the environment** (`OPENAI_API_KEY`, etc.). The sandbox never
  stores key values — only the provider names you used. The server captures
  provider configuration in memory and purges credential/loader variables from
  its own environment; commands and PTY panes receive a scrubbed child
  environment without provider keys, `TELL_TOKEN`, or process-loader variables.
- **Abuse limits are built in**: 1 MB request body cap (HTTP 413), rate limits on
  the AI chat and command bridge (10/min per IP), a 16 KB terminal WebSocket
  frame cap, at most 8 clients per pane, and a maximum of 12 concurrent PTY
  sessions (extra connections are rejected).
- For untrusted or adversarial use, run the sandbox **inside a container or VM**
  (see below) so damage is contained.

**Docker (quick isolation):**

```bash
docker run --rm -it -p 3000:3000 \
  -e OPENAI_API_KEY=$OPENAI_API_KEY \
  -e TELL_TOKEN=$(openssl rand -hex 32) \
  -v $PWD:/workspace \
  -w /workspace \
  node:22 bash -c "npm i -g --ignore-scripts=false tell-ai @tell-ai/web && tell --web"
```

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| `403 Forbidden: Host is not allowed` | A tunnel or reverse proxy forwards a public hostname. Add it to `TELL_ALLOWED_HOSTS` and restart the server. |
| `401 Unauthorized` / login screen keeps rejecting | The server runs with `TELL_TOKEN`. Paste the exact value into the login form (nothing is stored — a stale token can't linger; just retype). After too many tries wait 15 min (`429` + `Retry-After`). |
| `Failed to load native module: pty.node` | `node-pty` is a native module. Run `npm rebuild node-pty` (from `packages/web`) or install build tools (`python3`, `make`, `g++`). |
| Port already in use | Set another port: `PORT=3100 tell --web` |
| Wrong model | Set `TELL_MODEL` (e.g. `TELL_MODEL=g tell --web`) or pick the model in the chat header. |
| Terminal looks blank / no prompt | Refresh the page; the PTY reconnects. Check the `.tell/` scrollback restore if a session exists. |
| `tell: command not found` for `tell-web` | Install the web server: `npm i -g --ignore-scripts=false @tell-ai/web` (`--ignore-scripts=false` so `node-pty` builds). |
| Session not restored | The server must run from the same working directory (`.tell/` lives there). |
