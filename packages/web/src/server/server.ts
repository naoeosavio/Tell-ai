import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  acquire_task_run,
  assess_base_risk,
  assert_task_resettable,
  build_project_context,
  build_sdk_config_from_env,
  create_base_risk_port,
  canonical_path,
  canonical_write_path,
  chain_limit_notice,
  collect_exec_secrets,
  FINAL_ANSWER_INSTRUCTION,
  find_repo_root,
  format_child_project_context,
  format_escalation_request,
  extract_escalation_justification,
  needs_final_answer,
  new_task_run_id,
  is_delegation_record_header,
  create_cancellation_token,
  create_delegation_runner,
  create_node_executor,
  create_pending_approvals,
  compose_custom_system,
  DEFAULT_CONTEXT_MAX_CHARS,
  SYSTEM_FILE_MAX_BYTES,
  DEFAULT_EXEC_TIMEOUT_MS,
  DELEGATION_SUMMARY_MAX_CHARS,
  DELEGATION_MAX_ROUNDS,
  delegation_budget_notice,
  EXEC_CANCELLED_EXIT_CODE,
  EXIT_CONFIG_ERROR,
  extract_delegation,
  HOST_DEFAULT_MODEL,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_OUTPUT_MAX_BYTES,
  format_command_skipped,
  format_ignored_command,
  has_lexical_target,
  is_path_inside_base,
  init_task_context,
  read_task_context,
  read_task_origin_cwd,
  record_task_origin_cwd,
  release_task_run,
  reserve_task_dir,
  resolve_path_token,
  resolve_task_value,
  wipe_task_dir,
  missing_vendor_key,
  resolve_max_delegations,
  strip_delegation_tags,
  truncate_output,
  type ApprovalPort,
  type CancellationToken,
  type DelegationRunner,
  type PendingApproval,
  type PendingApprovals,
  validate_chain_decision_payload,
} from '@tell-ai/core';
import {
  create_ask_ai,
  extract_runs,
  get_model,
  list_custom_models,
  MODELS,
  resolve_model_spec,
  strip_run_tags,
  strip_think_tags,
} from '@tell-ai/sdk';
import { generateText } from 'ai';
import { config as loadEnv } from 'dotenv';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { type ChatStreamEvent, encode_chat_stream_event } from '../shared/chat-stream';
import {
  build_chain_command_record,
  can_start_chain_execution,
  type ChainExecutionCounter,
  classify_web_script,
  decide_chain_gate,
  extract_run_scripts,
  format_extras_instruction,
  is_web_blocked_script,
  release_chain_execution,
  reserve_chain_execution,
} from './chain-runtime';
import {
  CHAIN_MAX_ROUNDS,
  CHAIN_MAX_RUNS,
  CHAIN_MAX_TEXT_CHARS,
  CHAIN_TTL_MS,
  CHAIN_WAIT_MAX_SECONDS,
  EMPTY_RESPONSE_MESSAGE,
  type ChainConfirmError,
  type ChainRunSnapshot,
  createChainStore,
} from './chain-store';
import { is_loopback_host, parseCliArgs, printHelp, resolveAssetMode } from './cli-args';
import { buildSystemPrompt } from './context-builder';
import { CREDENTIAL_CHECK_BYTES, create_credential_guard, read_file_head } from './credentials';
import {
  authFailureMessage,
  createRateLimiter,
  isAllowedHost,
  isAllowedOrigin,
  isSensitiveRelPath,
  isValidTokenInput,
  normalizeApiPath,
  resolveStreamMode,
  validateTellPayload,
} from './guards';
import { attachTerminalServer, getScrollback } from './pty';
import { configureScrollbackMax } from './pty-policy';
import {
  createSnapshot,
  emptySession,
  listGitChanges,
  listHistory,
  loadSession,
  saveSession,
  type TellSession,
} from './session';

/** Single executor for the sandbox: the core owns shell/timeout/cap and kills the process group. */
const core_execute = create_node_executor();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

// CLI args: --cwd <path>, --prompt <text>, -m/--model, --port <n>, --chain, -y/--yes, --no-exec
const cliArgs = parseCliArgs(process.argv.slice(2), process.cwd());
if (cliArgs.help) {
  printHelp();
  process.exit(0);
}
if (cliArgs.error !== undefined) {
  // A flag conflict is a boot error, never a silent deny.
  console.error(cliArgs.error);
  process.exit(EXIT_CONFIG_ERROR);
}
if (!fs.existsSync(cliArgs.cwd) || !fs.statSync(cliArgs.cwd).isDirectory()) {
  console.error(`Error: --cwd "${cliArgs.cwd}" does not exist or is not a directory.`);
  process.exit(1);
}
const CWD = fs.realpathSync(cliArgs.cwd);
// The child gate gets one root: a `cd` inside it is medium, so the delegated
// child can use it. Parent routes keep their class and pass no root.
const REPO_ROOT = find_repo_root(CWD);
const ENV_PATH = path.join(CWD, '.env');
if (process.env['TELL_TRUST_WORKSPACE_ENV'] === 'true') {
  try {
    const envStat = fs.lstatSync(ENV_PATH);
    if (envStat.isSymbolicLink() || !envStat.isFile()) throw new Error('not a regular file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`Error: --cwd .env must be a regular file inside the workspace.`);
      process.exit(1);
    }
  }
  loadEnv({ path: ENV_PATH, quiet: true });
}
const INITIAL_PROMPT = cliArgs.initialPrompt;
const AUTO_EXECUTE = cliArgs.autoExecute;
const NO_EXEC = cliArgs.noExec;
const DEFAULT_MODEL = (cliArgs.model || process.env['TELL_MODEL'] || HOST_DEFAULT_MODEL.web).trim();
const CHAIN = cliArgs.chain;
const YES = cliArgs.yes;
const REQUIRE_APPROVAL = cliArgs.requireApproval;
const STREAM = cliArgs.stream;
const THINK = cliArgs.think;
const PORT = cliArgs.port ?? Number(process.env['PORT'] || 3000);
const HOST = cliArgs.host || '127.0.0.1';
const EXEC_TIMEOUT_MS = cliArgs.execTimeout ?? DEFAULT_EXEC_TIMEOUT_MS;
const FORWARDED_PROFILE = cliArgs.profile?.trim() || undefined;
const FORWARDED_TEMPERATURE = cliArgs.temperature;
const FORWARDED_LIMITS = {
  ...(cliArgs.maxChainSteps !== undefined ? { maxChainSteps: cliArgs.maxChainSteps } : {}),
  ...(cliArgs.maxBufferBytes !== undefined ? { maxBufferBytes: cliArgs.maxBufferBytes } : {}),
  ...(cliArgs.outputMaxBytes !== undefined ? { outputMaxBytes: cliArgs.outputMaxBytes } : {}),
  ...(cliArgs.contextChars !== undefined ? { contextChars: cliArgs.contextChars } : {}),
  ...(cliArgs.stdinTimeoutMs !== undefined ? { stdinTimeoutMs: cliArgs.stdinTimeoutMs } : {}),
  ...(cliArgs.maxDelegations !== undefined ? { maxDelegations: cliArgs.maxDelegations } : {}),
  ...(cliArgs.delegationRepostChars !== undefined ? { delegationRepostChars: cliArgs.delegationRepostChars } : {}),
  ...(cliArgs.delegationMaxRounds !== undefined ? { delegationMaxRounds: cliArgs.delegationMaxRounds } : {}),
} as {
  maxChainSteps?: number;
  maxBufferBytes?: number;
  outputMaxBytes?: number;
  contextChars?: number;
  stdinTimeoutMs?: number;
  maxDelegations?: number;
  delegationRepostChars?: number;
  delegationMaxRounds?: number;
};

// ---------------------------------------------------------------------------
// Task mode (`-t/--task`). The CLI forwards the same raw value, so both hosts
// resolve the identical `task-NNN-name` id from the same prompt and cwd. The
// task context (`main.txt`) is owned by the CLI; this host reads it as the
// prior context and only creates the anchor when the task is new.
// ---------------------------------------------------------------------------

/** Root of every saved context and task (`~/.ai/tell_context`). */
const CONTEXT_DIR = path.join(os.homedir(), '.ai', 'tell_context');

/** Effective context cap for the task section (`--context-chars` wins). */
const TASK_CONTEXT_MAX_CHARS = FORWARDED_LIMITS.contextChars ?? DEFAULT_CONTEXT_MAX_CHARS;

/** A resolved task pointer for this server (undefined when task mode is off). */
type HostTask = {
  /** The task id (`task-NNN-name`). */
  id: string;
  /** The task directory (`~/.ai/tell_context/<id>`). */
  dir: string;
  /** The task context file (`~/.ai/tell_context/<id>/main.txt`). */
  file: string;
  /** True when the id already existed (a resume, not a create). */
  resumed: boolean;
};

/** Task-id listing, claim, read, reset and release all come from the core
 * store (`@tell-ai/core`): a directory counts as an id (F6), the claim is an
 * atomic mkdir (F4), a new task without a prompt fails closed (F5), and a
 * full wipe takes the child records with it (F3). The task context file
 * itself (`main.txt`) stays CLI-owned (A4): this host only seeds it. */
/** This boot's run id: names its live-run lock in the task directory. */
const TASK_RUN_ID = new_task_run_id();

/** The task for this server, or undefined when the sandbox runs without `-t`. */
const TASK = ((): HostTask | undefined => {
  if (cliArgs.task === undefined) return undefined;
  try {
    const value = resolve_task_value(cliArgs.task, INITIAL_PROMPT ?? '', CWD, CONTEXT_DIR);
    // A new id claims its directory atomically here; a resume keeps whatever
    // the CLI host (or another server run) already saved.
    const pointer = value.resumed ? value : reserve_task_dir(CONTEXT_DIR, value.reference, value.name);
    if (cliArgs.taskReset) {
      // The reset refuses while a live run holds the task (CONC-2): the
      // guard throws with the holder run id, and the catch below exits.
      assert_task_resettable(pointer);
      // Full wipe: main.txt AND every child record go; the directory and the
      // history entries stay (the CLI `-t %id -n` wording).
      wipe_task_dir(pointer);
      init_task_context(pointer);
      // The reset re-anchors the task to this sandbox cwd (PATH-3).
      record_task_origin_cwd(pointer, CWD);
    } else if (!pointer.resumed) {
      // Seed the anchor so a CLI run resumes this task instead of
      // re-allocating the number while the sandbox is still empty.
      init_task_context(pointer);
      record_task_origin_cwd(pointer, CWD);
    } else {
      // An existing task keeps its saved context. Record a missing origin
      // (legacy task) and warn when this sandbox resumes a task created
      // in another directory (PATH-3); approvals still gate execution.
      const origin_cwd = read_task_origin_cwd(pointer);
      if (origin_cwd === null) {
        record_task_origin_cwd(pointer, CWD);
      } else if (origin_cwd !== CWD) {
        console.error(
          `Warning: task ${pointer.id} was created in a different working directory (${origin_cwd}); this session continues it here. Approvals still gate every command.`,
        );
      } else {
        // Same cwd as the origin: nothing to warn about.
      }
    }
    // Hold the task for the server lifetime: a CLI `-n` against this sandbox
    // reads the same lock and refuses instead of wiping under the server.
    acquire_task_run(pointer, TASK_RUN_ID);
    return { id: pointer.id, dir: pointer.dir, file: pointer.file, resumed: pointer.resumed };
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(EXIT_CONFIG_ERROR);
  }
})();

/** Default internal exec buffer in bytes (owned by `@tell-ai/core`). */
const EXEC_DEFAULT_MAX_BUFFER =
  DEFAULT_MAX_BUFFER_BYTES; /** Effective exec buffer: the forwarded CLI override wins, default otherwise. */
const EXEC_MAX_BUFFER = FORWARDED_LIMITS.maxBufferBytes ?? EXEC_DEFAULT_MAX_BUFFER;
/**
 * Effective delivered output cap in bytes. The number and the truncation
 * (`truncate_output`, byte budget plus the core marker) belong to
 * `@tell-ai/core`; the forwarded CLI override wins, default otherwise.
 */
const EXEC_OUTPUT_MAX_BYTES = FORWARDED_LIMITS.outputMaxBytes ?? DEFAULT_OUTPUT_MAX_BYTES;

/** Combines and caps one executed result exactly like the core owner does. */
function cap_execution_output(stdout: string, stderr: string): string {
  return truncate_output(`${stdout}${stderr}`, EXEC_OUTPUT_MAX_BYTES);
}
/**
 * Effective chain round cap: the forwarded CLI override wins, clamped to the
 * server `1..CHAIN_MAX_ROUNDS` contract. The CLI accepts up to
 * `MAX_CHAIN_STEPS` (128) rounds, but the sandbox keeps the historical cap of
 * 8 — larger forwarded values clamp down here instead of failing the boot.
 * Only the number is overridden — the loop and approval state machine stay in
 * the core-owned chain store.
 */
const CHAIN_ROUND_CAP = Math.min(
  CHAIN_MAX_ROUNDS,
  Math.max(1, Math.floor(FORWARDED_LIMITS.maxChainSteps ?? CHAIN_MAX_ROUNDS)),
);
/** Fixed delegation budget (2 when the chain has ≥2 rounds, else 0; `--max-delegations` wins). */
const DELEGATION_BUDGET = resolve_max_delegations(CHAIN_ROUND_CAP, FORWARDED_LIMITS.maxDelegations);
/** Delegation repost target (goal, not cap; `--delegation-repost` wins). */
const DELEGATION_REPOST_TARGET = FORWARDED_LIMITS.delegationRepostChars ?? DELEGATION_SUMMARY_MAX_CHARS;
/** Delegation round cap (`--delegation-max-rounds` wins). */
const DELEGATION_ROUND_CAP = FORWARDED_LIMITS.delegationMaxRounds ?? DELEGATION_MAX_ROUNDS;

/** Forwarded custom instructions (CLI-resolved tellrc system, 64 KB cap, non-secret). */
function load_forwarded_system_text(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try {
    const stat = fs.statSync(file);
    // The cap is the core constant (D9) — the same 64 KB the CLI file gate applies.
    if (!stat.isFile() || stat.size > SYSTEM_FILE_MAX_BYTES) return undefined;
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes('\0')) return undefined;
    const trimmed = text.trim();
    return trimmed || undefined;
  } catch {
    return undefined;
  }
}
const FORWARDED_SYSTEM_TEXT = load_forwarded_system_text(cliArgs.systemFile);

/** Composes forwarded custom instructions before the built project prompt (safety stays last in the base). */
function compose_forwarded_system(base: string): string {
  if (!FORWARDED_SYSTEM_TEXT) return base;
  return compose_custom_system(FORWARDED_SYSTEM_TEXT, base);
}

/** Host-owned task block appended after the SDK prompt (task mode only). */
function task_system_section(task: HostTask): string {
  const prior = read_task_context(task, TASK_CONTEXT_MAX_CHARS);
  const head = `\n\nTask mode (${task.id}): this session is one task with a saved context. Keep the context small; delegate research and builds instead of restating history.`;
  return prior === '' ? head : `${head}\n\nTask context so far:\n${prior}`;
}

/**
 * Builds the effective system prompt for this host.
 *
 * Delegation sections exist only in task mode: without `-t` the run keeps the
 * baseline prompt (commit 09269bb) and the tags are inert.
 *
 * @returns The project context, the SDK protocol and the task section.
 */
function build_effective_system(): string {
  const base = compose_forwarded_system(buildSystemPrompt(CWD, TASK === undefined ? undefined : 'both'));
  return TASK === undefined ? base : `${base}${task_system_section(TASK)}`;
}
const TELL_TOKEN = process.env['TELL_TOKEN'] || '';
const ALLOWED_HOSTS = new Set(
  (process.env['TELL_ALLOWED_HOSTS'] || '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean),
);
if (!['0.0.0.0', '::', '[::]'].includes(HOST.toLowerCase())) ALLOWED_HOSTS.add(HOST.toLowerCase());
configureScrollbackMax(Number(process.env['TELL_SCROLLBACK_MAX']) || undefined);

// API keys / base URLs are injected into the SDK (it never reads
// process.env). The mapping is owned by `@tell-ai/core` — the server uses the
// synchronous builder (no token files, the fallback the CLI keeps) so the
// boot stays a plain module evaluation. Invalid `CUSTOM_API`/`CUSTOM_HEADERS`
// throw here, failing the boot.
const SDK_CONFIG = build_sdk_config_from_env(process.env);
// Redaction sources the process knew at boot: provider keys and scrubbed
// environment values. The credential guard adds the workspace file values
// and keeps them, so a rename cannot remove a value from the mask set.
const BASE_SERVER_SECRETS = [
  ...collect_exec_secrets(process.env),
  ...Object.values(SDK_CONFIG.keys ?? {}).filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  ),
];
const credential_guard = create_credential_guard({ cwd: CWD, base_secrets: BASE_SERVER_SECRETS });

/**
 * Masks known secrets and credential-file values in command/delegation output.
 *
 * The lexical sensitive-file rule is a speed bump: `cat .en?`, `for f in .*`,
 * `cat sec*` and `grep -r` reach the files without naming them. The guard
 * keeps every value that the server saw in a credential-named file, also
 * after a rename. It also masks the base64 and hexadecimal forms. Every
 * output that can carry model-facing or client-facing text uses this
 * boundary.
 *
 * @param text - Command output, record or feedback text.
 * @returns The text with known secret values replaced by `[redacted]`.
 */
function serverRedact(text: string): string {
  return credential_guard.redact(text);
}

/**
 * Runs one command after a credential scan.
 *
 * The scan runs before the script, so a value that the script renames stays
 * in the mask set for this output and the next outputs.
 *
 * @param exec_options - Script, working directory, timeout and output cap.
 * @returns The executor result with raw output.
 */
async function run_guarded_execute(
  exec_options: Parameters<typeof core_execute>[0],
): Promise<Awaited<ReturnType<typeof core_execute>>> {
  credential_guard.refresh();
  return core_execute(exec_options);
}
const RETAINED_SERVER_ENV = new Set([
  'COLORTERM',
  'FORCE_COLOR',
  'HOME',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LOGNAME',
  'NODE_ENV',
  'NO_COLOR',
  'PATH',
  'PORT',
  'SHELL',
  'TELL_ALLOWED_HOSTS',
  'TELL_MODEL',
  'TELL_SCROLLBACK_MAX',
  'TERM',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'USER',
]);

for (const name of Object.keys(process.env)) {
  if (!RETAINED_SERVER_ENV.has(name)) delete process.env[name];
}

const EXEC_MAX_CONCURRENCY = 2;
// Poll fallback for parked delegate waits (notify() wakes immediately on
// state change; the timeout only re-checks). Local to this server like the
// concurrency cap above — not a runtime limit, so it stays out of the core
// owner (which pins the exec/buffer/output literals).
const DELEGATE_WAIT_POLL_MS = 30_000;
// Feedback tail fed back to the model after a chain command (mirrors the
// App `FEEDBACK_OUTPUT_LIMIT`: huge outputs must not explode the context).
const CHAIN_FEEDBACK_TAIL_CHARS = 4 * 1024;
// (Chain-limit notice is the core `chain_limit_notice(CHAIN_ROUND_CAP)` so it
// reflects the effective cap, not just the default.)
const executeRateLimit = createRateLimiter({ max: 10, windowMs: 60_000 });
const delegateRateLimit = createRateLimiter({ max: 10, windowMs: 60_000 });
const tellRateLimit = createRateLimiter({ max: 10, windowMs: 60_000 });
const chainRateLimit = createRateLimiter({ max: 10, windowMs: 60_000 });
// Replay polls (WEB-4) read far more often than mutations; a shared budget
// would starve the confirm that answers the park. Reads get their own cap.
const chainGetRateLimit = createRateLimiter({ max: 60, windowMs: 60_000 });
const apiRateLimit = createRateLimiter({ max: 120, windowMs: 60_000 });
// Server-side chain runs: the pending script lives here, never in the client.
const chainStore = createChainStore(); // Model + system per run (kept beside the store so confirms resume context).
// Entries die with their run: every terminal snapshot drops its continuation,
// so idle/expired runs never accumulate beside the TTL-reaped store. The
// delegation runner is cached here too, so the parent's delegation budget
// (`max_delegations_for_chain`) spans the whole run instead of resetting on
// every delegation.
const chainContinuations = new Map<
  string,
  {
    modelSpec: string;
    system: string;
    delegationRunner?: DelegationRunner;
    escalated?: Set<string>;
    /** Aborts the in-flight model call when the run is cancelled (EXEC-2). */
    modelController?: AbortController;
  }
>();

/**
 * Pending child approvals (v2 nested): composite key to runId + resolver.
 *
 * The key is `child_resolver_key(runId, decisionId)`. The run id namespaces
 * the decision id, so a confirm never resolves a waiter of another run.
 * The chain `advanceChainRun` blocks on the promise while the client answers
 * via `POST /api/chain/:runId/confirm`. Restart drops the map (fail-closed,
 * never resumed blindly); TTL/cancel resolve outstanding waits as denied.
 */
const childResolvers = new Map<
  string,
  { runId: string; resolve: (verdict: 'approved' | 'denied' | 'skipped') => void }
>();

/**
 * In-flight execution tokens per chain run (WEB-5, task_078).
 *
 * Each approved execution gets a fresh token from `create_cancellation_token`.
 * `begin_chain_exec_token` registers the token for its run and `end` removes
 * it in a `finally`, so no token leaks into the next decision of the run.
 * `cancel_chain_exec_tokens` aborts every live token of the run; the core
 * executor then kills the whole process group. The store stays the logical
 * truth (`cancelled`); the token abort is only the physical kill.
 */
const chainExecTokens = new Map<string, Set<ReturnType<typeof create_cancellation_token>>>();

/**
 * Every live execution token of this process (chain + stateless execute).
 *
 * `begin_chain_exec_token` and the stateless `/api/execute` register here;
 * deregistration happens in their `finally` paths. The shutdown signals
 * below cancel the whole set so no detached child group outlives the server.
 */
const liveExecTokens = new Set<ReturnType<typeof create_cancellation_token>>();

/**
 * Creates and registers one execution token for a chain run.
 *
 * @param runId - Run that owns the execution.
 * @returns The token and its `end` deregistration (call `end` in a `finally`).
 */
function begin_chain_exec_token(runId: string): {
  token: ReturnType<typeof create_cancellation_token>;
  end: () => void;
} {
  const token = create_cancellation_token();
  const live = chainExecTokens.get(runId) ?? new Set<typeof token>();
  live.add(token);
  liveExecTokens.add(token);
  chainExecTokens.set(runId, live);
  return {
    token,
    end: () => {
      liveExecTokens.delete(token);
      live.delete(token);
      if (live.size === 0) {
        chainExecTokens.delete(runId);
      } else {
        // Other executions of this run are still live — keep the entry.
      }
    },
  };
}

/**
 * Aborts every in-flight execution token of a chain run (physical kill).
 *
 * @param runId - Run whose executions must stop now.
 */
function cancel_chain_exec_tokens(runId: string): void {
  const live = chainExecTokens.get(runId);
  if (live === undefined) {
    // Nothing in flight — no process to kill.
  } else {
    for (const token of [...live]) {
      token.cancel();
    }
  }
}

/**
 * Map key for one child wait. The run id namespaces the decision id.
 *
 * @param runId - Run that owns the wait.
 * @param decisionId - Decision id of the wait.
 * @returns The composite key `runId:decisionId`.
 */
function child_resolver_key(runId: string, decisionId: string): string {
  return `${runId}:${decisionId}`;
}

/**
 * Resolves outstanding child waits for a run as denied (cancel/TTL/terminal).
 *
 * @param runId - Run whose child waits must unblock without execution.
 */
function resolveChildResolversDenied(runId: string): void {
  for (const [resolver_key, entry] of [...childResolvers]) {
    if (entry.runId === runId) {
      childResolvers.delete(resolver_key);
      entry.resolve('denied');
    }
  }
}

/**
 * Stateless delegate tasks (v2 nested for the browser local loop).
 *
 * One task per `POST /api/delegate` build without `-y`: the background owns
 * the delegation, the client learns each child script via `awaiting` and
 * answers via `POST /api/delegate/:decisionId/confirm`. Restart drops the map
 * (fail-closed); TTL resolves outstanding waits as denied. `shortcut: one
 * task holds exactly one delegation; confirm blocks until the next pause or
 * the summary, so the browser needs no GET to poll.`
 */
type DelegateDecisionResult =
  | { status: 'awaiting_approval'; decisionId: string; script: string; risk?: string; escalation?: string }
  | { record: string }
  | { error: string; httpStatus: number };

/**
 * Builds the 202 awaiting payload for one parked delegate (APPR-3).
 *
 * The card shows the same risk line as a chain pending: the assessment
 * `reason (category)` when the runtime sent one, plus the model
 * escalation justification as its own field.
 *
 * @param open - Parked approval from the pending-approvals port.
 * @returns The awaiting result stored for idempotent replay.
 */
function delegate_awaiting_result(open: PendingApproval): DelegateDecisionResult {
  const risk_text =
    open.risk?.reason !== undefined
      ? open.risk.category !== undefined
        ? `${open.risk.reason} (${open.risk.category})`
        : open.risk.reason
      : undefined;
  return {
    status: 'awaiting_approval',
    decisionId: open.decision_id,
    script: open.script,
    ...(risk_text !== undefined ? { risk: risk_text } : {}),
    ...(open.escalation !== undefined ? { escalation: open.escalation } : {}),
  };
}

type DelegateTask = {
  delegationId: string;
  createdAt: number;
  approvals: PendingApprovals;
  decided: Map<string, { verdict: 'approve' | 'skip'; inFlight: boolean; result: DelegateDecisionResult | null }>;
  done: boolean;
  record: string | null;
  error: string | null;
  cancel: () => void;
  advancedResolvers: Array<() => void>;
};

const delegateTasks = new Map<string, DelegateTask>();
const delegateDecisionToTask = new Map<string, string>();

/**
 * Wakes confirm waiters parked on a delegate task (next pause or done).
 *
 * @param task - Task whose state just changed.
 */
function delegate_task_notify(task: DelegateTask): void {
  const resolvers = task.advancedResolvers;
  task.advancedResolvers = [];
  for (const resolve of resolvers) resolve();
}

/**
 * Waits for the next task change (pause or done), or times out.
 *
 * @param task - Task to watch.
 * @param timeoutMs - Upper bound (the model path is seconds per round).
 */
function delegate_task_wait(task: DelegateTask, timeoutMs = DELEGATE_WAIT_POLL_MS): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve();
      }
    }, timeoutMs);
    if (timer.unref !== undefined) timer.unref();
    task.advancedResolvers.push(() => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

/**
 * Drops delegate tasks past the TTL (fail-closed, never resumed blindly).
 */
function pruneDelegateTasks(): void {
  const at = Date.now();
  for (const [delegationId, task] of [...delegateTasks]) {
    if (at - task.createdAt > CHAIN_TTL_MS) {
      for (const open of task.approvals.pending()) {
        delegateDecisionToTask.delete(open.decision_id);
      }
      task.approvals.cancel_all();
      task.cancel();
      delegateTasks.delete(delegationId);
      for (const [decisionId, owner] of [...delegateDecisionToTask]) {
        if (owner === delegationId) delegateDecisionToTask.delete(decisionId);
      }
      delegate_task_notify(task);
    }
  }
}

/**
 * Drops the per-run continuation once the run can no longer advance.
 *
 * @param runId - Run whose continuation may be released.
 * @param snapshot - Latest snapshot (null when the run already expired).
 */
function dropContinuationIfTerminal(runId: string, snapshot: ChainRunSnapshot | null): void {
  const terminal =
    snapshot === null ||
    snapshot.status === 'completed' ||
    snapshot.status === 'failed' ||
    snapshot.status === 'cancelled';
  if (terminal) {
    chainContinuations.delete(runId);
    cancel_chain_exec_tokens(runId);
    resolveChildResolversDenied(runId);
  } else {
    // Still advancing — the next confirm needs the stored context.
  }
}

/**
 * Drops the continuations of runs the store no longer knows.
 *
 * A run that expired (or was reaped) without ever producing a terminal
 * snapshot would keep its model spec and system prompt alive forever.
 */
function pruneContinuations(): void {
  for (const runId of [...chainContinuations.keys()]) {
    if (chainStore.getRun(runId) === null) {
      chainContinuations.delete(runId);
      cancel_chain_exec_tokens(runId);
      resolveChildResolversDenied(runId);
    }
  }
  for (const [resolver_key, entry] of [...childResolvers]) {
    if (chainStore.getRun(entry.runId) === null) {
      childResolvers.delete(resolver_key);
      entry.resolve('denied');
    }
  }
  pruneDelegateTasks();
}

// Periodic sweep: an idle server must not keep expired runs (and their
// continuations) alive between requests.
const continuationSweep = setInterval(pruneContinuations, 60_000);
continuationSweep.unref?.();
// Brute-force shield for the login page: 5 attempts per 15min per IP.
const authRateLimit = createRateLimiter({ max: 5, windowMs: 15 * 60_000 });
// Live execution slots (WEB-3/16, task_081): every execution site reserves
// in one synchronous gesture and releases in its `finally`. Entry checks
// that only read the counter stay advisory early rejects.
const execution_counter: ChainExecutionCounter = { active: 0 };

function clientIp(req: { ip?: string | undefined; socket: { remoteAddress?: string | undefined } }): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

/**
 * Constant-time token comparison (sha256 both sides first so different
 * lengths don't leak via timingSafeEqual's length check or early exit).
 */
function tokensEqual(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Same-origin guard for auth endpoints (mirrors the WS Origin check). */
function isCrossSite(req: express.Request): boolean {
  return !isAllowedOrigin(req.headers.origin, req.headers.host, ALLOWED_HOSTS);
}

app.use((req, res, next) => {
  if (!isAllowedHost(req.headers.host, ALLOWED_HOSTS)) {
    res.status(403).json({ error: 'Forbidden: Host is not allowed' });
    return;
  }
  next();
});

app.use(express.json({ limit: '1mb' }));

// Basic security headers (hand-rolled; avoids the helmet dependency)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:",
  );
  next();
});

// Bearer token auth for the API surface (opt-in via TELL_TOKEN).
// Public (bootstrapping the isolated login page): /api/auth/status, /api/auth/verify.
// Everything else under /api/* — including /api/config (cwd/model leak) — requires auth.
app.use((req, res, next) => {
  if (!TELL_TOKEN) return next();
  const apiPath = normalizeApiPath(req.path);
  if (!apiPath.startsWith('/api/')) return next();
  if (apiPath === '/api/auth/status' || apiPath === '/api/auth/verify') return next();
  const header = req.headers.authorization || '';
  // RFC 7235: the auth scheme is case-insensitive (`bearer`, `Bearer`).
  const scheme_match = /^bearer\s+(.*)$/i.exec(header);
  const provided = scheme_match?.[1] ?? '';
  if (provided && tokensEqual(provided, TELL_TOKEN)) {
    return next();
  } else if (!authRateLimit.check(clientIp(req))) {
    res.setHeader('Retry-After', '900');
    res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    return;
  } else {
    res.setHeader('WWW-Authenticate', 'Bearer realm="tell-web"');
    res.status(401).json({ error: 'Unauthorized: missing or invalid token' });
    return;
  }
});

// Friendly 413 for oversized bodies (must be registered after express.json)
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err?.type === 'entity.too.large') {
    res.status(413).json({ error: 'Payload too large (limit: 1mb)' });
    return;
  }
  next(err);
});

// ---------------------------------------------------------------------------
// Server-side session facts (tracked here, never stored in the client)
// ---------------------------------------------------------------------------
const serverState = {
  keysUsed: new Set<string>(),
  filesChanged: new Set<string>(),
  commandsRun: 0,
  aiTurns: 0,
};

// Recursively builds the file tree for the workspace status explorer
interface FileNode {
  name: string;
  path: string;
  isDirectory: boolean;
  children?: FileNode[];
}

const FILE_TREE_MAX_DEPTH = 6;
const FILE_TREE_MAX_NODES = 2000;

function getFileTree(dir: string, baseDir = dir, depth = 0, count = { nodes: 0 }): FileNode[] {
  if (!fs.existsSync(dir) || depth > FILE_TREE_MAX_DEPTH || count.nodes >= FILE_TREE_MAX_NODES) return [];
  const items = fs.readdirSync(dir);
  const nodes: FileNode[] = [];

  for (const item of items) {
    if (count.nodes >= FILE_TREE_MAX_NODES) {
      nodes.push({ name: '[truncated-tree]', path: '', isDirectory: false });
      break;
    }
    if (
      item === 'node_modules' ||
      item === '.git' ||
      item === 'temp_tell_ai' ||
      item === 'dist' ||
      item === '.env' ||
      item === '.tell' ||
      item === '.DS_Store' ||
      item === 'package-lock.json'
    ) {
      continue;
    }

    const fullPath = path.join(dir, item);
    const relPath = path.relative(baseDir, fullPath);
    // Sensitive files are never served (the file API denies them): the tree
    // must not even leak their names.
    if (isSensitiveRelPath(relPath)) {
      continue;
    }
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    count.nodes += 1;

    if (stat.isDirectory()) {
      nodes.push({
        name: item,
        path: relPath,
        isDirectory: true,
        children: getFileTree(fullPath, baseDir, depth + 1, count),
      });
    } else {
      nodes.push({
        name: item,
        path: relPath,
        isDirectory: false,
      });
    }
  }

  return nodes.sort((a, b) => {
    if (a.isDirectory && !b.isDirectory) return -1;
    if (!a.isDirectory && b.isDirectory) return 1;
    return a.name.localeCompare(b.name);
  });
}

// ---------------------------------------------------------------------------
// Session merge helpers
// ---------------------------------------------------------------------------
function mergePaneScrollback(session: TellSession): TellSession {
  const next = { ...session, terminal: { ...session.terminal } };
  const tabs = Array.isArray(next.terminal.tabs) ? next.terminal.tabs : [];
  next.terminal.tabs = tabs.map((tab) => {
    const panes = Array.isArray(tab?.panes) ? tab.panes : [];
    return {
      ...tab,
      panes: panes.map((pane) => {
        const live = getScrollback(pane.id);
        return { ...pane, scrollback: live || pane.scrollback || '' };
      }),
    };
  });
  return next;
}

/**
 * Validates the client-owned session payload before it is merged.
 *
 * A malformed `terminal` (tabs/panes that are not arrays) must be rejected
 * with a 400 instead of crashing the merge with a 500.
 *
 * @param body - Client payload.
 * @returns An error message, or null when the payload is usable.
 */
function validateSessionPayload(body: Partial<TellSession>): string | null {
  if (body.terminal !== undefined) {
    if (typeof body.terminal !== 'object' || body.terminal === null) {
      return 'invalid session payload';
    }
    const tabs = (body.terminal as { tabs?: unknown }).tabs;
    if (tabs !== undefined) {
      if (!Array.isArray(tabs)) return 'invalid session payload';
      for (const tab of tabs) {
        const panes = (tab as { panes?: unknown })?.panes;
        if (panes !== undefined && !Array.isArray(panes)) return 'invalid session payload';
      }
    }
  }
  return null;
}

function buildMergedSession(body: Partial<TellSession>): TellSession {
  const persisted = loadSession(CWD) || emptySession(CWD);
  const merged: TellSession = {
    ...persisted,
    ...body,
    keysUsed: [...serverState.keysUsed],
    filesChanged: [...serverState.filesChanged],
    stats: {
      ...persisted.stats,
      commandsRun: serverState.commandsRun,
      aiTurns: serverState.aiTurns,
    },
  };
  merged.messages = Array.isArray(body.messages) ? body.messages : persisted.messages || [];
  return mergePaneScrollback(merged);
}

function open_regular_file(filePath: string, flags: number, mode?: number): number {
  const fd = mode === undefined ? fs.openSync(filePath, flags) : fs.openSync(filePath, flags, mode);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Path is not a regular file');
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// API routes
// ---------------------------------------------------------------------------

// API: Get workspace file tree structure
app.get('/api/status', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the tree is built below.
  }
  try {
    const tree = getFileTree(CWD);
    return res.json({ files: tree });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// API: Read file content (returns mtime for optimistic-concurrency save checks)
app.get('/api/file', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the file is resolved below.
  }
  const filePath = req.query['path'];
  if (typeof filePath !== 'string' || !filePath) {
    return res.status(400).json({ error: 'File path is required' });
  }

  const deniedPath = (res: express.Response): express.Response =>
    res.status(403).json({ error: 'Access denied: Directory traversal blocked' });

  // Sensitive names are denied on the lexical path before existence is
  // probed: a missing `test.key` must read as 403 like a present one,
  // otherwise the status code becomes an existence oracle.
  const lexical_rel = path.relative(path.resolve(CWD), path.resolve(CWD, filePath));
  if (isSensitiveRelPath(lexical_rel)) {
    return res.status(403).json({ error: 'Access denied: Sensitive file' });
  }

  const resolvedPath = canonical_path(CWD, filePath);
  if (!resolvedPath) {
    // `canonical_path` rejects escapes and missing targets alike. A path that
    // stays lexically inside the workspace AND has no target there is simply
    // absent (404); everything else — traversal, absolute escape, a symlink
    // pointing outside — keeps the containment denial (403).
    if (is_path_inside_base(CWD, filePath) && !has_lexical_target(CWD, filePath)) {
      return res.status(404).json({ error: 'File not found' });
    } else {
      return deniedPath(res);
    }
  }
  if (isSensitiveRelPath(path.relative(CWD, resolvedPath))) {
    return res.status(403).json({ error: 'Access denied: Sensitive file' });
  }

  let fd: number | null = null;
  try {
    if (!fs.existsSync(resolvedPath)) {
      return res.status(404).json({ error: 'File not found' });
    }
    fd = open_regular_file(resolvedPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (stat.size > 10 * 1024 * 1024) {
      return res.status(413).json({ error: 'File too large to preview (>10MB). Use download instead.' });
    }
    const content = fs.readFileSync(fd, 'utf8');
    const checked = content.slice(0, CREDENTIAL_CHECK_BYTES);
    if (credential_guard.has_credential_material(checked)) {
      return res.status(403).json({ error: 'Access denied: Credential material' });
    } else {
      return res.json({ content, mtime: stat.mtimeMs, size: stat.size });
    }
  } catch (error: any) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === 'Path is not a regular file') {
      return res.status(400).json({ error: message });
    } else {
      return res.status(500).json({ error: message });
    }
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
});

// API: Download raw file bytes (used for binary/large files)
app.get('/api/file/raw', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the bytes stream below.
  }
  const filePath = req.query['path'];
  if (typeof filePath !== 'string' || !filePath) {
    return res.status(400).json({ error: 'File path is required' });
  }

  // Same sensitive-first rule as `/api/file`: never leak existence.
  const lexical_rel = path.relative(path.resolve(CWD), path.resolve(CWD, filePath));
  if (isSensitiveRelPath(lexical_rel)) {
    return res.status(403).json({ error: 'Access denied: Sensitive file' });
  }

  const resolvedPath = canonical_path(CWD, filePath);
  if (!resolvedPath) {
    // Same rule as `/api/file`: a missing file inside the workspace is 404,
    // only an escape (including a symlink pointing outside) is a denial.
    if (is_path_inside_base(CWD, filePath) && !has_lexical_target(CWD, filePath)) {
      return res.status(404).json({ error: 'File not found' });
    } else {
      return res.status(403).json({ error: 'Access denied: Directory traversal blocked' });
    }
  }
  if (isSensitiveRelPath(path.relative(CWD, resolvedPath))) {
    return res.status(403).json({ error: 'Access denied: Sensitive file' });
  }

  const head = read_file_head(resolvedPath);
  if (credential_guard.has_credential_material(head)) {
    return res.status(403).json({ error: 'Access denied: Credential material' });
  } else {
    // The head is clear — stream the file below.
  }

  let fd: number | null = null;
  try {
    if (!fs.existsSync(resolvedPath)) {
      return res.status(404).json({ error: 'File not found' });
    }
    fd = open_regular_file(resolvedPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    res.attachment(path.basename(resolvedPath));
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);
    const stream = fs.createReadStream(resolvedPath, { fd, autoClose: true });
    fd = null;
    res.once('close', () => stream.destroy());
    stream.on('error', (error) => {
      if (res.headersSent) {
        res.destroy(error);
      } else {
        res.status(500).json({ error: error.message });
      }
    });
    stream.pipe(res);
    return;
  } catch (error: any) {
    if (fd !== null) fs.closeSync(fd);
    const message = error instanceof Error ? error.message : String(error);
    if (message === 'Path is not a regular file') {
      return res.status(400).json({ error: message });
    } else {
      return res.status(500).json({ error: message });
    }
  }
});

// API: Save file content (409 when the file changed on disk since it was loaded)
app.post('/api/save-file', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the write is validated below.
  }
  const body = req.body as { path?: unknown; content?: unknown; expectedMtime?: unknown } | undefined;
  const filePath = body?.path;
  const content = body?.content;
  const expectedMtime = body?.expectedMtime;
  if (typeof filePath !== 'string' || !filePath || typeof content !== 'string') {
    return res.status(400).json({ error: 'Path and string content are required' });
  }
  if (expectedMtime !== undefined && expectedMtime !== null && !Number.isFinite(Number(expectedMtime))) {
    return res.status(400).json({ error: 'expectedMtime must be a number' });
  }

  const resolvedPath = canonical_write_path(CWD, filePath, { create_parents: true });
  if (!resolvedPath) {
    return res.status(403).json({ error: 'Access denied: Directory traversal blocked' });
  }
  if (isSensitiveRelPath(path.relative(CWD, resolvedPath))) {
    return res.status(403).json({ error: 'Access denied: Sensitive file' });
  }

  const hasExpectedMtime = expectedMtime !== undefined && expectedMtime !== null;
  let fd: number | null = null;
  try {
    if (hasExpectedMtime && !fs.existsSync(resolvedPath)) {
      return res.status(409).json({ error: 'File was deleted since it was loaded. Reload before saving.' });
    }
    if (!hasExpectedMtime) fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    if (!canonical_write_path(CWD, filePath, { create_parents: true })) {
      return res.status(403).json({ error: 'Access denied: Directory traversal blocked' });
    }
    const writeFlags = fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    if (hasExpectedMtime) {
      try {
        fd = open_regular_file(resolvedPath, writeFlags | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o666);
        fs.closeSync(fd);
        fd = null;
        fs.unlinkSync(resolvedPath);
        return res.status(409).json({ error: 'File was deleted since it was loaded. Reload before saving.' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      fd = open_regular_file(resolvedPath, writeFlags);
      const openedStat = fs.fstatSync(fd);
      if (openedStat.mtimeMs !== Number(expectedMtime)) {
        return res.status(409).json({
          error: 'File was modified externally since it was loaded. Reload before saving.',
          mtime: openedStat.mtimeMs,
        });
      }
    } else {
      fd = open_regular_file(resolvedPath, writeFlags | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o666);
    }
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, content, 'utf8');
    serverState.filesChanged.add(filePath);
    const stat = fs.fstatSync(fd);
    return res.json({ success: true, mtime: stat.mtimeMs });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
});

// API: Classify a command without executing it (drives the
// Require Approval + Auto-Run combo: safe runs directly, risky needs approval)
app.post('/api/risk-check', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the script is classified below.
  }
  const command = (req.body as { command?: unknown } | undefined)?.command;
  if (!command || typeof command !== 'string') {
    return res.status(400).json({ error: 'Command is required' });
  }
  return res.json({ highRisk: is_web_blocked_script(command, CWD) });
});

// API: Execute bash command safely
app.post('/api/execute', async (req, res) => {
  const { command } = req.body;
  if (!command || typeof command !== 'string') {
    return res.status(400).json({ error: 'Command is required' });
  }
  if (NO_EXEC) {
    return res.status(403).json({ error: 'Command execution is disabled by --no-exec' });
  }

  if (!executeRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (10/min). Slow down.' });
  }

  if (is_web_blocked_script(command, CWD)) {
    return res.status(400).json({
      output: `Blocked Command: "${command}"\n\nSecurity Guard: This command contains high-risk patterns (e.g. root deletion, modification of system directories, interpreter eval, curl pipe execution, or sudo privileges) and has been blocked for safety.`,
    });
  }

  if (!reserve_chain_execution(execution_counter, EXEC_MAX_CONCURRENCY)) {
    return res.status(429).json({ error: 'Server busy: max concurrent executions reached' });
  }

  serverState.commandsRun += 1;
  // Abort → cancel (WEB-5): a client disconnect cancels the token; the core
  // executor kills the whole process group instead of letting the command
  // run to its timeout as an orphan. Listen on the response close, like
  // `/api/delegate`: the request closes as soon as its body is consumed.
  const token = create_cancellation_token();
  liveExecTokens.add(token);
  res.on('close', () => {
    if (!res.writableEnded) {
      token.cancel();
    }
  });
  try {
    // One executor for the sandbox: the core owns the shell, the timeout and
    // the output cap, and kills the whole process group on timeout — `cmd &`
    // can no longer outlive the request.
    const result = await run_guarded_execute({
      script: command,
      cwd: CWD,
      timeout_ms: EXEC_TIMEOUT_MS,
      max_output_bytes: EXEC_MAX_BUFFER,
      cancellation: token,
    });
    // The exit code travels with the output: the browser-side loop formats
    // the round feedback through the core (`format_command_result`), which
    // reports a failure as `Command failed (exit code N)`. Without it the
    // browser could not tell a failed command from a successful one. The
    // output crosses the redaction boundary: a glob/loop read of `.env` must
    // not expose the value to the client or the next model turn.
    return res.json({
      output: serverRedact(cap_execution_output(result.stdout, result.stderr)),
      exit_code: result.exit_code,
    });
  } catch (error: any) {
    if (token.cancelled) {
      // The client went away and the group died with the abort: there is
      // nobody left to answer.
      return;
    } else {
      // The executor only throws for spawn failures, never for a command
      // exit status — report the message the same way the old path did.
    }
    return res.json({
      output: truncate_output(String(error?.message ?? error), EXEC_OUTPUT_MAX_BYTES),
      exit_code: EXEC_CANCELLED_EXIT_CODE,
    });
  } finally {
    liveExecTokens.delete(token);
    release_chain_execution(execution_counter);
  }
});

// API: Delegation for the browser local loop (v2 nested: research always,
// build with automatic approval or via awaiting+confirm without -y).
// Stateless per call except the v2 wait: one POST serves exactly one
// delegation; without -y a build parks on `awaiting_approval` and the client
// resumes it via `POST /api/delegate/:decisionId/confirm` (single summary at
// the end, or the next awaiting when the child asks again). Same guards as
// /api/execute: concurrency cap, per-IP rate limit, abort cancels the child.
app.post('/api/delegate', async (req, res) => {
  const { kind, objective, modelAlias } = req.body ?? {};
  if ((kind !== 'research' && kind !== 'build') || typeof objective !== 'string' || objective.trim().length === 0) {
    return res.status(400).json({ error: 'kind (research|build) and non-empty objective are required' });
  }
  if (typeof objective === 'string' && objective.length > 4 * 1024) {
    return res.status(400).json({ error: 'objective limited to 4096 chars' });
  }
  if (modelAlias !== undefined && (typeof modelAlias !== 'string' || modelAlias.length > 256)) {
    return res.status(400).json({ error: 'modelAlias must be a string limited to 256 chars' });
  }
  if (NO_EXEC) {
    return res.status(403).json({ error: 'delegation disabled by --no-exec' });
  }
  if (TASK === undefined) {
    // Delegation is task-only: without `-t` the prompt never teaches the tags
    // and the host has no task context to spend them on.
    return res.status(403).json({ error: 'delegation is only available in task mode (--task)' });
  }
  if (!delegateRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (10/min). Slow down.' });
  }
  if (!can_start_chain_execution(execution_counter.active, EXEC_MAX_CONCURRENCY)) {
    return res.status(429).json({ error: 'Server busy: max concurrent executions reached' });
  }
  const modelSpec = typeof modelAlias === 'string' && modelAlias.trim() ? modelAlias : DEFAULT_MODEL;
  const key_error = missing_key_message(modelSpec);
  if (key_error !== undefined) {
    return res.status(400).json({ error: key_error });
  }
  // Abort → cancel: if the client goes away before the response is
  // finished, cancel the child at round boundaries. This must listen on
  // the response, not the request: `req` closes as soon as its body is
  // consumed (before the handler runs), which would cancel every call
  // immediately. The model call itself carries no abort signal, same as
  // a chain cancel landing mid-flight.
  const token = create_cancellation_token();
  // EXEC-2 residual: register the stateless delegate token too, so a server
  // shutdown signal cancels a parked delegation (or its in-flight child)
  // instead of leaving a detached process group behind. Deregistered in the
  // `finally` of the direct path and of the parked background task below.
  liveExecTokens.add(token);
  res.on('close', () => {
    if (!res.writableEnded) {
      token.cancel();
    }
  });
  if (kind === 'research' || AUTO_EXECUTE) {
    try {
      const outcome = await run_web_delegation(modelSpec, kind, objective, token);
      if ('refused' in outcome && outcome.refused === 'budget') {
        return res.status(429).json({ error: delegation_budget_notice(DELEGATION_BUDGET) });
      } else if ('refused' in outcome) {
        return res.status(outcome.httpStatus).json({ error: `${kind} delegation refused: ${outcome.reason}` });
      } else {
        return res.json({ record: outcome.record });
      }
    } catch (_error) {
      return res.status(500).json({ error: 'delegation failed' });
    } finally {
      liveExecTokens.delete(token);
    }
  } else {
    // v2 nested build without -y: park on awaiting, resume via confirm.
    const delegationId = crypto.randomUUID();
    let task: DelegateTask;
    const approvals = create_pending_approvals({
      make_id: () => crypto.randomUUID(),
      on_error: (error) =>
        console.error(
          'Pending approval park failed (script denied):',
          error instanceof Error ? error.message : String(error),
        ),
      on_request: (event) => {
        delegateDecisionToTask.set(event.decision_id, delegationId);
        delegate_task_notify(task);
      },
    });
    task = {
      delegationId,
      createdAt: Date.now(),
      approvals,
      decided: new Map(),
      done: false,
      record: null,
      error: null,
      cancel: () => token.cancel(),
      advancedResolvers: [],
    };
    delegateTasks.set(delegationId, task);
    const runner = create_delegation_runner({
      model: build_delegation_model(modelSpec),
      executor: async (exec_options) => {
        if (!reserve_chain_execution(execution_counter, EXEC_MAX_CONCURRENCY)) {
          throw new Error('Server busy: max concurrent executions reached');
        } else {
          // Slot reserved — released in the finally below.
        }
        try {
          return await run_guarded_execute({
            script: exec_options.script,
            cwd: CWD,
            timeout_ms: EXEC_TIMEOUT_MS,
            max_output_bytes: EXEC_MAX_BUFFER,
            // Forward the runner token: a client abort now kills the child
            // process group mid-execution, not only at round boundaries.
            ...(exec_options.cancellation !== undefined ? { cancellation: exec_options.cancellation } : {}),
          });
        } finally {
          release_chain_execution(execution_counter);
        }
      },
      approval: async (request) => {
        if (token.cancelled) {
          return 'denied';
        } else if (is_web_blocked_script(request.script, CWD, REPO_ROOT)) {
          return 'denied';
        } else {
          return approvals.approval(request);
        }
      },
      // APPR-3: the runtime sends the assessment on every approval ask, so
      // the parked card can show the risk reason (shared core port).
      risk: create_base_risk_port('strict'),
      redact: serverRedact,
      cwd: CWD,
      resolve_path_token,
      repo_root: find_repo_root(CWD),
      exec_enabled: !NO_EXEC,
      timeout_ms: EXEC_TIMEOUT_MS,
      max_buffer_bytes: EXEC_MAX_BUFFER,
      cancellation: token,
      max_delegations: 1,
    });
    (async () => {
      try {
        const delegation_result = await runner({ kind, objective });
        if (delegation_result === null || !('outcome' in delegation_result)) {
          task.error =
            delegation_result !== null && 'refused' in delegation_result
              ? delegation_result.refused === 'budget'
                ? delegation_budget_notice(DELEGATION_BUDGET)
                : `${kind} delegation refused: ${delegation_result.refused}`
              : `${kind} delegation refused: no result`;
        } else {
          task.record = delegation_result.outcome.record;
        }
      } catch (error: unknown) {
        task.error = error instanceof Error ? error.message : String(error);
      } finally {
        liveExecTokens.delete(token);
        task.done = true;
        delegate_task_notify(task);
      }
    })().catch((error: unknown) => {
      task.error = error instanceof Error ? error.message : String(error);
      task.done = true;
      delegate_task_notify(task);
    });
    for (;;) {
      while (approvals.pending().length === 0 && !task.done) {
        await delegate_task_wait(task);
      }
      const open = approvals.pending()[0];
      if (open !== undefined) {
        return res.status(202).json(delegate_awaiting_result(open));
      } else if (task.record !== null) {
        return res.json({ record: task.record });
      } else {
        return res.status(500).json({ error: task.error ?? 'delegation failed' });
      }
    }
  }
});

// API: Answer a stateless delegate approval (v2 nested).
// Body: { decision: 'approve'|'skip' }. Same id + same verdict replays without
// re-executing (409 on conflict/unknown/cancelled, 403 on high-risk/--no-exec,
// 429 when busy). Restart drops every task (404 afterwards).
app.post('/api/delegate/:decisionId/confirm', async (req, res) => {
  const decisionId = String(req.params.decisionId || '');
  const decision = (req.body as { decision?: unknown } | undefined)?.decision;
  if (decision !== 'approve' && decision !== 'skip') {
    return res.status(400).json({ error: "decision must be 'approve' or 'skip'" });
  }
  if (!delegateRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (10/min). Slow down.' });
  }
  pruneDelegateTasks();
  const delegationId = delegateDecisionToTask.get(decisionId);
  const task = delegationId === undefined ? undefined : delegateTasks.get(delegationId);
  if (task === undefined) {
    return res.status(404).json({ error: 'Unknown or expired delegation' });
  }
  const previous = task.decided.get(decisionId);
  if (previous !== undefined) {
    if (previous.inFlight) {
      return res.status(409).json({ error: 'decision_in_flight' });
    } else if (previous.verdict !== decision) {
      return res.status(409).json({ error: 'conflicting_decision' });
    } else if (previous.result === null) {
      return res.status(409).json({ error: 'conflicting_decision' });
    } else if ('error' in previous.result) {
      // Terminal refusal replayed as-is (APPR-2): a retry after a 403 gets
      // the same 403, never a fake `decision_in_flight`.
      return res.status(previous.result.httpStatus).json({ error: previous.result.error });
    } else if ('status' in previous.result) {
      return res.status(202).json(previous.result);
    } else {
      return res.json({ record: previous.result.record });
    }
  }
  const waiter = task.approvals.pending().find((open) => open.decision_id === decisionId);
  if (waiter === undefined) {
    return res.status(409).json({ error: 'no_pending_approval' });
  }
  if (decision === 'approve' && !can_start_chain_execution(execution_counter.active, EXEC_MAX_CONCURRENCY)) {
    return res.status(429).json({ error: 'Server busy: max concurrent executions reached' });
  }
  task.decided.set(decisionId, { verdict: decision, inFlight: true, result: null });
  // No disconnect cleanup (APPR-2): the waiter is already resolved and the
  // loop below stores the terminal result even when this client is gone, so
  // a retry replays it instead of losing the decision.
  if (NO_EXEC) {
    task.decided.set(decisionId, {
      verdict: decision,
      inFlight: false,
      result: { error: 'disabled', httpStatus: 403 },
    });
    task.approvals.confirm(decisionId, 'denied');
    delegate_task_notify(task);
    return res.status(403).json({ error: 'disabled' });
  } else if (is_web_blocked_script(waiter.script, CWD)) {
    task.decided.set(decisionId, {
      verdict: decision,
      inFlight: false,
      result: { error: 'high-risk script blocked without execution', httpStatus: 403 },
    });
    task.approvals.confirm(decisionId, 'denied');
    delegate_task_notify(task);
    return res.status(403).json({ error: 'high-risk script blocked without execution' });
  } else {
    task.approvals.confirm(decisionId, decision === 'approve' ? 'approved' : 'skipped');
    delegate_task_notify(task);
  }
  for (;;) {
    while (task.approvals.pending().length === 0 && !task.done) {
      await delegate_task_wait(task);
    }
    const next = task.approvals.pending()[0];
    if (next !== undefined) {
      const result = delegate_awaiting_result(next);
      task.decided.set(decisionId, { verdict: decision, inFlight: false, result });
      return res.status(202).json(result);
    } else if (task.record !== null) {
      task.decided.set(decisionId, { verdict: decision, inFlight: false, result: { record: task.record } });
      return res.json({ record: task.record });
    } else {
      const error_text = task.error ?? 'delegation failed';
      task.decided.set(decisionId, {
        verdict: decision,
        inFlight: false,
        result: { error: error_text, httpStatus: 500 },
      });
      return res.status(500).json({ error: error_text });
    }
  }
});

/**
 * Custom-endpoint catalog for the model picker (task_094), fetched lazily
 * on the first `/api/models` read and cached for the process lifetime (the
 * config is fixed at boot). A down endpoint never hides the built-in
 * aliases: the list retries on the next request instead.
 */
let custom_models_cache: Awaited<ReturnType<typeof list_custom_models>> | null = null;

async function load_custom_models(): Promise<Awaited<ReturnType<typeof list_custom_models>>> {
  if (custom_models_cache !== null) {
    return custom_models_cache;
  } else if (!SDK_CONFIG.urls.custom || !SDK_CONFIG.keys.custom) {
    return [];
  } else {
    try {
      custom_models_cache = await list_custom_models(SDK_CONFIG);
      return custom_models_cache;
    } catch {
      // Endpoint unreachable or malformed — retry on the next request.
      return [];
    }
  }
}

// API: List of supported models and aliases
app.get('/api/models', async (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the catalog formats below.
  }
  const formattedModels = Object.entries(MODELS).map(([alias, spec]) => {
    try {
      const resolved = resolve_model_spec(spec);
      return {
        alias,
        spec,
        vendor: resolved.vendor,
        model: resolved.model,
        thinking: resolved.thinking,
        fast: resolved.fast,
      };
    } catch {
      return { alias, spec, vendor: 'unknown', model: spec, thinking: 'none', fast: false };
    }
  });
  // Custom endpoint catalog, same specs the CLI prints with `--models`
  // (task_094): the picker selects `custom:<id>` and the server resolves it.
  for (const entry of await load_custom_models()) {
    formattedModels.push({
      alias: `custom:${entry.id}`,
      spec: `custom:${entry.id}`,
      vendor: 'custom',
      model: entry.id,
      thinking: 'auto',
      fast: false,
    });
  }

  // Check which API keys are active in the environment
  const keysStatus = {
    google: Boolean(SDK_CONFIG.keys.google),
    openai: Boolean(SDK_CONFIG.keys.openai),
    anthropic: Boolean(SDK_CONFIG.keys.anthropic),
    xai: Boolean(SDK_CONFIG.keys.xai),
    deepseek: Boolean(SDK_CONFIG.keys.deepseek),
    cerebras: Boolean(SDK_CONFIG.keys.cerebras),
    moonshotai: Boolean(SDK_CONFIG.keys.moonshotai),
    openrouter: Boolean(SDK_CONFIG.keys.openrouter),
    alibaba: Boolean(SDK_CONFIG.keys.alibaba),
    zhipu: Boolean(SDK_CONFIG.keys.zhipu),
    meta: Boolean(SDK_CONFIG.keys.meta),
    xiaomi: Boolean(SDK_CONFIG.keys.xiaomi),
    custom: Boolean(SDK_CONFIG.keys.custom),
  };

  return res.json({
    models: formattedModels,
    keysStatus,
  });
});

// Helper: safely convert reasoning tokens/objects to string
const REASONING_MAX_CHARS = 10 * 1024;

function truncateReasoning(text: string): string {
  return text.length > REASONING_MAX_CHARS ? `${text.slice(0, REASONING_MAX_CHARS)}\n[truncated]` : text;
}

function sanitizeReasoning(val: any, depth = 0): string | null {
  if (!val || depth > 4) return null;
  if (typeof val === 'string') return truncateReasoning(val);
  if (Array.isArray(val)) {
    const parts = val.map((item) => sanitizeReasoning(item, depth + 1)).filter(Boolean) as string[];
    return parts.length ? truncateReasoning(parts.join('\n')) : null;
  }
  if (typeof val === 'object') {
    // Nested shapes vary by SDK/provider: {text}, {reasoning}, {content}, {type, text}
    for (const key of ['text', 'reasoning', 'content']) {
      if (val[key] !== undefined && val[key] !== val) {
        const inner = sanitizeReasoning(val[key], depth + 1);
        if (inner) return inner;
      }
    }
    return null;
  }
  return truncateReasoning(String(val));
}

// API: Auth status (PUBLIC — only surface the login page needs before auth).
// Returns nothing sensitive: just whether a token is required.
app.get('/api/auth/status', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.json({ authRequired: Boolean(TELL_TOKEN) });
});

// API: Verify the access token (PUBLIC + strictly rate-limited).
// Body: { token: string }. Generic 401 on any failure (no oracle),
// artificial delay on failure, Retry-After on 429. Never logs the token.
app.post('/api/auth/verify', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  if (isCrossSite(req)) {
    res.status(403).json({ error: 'Forbidden: cross-site request blocked' });
    return;
  }
  // No token configured → login is skipped entirely.
  if (!TELL_TOKEN) {
    res.json({ ok: true, authRequired: false });
    return;
  }
  const ip = clientIp(req);
  const token = (req.body as any)?.token;
  if (isValidTokenInput(token) && tokensEqual(token, TELL_TOKEN)) {
    res.json({ ok: true, authRequired: true });
    return;
  }
  if (!authRateLimit.check(ip)) {
    res.setHeader('Retry-After', '900');
    res.status(429).json({ error: 'Too many login attempts. Try again in 15 minutes.' });
    return;
  }
  await delay(500);
  console.warn(`[auth] failed login attempt from ${ip} at ${new Date().toISOString()}`);
  res.status(401).json({ error: authFailureMessage() });
});

// API: Server configuration (default model set via TELL_MODEL, e.g. `tell g web`)
// Requires auth when TELL_TOKEN is set (cwd/model must not leak to anonymous clients).
app.get('/api/config', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the config answers below.
  }
  return res.json({
    defaultModel: DEFAULT_MODEL,
    autoExecute: AUTO_EXECUTE,
    noExec: NO_EXEC,
    chain: CHAIN,
    yes: YES,
    taskId: TASK?.id ?? null,
    requireApproval: REQUIRE_APPROVAL,
    stream: STREAM,
    think: THINK,
    cwd: CWD,
    initialPrompt: INITIAL_PROMPT || null,
    profile: FORWARDED_PROFILE ?? null,
    temperature: FORWARDED_TEMPERATURE ?? null,
    limits: FORWARDED_LIMITS,
    maxDelegations: DELEGATION_BUDGET,
    delegationRepostChars: DELEGATION_REPOST_TARGET,
    delegationMaxRounds: DELEGATION_ROUND_CAP,
    hasCustomSystem: FORWARDED_SYSTEM_TEXT !== undefined,
  });
});

// API: Auto-generated project context (tree 4 levels + README + AGENTS + protocol)
app.get('/api/context', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the context builds below.
  }
  try {
    const systemPrompt = build_effective_system();
    return res.json({ systemPrompt, cwd: CWD });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// Extracts a clean, log-safe message from provider errors: AI SDK errors often
// carry the raw response body JSON as the message and the full error object
// (request body, response headers/cookies) as properties — neither belongs in
// server logs or in the client-facing error event.
function model_error_message(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  try {
    const parsed = JSON.parse(raw);
    return parsed?.error?.message || parsed?.message || raw;
  } catch {
    return raw;
  }
}

/**
 * Describes a missing provider key for one model spec.
 *
 * The Web server reads environment variables only. A local or custom
 * endpoint can be keyless, so those vendors pass.
 *
 * @param model_spec - Alias or spec the client asked for.
 * @returns The user-facing message, or undefined when the key exists.
 */
function missing_key_message(model_spec: string): string | undefined {
  let vendor: string;
  try {
    vendor = resolve_model_spec(model_spec).vendor;
  } catch {
    // An unknown vendor fails at model resolution with its own message.
    return undefined;
  }
  const missing = missing_vendor_key(vendor, SDK_CONFIG.keys);
  if (missing === undefined) {
    return undefined;
  } else {
    return `Missing API key for ${vendor}. Set ${missing.env_names.join(' or ')}. The Web server reads environment variables only.`;
  }
}

// Streams a model response to the client as NDJSON (`--stream`). Model setup
// errors still surface as a JSON 500; once headers are sent, failures become
// an `error` event so the client can keep the partial answer it received.
async function stream_tell(
  res: express.Response,
  modelSpec: string,
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  system: string,
): Promise<void> {
  const ai = await create_ask_ai(modelSpec, SDK_CONFIG);

  let is_client_gone = false;
  // EXEC-2: a client disconnect aborts the provider stream at once instead
  // of letting it run to completion for nobody.
  const stream_controller = new AbortController();
  res.on('close', () => {
    is_client_gone = true;
    stream_controller.abort();
  });

  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const write_event = (event: ChatStreamEvent): void => {
    if (!is_client_gone) res.write(encode_chat_stream_event(event));
  };

  try {
    for await (const event of ai.ask_stream(messages, {
      system,
      ...(FORWARDED_TEMPERATURE !== undefined ? { temperature: FORWARDED_TEMPERATURE } : {}),
      signal: stream_controller.signal,
    })) {
      if (is_client_gone) break;
      switch (event.type) {
        case 'text':
          write_event({ type: 'text', text: event.text });
          break;
        case 'reasoning':
          write_event({ type: 'reasoning', text: event.text });
          break;
        default:
          // reasoning_end: forwarded so the client can freeze its timer.
          write_event({ type: 'reasoning_end' });
          break;
      }
    }
    write_event({ type: 'done' });
  } catch (error: any) {
    if (stream_controller.signal.aborted) {
      // Client went away mid-stream: nothing failed server-side to report.
    } else {
      console.error('Error streaming AI text:', model_error_message(error));
      write_event({ type: 'error', error: model_error_message(error) || 'AI generation failed' });
    }
  }
  res.end();
}

// Runs one model turn (shared by `/api/tell` and the `/api/chain` loop so the
// server-side chain reuses the exact same model boundary, never a second one).
async function generateOnce(
  modelSpec: string,
  formattedMessages: Array<{ role: 'user' | 'assistant'; content: string }>,
  system: string,
  signal?: AbortSignal,
): Promise<{ text: string; reasoning: string | null }> {
  // Resolve model spec and get AI SDK model instance (via @tell-ai/sdk)
  const handle = await get_model(modelSpec, SDK_CONFIG);
  const reasoning = handle.fast ? 'none' : handle.reasoning;

  // Call generateText
  const result = await generateText({
    model: handle.model,
    system,
    messages: formattedMessages,
    reasoning: reasoning as any,
    ...(FORWARDED_TEMPERATURE !== undefined ? { temperature: FORWARDED_TEMPERATURE } : {}),
    ...(handle.providerOptions ? { providerOptions: handle.providerOptions } : {}),
    ...(signal !== undefined ? { abortSignal: signal } : {}),
  });

  // Reasoning is display data (F8): sanitized when the provider returned
  // one, null when absent (never a crash on `undefined.replace`).
  const raw_reasoning: unknown = (result as { reasoning?: unknown }).reasoning;
  return {
    text: result.text,
    reasoning: typeof raw_reasoning === 'string' ? sanitizeReasoning(raw_reasoning) : null,
  };
}

// API: Model execution route (using Vercel AI SDK)
app.post('/api/tell', async (req, res) => {
  const payloadError = validateTellPayload(req.body);
  if (payloadError) {
    return res.status(400).json({ error: payloadError });
  }
  const { messages, modelAlias, systemPrompt } = req.body as {
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    modelAlias?: unknown;
    systemPrompt?: string | null;
  };
  if (modelAlias !== undefined && (typeof modelAlias !== 'string' || modelAlias.length > 256)) {
    return res.status(400).json({ error: 'modelAlias must be a string limited to 256 chars' });
  }

  if (!tellRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (10/min). Slow down.' });
  }

  const modelSpec = modelAlias || DEFAULT_MODEL;
  const key_error = missing_key_message(modelSpec);
  if (key_error !== undefined) {
    return res.status(400).json({ error: key_error });
  }
  serverState.aiTurns += 1;

  try {
    try {
      const resolved = resolve_model_spec(modelSpec);
      serverState.keysUsed.add(resolved.vendor);
    } catch {
      /* vendor unknown; skip */
    }

    // Convert messages to Vercel AI SDK format
    const formattedMessages = messages.map((m: any) => ({
      role: (m.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
      content: m.content,
    }));

    const effectiveSystem = compose_custom_system(systemPrompt ?? '', build_effective_system());

    // Streaming mode: per-request `stream` override wins over the boot `--stream`.
    // Streaming replies are NDJSON events; the model is resolved before headers are sent.
    if (resolveStreamMode(req.body?.stream, STREAM)) {
      await stream_tell(res, modelSpec, formattedMessages, effectiveSystem);
      return;
    }

    // EXEC-2: a client disconnect aborts the provider call at once.
    const tell_controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        tell_controller.abort();
      }
    });
    // Resolve model spec and get AI SDK model instance (via @tell-ai/sdk)
    const generated = await generateOnce(modelSpec, formattedMessages, effectiveSystem, tell_controller.signal);

    return res.json({
      text: generated.text,
      // Pass back other useful properties if available
      reasoning: generated.reasoning,
    });
  } catch (error: any) {
    if (res.writableEnded || error?.name === 'AbortError') {
      // Client went away mid-call (or the response is already done):
      // nobody left to answer.
      return;
    } else {
      // Real provider failure — map it below.
    }
    const message = model_error_message(error);
    // OpenRouter (and some gateways) validate the model id at request time:
    // the invalid-model error is a client mistake, so answer 400 with the
    // model's own text instead of a blind 500.
    if (/not a valid model/i.test(message)) {
      return res.status(400).json({ error: message });
    }
    console.error('Error generating AI text:', message);
    return res.status(500).json({ error: 'AI generation failed. Check server logs.' });
  }
});

// ---------------------------------------------------------------------------
// Server-side chain (`/api/chain`): the model loop runs here, the client only
// renders events and answers pending approvals by decision id. The pending
// script is server-kept; confirm payloads never carry script/command/path
// (rejected by `validate_chain_decision_payload` before any transition).
// `/api/tell`, `/api/execute` and `/api/risk-check` stay stable beside it.
// ---------------------------------------------------------------------------

/** Maps a store gate rejection to its fail-closed HTTP status. */
function chainConfirmHttpStatus(error: ChainConfirmError): number {
  if (error === 'unknown_run') {
    return 404;
  } else if (error === 'run_cancelled' || error === 'no_pending_approval') {
    return 409;
  } else {
    return 409;
  }
}

/**
 * Server-kept risk reason for a pending approval, shown on the confirm card.
 * Reuses the core base classifier (strict profile, one table with the chain
 * gate); safe scripts carry no reason (the card omits the line).
 *
 * @param script - Command script to describe.
 * @returns `reason (category)` for risky scripts, else undefined.
 */
function highRiskReason(script: string): string | undefined {
  const assessment = assess_base_risk(script, 'strict');
  return assessment.risky ? `${assessment.reason} (${assessment.category})` : undefined;
}

/** Records a `denied` outcome for a script that must never execute. */
function denyChainScript(
  runId: string,
  decisionId: string,
  script: string,
  reason: string,
  source: string,
): ChainRunSnapshot | null {
  return chainStore.finishConfirm(runId, decisionId, {
    type: 'denied',
    script,
    text: `${reason} (${source})`,
    status: 'completed',
  });
}

/**
 * Executes one chain command inside the run (Auto-Run path).
 *
 * The command is executed with the same executor as `/api/execute`; the
 * output becomes the next model turn, and the run keeps going.
 *
 * @param runId - Server-side run to advance.
 * @param script - Approved command script.
 * @returns True when the command ran (even with a non-zero exit code).
 */
/**
 * Builds a silent child model port over generateOnce for delegation.
 *
 * @param modelSpec - Model alias or spec for the child.
 * @returns A model port that never writes to any stream.
 */
function build_delegation_model(modelSpec: string): {
  ask(message: string, options: { system: string; stream: false; signal?: AbortSignal }): Promise<string>;
} {
  return {
    async ask(message: string, options: { system: string; stream: false; signal?: AbortSignal }): Promise<string> {
      const generated = await generateOnce(
        modelSpec,
        [{ role: 'user', content: message }],
        options.system,
        options.signal,
      );
      return generated.text;
    },
  };
}

/**
 * Builds a Web delegation runner over the server ports.
 *
 * One host approval serves both kinds: the core wraps it with the read-only
 * gate for research and uses it raw for build. Cancellation aborts the child
 * at round boundaries and, through the core signal bridge, mid-call too.
 *
 * @param modelSpec - Model alias or spec for the child.
 * @param cancellation - Optional token (request abort on `/api/delegate`).
 * @returns A runner with the parent's delegation budget.
 */
function new_web_runner(modelSpec: string, cancellation?: CancellationToken, runId?: string): DelegationRunner {
  const build_gate = async (request: Parameters<ApprovalPort>[0]): Promise<'approved' | 'denied' | 'skipped'> => {
    const gate = decide_chain_gate({
      no_exec: NO_EXEC,
      require_approval: REQUIRE_APPROVAL,
      auto_execute: AUTO_EXECUTE,
      permission_class: classify_web_script(request.script, CWD, REPO_ROOT),
    });
    if (gate.action === 'deny') {
      return 'denied';
    } else if (gate.action === 'execute') {
      return 'approved';
    } else if (runId === undefined) {
      return 'denied';
    } else {
      // With `--require-approval` a high-risk child parks here (ask with the
      // server-kept risk reason) instead of the denied branch above. A child
      // escalation justification rides the same card (APPR-3/WEB-14).
      const escalation = request.escalation?.trim() ? request.escalation.trim() : undefined;
      const child_risk = highRiskReason(request.script);
      const card_risk =
        escalation !== undefined && child_risk !== undefined
          ? `${child_risk} — Escalation: ${escalation}`
          : escalation !== undefined
            ? `Escalation: ${escalation}`
            : child_risk;
      const pending = chainStore.requestApproval(
        runId,
        `[sub-tarefa] ${request.script}`,
        'child',
        card_risk,
        escalation,
      );
      if (pending === null) {
        return 'denied';
      } else {
        const verdict = await new Promise<'approved' | 'denied' | 'skipped'>((resolve) => {
          childResolvers.set(child_resolver_key(runId, pending.decisionId), { runId, resolve });
        });
        return verdict;
      }
    }
  };
  const child_project = build_project_context(CWD);
  return create_delegation_runner({
    model: build_delegation_model(modelSpec),
    executor: async (exec_options) => {
      if (!reserve_chain_execution(execution_counter, EXEC_MAX_CONCURRENCY)) {
        throw new Error('Server busy: max concurrent executions reached');
      } else {
        // Slot reserved — released in the finally below.
      }
      // One fresh token per child execution (WEB-5): the chain cancel aborts
      // it and the core executor kills the process group. The runtime always
      // forwards a token (a never-cancelled stand-in when the runner has
      // none), so freshness cannot key on presence: register ours for the
      // run and let an upstream cancel (stateless delegate) trip it too.
      const exec_token = runId !== undefined ? begin_chain_exec_token(runId) : null;
      const off_upstream =
        exec_token !== null && exec_options.cancellation !== undefined
          ? exec_options.cancellation.on_cancel(() => exec_token.token.cancel())
          : null;
      try {
        return await run_guarded_execute({
          script: exec_options.script,
          cwd: CWD,
          timeout_ms: EXEC_TIMEOUT_MS,
          max_output_bytes: EXEC_MAX_BUFFER,
          ...(exec_token !== null
            ? { cancellation: exec_token.token }
            : exec_options.cancellation !== undefined
              ? { cancellation: exec_options.cancellation }
              : {}),
        });
      } finally {
        off_upstream?.();
        exec_token?.end();
        release_chain_execution(execution_counter);
      }
    },
    approval: build_gate,
    // APPR-3: the runtime sends the assessment on every approval ask.
    risk: create_base_risk_port('strict'),
    redact: serverRedact,
    cwd: CWD,
    resolve_path_token,
    repo_root: find_repo_root(CWD),
    platform: `${os.platform()} ${os.release()}`,
    ...(TASK !== undefined ? { taskId: TASK.id } : {}),
    project_context: format_child_project_context(child_project.tree, child_project.readme, child_project.agents),
    exec_enabled: !NO_EXEC,
    timeout_ms: EXEC_TIMEOUT_MS,
    max_buffer_bytes: EXEC_MAX_BUFFER,
    ...(cancellation !== undefined ? { cancellation } : {}),
    max_delegations: DELEGATION_BUDGET,
    repost_chars: DELEGATION_REPOST_TARGET,
    max_rounds: DELEGATION_ROUND_CAP,
  });
}

/**
 * Runs one Web delegation (research always, build only with automatic approval).
 *
 * v1 never creates a pending: research is read-only; build runs only when
 * approval is automatic (server -y). Otherwise the tag is denied with motive.
 *
 * @param modelSpec - Model alias or spec for the child (used only when the runner is built here).
 * @param kind - research or build.
 * @param objective - Sanitized child goal.
 * @param cancellation - Optional token (request abort on `/api/delegate`).
 * @param runner - Optional prebuilt runner (the chain passes its cached one so the budget spans the run).
 * @param context - Briefing context (the turno that emitted the tag, sanitized by the runner).
 * @returns The ready record with its host status, a budget refusal, or an
 * unavailable refusal naming the real cause (DELEG-6: never a generic label).
 */
async function run_web_delegation(
  modelSpec: string,
  kind: 'research' | 'build',
  objective: string,
  cancellation?: CancellationToken,
  runner?: DelegationRunner,
  context?: string,
): Promise<
  | { record: string; status?: string }
  | { refused: 'budget' }
  | { refused: 'unavailable'; reason: string; httpStatus: number }
> {
  if (NO_EXEC) {
    return { refused: 'unavailable', reason: 'execution disabled (--no-exec)', httpStatus: 403 };
  }
  if (kind === 'build' && !AUTO_EXECUTE && runner === undefined) {
    return {
      refused: 'unavailable',
      reason: 'build delegation needs auto-run (-y) or a parked approval',
      httpStatus: 403,
    };
  }
  if (!can_start_chain_execution(execution_counter.active, EXEC_MAX_CONCURRENCY)) {
    return { refused: 'unavailable', reason: 'Server busy: max concurrent executions reached', httpStatus: 429 };
  }
  const active = runner ?? new_web_runner(modelSpec, cancellation);
  const delegation_result = await active({
    kind,
    objective,
    ...(context !== undefined && context.trim() !== '' ? { context } : {}),
  });
  if (delegation_result === null) {
    return { refused: 'unavailable', reason: 'the delegation runner returned no result', httpStatus: 403 };
  } else if (!('outcome' in delegation_result)) {
    return delegation_result.refused === 'budget'
      ? { refused: 'budget' as const }
      : {
          refused: 'unavailable' as const,
          reason: `delegation refused: ${delegation_result.refused}`,
          httpStatus: delegation_result.refused === 'empty_objective' ? 400 : 403,
        };
  } else {
    const outcome = delegation_result.outcome;
    return { record: outcome.record, ...(outcome.status !== undefined ? { status: outcome.status } : {}) };
  }
}

/**
 * Returns the cached delegation runner for a chain run, creating it on first
 * use. Sharing one runner per run is what makes the delegation budget real:
 * a fresh runner per delegation would reset the counter every time.
 *
 * @param runId - Server-side run owning the budget.
 * @param modelSpec - Model alias or spec for the child.
 * @returns The run's delegation runner.
 */
function chain_runner_for(runId: string, modelSpec: string): DelegationRunner {
  const existing = chainContinuations.get(runId)?.delegationRunner;
  if (existing !== undefined) {
    return existing;
  }
  const runner = new_web_runner(modelSpec, undefined, runId);
  const continuation = chainContinuations.get(runId);
  if (continuation !== undefined) {
    continuation.delegationRunner = runner;
  } else {
    // No continuation (defensive: callers create it before advancing).
    chainContinuations.set(runId, {
      modelSpec,
      system: '',
      delegationRunner: runner,
      modelController: new AbortController(),
    });
  }
  return runner;
}

async function runChainScript(runId: string, script: string): Promise<void> {
  serverState.commandsRun += 1;
  // One token per Auto-Run submission (WEB-5): POST cancel aborts it and the
  // core executor kills the process group instead of waiting out the sleep.
  const exec_token = begin_chain_exec_token(runId);
  let reserved = false;
  try {
    if (!reserve_chain_execution(execution_counter, EXEC_MAX_CONCURRENCY)) {
      // Busy: throw into the catch below, which records the failed feedback
      // for the next model turn exactly like an executor failure (WEB-3).
      throw new Error('Server busy: max concurrent executions reached');
    } else {
      reserved = true;
    }
    const result = await run_guarded_execute({
      script,
      cwd: CWD,
      timeout_ms: EXEC_TIMEOUT_MS,
      max_output_bytes: EXEC_MAX_BUFFER,
      cancellation: exec_token.token,
    });
    const live_run = chainStore.getRun(runId);
    if (live_run === null || live_run.status === 'cancelled') {
      // Cancel landed mid-flight: record nothing after `cancelled`.
      return;
    } else {
      // Still live — record the execution below.
    }
    // Core verdict, core wording: non-zero exits record the failed variant
    // (with the FAILED self-healing preamble), never the executed wording.
    const record = build_chain_command_record({
      script,
      stdout: result.stdout,
      stderr: result.stderr,
      exit_code: result.exit_code,
      max_bytes: EXEC_OUTPUT_MAX_BYTES,
      max_tail_chars: CHAIN_FEEDBACK_TAIL_CHARS,
      redact: serverRedact,
    });
    chainStore.pushMessage(runId, { role: 'user', content: record.message });
    if (record.failed) {
      chainStore.appendEvent(runId, { type: 'failed', script, output: record.output, exitCode: result.exit_code });
    } else {
      chainStore.appendEvent(runId, { type: 'executed', script, output: record.output, exitCode: result.exit_code });
    }
  } catch (error: unknown) {
    if (exec_token.token.cancelled || chainStore.getRun(runId)?.status === 'cancelled') {
      // Cancelled mid-flight: the process is dead; no feedback follows it.
      return;
    } else {
      // Spawn failure (exit statuses never throw): the core self-heals
      // through FAILED feedback instead of failing the run.
    }
    const record = build_chain_command_record({
      script,
      stdout: model_error_message(error) || 'command executor failed',
      stderr: '',
      exit_code: null,
      max_bytes: EXEC_OUTPUT_MAX_BYTES,
      max_tail_chars: CHAIN_FEEDBACK_TAIL_CHARS,
      redact: serverRedact,
    });
    chainStore.pushMessage(runId, { role: 'user', content: record.message });
    chainStore.appendEvent(runId, { type: 'failed', script, output: record.output });
  } finally {
    exec_token.end();
    if (reserved) {
      release_chain_execution(execution_counter);
    } else {
      // The busy throw never held a slot — nothing to release.
    }
  }
}

/**
 * Advances one chain run server-side: calls the model, and either completes
 * (final answer, deny, failure, round cap) or pauses with a pending approval.
 * Every command after a confirm re-enters here, so the loop never lives in
 * the browser. Fail-closed: anything risky, disabled or undecidable stops
 * the run without executing.
 *
 * @param runId - Server-side run to advance.
 * @param modelSpec - Model alias or spec resolved for this run.
 * @param system - Effective system prompt (server-built project context).
 * @returns The fresh snapshot, or null when the run expired mid-flight.
 */
async function advanceChainRun(runId: string, modelSpec: string, system: string): Promise<ChainRunSnapshot | null> {
  /**
   * The one finish path for every loop exit (no script, denial,
   * delegation refused fg/bg, cap): asks once for the final visible
   * answer when work ran but the text is empty (CLI parity, F7), then
   * completes. A still-empty finish after work, with no denial
   * explanation or delegation record visible, fails instead (CLI
   * exit-1 parity) rather than completing empty after commands.
   *
   * @param visible - Visible text of the ending turn.
   * @param notice - Optional completed-event text (cap notice at the cap).
   * @returns The terminal snapshot (or the live one when the run died).
   */
  async function finish_chain_run(visible: string, notice?: string): Promise<ChainRunSnapshot | null> {
    const current = chainStore.getRun(runId);
    if (current === null || current.status !== 'running') {
      return current;
    } else {
      const commands_ran = current.events.some((event) => event.type === 'executed' || event.type === 'failed');
      const delegated = current.events.some(
        (event) => event.type === 'message' && event.text !== undefined && is_delegation_record_header(event.text),
      );
      const informative =
        delegated || current.events.some((event) => event.type === 'denied' && (event.text?.trim() ?? '') !== '');
      let text = visible;
      if (
        // CLI `result.text` parity: a tag-only answer strips to empty, so a
        // `<RUN>` at the cap still asks for the final visible answer.
        needs_final_answer({ commands_ran, delegated, text: strip_run_tags(visible) }) &&
        chainStore.markFinalAsked(runId) === true
      ) {
        chainStore.pushMessage(runId, { role: 'user', content: FINAL_ANSWER_INSTRUCTION });
        let reply: { text: string; reasoning: string | null };
        try {
          reply = await generateOnce(
            modelSpec,
            chainStore.messagesOf(runId),
            system,
            chainContinuations.get(runId)?.modelController?.signal,
          );
        } catch (error: unknown) {
          if (chainContinuations.get(runId)?.modelController?.signal.aborted === true) {
            // Cancel landed mid-call: the store already holds `cancelled`.
            return chainStore.getRun(runId);
          } else {
            // Guarded final call (WEB-2): a provider failure fails the run with
            // a consultable snapshot, never a raw 500 with the run left running.
            return chainStore.failRun(runId, model_error_message(error) || 'AI generation failed');
          }
        }
        // A cancel that landed during the final model call wins, like in the
        // loop body above: never append to a run that is no longer live.
        const live_run = chainStore.getRun(runId);
        if (live_run === null || live_run.status !== 'running') {
          return live_run;
        } else {
          // Still live — record the final answer below.
        }
        text = strip_delegation_tags(strip_think_tags(reply.text));
        chainStore.pushMessage(runId, { role: 'assistant', content: text });
        chainStore.setText(runId, text);
        chainStore.appendEvent(runId, { type: 'message', text });
      } else {
        // Nothing ran, an answer already exists, or the ask already happened.
      }
      if (strip_run_tags(text).trim() === '' && (commands_ran || delegated) && !informative) {
        return chainStore.failRun(runId, EMPTY_RESPONSE_MESSAGE);
      } else {
        // One `completed` event per run (WEB-11): the notice rides the event
        // the store stamps. A silently empty completion with no work at
        // all converts to `failed` inside the store (STR-6).
        return chainStore.completeRun(runId, text, notice);
      }
    }
  }
  for (;;) {
    const current = chainStore.getRun(runId);
    if (current === null || current.status !== 'running' || current.rounds >= CHAIN_ROUND_CAP) {
      break;
    } else {
      // Budget left — run the next model turn below.
    }
    let generated: { text: string; reasoning: string | null };
    try {
      // Turn context travels inside the store; snapshots stay replay-only.
      generated = await generateOnce(
        modelSpec,
        chainStore.messagesOf(runId),
        system,
        chainContinuations.get(runId)?.modelController?.signal,
      );
    } catch (error: unknown) {
      if (chainContinuations.get(runId)?.modelController?.signal.aborted === true) {
        // Cancel landed mid-call: the store already holds `cancelled`.
        return chainStore.getRun(runId);
      } else {
        return chainStore.failRun(runId, model_error_message(error) || 'AI generation failed');
      }
    }
    // A cancel that landed during the model call wins: never append to a
    // run that is no longer live.
    const fresh = chainStore.getRun(runId);
    if (fresh === null || fresh.status !== 'running') {
      return fresh;
    } else {
      // Still running — record the turn below.
    }
    // The tags are inert outside task mode: the prompt never teaches them, so
    // any tag in the answer is stripped as plain text and never starts a child.
    // Tag scanning never looks inside a literal `<think>` block: reasoning is
    // data, not an instruction.
    const scan = strip_think_tags(generated.text);
    const delegation = TASK === undefined ? { kind: null, objective: '', extras: 0 } : extract_delegation(scan);
    const visible_text = strip_delegation_tags(strip_think_tags(generated.text));
    chainStore.pushMessage(runId, { role: 'assistant', content: visible_text });
    chainStore.setText(runId, visible_text);
    chainStore.appendEvent(runId, { type: 'message', text: visible_text });
    chainStore.countRound(runId);
    if (delegation.extras > 0) {
      // The host honors one tag per answer; say so instead of dropping the
      // rest in silence.
      chainStore.appendEvent(runId, {
        type: 'denied',
        text: `Only the first delegation tag runs; ${delegation.extras} extra tag${delegation.extras === 1 ? '' : 's'} ignored.`,
      });
    } else {
      // No extra tag to report.
    }
    if (delegation.kind !== null) {
      const scripts_in_delegation = extract_runs(scan)
        .scripts.map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      for (const skipped_script of scripts_in_delegation) {
        chainStore.pushMessage(runId, { role: 'user', content: format_ignored_command(skipped_script) });
        chainStore.appendEvent(runId, { type: 'skipped', script: skipped_script });
      }
      if (delegation.kind === 'build' && !AUTO_EXECUTE) {
        // v2 nested: the child approval needs HTTP, so the POST cannot block
        // waiting for it (the client learns decisionId from the snapshot).
        // Run the delegation in background; the client polls GET and answers
        // via confirm, which wakes the bridge. `shortcut: background owns the
        // parent loop from here, foreground returns early for polling.`
        const bgModelSpec = modelSpec;
        const bgSystem = system;
        const bgVisible = visible_text;
        const bgKind = delegation.kind;
        const bgObjective = delegation.objective;
        (async () => {
          try {
            const delegated = await run_web_delegation(
              bgModelSpec,
              bgKind,
              bgObjective,
              undefined,
              chain_runner_for(runId, bgModelSpec),
              bgVisible,
            );
            const live = chainStore.getRun(runId);
            if (live === null || live.status === 'cancelled') {
              return;
            } else if ('refused' in delegated && delegated.refused === 'unavailable') {
              chainStore.appendEvent(runId, {
                type: 'denied',
                text: `${bgKind} delegation refused: ${delegated.reason}`,
              });
              dropContinuationIfTerminal(runId, await finish_chain_run(bgVisible));
              return;
            } else if ('refused' in delegated) {
              chainStore.appendEvent(runId, {
                type: 'denied',
                text: delegation_budget_notice(DELEGATION_BUDGET),
              });
              dropContinuationIfTerminal(runId, await finish_chain_run(bgVisible));
              return;
            } else {
              chainStore.pushMessage(runId, { role: 'user', content: delegated.record });
              chainStore.appendEvent(runId, { type: 'message', text: delegated.record });
              const snap = await advanceChainRun(runId, bgModelSpec, bgSystem);
              dropContinuationIfTerminal(runId, snap);
              return;
            }
          } catch (error: unknown) {
            chainStore.failRun(runId, model_error_message(error) || 'AI generation failed');
            dropContinuationIfTerminal(runId, chainStore.getRun(runId));
            return;
          }
        })().catch((error: unknown) => {
          console.error('Chain delegation background failed:', error instanceof Error ? error.message : String(error));
        });
        return chainStore.getRun(runId);
      }
      let delegated: Awaited<ReturnType<typeof run_web_delegation>>;
      try {
        delegated = await run_web_delegation(
          modelSpec,
          delegation.kind,
          delegation.objective,
          undefined,
          chain_runner_for(runId, modelSpec),
          visible_text,
        );
      } catch (error: unknown) {
        // Guarded foreground delegation: mirror the background catch above —
        // a runner failure fails the run with a consultable snapshot, never
        // a raw 500 with the run orphaned in `running` (DELEG-1 borda; the
        // core runner already resolves model failures as BLOCKED records).
        return chainStore.failRun(runId, model_error_message(error) || 'AI generation failed');
      }
      if ('refused' in delegated && delegated.refused === 'unavailable') {
        chainStore.appendEvent(runId, {
          type: 'denied',
          text: `${delegation.kind} delegation refused: ${delegated.reason}`,
        });
        return finish_chain_run(visible_text);
      } else if ('refused' in delegated) {
        chainStore.appendEvent(runId, {
          type: 'denied',
          text: delegation_budget_notice(DELEGATION_BUDGET),
        });
        return finish_chain_run(visible_text);
      }
      chainStore.pushMessage(runId, { role: 'user', content: delegated.record });
      chainStore.appendEvent(runId, { type: 'message', text: delegated.record });
      continue;
    }
    const scripts = extract_run_scripts(scan);
    const script = scripts[0];
    if (script === undefined) {
      // No script this turn: finish through the shared path (final ask
      // when work ran but the text is empty — CLI parity, not only at cap).
      return finish_chain_run(visible_text);
    } else if (script.length > CHAIN_MAX_TEXT_CHARS) {
      // Oversized <RUN> (WEB-15): never execute it or park it under an
      // opaque failure — record the cap, tell the model, and continue so
      // it can retry with a shorter command.
      const notice = `Command not executed: it exceeds the ${CHAIN_MAX_TEXT_CHARS}-character limit (${script.length} chars). Shorten the command and try again.`;
      chainStore.appendEvent(runId, { type: 'denied', script, text: notice });
      chainStore.pushMessage(runId, { role: 'user', content: notice });
      continue;
    } else {
      // Extra scripts are never dropped in silence (core parity): only the
      // first runs, the rest are recorded skipped and stay visible. One
      // instruction replaces the per-extra skip message, or the model repeats
      // its two-tag answer until the round cap.
      const extras = scripts.slice(1);
      for (const extra of extras) {
        chainStore.appendEvent(runId, { type: 'skipped', script: extra });
      }
      if (extras.length > 0) {
        chainStore.pushMessage(runId, { role: 'user', content: format_extras_instruction(extras) });
      } else {
        // One script — no extra instruction.
      }
    }
    const escalation = extract_escalation_justification(scan);
    const continuation = chainContinuations.get(runId);
    if (continuation !== undefined && continuation.escalated === undefined) {
      continuation.escalated = new Set<string>();
    }
    const escalated = continuation?.escalated;
    const key = script.trim();
    // One escalation per command: a repeat of the same script runs with no
    // justification, so the gate denies it like a plain high-risk script.
    const fresh_escalation =
      escalation !== null && (escalated === undefined || !escalated.has(key)) ? escalation : null;
    const gate = decide_chain_gate({
      no_exec: NO_EXEC,
      require_approval: REQUIRE_APPROVAL,
      auto_execute: AUTO_EXECUTE,
      permission_class: classify_web_script(script, CWD),
      ...(fresh_escalation !== null ? { escalation: fresh_escalation } : {}),
    });
    if (gate.action === 'deny' && gate.reason === 'no-exec') {
      // Contract wording: denied/disabled with --no-exec source, never
      // reason 'no-exec', and nothing is executed.
      chainStore.appendEvent(runId, { type: 'denied', script, text: 'disabled (--no-exec)' });
      return finish_chain_run(generated.text);
    } else if (gate.action === 'deny') {
      if (escalation !== null) {
        chainStore.appendEvent(runId, { type: 'message', text: format_escalation_request(script, escalation) });
      } else {
        // No escalation asked — the denial is the only decision event.
      }
      chainStore.appendEvent(runId, { type: 'denied', script, text: 'high-risk: blocked without execution' });
      return finish_chain_run(generated.text);
    } else if (gate.action === 'execute') {
      // Auto-Run (`-y`): the server executes the safe command itself instead
      // of pausing for an approval the operator already granted. Failures
      // self-heal through the next model turn (core parity), never fail the
      // run — the command output is now the context.
      await runChainScript(runId, script);
    } else {
      // No auto-run for this script: park on the pending machinery. With
      // `--require-approval` a high-risk script parks here too (ask with the
      // server-kept risk reason) instead of the denied branch above. An
      // escalation parks once without `--require-approval` and carries its
      // justification on the card.
      if (fresh_escalation !== null) {
        escalated?.add(key);
        chainStore.appendEvent(runId, { type: 'message', text: format_escalation_request(script, fresh_escalation) });
      } else {
        // Ordinary park — no escalation to audit.
      }
      const risk = highRiskReason(script);
      const card_risk =
        fresh_escalation !== null && risk !== undefined
          ? `${risk} — Escalation: ${fresh_escalation}`
          : fresh_escalation !== null
            ? `Escalation: ${fresh_escalation}`
            : risk;
      const pending = chainStore.requestApproval(runId, script, 'parent', card_risk, fresh_escalation ?? undefined);
      if (pending === null) {
        return chainStore.failRun(runId, 'Chain approval could not be recorded');
      } else {
        return chainStore.getRun(runId);
      }
    }
  }
  const capped = chainStore.getRun(runId);
  if (capped === null || capped.status !== 'running') {
    return capped;
  } else {
    // Cap reached: finish through the shared path (the final ask lives
    // there now, F7) with the cap notice riding the completed event.
    return finish_chain_run(capped.text, chain_limit_notice(CHAIN_ROUND_CAP));
  }
}

// API: Start a server-side chain run (additive; `/api/tell` stays compatible).
app.post('/api/chain', async (req, res) => {
  const payloadError = validateTellPayload(req.body);
  if (payloadError) {
    return res.status(400).json({ error: payloadError });
  }
  const { messages, modelAlias, systemPrompt } = req.body as {
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    modelAlias?: unknown;
    systemPrompt?: string | null;
  };
  if (modelAlias !== undefined && (typeof modelAlias !== 'string' || modelAlias.length > 256)) {
    return res.status(400).json({ error: 'modelAlias must be a string limited to 256 chars' });
  }

  if (!chainRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (10/min). Slow down.' });
  } else {
    // Under the rate limit — admission is checked below.
  }

  if (chainStore.size() >= CHAIN_MAX_RUNS) {
    return res.status(429).json({ error: 'Server busy: max concurrent chain runs reached' });
  } else {
    // Admission under the run cap — the run is created below.
  }

  const modelSpec = modelAlias || DEFAULT_MODEL;
  const key_error = missing_key_message(modelSpec);
  if (key_error !== undefined) {
    return res.status(400).json({ error: key_error });
  }
  serverState.aiTurns += 1;
  pruneContinuations();

  try {
    try {
      const resolved = resolve_model_spec(modelSpec);
      serverState.keysUsed.add(resolved.vendor);
    } catch {
      /* vendor unknown; skip */
    }

    // Convert messages to Vercel AI SDK format
    const formattedMessages = messages.map((m: any) => ({
      role: (m.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
      content: m.content,
    }));

    const effectiveSystem = compose_custom_system(systemPrompt ?? '', build_effective_system());

    let created;
    try {
      created = chainStore.createRun(formattedMessages);
    } catch {
      return res.status(429).json({ error: 'Server busy: max concurrent chain runs reached' });
    }
    chainContinuations.set(created.runId, {
      modelSpec,
      system: effectiveSystem,
      modelController: new AbortController(),
    });
    const snapshot = await advanceChainRun(created.runId, modelSpec, effectiveSystem);
    dropContinuationIfTerminal(created.runId, snapshot);
    if (snapshot === null) {
      return res.status(404).json({ error: 'Unknown or expired chain run' });
    } else {
      return res.json(snapshot);
    }
  } catch (error: any) {
    console.error('Error advancing chain run:', model_error_message(error));
    return res.status(500).json({ error: 'AI generation failed. Check server logs.' });
  }
});

// API: Replay a chain run (event sequence for idempotent clients).
// `?wait=<seconds>` long-polls (task_094): a running run with no pending
// holds the answer until the next version bump or the clamp, so a parked
// child surfaces the moment it parks instead of at the next client poll.
app.get('/api/chain/:runId', async (req, res) => {
  if (!chainGetRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (60/min). Slow down.' });
  }
  const snapshot = chainStore.getRun(String(req.params.runId || ''));
  if (snapshot === null) {
    // Genuinely unknown ids and TTL-expired runs share this answer: a
    // restart drops every run, and nothing resumes blindly.
    return res.status(404).json({ error: 'Unknown or expired chain run' });
  } else {
    const wait_seconds = Number(req.query['wait']);
    const wait_ms =
      Number.isFinite(wait_seconds) && wait_seconds > 0 ? Math.min(wait_seconds, CHAIN_WAIT_MAX_SECONDS) * 1000 : 0;
    if (wait_ms > 0 && snapshot.status === 'running' && snapshot.pending === null && snapshot.childPending === null) {
      // shortcut: a client that leaves mid-wait keeps its store waiter
      // until the next stamp or the timeout; nothing else needs the entry.
      const waited = await chainStore.waitForChange(snapshot.runId, snapshot.version, wait_ms);
      if (res.writableEnded || res.destroyed) {
        // The client left during the wait — there is nobody to answer.
        return;
      } else if (waited === null) {
        return res.status(404).json({ error: 'Unknown or expired chain run' });
      } else {
        return res.json(waited);
      }
    } else {
      return res.json(snapshot);
    }
  }
});

// API: Answer a pending chain approval (approve runs the server-kept script
// exactly once; skip continues without it). Any script/command/path field in
// the body is a 400 — the client never supplies free scripts.
app.post('/api/chain/:runId/confirm', async (req, res) => {
  const validation = validate_chain_decision_payload(req.body);
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }
  if (!chainRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (10/min). Slow down.' });
  }
  const runId = String(req.params.runId || '');
  // Atomic admission (WEB-3): a parent approval reserves its execution slot
  // before the gate consumes the decision, so a busy server answers 429 with
  // the decision still retryable. Child approvals reserve nothing here —
  // the delegation executor reserves when the child command actually runs.
  const pending_snapshot = chainStore.getRun(runId);
  const isChildDecision = pending_snapshot?.childPending?.decisionId === validation.value.decision_id;
  // WEB-14: an escalated park approves like a `--require-approval` park; the
  // stored flag (not the card text) is the authority.
  const escalated_decision =
    (isChildDecision ? pending_snapshot?.childPending?.escalation : pending_snapshot?.pending?.escalation) !==
    undefined;
  let executionReserved = false;
  if (validation.value.decision === 'approve' && !isChildDecision) {
    if (!reserve_chain_execution(execution_counter, EXEC_MAX_CONCURRENCY)) {
      return res.status(429).json({ error: 'Server busy: max concurrent executions reached' });
    } else {
      executionReserved = true;
    }
  } else {
    // Skip and child decisions hold no slot at confirm time.
  }
  const releaseExecution = (): void => {
    if (executionReserved) {
      executionReserved = false;
      release_chain_execution(execution_counter);
    } else {
      // Nothing held — skip and child decisions never reserved.
    }
  };
  const gate = chainStore.tryBeginConfirm(runId, validation.value);
  if (!gate.ok) {
    releaseExecution();
    return res.status(chainConfirmHttpStatus(gate.error)).json({ error: gate.error });
  } else if ('snapshot' in gate) {
    // Same decision id + same verdict replayed: stored result, no re-execution.
    releaseExecution();
    return res.json(gate.snapshot);
  } else {
    // Single-flight approval below: the script runs at most once per
    // decision id, and every failure below stays fail-closed (no execution).
  }
  const script = gate.script;
  const decisionId = validation.value.decision_id;
  const isChildApproval = isChildDecision;
  if (isChildApproval) {
    // v2 nested approval: the child waits on a deferred promise in
    // `childResolvers`. The confirm only records approved/skipped/denied and
    // wakes the delegation; execution stays inside the delegation runner.
    const resolver_key = child_resolver_key(runId, decisionId);
    const resolver = childResolvers.get(resolver_key);
    if (NO_EXEC) {
      const snapshot = chainStore.finishConfirm(runId, decisionId, {
        type: 'denied',
        script,
        text: 'disabled (--no-exec)',
        status: 'running',
      });
      if (resolver !== undefined) {
        childResolvers.delete(resolver_key);
        resolver.resolve('denied');
      }
      dropContinuationIfTerminal(runId, snapshot);
      return res.status(403).json({ error: 'disabled', run: snapshot });
    } else if (
      is_web_blocked_script(script.replace(/^\[sub-tarefa\] /, ''), CWD, REPO_ROOT) &&
      !REQUIRE_APPROVAL &&
      !escalated_decision
    ) {
      const snapshot = chainStore.finishConfirm(runId, decisionId, {
        type: 'denied',
        script,
        text: 'high-risk: blocked without execution',
        status: 'running',
      });
      if (resolver !== undefined) {
        childResolvers.delete(resolver_key);
        resolver.resolve('denied');
      }
      dropContinuationIfTerminal(runId, snapshot);
      return res.status(403).json({ error: 'high-risk script blocked without execution', run: snapshot });
    } else if (validation.value.decision === 'skip') {
      const skipped = chainStore.finishConfirm(runId, decisionId, {
        type: 'skipped',
        script,
        status: 'running',
      });
      if (skipped === null) {
        return res.status(404).json({ error: 'Unknown or expired chain run' });
      } else {
        if (resolver !== undefined) {
          childResolvers.delete(resolver_key);
          resolver.resolve('skipped');
        }
        const settled = chainStore.settleDecision(runId, decisionId);
        dropContinuationIfTerminal(runId, settled ?? skipped);
        return res.json(settled ?? skipped);
      }
    } else {
      const approved = chainStore.finishConfirm(runId, decisionId, {
        type: 'approved',
        script,
        status: 'running',
      });
      if (approved === null) {
        return res.status(404).json({ error: 'Unknown or expired chain run' });
      } else {
        if (resolver !== undefined) {
          childResolvers.delete(resolver_key);
          resolver.resolve('approved');
        }
        const settled = chainStore.settleDecision(runId, decisionId);
        dropContinuationIfTerminal(runId, settled ?? approved);
        return res.json(settled ?? approved);
      }
    }
  } else if (NO_EXEC) {
    const snapshot = denyChainScript(runId, decisionId, script, 'disabled', '--no-exec');
    dropContinuationIfTerminal(runId, snapshot);
    releaseExecution();
    return res.status(403).json({ error: 'disabled', run: snapshot });
  } else if (is_web_blocked_script(script, CWD) && !REQUIRE_APPROVAL && !escalated_decision) {
    const snapshot = denyChainScript(runId, decisionId, script, 'high-risk', 'risk-check');
    dropContinuationIfTerminal(runId, snapshot);
    releaseExecution();
    return res.status(403).json({ error: 'high-risk script blocked without execution', run: snapshot });
  } else if (validation.value.decision === 'skip') {
    chainStore.pushMessage(runId, { role: 'user', content: format_command_skipped(script) });
    const skipped = chainStore.finishConfirm(runId, decisionId, {
      type: 'skipped',
      script,
      status: 'running',
    });
    if (skipped === null) {
      return res.status(404).json({ error: 'Unknown or expired chain run' });
    } else if (skipped.status === 'cancelled') {
      // A cancel landed mid-flight: the skip is recorded, the run stays
      // cancelled and the loop never resumes.
      const settled = chainStore.settleDecision(runId, decisionId);
      dropContinuationIfTerminal(runId, settled ?? skipped);
      return res.json(settled ?? skipped);
    } else {
      let continued: ChainRunSnapshot | null = null;
      try {
        continued = await continueChainAfterConfirm(runId);
      } catch (error: unknown) {
        // The continuation failed — the run stays answerable, but the caller
        // must learn that the chain could not advance.
        console.error('Chain continuation failed:', error instanceof Error ? error.message : String(error));
        const settled_failed = chainStore.settleDecision(runId, decisionId);
        dropContinuationIfTerminal(runId, settled_failed ?? skipped);
        return res.status(500).json({ error: 'Chain continuation failed', run: settled_failed ?? skipped });
      }
      // Settle the idempotency snapshot on the post-continuation state so a
      // retry replays exactly this answer (never a stale prefix, never a re-run).
      const settled = chainStore.settleDecision(runId, decisionId);
      dropContinuationIfTerminal(runId, settled ?? continued);
      return res.json(settled ?? continued ?? skipped);
    }
  } else {
    serverState.commandsRun += 1;
    // The execution slot was reserved before the gate above (WEB-3). It is
    // released right after the execution, before the continuation (the
    // finally below stays as the safety net for the error paths).
    // One token per approval decision (WEB-5): POST cancel aborts it, the
    // core executor kills the process group, and `end` in the finally below
    // deregisters it so nothing leaks into the next decision of this run.
    const exec_token = begin_chain_exec_token(runId);
    try {
      // Same core executor as /api/execute: the exit status never throws.
      // Verdict and wording are the core's — a non-zero exit records the
      // failed variant, and the redaction boundary always applies (consent
      // authorizes execution, never secret exfiltration).
      const result = await run_guarded_execute({
        script,
        cwd: CWD,
        timeout_ms: EXEC_TIMEOUT_MS,
        max_output_bytes: EXEC_MAX_BUFFER,
        cancellation: exec_token.token,
      });
      const record = build_chain_command_record({
        script,
        stdout: result.stdout,
        stderr: result.stderr,
        exit_code: result.exit_code,
        max_bytes: EXEC_OUTPUT_MAX_BYTES,
        max_tail_chars: CHAIN_FEEDBACK_TAIL_CHARS,
        redact: serverRedact,
      });
      chainStore.pushMessage(runId, { role: 'user', content: record.message });
      // A failing command self-heals through the next model turn (same
      // protocol as the CLI chain), it does not fail the run.
      const event_type = record.failed ? 'failed' : 'executed';
      const executed = chainStore.finishConfirm(runId, decisionId, {
        type: event_type,
        script,
        output: record.output,
        exitCode: result.exit_code,
        status: 'running',
      });
      if (executed === null) {
        return res.status(404).json({ error: 'Unknown or expired chain run' });
      } else if (executed.status === 'cancelled') {
        const settled = chainStore.settleDecision(runId, decisionId);
        dropContinuationIfTerminal(runId, settled ?? executed);
        return res.json(settled ?? executed);
      } else {
        // Release the gate slot before the continuation: the reservation
        // covers the decision and its execution; continuation turns reserve
        // their own slots when they actually execute commands.
        releaseExecution();
        let continued: ChainRunSnapshot | null = null;
        try {
          continued = await continueChainAfterConfirm(runId);
        } catch (error: unknown) {
          // Continuation failure is not an executor failure: fail the RUN
          // with a consultable snapshot instead of denying a decision that
          // already finished (which answered 500 with `run: null`).
          console.error('Chain continuation failed:', error instanceof Error ? error.message : String(error));
          const failed = chainStore.failRun(runId, model_error_message(error) || 'AI generation failed');
          const settled = chainStore.settleDecision(runId, decisionId);
          dropContinuationIfTerminal(runId, settled ?? failed ?? executed);
          return res.json(settled ?? failed ?? executed);
        }
        const settled = chainStore.settleDecision(runId, decisionId);
        dropContinuationIfTerminal(runId, settled ?? continued);
        return res.json(settled ?? continued ?? executed);
      }
    } catch (error: any) {
      // Spawn/cancellation failure only (exit statuses never throw): fail
      // closed without recording a fabricated execution.
      const snapshot = denyChainScript(runId, decisionId, script, 'executor-error', String(error?.message ?? error));
      dropContinuationIfTerminal(runId, snapshot);
      if (snapshot?.status === 'cancelled') {
        // The cancel killed the process mid-flight: answer the cancelled
        // snapshot, not an executor error for a user-requested stop.
        return res.json(snapshot);
      } else {
        return res.status(500).json({ error: 'command executor failed', run: snapshot });
      }
    } finally {
      exec_token.end();
      releaseExecution();
    }
  }
});

// API: Cancel a chain run (invalidates any pending approval; idempotent).
app.post('/api/chain/:runId/cancel', (req, res) => {
  if (!chainRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (10/min). Slow down.' });
  }
  // EXEC-2: abort the in-flight model call too, not only exec tokens.
  chainContinuations.get(String(req.params.runId || ''))?.modelController?.abort();
  const snapshot = chainStore.cancelRun(String(req.params.runId || ''));
  dropContinuationIfTerminal(String(req.params.runId || ''), snapshot);
  if (snapshot === null) {
    return res.status(404).json({ error: 'Unknown or expired chain run' });
  } else {
    return res.json(snapshot);
  }
});

/**
 * Continues a run after a confirm decision: replays the model loop with the
 * run's own model and system prompt. Stored alongside the run so a confirm
 * resumes the same context the creation call built.
 *
 * @param runId - Run whose loop should continue.
 * @returns The fresh snapshot, or null when the run expired mid-flight.
 */
async function continueChainAfterConfirm(runId: string): Promise<ChainRunSnapshot | null> {
  const continuation = chainContinuations.get(runId);
  if (continuation === undefined) {
    return chainStore.getRun(runId);
  } else {
    return advanceChainRun(runId, continuation.modelSpec, continuation.system);
  }
}

// ---------------------------------------------------------------------------
// Session persistence API (.tell/)
// ---------------------------------------------------------------------------

// API: Get current session (persisted + live server facts + live scrollbacks)
app.get('/api/session', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the session merges below.
  }
  const session = mergePaneScrollback(loadSession(CWD) || emptySession(CWD));
  // NOTE: INITIAL_PROMPT is intentionally NOT injected into messages — the
  // client fills the chat inbox with it instead (see /api/config).
  session.keysUsed = [...serverState.keysUsed];
  session.filesChanged = [...serverState.filesChanged];
  session.stats = { ...session.stats, commandsRun: serverState.commandsRun, aiTurns: serverState.aiTurns };
  return res.json({ session });
});

// API: Save session state (client sends client-owned fields; server merges facts)
app.put('/api/session', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the payload validates below.
  }
  const body = req.body?.session as Partial<TellSession> | undefined;
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ error: 'session object is required' });
  }
  const invalid = validateSessionPayload(body);
  if (invalid !== null) {
    return res.status(400).json({ error: invalid });
  }
  const merged = buildMergedSession(body);
  const ok = saveSession(CWD, merged);
  return res.json({ success: ok, session: merged });
});

// API: List session history snapshots
app.get('/api/session/history', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — history lists below.
  }
  return res.json({ history: listHistory(CWD) });
});

// API: Read a single snapshot (used for restore and download)
app.get('/api/session/history/:name', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the snapshot resolves below.
  }
  const name = path.basename(String(req.params.name || ''));
  if (!name.endsWith('.json')) {
    return res.status(400).json({ error: 'Invalid snapshot name' });
  }
  const full = canonical_path(CWD, path.join('.tell', 'history', name));
  if (!full) {
    return res.status(400).json({ error: 'Invalid snapshot name' });
  }
  if (!fs.existsSync(full)) {
    return res.status(404).json({ error: 'Snapshot not found' });
  }
  let fd: number | null = null;
  try {
    fd = open_regular_file(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const session = JSON.parse(fs.readFileSync(fd, 'utf8'));
    return res.json({ name, session });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
});

// API: Delete a snapshot
app.delete('/api/session/history/:name', (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the unlink runs below.
  }
  const name = path.basename(String(req.params.name || ''));
  if (!name.endsWith('.json')) {
    return res.status(400).json({ error: 'Invalid snapshot name' });
  }
  const full = canonical_path(CWD, path.join('.tell', 'history', name));
  if (!full) {
    return res.status(400).json({ error: 'Invalid snapshot name' });
  }
  if (!fs.existsSync(full)) {
    return res.status(404).json({ error: 'Snapshot not found' });
  }
  try {
    fs.unlinkSync(full);
    return res.json({ success: true, history: listHistory(CWD) });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// API: Force a snapshot (and refresh git changes before persisting)
app.post('/api/session/snapshot', async (req, res) => {
  if (!apiRateLimit.check(clientIp(req))) {
    return res.status(429).json({ error: 'Rate limit exceeded (120/min). Slow down.' });
  } else {
    // Under the limit — the snapshot persists below.
  }
  try {
    const gitChanges = await listGitChanges(CWD);
    for (const line of gitChanges) serverState.filesChanged.add(line);
    const body = req.body?.session as Partial<TellSession> | undefined;
    const merged = buildMergedSession(body || {});
    const name = createSnapshot(CWD, merged);
    const saved = saveSession(CWD, merged);
    return res.json({ success: Boolean(name && saved), name, gitChanges, history: listHistory(CWD) });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// A rejected promise in one request must never take the whole sandbox down
// (every PTY pane and every in-flight run would die with it). Express 4 does
// not catch async handler rejections, so the guard lives here.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason instanceof Error ? reason.message : String(reason));
});

// Free the task lock on shutdown signals (128 + signal number): the holder
// pid goes stale anyway, so this only cleans up at once. Cancelling the live
// tokens first kills every in-flight child group (the executor sends the
// tree SIGTERM synchronously), so no command outlives the server exit.
function cancel_live_exec_tokens(): void {
  for (const token of [...liveExecTokens]) {
    token.cancel();
  }
}
process.on('SIGINT', () => {
  cancel_live_exec_tokens();
  if (TASK !== undefined) release_task_run(TASK, TASK_RUN_ID);
  process.exit(130);
});
process.on('SIGTERM', () => {
  cancel_live_exec_tokens();
  if (TASK !== undefined) release_task_run(TASK, TASK_RUN_ID);
  process.exit(143);
});

/**
 * True when a URL path must never become a file answer (WEB-1).
 *
 * `.tell/` is session data, never an asset: the deny is absolute, with or
 * without a token. The path is decoded and normalized first, so encoded or
 * dotted variants cannot slip past; the shared sensitive-path predicate
 * covers `.env*`, keys, certs and `.git` beside it.
 *
 * @param urlPath - Request path from the URL line.
 * @returns True when the static layer must answer 404.
 */
function is_denied_static_path(urlPath: string): boolean {
  let decoded = urlPath;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    // Malformed encoding stays as-is; the segment checks below still run.
  }
  const parts: string[] = [];
  for (const segment of decoded.replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') {
      // Empty or current-dir segment carries no meaning.
    } else if (segment === '..') {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.includes('.tell') || isSensitiveRelPath(parts.join('/'));
}

// Serve the built client from `dist/` (the published `tell-web` binary) and
// use Vite only for source/dev runs. Relying on NODE_ENV alone left the
// documented `tell-web --cwd <project>` invocation serving Vite from the
// project cwd with no index.html (404 on `/`).
async function startServer() {
  const server = http.createServer(app);
  // Unknown `/api/*` paths answer JSON instead of the SPA HTML.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });
  const assetMode = resolveAssetMode({
    nodeEnv: process.env['NODE_ENV'],
    distIndexExists: fs.existsSync(path.join(__dirname, 'index.html')),
  });
  // WEB-1 gate (both modes, before Vite and the static bundle): session data
  // under `.tell/` and sensitive files never become HTTP assets. A token
  // gate here would break the pre-login page load, so the deny is absolute.
  app.use((req, res, next) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && is_denied_static_path(req.path)) {
      res.status(404).end();
    } else {
      next();
    }
  });

  if (assetMode === 'vite') {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: { server }, fs: { deny: ['**/.tell/**'] } },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = __dirname;
    app.use('/assets', express.static(path.join(distPath, 'assets')));
    app.get('/server.js', (_req, res) => res.status(404).end());
    app.get('*', (_req, res) => {
      return res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  attachTerminalServer(server, {
    cwd: CWD,
    token: TELL_TOKEN || undefined,
    allowedHosts: ALLOWED_HOSTS,
    noExec: NO_EXEC,
    authRateLimit,
  });

  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`Error: the port ${PORT} is already in use on ${HOST}. Stop the other process, or use --port.`);
    } else {
      console.error(`Error: the server cannot listen on ${HOST}:${PORT}: ${error.message}`);
    }
    process.exit(EXIT_CONFIG_ERROR);
  });

  server.listen(PORT, HOST, () => {
    const address = server.address();
    const boundPort = typeof address === 'object' && address ? address.port : PORT;
    console.log(`Tell AI custom backend running at http://${HOST}:${boundPort}`);
    if (TELL_TOKEN) console.log('API auth: TELL_TOKEN active (Bearer required on /api/*)');
    else console.log('API auth: disabled (set TELL_TOKEN to require a Bearer token)');
    if (!TELL_TOKEN && !is_loopback_host(HOST)) {
      console.error(
        `WARNING: this server binds ${HOST} with no TELL_TOKEN. Any client that can reach the port can run commands. Set TELL_TOKEN, or bind 127.0.0.1.`,
      );
    } else {
      // Loopback or authenticated — no warning.
    }
  });
}

startServer();
