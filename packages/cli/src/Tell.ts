import { spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import {
  acquire_context_file_lock,
  acquire_task_run,
  assess_base_risk,
  assert_task_resettable,
  assert_task_value,
  build_execution_options,
  build_project_context,
  chain_limit_notice,
  classify_script,
  derive_always_prefix,
  discard_unused_task,
  collect_exec_secrets,
  collect_sensitive_file_secrets,
  create_base_risk_port,
  create_cancellation_token,
  type CancellationToken,
  create_delegation_runner,
  create_secret_redactor,
  DEFAULT_CONTEXT_MAX_CHARS,
  DEFAULT_EXEC_TIMEOUT_MS,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_MAX_CHAIN_STEPS,
  DEFAULT_OUTPUT_MAX_BYTES,
  DEFAULT_STDIN_MAX_BYTES,
  DEFAULT_STDIN_TIMEOUT_MS,
  DELEGATION_MAX_DELEGATIONS,
  DELEGATION_RECORD_CONTEXT_MAX_CHARS,
  DELEGATION_SUMMARY_MAX_CHARS,
  type DelegationDisplay,
  type DelegationOutcome,
  type DelegationRequest,
  type DelegationResult,
  EXIT_CONFIG_ERROR,
  EXIT_LIMIT,
  EXIT_MODEL_ERROR,
  EXIT_TIMEOUT,
  FINAL_ANSWER_INSTRUCTION,
  find_repo_root,
  format_child_project_context,
  format_command_result,
  HOST_DEFAULT_MODEL,
  format_command_skipped,
  format_ignored_command,
  indent_record,
  is_task_id,
  needs_final_answer,
  new_task_run_id,
  list_task_ids,
  merge_tell_results,
  missing_vendor_key,
  MAX_CHAIN_STEPS,
  create_delegation_display,
  delegation_prompt_section,
  parse_runtime_limits,
  type Redactor,
  read_task_origin_cwd,
  record_task_origin_cwd,
  release_task_run,
  reserve_task_dir,
  resolve_max_delegations,
  resolve_path_token,
  resolve_task_value,
  type RuntimeLimits,
  runtime_env_from_process,
  split_context_turns,
  split_task_value,
  StdinLimitError,
  strip_delegation_tags,
  task_context_file,
  task_name_from_prompt,
  task_name_from_ref,
  truncate_context,
  truncate_output,
  wipe_task_dir,
} from '@tell-ai/core';
import {
  type AskInstance,
  create_ask_ai,
  get_system_prompt,
  list_custom_models,
  MODELS,
  resolve_model_spec,
  strip_run_tags,
  strip_think_tags,
  summarize_context,
  WIRE_APIS,
} from '@tell-ai/sdk';
import { Command } from 'commander';
import {
  type CliExecInput,
  type CoreConfig,
  create_cli_approval,
  create_cli_executor,
  create_cli_memory_storage,
  create_cli_model,
  create_core_runtime,
  lock_process_environment,
  READLINE_CONFIRM_TIMEOUT_MS,
  resolve_cli_exec_input,
  type RuntimeCallbacks,
  resolve_cli_core_config,
  script_touches_outside_cwd,
  type TellResult,
} from './core-adapters';
import { load_sdk_config } from './env';
import {
  type ContextEntry,
  list_sessions,
  print_history_list,
  print_search_results,
  sanitize_approval_text,
  sanitize_label,
  sanitize_terminal_text,
  search_contexts,
  search_sessions,
  short_id,
  show_entry,
} from './history';
import { expand_mentions } from './mentions';
import {
  compose_system_prompt,
  append_always_pattern,
  trust_project,
  load_tellrc,
  resolve_model_input,
  resolve_tellrc,
  resolve_tellrc_system_text,
  validate_temperature,
} from './tellrc';

// The host default only: `TELL_MODEL` belongs to the tellrc env layer
// (`resolve_tellrc` reads it), so this constant must not read it a second
// time — one layer, one read. Flag and positional alias win above it.
const DEFAULT_MODEL = HOST_DEFAULT_MODEL.cli;
const STDIN_TIMEOUT = DEFAULT_STDIN_TIMEOUT_MS;
// Chars of accumulated conversation context; beyond this the oldest part is
// summarized away (LLM windows are far below 64K chars of raw history).
// Single owner of the value lives in `@tell-ai/core`; this alias keeps
// historical references working without a second constant.
const MAX_CONTEXT_CHARS = DEFAULT_CONTEXT_MAX_CHARS;
/** Shell exit status for a child killed by a signal: `128 + signal number`. */
const SIGNAL_EXIT_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGCHLD: 17,
  SIGCONT: 18,
  SIGSTOP: 19,
  SIGTSTP: 20,
  SIGTTIN: 21,
  SIGTTOU: 22,
  SIGURG: 23,
  SIGXCPU: 24,
  SIGXFSZ: 25,
  SIGVTALRM: 26,
  SIGPROF: 27,
  SIGWINCH: 28,
  SIGIO: 29,
  SIGPWR: 30,
  SIGSYS: 31,
};

/**
 * Maps a child exit to an exit code (shell `128 + signal` convention).
 *
 * A killed child reports a null code plus its signal; a spawn failure
 * reports null with no signal and keeps the error handler's status.
 *
 * @param exit_code - Child exit code (null when killed by a signal).
 * @param signal - Signal that killed the child (null on normal exit).
 * @returns The exit code, or null to keep the current status.
 */
function exit_code_for_child(exit_code: number | null, signal: string | null): number | null {
  if (exit_code !== null) {
    return exit_code;
  } else if (signal !== null && SIGNAL_EXIT_NUMBERS[signal] !== undefined) {
    return 128 + SIGNAL_EXIT_NUMBERS[signal];
  } else if (signal !== null) {
    return 130;
  } else {
    return null;
  }
}

type CliOptions = {
  model?: string;
  context?: boolean;
  ctx?: boolean | string;
  name?: boolean;
  task?: boolean | string;
  history?: boolean | string;
  yes?: boolean;
  chain?: boolean;
  exec?: boolean;
  input?: boolean;
  web?: boolean;
  stream?: boolean;
  think?: boolean;
  tags?: boolean;
  output?: boolean;
  delegation?: boolean;
  quiet?: boolean;
  cwd?: string;
  models?: boolean;
  requireApproval?: boolean;
  trustProject?: boolean;
  profile?: string;
  system?: string;
  systemFile?: string;
  temperature?: string;
  contextMaxChars?: string;
  stdinTimeout?: string | boolean;
  noStdinTimeout?: boolean;
  stdinMaxBytes?: string;
  execTimeout?: string;
  maxChain?: string;
  maxBuffer?: string;
  outputMaxBytes?: string;
  maxDelegations?: string;
  delegationRepost?: string;
  envPassthrough?: string;
};

type ParsedInput = { model: string; parts: string[]; readStdin: boolean };

// The resolved plan for how the current invocation should read/write context:
// - 'none': no context flag was given (legacy one-shot behavior, default context is cleared).
// - 'default': `-c`, bare `--ctx`, or prompt text supplied through `--ctx` — the
//   per-directory + model context (its file name is the sha256 hash, so `%<hash>` addresses it too).
// - 'existing': `--ctx @N` or `--ctx %id` resolved to an already-saved context.
// - 'create': `--ctx %id -n` (explicit reset) or a `%id` with no saved match.
// `promptFromRef` carries the text after a ref (or the whole bare value) so it
// is prepended to the positional prompt without ever reaching `expand_mentions`
// as a mention token.
type ContextPlan =
  | { $: 'none' }
  | { $: 'default'; file: string; promptFromRef?: string }
  | { $: 'existing'; file: string; label: string; promptFromRef?: string }
  | { $: 'create'; file: string; label: string; promptFromRef?: string };

// The resolved plan for one task-mode invocation. The id is `task-NNN-name`;
// `main.txt` inside its directory is the context file that `--ctx` would use.
// `reset` starts empty (`-n`): the in-memory context is empty from the
// start, but the on-disk wipe waits for the first save (`reset_pending`).
type TaskPlan = {
  id: string;
  dir: string;
  file: string;
  resumed: boolean;
  reset: boolean;
  prompt: string;
  /** This invocation's run id: its live-run lock and child-record suffix. */
  run_id: string;
  /** True while a `-n` wipe still waits for the first save (TASK-1). */
  reset_pending: boolean;
};

// Discard/release uses the core owner (`discard_unused_task`): TaskPlan carries the same shape.

// The effective gate input lives in `./core-adapters` (single owner shared
// with the approval port); the readline prompt below only renders it.

type ConversationState = {
  firstPrompt: string;
  timeline: string[];
  autoContinue: boolean;
  exec_input: CliExecInput;
  saveContext: boolean;
  /** Chars of this run's logical context already saved (merge-on-save cursor). */
  saved_context_chars: number;
  /** True once `Created task:` printed at the first successful save (TASK-9). */
  task_created_announced?: boolean;
  stream: boolean;
  think: boolean;
  showTags: boolean;
  showOutput: boolean;
  showDelegation: boolean;
  /** Pipe fallback: no terminal, so progress is suppressed (one answer). */
  silent: boolean;
  /** Terminal: the run prints everything, then the progress block is erased. */
  erase: boolean;
  coreConfig: CoreConfig;
  customSystemText?: string;
  temperature?: number;
  /** Host-declared plain env names allowed through the child allowlist. */
  envPassthrough?: string[];
  limits: RuntimeLimits;
  task?: TaskPlan;
};

const CREATED_DIRS = new Set<string>();

// Best-effort tightening of a store's permissions. `mkdir`/`open` only apply
// `mode` at creation, so a store written by an older version (or with a lax
// umask) would otherwise stay group/other readable forever.
function tighten_permissions(target: string, mode: number): void {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // Exotic filesystems (and some Windows setups) reject chmod — never let
    // the permission repair fail the actual write.
  }
}

function ensure_dir(dir: string): void {
  if (CREATED_DIRS.has(dir)) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  tighten_permissions(dir, 0o700);
  CREATED_DIRS.add(dir);
}

function model_label(model: string): string {
  const spec = resolve_model_spec(model);
  return `${spec.vendor}:${spec.model}:${spec.thinking}${spec.fast ? ':fast' : ''}`;
}

function is_model_spec(value: string, custom_aliases?: Record<string, string>): boolean {
  const owns = (record: Record<string, string>, key: string): boolean =>
    Object.prototype.hasOwnProperty.call(record, key);
  if (custom_aliases !== undefined && owns(custom_aliases, value)) return true;
  const bare = value.startsWith('.') ? value.slice(1) : value;
  if (custom_aliases !== undefined && owns(custom_aliases, bare)) return true;
  if (Object.prototype.hasOwnProperty.call(MODELS, bare)) return true;
  if (!bare.includes(':')) return false;
  try {
    resolve_model_spec(bare);
    return true;
  } catch {
    return false;
  }
}
function print_model_help(): void {
  const rows: [string, string][] = Object.entries(MODELS).map(([alias, spec]) => [alias, model_label(spec)]);
  const alias_width = Math.max('Alias'.length, ...rows.map(([alias]) => alias.length));
  console.log('Usage: tell -m <model> "message"\n');
  console.log(`${'Alias'.padEnd(alias_width)}  Model`);
  console.log(`${'-'.repeat(alias_width)}  ${'-'.repeat(48)}`);
  for (const [alias, spec] of rows) console.log(`${alias.padEnd(alias_width)}  ${spec}`);
  console.log('\nFull specs are also accepted: vendor:model[:thinking]');
}

/**
 * Prints every model the configured custom endpoint exposes, grouped by the wire
 * it would be called with, so `tell -m custom:<model>` can be copied straight
 * from the listing.
 */
async function print_custom_models(): Promise<void> {
  let models: Awaited<ReturnType<typeof list_custom_models>>;
  let endpoint = '';
  try {
    const config = await load_sdk_config();
    models = await list_custom_models(config);
    endpoint = config.urls.custom ?? '';
  } catch (error) {
    console.error('\x1b[31m%s\x1b[0m', format_model_error(error));
    process.exitCode = EXIT_MODEL_ERROR;
    return;
  }
  console.log('Usage: tell -m custom:<model> "message"\n');
  console.log(`${models.length} models at ${endpoint}\n`);
  const wire_width = Math.max('Wire'.length, ...WIRE_APIS.map((wire) => wire.length));
  console.log(`${'Wire'.padEnd(wire_width)}  Model`);
  console.log(`${'-'.repeat(wire_width)}  ${'-'.repeat(40)}`);
  for (const wire of WIRE_APIS) {
    for (const model of models.filter((entry) => entry.wire === wire)) {
      console.log(`${wire.padEnd(wire_width)}  custom:${sanitize_terminal_text(model.id)}`);
    }
  }
  if (models.length === 0) console.log('(the endpoint returned no models)');
  console.log('\nSet CUSTOM_MODEL to use "tell -m custom" without a model id.');
  console.log('Set CUSTOM_API to pin the wire when the endpoint routes one id differently.');
}

// Risk classification, the scrubbed command environment and the `exec`
// transport moved to `./core-adapters` (core-owned ports); this file keeps
// only the readline prompt, history/context UX and the response loop.

async function read_stdin(limits?: RuntimeLimits): Promise<string> {
  if (process.stdin.isTTY) return '';
  const timeout_ms = limits?.stdin_timeout_ms ?? STDIN_TIMEOUT;
  const max_bytes = limits?.stdin_max_bytes ?? DEFAULT_STDIN_MAX_BYTES;
  return new Promise((resolve, reject) => {
    const timer =
      timeout_ms > 0
        ? setTimeout(() => {
            cleanup();
            reject(new StdinLimitError('timeout', `stdin read timed out after ${timeout_ms / 1000}s`));
          }, timeout_ms)
        : undefined;

    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      process.stdin.removeListener('data', on_data);
      process.stdin.removeListener('end', on_end);
      process.stdin.removeListener('error', on_error);
    };
    const on_data = (chunk: Buffer): void => {
      bytes += chunk.length;
      if (bytes > max_bytes) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new StdinLimitError('overflow', `stdin exceeded ${max_bytes} bytes`));
        } else {
          // Already settled — ignore late data.
        }
      } else {
        chunks.push(chunk);
      }
    };
    const on_end = (): void => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(Buffer.concat(chunks).toString('utf8').trimEnd());
      } else {
        // Overflow/timeout already rejected — ignore end.
      }
    };
    const on_error = (err: Error): void => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      } else {
        // Already settled — ignore error.
      }
    };
    process.stdin.on('data', on_data);
    process.stdin.on('end', on_end);
    process.stdin.on('error', on_error);
  });
}

function history_dir(): string {
  return path.join(os.homedir(), '.ai', 'tell_history');
}

// The conversation log is a convenience store: a read-only or full `~/.ai`
// must never abort the run (and must never be reported as a model error).
// A missing log returns null and every append becomes a no-op.
function log_file(): string | null {
  const dir = history_dir();
  try {
    ensure_dir(dir);
    const timestamp = new Date().toISOString().replace(/:/g, '-');
    return path.join(dir, `conversation_${timestamp}.txt`);
  } catch (error) {
    process.stderr.write(
      `\x1b[33mWarning: conversation log disabled: ${error instanceof Error ? error.message : String(error)}\x1b[0m\n`,
    );
    return null;
  }
}

function context_dir(): string {
  return path.join(os.homedir(), '.ai', 'tell_context');
}

function context_file(model: string): string {
  const label = model_label(model);
  const hash = createHash('sha256').update(`${process.cwd()}\n${label}`).digest('hex');
  return path.join(context_dir(), `${hash}.txt`);
}

// Path for a context addressed by a human-readable name or a freshly
// generated random id (used by named/-C contexts, as opposed to the
// legacy per-directory + model hash used by bare `-c`).
function named_context_file(name: string): string {
  return path.join(context_dir(), `${name}.txt`);
}

// Task-id listing went to the core store (directories only, F6).
// Task-dir claim went to the core store (`mkdir` + EEXIST retry, F4).
// Every saved context file, newest first (index 0 == `@0`,
// mirroring `git stash@{0}`). A task is a directory (`task-NNN-name/`) and its
// id is the directory name; `main.txt` provides the preview and the mtime.
function list_context_entries(): ContextEntry[] {
  let dirents: fs.Dirent[] = [];
  try {
    dirents = fs.readdirSync(context_dir(), { withFileTypes: true });
  } catch {
    return [];
  }
  const entries: ContextEntry[] = [];
  for (const dirent of dirents) {
    if (dirent.isDirectory()) {
      if (!is_task_id(dirent.name)) continue;
      const file = task_context_file(context_dir(), dirent.name);
      try {
        entries.push({ file, id: dirent.name, mtimeMs: fs.statSync(file).mtimeMs });
      } catch {
        // A task directory without main.txt is not a saved context yet.
      }
    } else if (dirent.name.endsWith('.txt')) {
      const file = path.join(context_dir(), dirent.name);
      try {
        entries.push({ file, id: dirent.name.slice(0, -'.txt'.length), mtimeMs: fs.statSync(file).mtimeMs });
      } catch {
        // Entry vanished between readdir and stat (or is unreadable) — skip it.
      }
    } else {
      // Neither a task directory nor a context file.
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file));
  return entries;
}

// Handles `-l/--history`: bare lists both stores; `@N` reprints a context,
// `%N` reprints a conversation (errors name the namespace total); any other
// value searches contexts + conversations. Runs before prompt/stdin handling,
// so it needs neither a prompt nor an API key — everything stays local.
function run_history_dispatch(ref: boolean | string): void {
  const entries = list_context_entries();
  if (ref === true) {
    print_history_list(list_sessions(history_dir()), entries);
    return;
  }

  if (typeof ref === 'boolean') {
    // Unreachable: commander only yields `true` for the bare flag and there
    // is no `--no-history` negation. Kept for exhaustiveness.
    return;
  }

  const value = ref.trim();
  const index_match = /^([@%])(\d+)$/.exec(value);
  if (index_match?.[1] && index_match[2] !== undefined) {
    const index = Number(index_match[2]);
    const is_context = index_match[1] === '@';
    const sessions = is_context ? [] : list_sessions(history_dir());
    const target = is_context ? entries[index] : sessions[index];
    if (!target) {
      const total = is_context ? entries.length : sessions.length;
      const message = is_context
        ? `No context at index ${index} (have ${total} saved context${total === 1 ? '' : 's'})`
        : `No conversation at index ${index} (have ${total} conversation${total === 1 ? '' : 's'})`;
      console.error('\x1b[31m%s\x1b[0m', message);
      process.exitCode = EXIT_MODEL_ERROR;
      return;
    }
    show_entry(target.file);
    return;
  }

  if (!value) {
    console.log('Empty search term — pass a term, @N (context), or %N (conversation).');
    return;
  }

  const results = [...search_contexts(value, entries), ...search_sessions(value, history_dir())];
  if (results.length === 0) {
    console.error('\x1b[31m%s\x1b[0m', `No matches for "${value}" in contexts or conversations.`);
    process.exitCode = EXIT_MODEL_ERROR;
    return;
  }
  print_search_results(results, value);
}

// Validates a token as a context id: no whitespace, a safe filename charset.
// `%id` is use-or-create over this single namespace (ids ARE the context
// filenames, so a saved id and its file name are the same thing).
function sanitize_context_name(raw: string): string | null {
  const NAME_MAX_LENGTH = 100;
  const value = raw.trim();
  if (!value || /\s/.test(value)) return null;
  if (!new RegExp(`^[A-Za-z0-9._-]{1,${NAME_MAX_LENGTH}}$`).test(value)) return null;
  return value;
}

// Context values split with the core `split_task_value` (one word-splitting
// owner for `--ctx` and `--task`): the first word is the ref only when it
// starts with `%` (or is `@N`, checked at the call site); the rest is prompt
// text for that context.
/** True when a token opens a context ref: `@N` (recency index) or `%id`
 * (use-or-create). A bare `@path` token is NOT a ref — it stays prompt text
 * and is expanded by `expand_mentions` afterwards.
 */
function is_context_ref_token(token: string): boolean {
  return /^@\d+$/i.test(token) || token.startsWith('%');
}

// True when the `--ctx` value itself carries prompt text: any text after a
// ref, or a value whose first word is not a ref at all. `main()` uses this to
// decide whether `--ctx` alone satisfies the missing-prompt check.
function ctx_value_has_prompt(value: string): boolean {
  const { first, rest } = split_task_value(value);
  if (!first) return false;
  return rest.length > 0 || !is_context_ref_token(first);
}

// Resolves a `%id` use-or-create ref over the unique id namespace: an exact
// id or a unique hex prefix resumes the saved context, anything else creates
// `<id>.txt`. The id charset is validated by the caller.
function resolve_percent_context_ref(
  id: string,
  entries: ContextEntry[],
): { $: 'existing' | 'create'; file: string; label: string } {
  const exact = entries.find((entry) => entry.id === id);
  if (exact) return { $: 'existing', file: exact.file, label: id };

  if (/^[0-9a-f]+$/i.test(id)) {
    const matches = entries.filter((entry) => entry.id.toLowerCase().startsWith(id.toLowerCase()));
    if (matches.length === 1 && matches[0]) {
      return { $: 'existing', file: matches[0].file, label: short_id(matches[0].id) };
    }
    if (matches.length > 1) {
      const ids = matches.map((entry) => sanitize_label(short_id(entry.id))).join(', ');
      throw new Error(`Ambiguous context id "%${id}" — matches: ${ids}`);
    }
  }
  return { $: 'create', file: named_context_file(id), label: id };
}

// Resolves a `--ctx <ref>` value into a context plan. The first word is the
// ref when it is `@N` or `%id`; the rest is prompt text carried into the
// prompt (never into `expand_mentions`). `@N` must exist; `%id` is
// use-or-create. Without a ref, a single token followed by a positional
// prompt is a hard error (naming requires `%`); multi-word text and a lone
// token with no positional prompt are prompt text for the default context.
function resolve_context_ref(
  raw: string,
  entries: ContextEntry[],
  model: string,
  has_positional_prompt: boolean,
): ContextPlan {
  const value = raw.trim();
  const { first, rest } = split_task_value(value);

  if (/^@\d+$/i.test(first)) {
    const index = Number(first.slice(1));
    const entry = entries[index];
    if (!entry) {
      throw new Error(
        `No context at index ${index} (have ${entries.length} saved context${entries.length === 1 ? '' : 's'})`,
      );
    }
    const label = `@${index} (${short_id(entry.id)})`;
    return rest
      ? { $: 'existing', file: entry.file, label, promptFromRef: rest }
      : { $: 'existing', file: entry.file, label };
  }

  if (first.startsWith('%')) {
    const id = sanitize_context_name(first.slice(1));
    if (!id) {
      throw new Error(`Invalid context reference "${sanitize_label(first)}" — use % followed by a context id`);
    }
    const resolved = resolve_percent_context_ref(id, entries);
    return rest ? { $: resolved.$, file: resolved.file, label: resolved.label, promptFromRef: rest } : resolved;
  }

  if (has_positional_prompt && !/\s/.test(value)) {
    throw new Error(
      `Invalid context reference "${sanitize_label(value)}" — naming a context requires %: use --ctx %<id>`,
    );
  }
  return { $: 'default', file: context_file(model), promptFromRef: value };
}

// Whether a resolved plan carries prompt text to prepend to the positional
// prompt (the text after a ref, or the whole bare `--ctx` value).
function plan_prompt_from_ref(plan: ContextPlan): string {
  return plan.$ !== 'none' && plan.promptFromRef ? plan.promptFromRef : '';
}

// First user turn of a resumed task that arrived without a prompt.
const TASK_RESUME_INSTRUCTION = 'Continue the task from the saved context. Take the next step toward the objective.';

// Resolves the `-t/--task` invocation into a task plan. A `%ref` resumes a
// saved task (by exact id or by name) or creates `task-NNN-name`; a prompt
// without a ref creates `task-NNN-<hash12>`. A new task needs an objective; a
// resume without a prompt continues from the saved context.
function build_task_plan(opts: CliOptions, prompt: string, reserve = true): TaskPlan {
  const raw_value = typeof opts.task === 'string' ? opts.task : '';
  const { first, rest } = split_task_value(raw_value);
  const raw_ref = first.startsWith('%') ? first.slice(1) : null;
  if (raw_ref !== null && sanitize_context_name(raw_ref) === null) {
    throw new Error(`Invalid task reference "${sanitize_label(first)}" — use % followed by a task id`);
  }
  const task_prompt = [rest, prompt].filter(Boolean).join(' ').trim();
  const reset = Boolean(opts.name);
  if (reset && raw_ref === null) {
    throw new Error('-n/--name requires a task id in task mode: --task %<id> -n');
  }
  // The hash name comes from the core owner (D6): both hosts derive the
  // same id from the same cwd and prompt.
  const name = raw_ref !== null ? task_name_from_ref(raw_ref) : task_name_from_prompt(process.cwd(), task_prompt);
  if (name === '') {
    throw new Error('Invalid task name — use letters, digits and dashes');
  } else {
    // The name is usable; resolve it below.
  }
  // The prompt check runs before any directory claim, so a create that can
  // never run leaves nothing behind. Web mode never claims here: the child
  // host resolves (and creates) the task from the same raw value and cwd.
  // The probe is the store resolver itself (TASK-3): `%name` homonyms
  // resume newest-first there, and a recency tie fails here with the
  // candidate list instead of picking one silently later.
  const probe = resolve_task_value(raw_value, prompt, process.cwd(), context_dir());
  if (!probe.resumed && task_prompt === '') {
    throw new Error('error: missing prompt — a new task needs an objective');
  } else {
    // The task can run; claim its number below.
  }
  // A reset refuses while another run holds the task (CONC-2). The guard
  // reads the probe pointer before any claim, so a refusal leaves nothing
  // behind; the Web host runs the same guard at its boot.
  if (reset && reserve) {
    const probe_file = task_context_file(context_dir(), probe.id);
    assert_task_resettable({ id: probe.id, dir: path.dirname(probe_file), file: probe_file, resumed: probe.resumed });
  } else {
    // No reset — or the Web forward, whose boot checks before wiping.
  }
  const resolved = reserve ? reserve_task_dir(context_dir(), raw_ref, name) : probe;
  const file = task_context_file(context_dir(), resolved.id);
  const pointer = { id: resolved.id, dir: path.dirname(file), file, resumed: resolved.resumed };
  const run_id = new_task_run_id();
  try {
    if (!resolved.resumed && task_prompt === '') {
      // A concurrent run could claim the id between the probe and the claim.
      throw new Error('error: missing prompt — a new task needs an objective');
    } else {
      // A resume without a prompt continues from the saved context.
    }
    const effective_prompt = task_prompt === '' ? TASK_RESUME_INSTRUCTION : task_prompt;
    if (reserve) {
      acquire_task_run(pointer, run_id);
    } else {
      // Web mode never locks here: the child server acquires at its boot.
    }
    if (reserve && !reset) {
      // Record (or check) the origin cwd (PATH-3): the saved context is
      // replayed as trusted history, so a resume from another directory
      // must say so. Approvals still gate every command either way.
      const origin_cwd = read_task_origin_cwd(pointer);
      if (origin_cwd === null) {
        record_task_origin_cwd(pointer, process.cwd());
      } else if (origin_cwd !== process.cwd()) {
        process.stderr.write(
          `\x1b[33mWarning: task ${sanitize_label(resolved.id)} was created in a different working directory (${sanitize_label(origin_cwd)}); this run continues it here. Approvals still gate every command.\x1b[0m\n`,
        );
      } else {
        // Same cwd as the origin: nothing to warn about.
      }
    } else {
      // A reset re-anchors at its first save (`flush_pending_task_reset`);
      // the Web forward leaves the sidecar to the server boot.
    }
    return {
      id: resolved.id,
      dir: path.dirname(file),
      file,
      resumed: resolved.resumed,
      reset,
      prompt: effective_prompt,
      run_id,
      reset_pending: reset,
    };
  } catch (error) {
    if (reserve) {
      // TASK-7: a failure after the claim must not leak the reserved
      // directory — release this run's lock and discard the unused claim.
      release_task_run(pointer, run_id);
      discard_unused_task(pointer);
    } else {
      // Web mode claimed nothing here: nothing to release.
    }
    throw error;
  }
}

// Short host-owned block appended after the SDK prompt in task mode. The SDK
// stays leaf: it never learns that a task exists.
function task_prompt_section(id: string, can_delegate: boolean): string {
  const delegation = can_delegate ? ' Delegate research and builds to keep this context small.' : '';
  return `\nTask mode (${id}): this run is one turn of a saved task context. Keep the answer focused on the next step.${delegation}`;
}

// Full-wipe reset uses the core `wipe_task_dir` (child records included, F3).
// The wipe is deferred (TASK-1): a `-n` run starts with an empty in-memory
// context, but the disk keeps the saved task until the first save succeeds —
// a model that fails before that destroys nothing. Every write of this run
// (incremental context, child record) flushes the pending wipe first.

/**
 * Applies the deferred `-n` wipe of one task plan, once.
 *
 * @param task - The plan, when this run is a task run.
 */
function flush_pending_task_reset(task: TaskPlan | undefined): void {
  if (task === undefined || task.reset_pending !== true) {
    // Nothing pending: an ordinary resume or create never wipes.
  } else {
    wipe_task_dir(task, task.run_id);
    task.reset_pending = false;
    // The reset run re-anchors the task to its own cwd (PATH-3).
    record_task_origin_cwd(task, process.cwd());
  }
}

/**
 * Releases one run's task lock, then its unused claim.
 *
 * Order matters: the discard re-reads the directory, so this run's own lock
 * must go first or it would read as a foreign holder and pin the directory.
 *
 * @param task - The plan of this invocation, when it ran in task mode.
 */
function release_task_claim(task: TaskPlan | undefined): void {
  if (task === undefined) {
    // No task mode: there is no claim to release.
  } else {
    release_task_run(task, task.run_id);
    discard_unused_task(task);
  }
}

// The task this process currently holds, for the signal handler below. Set
// when the plan is built; cleared when the run ends.
let active_task_plan: TaskPlan | undefined;
// The cancellation token of the run currently executing, if any. The first
// signal cancels it (the core executor then kills the child process group);
// the run unwinds through the normal cleanup and exits with the code below.
let active_run_token: (CancellationToken & { cancel(): void }) | undefined;
// True once a first signal cancelled the run: the final exit-code block must
// keep the handler's 128+n instead of reporting the empty cancelled run as a
// model error.
let cli_signal_interrupted = false;
// True once the signal handler is installed (one handler per process).
let cli_signal_installed = false;

/**
 * Handles SIGINT/SIGTERM for the whole CLI process (EXEC-2).
 *
 * With a run in flight, the first signal cancels its token: the executor
 * kills the child group synchronously, the loop unwinds, and the process
 * exits `128 + signal number` through the normal path. A second signal (or
 * a signal with no run in flight) frees the task claim and exits at once —
 * that is also the escape hatch when the run is parked inside a model call
 * that cancellation cannot reach.
 *
 * @param signal - The received signal.
 */
function handle_cli_signal(signal: 'SIGINT' | 'SIGTERM'): void {
  const code = 128 + (SIGNAL_EXIT_NUMBERS[signal] ?? 2);
  process.exitCode = code;
  if (active_run_token !== undefined && !active_run_token.cancelled) {
    cli_signal_interrupted = true;
    active_run_token.cancel();
  } else {
    const task = active_task_plan;
    active_task_plan = undefined;
    release_task_claim(task);
    process.exit(code);
  }
}

/**
 * Installs the SIGINT/SIGTERM handler, once per process.
 */
function install_cli_signal_release(): void {
  if (cli_signal_installed || typeof process.on !== 'function') {
    // Already installed — or a host without signals (the vm test sandbox).
  } else {
    cli_signal_installed = true;
    process.on('SIGINT', () => handle_cli_signal('SIGINT'));
    process.on('SIGTERM', () => handle_cli_signal('SIGTERM'));
  }
}

// Writes one child record (`delegate-NNN-<runid>.txt` /
// `subtask-NNN-<runid>.txt`) beside `main.txt`. The number is the highest
// present plus one and the suffix is this run's id, so concurrent runs on
// one task can never overwrite each other's records (TASK-11).
function write_delegation_record(
  task: TaskPlan,
  request: DelegationRequest,
  outcome: DelegationOutcome,
  context: string,
  redact?: Redactor,
): void {
  const prefix = request.kind === 'research' ? 'delegate' : 'subtask';
  const pattern = new RegExp(`^${prefix}-(\\d{3,})(?:-[0-9a-f]+)?\\.txt$`);
  let highest = 0;
  try {
    for (const name of fs.readdirSync(task.dir)) {
      const match = pattern.exec(name);
      if (match?.[1] !== undefined) {
        highest = Math.max(highest, Number(match[1]));
      } else {
        // Not a child record of this kind.
      }
    }
  } catch {
    // The directory does not exist yet: the first record is number 001.
  }
  const mask = (value: string): string => (redact === undefined ? value : redact(value));
  const body = [
    'Objective:',
    mask(request.objective),
    '',
    'Context-at-delegation:',
    truncate_context(mask(context), DELEGATION_RECORD_CONTEXT_MAX_CHARS),
    '',
    `Status: ${outcome.status}`,
    '',
    'Result:',
    outcome.record,
  ].join('\n');
  const file = path.join(task.dir, `${prefix}-${String(highest + 1).padStart(3, '0')}-${task.run_id}.txt`);
  try {
    flush_pending_task_reset(task);
    ensure_dir(task.dir);
    fs.writeFileSync(file, `${body}\n`, { encoding: 'utf8', mode: 0o600 });
    tighten_permissions(file, 0o600);
  } catch (error) {
    process.stderr.write(
      `\x1b[33mWarning: failed to save ${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}\x1b[0m\n`,
    );
  }
}

// Builds the effective context plan for this invocation from the parsed
// `-c`/`--ctx`/`-n` options. `--ctx %id -n` is an explicit reset: starts
// empty even when the id exists. `-n` requires `%id` — bare tokens are prompt
// text for the default context, never a name.
function build_context_plan(
  opts: CliOptions,
  model: string,
  entries: ContextEntry[],
  has_positional_prompt: boolean,
): ContextPlan {
  if (opts.name) {
    const { first, rest } = split_task_value(typeof opts.ctx === 'string' ? opts.ctx : '');
    const id = first.startsWith('%') ? sanitize_context_name(first.slice(1)) : null;
    if (!id) throw new Error('-n/--name requires a context id: --ctx %<id> -n');
    return rest
      ? { $: 'create', file: named_context_file(id), label: id, promptFromRef: rest }
      : { $: 'create', file: named_context_file(id), label: id };
  }
  if (opts.ctx === true || opts.context) return { $: 'default', file: context_file(model) };
  if (typeof opts.ctx === 'string') {
    return resolve_context_ref(opts.ctx, entries, model, has_positional_prompt);
  }
  return { $: 'none' };
}

let LOG_WRITE_FAILED = false;

function append_log(file: string | null, text: string): void {
  if (file === null) {
    return;
  } else {
    try {
      ensure_dir(path.dirname(file));
      fs.appendFileSync(file, `${text}\n`, { encoding: 'utf8', mode: 0o600 });
      tighten_permissions(file, 0o600);
    } catch (error) {
      if (!LOG_WRITE_FAILED) {
        LOG_WRITE_FAILED = true;
        process.stderr.write(
          `\x1b[33mWarning: conversation log disabled: ${error instanceof Error ? error.message : String(error)}\x1b[0m\n`,
        );
      } else {
        // The warning was already printed once for this run.
      }
    }
  }
}

function read_text(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function limit_context(text: string, max_chars: number = MAX_CONTEXT_CHARS): string {
  return truncate_context(text, max_chars);
}

// Concurrent runs merge on save (`save_incremental_context` appends only
// its own new turns) under the core context file lock (CONC-1); the atomic
// rename keeps readers from ever seeing a half-written file.
function write_context(file: string, content: string, max_chars: number = MAX_CONTEXT_CHARS): void {
  ensure_dir(path.dirname(file));
  // Write beside the target and rename: a crash or a concurrent reader never
  // sees a half-written context file.
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${limit_context(content, max_chars).trim()}\n`, { encoding: 'utf8', mode: 0o600 });
  tighten_permissions(temp, 0o600);
  fs.renameSync(temp, file);
}

/**
 * Prints `Created task:` after the first successful save of a new task.
 *
 * @param state - The conversation state of this run.
 */
function announce_created_task(state: ConversationState): void {
  if (state.task === undefined || state.task.resumed || state.task_created_announced === true) {
    // Resumed task (announced up front), no task, or already announced.
  } else {
    state.task_created_announced = true;
    if (state.silent) {
      // The pipe fallback prints no progress line.
    } else {
      process.stderr.write(`\x1b[2mCreated task: ${sanitize_label(state.task.id)}\x1b[0m\n`);
    }
  }
}

function save_incremental_context(contextPath: string, previousContext: string, state: ConversationState): void {
  try {
    // The core context lock serializes the read-modify-write below
    // (CONC-1): without it two saves that truly overlap (between this
    // read and the rename in `write_context`) could still lose one delta.
    // A lock timeout lands in the catch under this function, the cursor
    // does not advance, and the next save retries the same delta.
    const release = acquire_context_file_lock(contextPath);
    try {
      flush_pending_task_reset(state.task);
      const turn = strip_think_tags(conversation_text(state));
      const mine = previousContext ? `${previousContext}\n${turn}` : turn;
      // Merge-on-save (CONC-1): append only the turns this run added since
      // its last save, on top of whatever is on disk now. A concurrent run's
      // turns were saved from the same stale base; writing our whole logical
      // context would erase them (lost update). An empty file (fresh task,
      // just-flushed reset) takes our full logical context instead.
      const delta = mine.slice(state.saved_context_chars);
      const current = read_text(contextPath);
      const next_context = current === '' ? mine : `${current}${delta.startsWith('\n') ? '' : '\n'}${delta}`;
      write_context(contextPath, next_context, state.limits.context_max_chars);
      state.saved_context_chars = mine.length;
      // TASK-9: `Created task:` waits for this first persisted save.
      announce_created_task(state);
    } finally {
      release();
    }
  } catch (err) {
    process.stderr.write(
      `\x1b[33mWarning: failed to save incremental context: ${err instanceof Error ? err.message : String(err)}\x1b[0m\n`,
    );
  }
}

// Risk classification and outside-cwd path checks moved to
// `./core-adapters` (core-owned ports); the prompt below only renders them.

async function confirm_command(script: string, justification?: string, redact?: Redactor): Promise<boolean | 'always'> {
  // Display-only labels: the approval port already decided (allow runs, deny
  // stops); this prompt only renders for ask effects. The class comes from
  // the one permission table with the host cwd, so an outside write labels
  // high-risk like its verdict does.
  const graded = classify_script(script, { cwd: process.cwd(), resolve_path_token });
  const high_risk = graded.class === 'high' || graded.class === 'forbidden';
  const touches_outside = !high_risk && script_touches_outside_cwd(script, process.cwd());
  if (!high_risk && !touches_outside) {
    // Plain command — still asks (the port decided it must).
  } else {
    // Risky or outside — the label below names the cause.
  }
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  const label = high_risk
    ? 'High-risk command requested'
    : touches_outside
      ? 'Command touches paths outside the working directory'
      : 'Command requested';
  // One-line scripts share the header row; a multi-line script keeps its own
  // indented block. The full script always stays visible for review.
  const safe_script = sanitize_approval_text(script, redact);
  if (safe_script.includes('\n')) {
    process.stderr.write(`? ${label}:\n${safe_script}\n`);
  } else {
    process.stderr.write(`? ${label}: ${safe_script}\n`);
  }
  if (justification !== undefined && justification.trim() !== '') {
    process.stderr.write(`Justification: ${sanitize_approval_text(justification.trim(), redact)}\n`);
  } else {
    // No escalation justification to show.
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: boolean | 'always') => {
      if (settled) return;
      settled = true;
      rl.close();
      // The answer leaves the cursor on the question line: end it and keep a
      // persistent record, or the next write erases the script from the screen.
      // An escalation stores nothing by construction, and an unstoreable
      // script stores nothing either: both verdicts say once (task_077 APPR-4).
      const is_escalation = justification !== undefined && justification.trim() !== '';
      const will_store = value === 'always' && !is_escalation && derive_always_prefix(script) !== null;
      const verdict = will_store ? '✓ always' : value ? '✓ approved (once)' : '✗ denied';
      process.stderr.write(`\n${verdict}\n`);
      resolve(value);
    };

    const timer = setTimeout(() => done(false), READLINE_CONFIRM_TIMEOUT_MS);

    rl.question('\x1b[31mExecute this command? [o]nce / [a]lways / [N]o \x1b[0m', (answer) => {
      clearTimeout(timer);
      const normalized = answer.trim().toUpperCase();
      if (normalized === 'A' || normalized === 'ALWAYS') {
        done('always');
      } else {
        done(normalized === 'O' || normalized === 'ONCE' || normalized === 'YES' || normalized === 'Y');
      }
    });
  });
}

// Command authorization and execution moved to the core runtime
// (`create_cli_approval` + `create_cli_executor` in `./core-adapters`);
// the readline prompt above only renders the decision, and the loop below
// only mirrors files from the runtime callbacks.

function format_model_error(error: unknown): string {
  const value = error as any;
  const status = typeof value?.status === 'number' ? value.status : undefined;
  let message = typeof value?.message === 'string' ? value.message : String(error);
  try {
    const parsed = JSON.parse(message);
    message = parsed?.error?.message || parsed?.message || message;
  } catch {}
  return status ? `Model error (${status}): ${message}` : `Model error: ${message}`;
}

function parse_args(
  args: string[],
  flagModel: string | undefined,
  fallbackModel: string,
  readPipedInput = false,
  custom_aliases: Record<string, string> = {},
): ParsedInput {
  let model = fallbackModel;
  let parts = args;
  const first_arg = args[0];
  // A positional alias wins over the env/tellrc model (the flag still wins
  // over both): `-m` > positional alias > `$TELL_MODEL`/tellrc > default.
  const first_is_model = !flagModel && typeof first_arg === 'string' && is_model_spec(first_arg, custom_aliases);
  if (first_is_model) {
    model = first_arg;
    parts = args.slice(1);
  }
  return {
    model,
    parts,
    readStdin: !process.stdin.isTTY && (readPipedInput || parts.length === 0),
  };
}

function format_prompt(userText: string, stdinText: string, opts: CliOptions): string {
  const trimmed_user_text = userText.trim();
  const trimmed_stdin_text = stdinText.trim();
  if (!opts.input) return [trimmed_user_text, trimmed_stdin_text].filter(Boolean).join('\n').trim();

  if (!trimmed_stdin_text) return trimmed_user_text;
  if (!trimmed_user_text) return trimmed_stdin_text;
  return [`User request:\n${trimmed_user_text}`, `Input:\n${trimmed_stdin_text}`].filter(Boolean).join('\n\n');
}

function conversation_text(state: ConversationState): string {
  return state.timeline.join('\n');
}

function wants_model_help(argv: string[]): boolean {
  const end = argv.indexOf('--');
  const search = end === -1 ? argv : argv.slice(0, end);
  return search.some((arg, index) => (arg === '-m' || arg === '--model') && search[index + 1] === '--help');
}

// True when a prompt token follows index (option tokens are skipped).
function has_prompt_token(argv: string[], from: number): boolean {
  return argv.slice(from).some((arg) => !arg.startsWith('-'));
}

// `-t/--task` is extracted before commander: an optional value would swallow
// the first prompt word (`tell -t fix the build`). Only a `%ref` token is a
// value; every other token stays prompt text. Both scans stop at `--`:
// tokens after it are positional prompt text, never flags.
//
// A bare word that already names a saved task is the one exception: it is a
// missing `%`, not objective text, so the run stops before it creates a second
// task from `fix the build` (the saved task would never be touched).
function extract_task_flag(argv: string[]): { argv: string[]; task?: boolean | string; error?: string } {
  const end = argv.indexOf('--');
  const search = end === -1 ? argv : argv.slice(0, end);
  const index = search.findIndex((arg) => arg === '-t' || arg === '--task');
  if (index === -1) {
    return { argv };
  } else {
    const next = argv[index + 1];
    if (typeof next === 'string' && next.startsWith('%')) {
      return { argv: [...argv.slice(0, index), ...argv.slice(index + 2)], task: next };
    } else if (typeof next === 'string' && !next.startsWith('-') && has_prompt_token(argv, index + 2)) {
      try {
        assert_task_value(next, true, list_task_ids(context_dir()));
      } catch (error) {
        return { argv, task: true, error: error instanceof Error ? error.message : String(error) };
      }
    } else {
      // A bare word with no following prompt is the objective itself.
    }
    return { argv: [...argv.slice(0, index), ...argv.slice(index + 1)], task: true };
  }
}

function build_program(argv: string[]): Command {
  return new Command()
    .name('tell')
    .description('One-shot terminal assistant')
    .argument('[input...]', 'optional model followed by the prompt, or just the prompt')
    .option('-m, --model <model>', 'model shortcode or full model spec (use -m --help to list)')
    .option('-c, --context', 'use the default context for this directory and model')
    .option(
      '--ctx [ref]',
      'context ref (@N recency, %id use-or-create) + prompt, or prompt text alone (default context)',
    )
    .option(
      '-t, --task [ref]',
      'run one task (%id resume/create, else a prompt): forces --chain --stream --require-approval; add -y to auto-run safe commands',
    )
    .option('-n, --name', 'reset a context (--ctx %id -n) or a task (--task %id -n): starts empty')
    .option('-l, --history [ref]', 'list contexts + conversations; @N/%N show an entry; any other value searches both')
    .option('--models', 'list the models the custom endpoint exposes (CUSTOM_BASE_URL)')
    .option('-y, --yes', 'execute requested commands without confirmation')
    .option('--require-approval', 'with -y: safe commands run directly, high-risk ones still ask for confirmation')
    .option('--trust-project', 'trust this project .tellrc permissions (records ~/.tell/trust.json)')
    .option(
      '--env-passthrough <names>',
      'comma-separated env names allowed through the child allowlist (secret-shaped names stay blocked)',
    )
    .option('--chain', 'continue after command output until the assistant gives a final answer')
    .option('--stream', 'stream the response as it is generated')
    .option('--think', 'show the model reasoning on stderr (works with and without --stream)')
    .option('--tags', 'show <RUN>/<DELEGATE>/<SUBTASK> tag text on stdout (hidden by default)')
    .option('--output', 'show the output of executed commands (hidden by default)')
    .option('--delegation', 'show the delegated child activity and the result record')
    .option('-q, --quiet', 'show the full run, then clear it and print only the final answer')
    .option('-i, --input', 'read stdin and include it with the prompt')
    .option('-w, --web', 'launch the interactive Tell Web sandbox')
    .option('--cwd <path>', 'working directory for the sandbox (created if missing)')
    .option('--profile <name>', 'tellrc profile (node, security, devops)')
    .option('--system <text>', 'custom instructions prepended before the safety prompt')
    .option('--system-file <path>', 'file with custom instructions (64 KB cap)')
    .option('--temperature <n>', 'sampling temperature 0..2')
    .option('--context-max-chars <n>', `max context chars (default ${DEFAULT_CONTEXT_MAX_CHARS})`)
    .option('--stdin-timeout <ms>', `stdin read deadline in ms (default ${DEFAULT_STDIN_TIMEOUT_MS})`)
    .option('--no-stdin-timeout', 'disable the stdin deadline (byte cap stays)')
    .option('--stdin-max-bytes <n>', `max stdin bytes (default ${DEFAULT_STDIN_MAX_BYTES})`)
    .option('--exec-timeout <ms>', `per-command timeout in ms (default ${DEFAULT_EXEC_TIMEOUT_MS})`)
    .option('--max-chain <n>', `max chain rounds 1..${MAX_CHAIN_STEPS} (default ${DEFAULT_MAX_CHAIN_STEPS})`)
    .option('--max-buffer <n>', `internal exec buffer bytes (default ${DEFAULT_MAX_BUFFER_BYTES})`)
    .option('--output-max-bytes <n>', `delivered output cap bytes (default ${DEFAULT_OUTPUT_MAX_BYTES})`)
    .option(
      '--max-delegations <n>',
      `max delegations per run 0..${DELEGATION_MAX_DELEGATIONS} (default ${DELEGATION_MAX_DELEGATIONS})`,
    )
    .option(
      '--delegation-repost <n>',
      `delegation repost target chars 512..8192 (default ${DELEGATION_SUMMARY_MAX_CHARS})`,
    )
    .option('--no-exec', 'do not execute requested commands')
    .parse(argv);
}

function format_missing_prompt_error(program: Command): string {
  return `error: missing prompt\n\n${program.helpInformation().trimEnd()}`;
}

function remember_assistant(state: ConversationState, log: string | null, response: string): void {
  const cleaned = strip_delegation_tags(response);
  if (cleaned.trim() === '') {
    // Empty model replies (a bare resume continuation, a killed
    // mid-delegation turn) carry no content: saving `Assistant:\n` would
    // bloat the context with an empty turn the next resume cannot use.
    return;
  } else {
    append_log(log, `Assistant:\n${cleaned}`);
    state.timeline.push(`Assistant:\n${cleaned}`);
  }
}

function remember_command_result(state: ConversationState, result: string): void {
  state.timeline.push(result);
}

function remember_delegation(state: ConversationState, log: string | null, record: string): void {
  append_log(log, record);
  state.timeline.push(record);
}

// Prints trimmed command output dimmed on TTY, plain otherwise (legacy
// `run_script` rendering, now mirrored from the core output callback).
function print_command_output(output: string): void {
  const text = output.trim();
  if (!text) return;
  if (process.stderr.isTTY) {
    process.stderr.write(`\x1b[2m${text}\x1b[0m\n`);
  } else {
    process.stderr.write(`${text}\n`);
  }
}

// Child activity rendering lives in `./delegation-display` (one live line, the
// summary line and the optional `--delegation` tree).

// Live delegation glyph refresh (the spinner) while the silent child works.
const DELEGATION_SPINNER_MS = 250;

// Follow-up instruction for resumed chain rounds (legacy wording, kept
// verbatim: the pinned suites match on it and forbid `Conversation so far:`).
// A resume only happens after a declined command, so name the ban: the model
// else spends the next round requesting the same script.
const RESUME_INSTRUCTION =
  'Request another command with <RUN> tags if needed; otherwise answer without <RUN> tags. Do not request the command above again.';

// True when a finished run paused on a user-declined command and chain mode
// must resume it: the core loop stops on non-executed commands (confirm
// pauses, deny ends) while the legacy chain treats a decline as
// `failed: false` and asks the model again. A denial ends the attempt by
// design (the model must report it, never work around it), so only `skipped`
// resumes. Cancelled/failed runs and runs without commands never resume.
function should_resume_after_decline(result: TellResult): boolean {
  if (result.status !== 'completed') {
    return false;
  } else {
    const last = result.commands[result.commands.length - 1];
    if (last === undefined) {
      return false;
    } else {
      return last.status === 'skipped';
    }
  }
}

// Result merging uses the core `merge_tell_results` (D5): the continuation's
// repeated `User:` line is dropped exactly like the core loop drops it.

/**
 * Runs one response loop under a fresh cancellation token.
 *
 * The token is published for the signal handler while the run executes:
 * the first SIGINT/SIGTERM cancels it, the core executor kills the child
 * process group, the model bridge aborts an in-flight call, and the loop
 * unwinds instead of orphaning the command.
 *
 * @param ai - The model instance for this invocation.
 * @param state - The conversation state of the run.
 * @param log - Conversation log path, or null to skip logging.
 * @param contextPath - The context file saves land in.
 * @param previousContext - The seeded context text of this run.
 * @param redact - Optional secret redactor for records and logs.
 * @returns The final visible answer text and whether the run failed
 *   (the caller owns the exit-code mapping).
 */
async function run_response_loop(
  ai: AskInstance,
  state: ConversationState,
  log: string | null,
  contextPath: string,
  previousContext: string,
  redact?: Redactor,
): Promise<{ text: string; failed: boolean }> {
  const token = create_cancellation_token();
  active_run_token = token;
  try {
    return await run_response_loop_inner(ai, state, log, contextPath, previousContext, redact);
  } finally {
    if (active_run_token === token) {
      // Keep the token published: run_tell still owns post-run work (the
      // context summarize) under the same handler, and clears it there.
    } else {
      // A newer run replaced the token — leave its registration alone.
    }
  }
}

async function run_response_loop_inner(
  ai: AskInstance,
  state: ConversationState,
  log: string | null,
  contextPath: string,
  previousContext: string,
  redact?: Redactor,
): Promise<{ text: string; failed: boolean }> {
  // The execution contract is built once from the resolved limits (single
  // owner in `@tell-ai/core`): timeout/buffer flow to the injected
  // executor, the output cap to delivered text, rounds to the loop budget.
  const exec_options = build_execution_options(state.limits);
  const chain_budget = exec_options.max_rounds;
  // Delegation budget scales with `--max-chain` (0 with 1 round: the tag
  // could never be consumed, so the prompt must not teach it — otherwise a
  // tag-only answer strips to empty text and stdout stays empty). The
  // counter lives in the runtime (the runner keeps a defensive ceiling).
  // Task mode is the only host that teaches the tags: without `-t` the run
  // keeps the baseline prompt.
  const delegation_budget =
    state.task !== undefined && state.autoContinue
      ? resolve_max_delegations(chain_budget, state.limits.max_delegations)
      : 0;
  // The system prompt is fixed for the run (legacy round-one wording for
  // both modes; feedback rounds only exist in chain mode, where it matches).
  // Tellrc custom instructions prepend context only — safety stays last and
  // config can never replace <RUN>, approval, injection or deny rules.
  // The delegation and task sections are core/host-owned and appended after
  // the SDK prompt.
  const system = compose_system_prompt(
    `${get_system_prompt({
      chain: state.autoContinue,
      cwd: process.cwd(),
      platform: `${os.platform()} ${os.release()}`,
    })}${delegation_budget > 0 ? delegation_prompt_section('both') : ''}${
      state.task !== undefined ? task_prompt_section(state.task.id, delegation_budget > 0) : ''
    }`,
    state.customSystemText,
  );
  // The raw response of the in-flight round (captured by the model port for
  // the log/timeline mirror below; the core wiring only forwards stripped
  // text to its callbacks).
  let last_raw = '';
  // Whether any delegation record climbed this run: a tag-only parent answer
  // leaves `text` empty, so the legacy commands-only final-answer check
  // below would miss it and stdout would stay empty.
  let did_delegate = false;
  // Parent turns spent against the chain budget. Every model turn spends one
  // round — command, delegation and final-answer turns alike, exactly like
  // the core loop counts it — so a delegation turn with no commands must
  // still shrink the resume budget below.
  let parent_turns = 0;
  let warned_budget = false;
  function warn_delegation_budget_once(timeline: string[]): void {
    if (warned_budget) {
      return;
    } else {
      const notice = timeline.find((line) => line.includes('Delegation budget exceeded'));
      if (notice === undefined) {
        return;
      } else {
        warned_budget = true;
        process.stderr.write(`\x1b[33m${notice}\x1b[0m\n`);
        append_log(log, notice);
      }
    }
  }
  const base_model = create_cli_model(ai, {
    stream: state.stream,
    think: state.think,
    hide_tags: !state.showTags,
    is_chain: state.autoContinue,
    is_silent: state.silent,
    is_erase: state.erase,
    ...(state.erase
      ? {
          // The first text replaces the progress block (Thinking... style).
          // Mark again so narration can be dropped at the round end.
          on_visible_start: () => {
            erase_progress_region();
            mark_progress_region();
          },
          // Narration led to a tag: drop it, and the next block starts here.
          // An answer stays, and the next block starts after it.
          on_visible_end: (is_narration: boolean) => {
            if (is_narration) {
              erase_progress_region();
            } else {
              // Keep the answer.
            }
            mark_progress_region();
          },
        }
      : {}),
    ...(state.temperature !== undefined ? { temperature: state.temperature } : {}),
    on_raw: (response) => {
      last_raw = response;
    },
  });
  // Count the turns on the port itself: resumed runs below share this port,
  // so the tally spans the whole invocation without trusting any single
  // result shape.
  const model = {
    ...base_model,
    async ask(message: string, options: { system: string; stream: false }): Promise<string> {
      parent_turns += 1;
      return base_model.ask(message, options);
    },
  };
  // The child is silent, so the display writes for it. One display is active
  // at a time; the approval prompt clears its line before it renders.
  let active_display: DelegationDisplay | null = null;
  const approval = create_cli_approval(
    state.exec_input,
    (pending, justification) => {
      active_display?.close();
      return confirm_command(pending, justification, redact);
    },
    undefined,
    undefined,
    (pattern) => {
      if (!append_always_pattern(os.homedir(), pattern)) {
        process.stderr.write(`\x1b[33mWarning: cannot store ${pattern} in ~/.tellrc; approved once only\x1b[0m\n`);
      } else {
        // Stored: future asks with the same prefix run without a prompt.
      }
    },
  );
  // A child never inherits an `always` grant: the child port uses the same
  // flags but an empty stored list, so the parent must approve again. The
  // child gate gets the repo root, so `-y` runs a `cd` inside the root.
  const child_approval = create_cli_approval(
    { ...state.exec_input, always: [], root: find_repo_root(process.cwd()) },
    async () => false,
  );
  // Shared ports across runs: storage accumulates the conversation so resumed
  // runs compose follow-ups continuously; everything else is stateless. The
  // in-flight store is capped at the resolved context limit (CTX-1), so a
  // chain with big outputs stays bounded in memory too, not only on disk.
  const storage = create_cli_memory_storage(previousContext, state.limits.context_max_chars);
  const executor = create_cli_executor({
    timeout_ms: exec_options.timeout_ms,
    max_output_bytes: exec_options.max_buffer_bytes,
    ...(state.envPassthrough !== undefined ? { env_passthrough: state.envPassthrough } : {}),
  });
  const child_model = create_cli_model(ai, {
    stream: false,
    think: false,
    silent: true,
    ...(state.temperature !== undefined ? { temperature: state.temperature } : {}),
  });
  const child_project = build_project_context(process.cwd());
  const child_project_context = format_child_project_context(
    child_project.tree,
    child_project.readme,
    child_project.agents,
  );
  const delegation_runner =
    delegation_budget > 0
      ? create_delegation_runner({
          model: child_model,
          executor,
          approval: child_approval,
          risk: create_base_risk_port('permissive'),
          on_child_event: (event) => {
            active_display?.event(event);
          },
          ...(redact !== undefined ? { redact } : {}),
          cwd: process.cwd(),
          resolve_path_token,
          repo_root: find_repo_root(process.cwd()),
          platform: `${os.platform()} ${os.release()}`,
          ...(state.task !== undefined ? { taskId: state.task.id } : {}),
          project_context: child_project_context,
          exec_enabled: state.coreConfig.exec_enabled,
          timeout_ms: exec_options.timeout_ms,
          max_buffer_bytes: exec_options.max_buffer_bytes,
          max_delegations: delegation_budget,
          repost_chars: state.limits.delegation_repost_chars,
          max_rounds: state.limits.delegation_max_rounds,
        })
      : undefined;
  // UX for the silent child (the child never writes): one live line while it
  // works and one summary line with the host facts; `--delegation` adds the
  // child tree. Child commands are audited to the run log (marked, never the
  // parent timeline) so a delegation stays debuggable.
  const delegation_with_display =
    delegation_runner === undefined
      ? undefined
      : async (request: { kind: 'research' | 'build'; objective: string }): Promise<DelegationResult> => {
          const objective = sanitize_label(request.objective);
          const display = create_delegation_display({
            write: (text) => {
              if (state.silent) {
                // Pipe fallback: the child activity never reaches a terminal.
              } else {
                process.stderr.write(text);
              }
            },
            is_tty: !state.silent && process.stderr.isTTY === true,
            is_verbose: state.showDelegation,
            is_show_output: state.showOutput && !state.showDelegation,
            columns: process.stderr.columns ?? 0,
          });
          active_display = display;
          display.begin(request.kind, objective);
          const started_ms = Date.now();
          const spinner =
            !state.silent && process.stderr.isTTY === true
              ? setInterval(() => {
                  display.tick();
                }, DELEGATION_SPINNER_MS)
              : null;
          spinner?.unref();
          try {
            const delegation_result: DelegationResult = await delegation_runner({
              ...request,
              ...(last_raw.trim() !== '' ? { context: last_raw } : {}),
            });
            if ('outcome' in delegation_result) {
              const outcome: DelegationOutcome = delegation_result.outcome;
              display.finish({
                status: outcome.status,
                kind: request.kind,
                objective,
                elapsed_ms: Date.now() - started_ms,
                facts: outcome.facts,
              });
              if (outcome.status === 'SUPERSEDED') {
                // Dedup hit — no child ran, so no new record file and no
                // command audit; the reuse itself is logged.
                append_log(log, `Delegation dedup (SUPERSEDED): reused record for:\n${request.objective}`);
              } else {
                for (const command of outcome.commands) {
                  append_log(log, `Child command (${command.status}):\n${command.script}`);
                }
                if (state.task !== undefined) {
                  write_delegation_record(state.task, request, outcome, conversation_text(state), redact);
                } else {
                  // Task mode is the only host with an on-disk child record.
                }
              }
            } else if (delegation_result.refused === 'budget') {
              display.close();
              const warning = `Delegation budget exceeded (${delegation_budget}); ignoring delegation tag.`;
              process.stderr.write(`\x1b[33m${warning}\x1b[0m\n`);
              append_log(log, warning);
            } else {
              display.close();
              // Empty objective — silent, the tag stays stripped.
            }
            return delegation_result;
          } finally {
            if (spinner !== null) {
              clearInterval(spinner);
            } else {
              // No live line on a pipe: no spinner to stop.
            }
            display.close();
            active_display = null;
          }
        };
  const runtime_callbacks: RuntimeCallbacks = {
    onText: () => {
      remember_assistant(state, log, last_raw);
      if (state.saveContext) save_incremental_context(contextPath, previousContext, state);
    },
    onDelegation: (event) => {
      did_delegate = true;
      if (event.extras > 0) {
        const warning = `Only the first delegation tag runs; ${event.extras} extra tag${event.extras === 1 ? '' : 's'} ignored.`;
        process.stderr.write(`\x1b[33m${warning}\x1b[0m\n`);
        append_log(log, warning);
      } else {
        // Every tag was consumed.
      }
      if (!state.silent && state.showDelegation) {
        process.stderr.write(`\x1b[2m${indent_record(sanitize_terminal_text(event.record))}\x1b[0m`);
      }
      remember_delegation(state, log, event.record);
      if (state.saveContext) save_incremental_context(contextPath, previousContext, state);
    },
    onCommandOutput: (event) => {
      const capped = truncate_output(event.output, exec_options.max_output_bytes);
      const result_text = format_command_result(event.script, capped, event.exit_code);
      if (!state.silent && state.showOutput) {
        print_command_output(capped);
      }

      append_log(log, result_text);
      remember_command_result(state, result_text);
      if (state.saveContext) save_incremental_context(contextPath, previousContext, state);
    },
    onCommandSkip: (event) => {
      const disabled = event.reason === 'disabled';
      const is_ignored = event.reason === 'extra' || event.reason === 'delegation-precedence';
      const result_text = disabled
        ? `Command execution disabled — not run:\n${event.script}`
        : is_ignored
          ? format_ignored_command(event.script)
          : format_command_skipped(event.script);
      const safe_script = sanitize_approval_text(event.script, redact);
      if (disabled) {
        process.stderr.write('\x1b[33mCommand execution disabled (--no-exec).\x1b[0m\n');
      } else if (event.reason === 'extra') {
        process.stderr.write('\x1b[33mExtra command ignored (only the first command in an answer runs).\x1b[0m\n');
      } else if (event.reason === 'delegation-precedence') {
        process.stderr.write('\x1b[33mCommand ignored (the delegation runs instead).\x1b[0m\n');
      } else {
        const risk = assess_base_risk(event.script, 'permissive');
        const detail = event.reason !== undefined ? event.reason : risk.risky ? risk.reason : undefined;
        const reason = detail === undefined ? '' : ` Reason: ${detail}.`;
        process.stderr.write(`\x1b[33mCommand skipped by user.${reason}\x1b[0m\n`);
      }
      // The reason alone does not say which command it was.
      process.stderr.write(`  $ ${safe_script}\n`);
      append_log(log, result_text);
      remember_command_result(state, result_text);
      if (state.saveContext) save_incremental_context(contextPath, previousContext, state);
    },
    onExecutorError: (event) => {
      const result_text = format_command_result(event.script, event.error, null);
      append_log(log, result_text);
      remember_command_result(state, result_text);
      if (state.saveContext) save_incremental_context(contextPath, previousContext, state);
    },
  };
  // One runtime per budget: resumed runs get only the rounds the parent
  // has not spent yet, so chained declines can never overshoot the cap
  // the way a fresh full-budget run would.
  function create_runtime(rounds: number) {
    return create_core_runtime({
      config: state.coreConfig,
      model,
      storage,
      executor,
      approval,
      risk: create_base_risk_port('permissive'),
      system,
      callbacks: runtime_callbacks,
      max_rounds: rounds,
      // Two caps from the same resolved limits (CTX-1): the delivered cap
      // truncates command output at the runtime boundary (marker included)
      // before it reaches the model, the timeline or the storage; the
      // internal buffer cap is forwarded to the executor per call, so
      // `--max-buffer` and `--output-max-bytes` both apply. The stored
      // context re-entering the prompt is capped at the context limit.
      max_output_bytes: exec_options.max_output_bytes,
      max_buffer_bytes: exec_options.max_buffer_bytes,
      context_max_chars: state.limits.context_max_chars,
      ...(active_run_token !== undefined ? { cancellation: active_run_token } : {}),
      ...(redact !== undefined ? { redact } : {}),
      ...(delegation_with_display !== undefined ? { delegation: delegation_with_display } : {}),
      ...(delegation_budget > 0 ? { max_delegations: delegation_budget } : {}),
    });
  }
  let runtime = create_runtime(state.autoContinue ? chain_budget : 1);
  let result = await runtime.run(state.firstPrompt);
  // Surface the runtime-owned budget warning once (the runner-owned path
  // already warned inside the wrapper above; this covers the runtime block).
  warn_delegation_budget_once(result.timeline);
  // Chain mode resumes after declined commands; executed/failed rounds
  // already iterate inside the core loop. The total stays capped on turns,
  // not commands: the resume check reads the latest run only, so a clean
  // follow-up must stop even when an earlier round declined.
  let latest = result;
  while (state.autoContinue && parent_turns < chain_budget && should_resume_after_decline(latest)) {
    // LOOP-1: the shared storage carries the whole history including the
    // skipped record (the runtime persists it beside the turn), so the
    // resume message is only the new instruction.
    const feedback = RESUME_INSTRUCTION;
    runtime = create_runtime(chain_budget - parent_turns);
    latest = await runtime.run(feedback);
    warn_delegation_budget_once(latest.timeline);
    result = merge_tell_results(result, latest);
  }
  // LOOP-4: a failed run keeps its partial answer (printed below); surface
  // the typed model error here, so the partial text reaches stdout instead
  // of dying in the caller's catch. The caller owns the exit code.
  let run_failed = result.status === 'failed';
  if (run_failed) {
    const scraped = result.timeline.find((line) => line.startsWith('Model error'));
    const failure =
      result.error !== undefined ? `Model error: ${result.error}` : scraped !== undefined ? scraped : undefined;
    if (failure !== undefined && !state.silent) {
      process.stderr.write(`\x1b[31m${failure}\x1b[0m\n`);
      append_log(log, failure);
    } else {
      // Pipe fallback: the exit code below is the failure signal.
    }
  } else {
    // Completed run — nothing to report.
  }
  const budget_ended = state.autoContinue && parent_turns >= chain_budget;
  if (budget_ended && !state.silent) {
    process.stderr.write(`\x1b[33m${chain_limit_notice(chain_budget)}\x1b[0m\n`);
  } else {
    // Limit not reached, or the pipe fallback: nothing to announce.
  }
  // Final answer (legacy `handle_final_answer`): the rule lives in the core
  // (`needs_final_answer`) — commands ran but the visible answer is empty, so
  // the run would end with nothing on screen. Delegation counts the same as
  // commands: a tag-only parent answer strips to empty text with no
  // commands. The "asking for final answer" line accompanies the actual
  // final call at the round cap, never a budget end without one (F9).
  // LOOP-2 semantics (both hosts): this ask is the one documented extra
  // turn past `--max-chain` (cap+1); the resumed/loop turns above are
  // charged inside the cap via `parent_turns`.
  let visible_answer = result.text;
  if (needs_final_answer({ commands_ran: result.commands.length > 0, delegated: did_delegate, text: result.text })) {
    if (budget_ended && !state.silent) {
      process.stderr.write(`\x1b[33mChain limit reached (${chain_budget}); asking for final answer.\x1b[0m\n`);
    } else {
      // Mid-budget runs ask silently (legacy behavior, no extra line).
    }
    const final_prompt = `${strip_think_tags(conversation_text(state))}\n\n${FINAL_ANSWER_INSTRUCTION}`;
    let final_response = '';
    try {
      final_response = await model.ask(final_prompt, { system, stream: false });
    } catch (error) {
      // LOOP-4: the final ask fails like any round — record it and keep
      // the partial answer instead of losing it to the caller's catch.
      run_failed = true;
      const failure = format_model_error(error);
      if (!state.silent) {
        process.stderr.write(`\x1b[31m${failure}\x1b[0m\n`);
      } else {
        // Pipe fallback: the exit code below is the failure signal.
      }
      append_log(log, failure);
    }
    const final_text = strip_delegation_tags(strip_run_tags(strip_think_tags(final_response)));
    visible_answer = final_text;
    if (final_text) {
      if (state.erase && !state.stream) {
        // The round printed no visible text: erase the block, then print the
        // follow-up answer on the clean line. A streamed final ask already
        // printed live on that clean line (LOOP-3) — never print it twice.
        erase_progress_region();
        console.log(sanitize_terminal_text(final_text));
      } else if (!state.stream) {
        console.log(sanitize_terminal_text(final_text));
      } else {
        // Streaming already printed live.
      }
    } else {
      // Empty follow-up: the caller warns about it.
    }
  } else if (result.text) {
    if (state.erase) {
      // A non-stream run prints after the block is gone; a streamed run
      // already printed the text (the block was erased when it started).
      if (!state.stream) {
        erase_progress_region();
        console.log(sanitize_terminal_text(result.text));
      } else {
        // Streaming already printed live.
      }
    } else if (!state.stream) {
      console.log(sanitize_terminal_text(result.text));
    } else {
      // Streaming already printed live.
    }
  } else {
    // No visible text: the caller warns about it.
  }
  // The caller warns when the answer is empty and owns the exit code; the
  // loop owns the print so it always lands on the clean line.
  return { text: visible_answer, failed: run_failed };
}

async function maybe_summarize_context(
  ai: AskInstance,
  state: ConversationState,
  previousContext: string,
  contextPath: string,
): Promise<void> {
  try {
    const turn = strip_think_tags(conversation_text(state));
    if (previousContext && previousContext.length + turn.length > state.limits.context_max_chars) {
      const mine = `${previousContext}\n${turn}`;
      const capped_mine = limit_context(mine, state.limits.context_max_chars).trim();
      // Locked write-if-unchanged (CONC-1): the disk must still hold this
      // run's capped logical context, re-checked under the context lock,
      // or a concurrent run appended meanwhile and our stale base would
      // replace its turns. A lock timeout skips the write the same way.
      const write_if_unchanged = (content: string): void => {
        let release: (() => void) | undefined;
        try {
          release = acquire_context_file_lock(contextPath);
        } catch {
          // Another run is saving right now: skip, compaction retries next run.
          return;
        }
        try {
          if (read_text(contextPath) === capped_mine) {
            write_context(contextPath, content, state.limits.context_max_chars);
          } else {
            // A concurrent run appended meanwhile: skip (see shortcut below).
          }
        } finally {
          release();
        }
      };
      if (read_text(contextPath) !== capped_mine) {
        // Another run appended turns meanwhile (merge-on-save): a summary
        // or truncation built on our stale base would replace its turns.
        // shortcut: skipping postpones compaction to the next run (its
        // saves still cap the file); accept it instead of locking the
        // whole run just to summarize on time.
        return;
      } else if (turn.length >= state.limits.context_max_chars) {
        // The newest turn alone overflows: truncation keeps it and drops the
        // summary, so the extra model call would be wasted.
        write_if_unchanged(mine);
      } else {
        // One extra model call: say so, or the process looks hung after the
        // task/context line already printed. The line clears itself, so the
        // erased block leaves only the answer.
        process.stderr.write('\x1b[2mResumindo contexto...\x1b[0m');
        // EXEC-2: the run token stays published through this post-run call,
        // so a signal aborts the summarize request instead of force-exiting.
        const run_token = active_run_token;
        const summarize_controller =
          run_token !== undefined && typeof AbortController === 'function' ? new AbortController() : undefined;
        const off_cancel =
          run_token !== undefined && summarize_controller !== undefined
            ? run_token.on_cancel(() => summarize_controller.abort())
            : undefined;
        try {
          const summary = await summarize_context(
            ai,
            previousContext,
            summarize_controller !== undefined ? { signal: summarize_controller.signal } : undefined,
          );
          // TASK-2: pin the objective turn ahead of the summary, so the
          // summary cannot replace the goal the task started with. The
          // capped write then truncates with the same pin in the owner.
          const objective_turn = split_context_turns(previousContext)[0] ?? '';
          const pinned_summary =
            objective_turn !== '' && !summary.startsWith(objective_turn) ? `${objective_turn}\n${summary}` : summary;
          write_if_unchanged(`${pinned_summary}\n${turn}`);
        } catch {
          write_if_unchanged(mine);
        } finally {
          off_cancel?.();
          process.stderr.write('\r\x1b[K');
        }
      }
    }
  } catch (error) {
    console.error(
      '\x1b[31mFailed to summarize context: %s\x1b[0m',
      error instanceof Error ? error.message : String(error),
    );
    process.exitCode = EXIT_MODEL_ERROR;
  }
}

async function launch_web(opts: {
  model: string;
  prompt: string;
  cwd?: string | undefined;
  noExec?: boolean | undefined;
  requireApproval?: boolean | undefined;
  chain?: boolean | undefined;
  yes?: boolean | undefined;
  stream?: boolean | undefined;
  think?: boolean | undefined;
  profile?: string | undefined;
  systemText?: string | undefined;
  temperature?: number | undefined;
  maxChainSteps?: number | undefined;
  maxBufferBytes?: number | undefined;
  outputMaxBytes?: number | undefined;
  contextChars?: number | undefined;
  stdinTimeoutMs?: number | undefined;
  execTimeout?: number | undefined;
  maxDelegations?: number | undefined;
  delegationRepostChars?: number | undefined;
  delegationMaxRounds?: number | undefined;
  task?: boolean | string | undefined;
  taskReset?: boolean | undefined;
}): Promise<void> {
  let cwd = process.cwd();
  if (opts.cwd) {
    cwd = path.resolve(opts.cwd);
    if (!fs.existsSync(cwd)) {
      try {
        fs.mkdirSync(cwd, { recursive: true });
        process.stderr.write(`\x1b[33mWarning: '${opts.cwd}' did not exist; created it.\x1b[0m\n`);
      } catch (err) {
        console.error(
          '\x1b[31mFailed to create working directory ' +
            `${JSON.stringify(opts.cwd)}: ${err instanceof Error ? err.message : String(err)}\x1b[0m`,
        );
        process.exitCode = EXIT_MODEL_ERROR;
        return;
      }
    }
  }

  const child_args = ['-m', opts.model, '--cwd', cwd];
  if (opts.noExec) child_args.push('--no-exec');
  if (opts.requireApproval) child_args.push('--require-approval');
  if (opts.chain) child_args.push('--chain');
  if (opts.yes) child_args.push('--yes');
  if (opts.stream) child_args.push('--stream');
  if (opts.think) child_args.push('--think');
  if (opts.prompt) child_args.push('--prompt', opts.prompt);
  // Tellrc forwarding: model via -m (above), profile via its own flag,
  // system via --system-file, temperature via its own flag and limits via
  // numeric flags. Keys, URLs and secrets are never forwarded.
  if (opts.profile) child_args.push('--profile', opts.profile);
  if (opts.temperature !== undefined) child_args.push('--temperature', String(opts.temperature));
  let temp_system_file: string | null = null;
  try {
    if (opts.systemText) {
      // The sandbox only receives RESOLVED custom text (F1/F2/F10): the
      // file rides a 0600 temp file, removed after the child exits.
      temp_system_file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tell-system-')), 'system.txt');
      fs.writeFileSync(temp_system_file, opts.systemText, { mode: 0o600 });
      try {
        fs.chmodSync(temp_system_file, 0o600);
      } catch {
        // Exotic filesystems may reject chmod — the 0600 open mode already applied.
      }
      child_args.push('--system-file', temp_system_file);
    } else {
      // No custom system to forward.
    }
    if (opts.maxChainSteps !== undefined) child_args.push('--max-chain-steps', String(opts.maxChainSteps));
    if (opts.maxBufferBytes !== undefined) child_args.push('--max-buffer-bytes', String(opts.maxBufferBytes));
    if (opts.outputMaxBytes !== undefined) child_args.push('--output-max-bytes', String(opts.outputMaxBytes));
    if (opts.contextChars !== undefined) child_args.push('--context-chars', String(opts.contextChars));
    if (opts.stdinTimeoutMs !== undefined) child_args.push('--stdin-timeout-ms', String(opts.stdinTimeoutMs));
    if (opts.execTimeout !== undefined) child_args.push('--exec-timeout', String(opts.execTimeout));
    if (opts.maxDelegations !== undefined) child_args.push('--max-delegations', String(opts.maxDelegations));
    if (opts.delegationRepostChars !== undefined)
      child_args.push('--delegation-repost', String(opts.delegationRepostChars));
    if (opts.delegationMaxRounds !== undefined)
      child_args.push('--delegation-max-rounds', String(opts.delegationMaxRounds));
    // Task mode forwards the same raw value the CLI received, so `tell-web`
    // resolves the identical id from the identical prompt and cwd.
    if (opts.task !== undefined) {
      child_args.push('--task');
      if (typeof opts.task === 'string') child_args.push(opts.task);
      if (opts.taskReset) child_args.push('--task-reset');
    } else {
      // No task mode to forward.
    }

    const child = spawn('tell-web', child_args, {
      stdio: 'inherit',
      env: { ...process.env, TELL_MODEL: opts.model, NODE_ENV: 'production' },
      cwd,
    });
    child.on('error', (err: unknown) => {
      const code = (err as { code?: string })?.code;
      if (code === 'ENOENT') {
        console.error(
          '\x1b[31mWeb interface not installed. Install it with:\x1b[0m\n npm i -g --ignore-scripts=false @tell-ai/web\n',
        );
        process.exitCode = EXIT_MODEL_ERROR;
      } else {
        console.error(
          `\x1b[31mFailed to launch web interface: ${err instanceof Error ? err.message : String(err)}\x1b[0m`,
        );
        process.exitCode = EXIT_MODEL_ERROR;
      }
    });
    await new Promise<void>((resolve) => {
      let settled = false;
      const settle = (): void => {
        if (settled) {
          return;
        } else {
          settled = true;
          resolve();
        }
      };
      // A failed spawn emits `error` and `close`, never `exit` — without the
      // `close` listener the promise would never settle and the temp file
      // would leak.
      child.on('close', (exit_code: number | null, signal: string | null) => {
        const mapped = exit_code_for_child(exit_code, signal);
        if (mapped !== null) {
          process.exitCode = mapped;
        } else {
          // Spawn failure already set the status in `error` — keep it.
        }
        settle();
      });
      child.on('exit', (exit_code: number | null, signal: string | null) => {
        const mapped = exit_code_for_child(exit_code, signal);
        if (mapped !== null) {
          process.exitCode = mapped;
        } else {
          // No code or signal — keep the current status.
        }
        settle();
      });
    });
  } finally {
    if (temp_system_file) {
      try {
        fs.rmSync(path.dirname(temp_system_file), { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup — never fail the run.
      }
    } else {
      // No temp file was created.
    }
  }
}

/**
 * Reads the tellrc env layer (TELL_* scalars only, never secrets).
 *
 * @returns The env subset for `resolve_tellrc`.
 */
function tellrc_env_from_process(): {
  TELL_MODEL?: string;
  TELL_SYSTEM?: string;
  TELL_SYSTEM_FILE?: string;
  TELL_TEMPERATURE?: string;
  TELL_PROFILE?: string;
} {
  const env: Record<string, string> = {};
  const take = (name: string): void => {
    const value = process.env[name];
    if (value?.trim()) env[name] = value;
  };
  take('TELL_MODEL');
  take('TELL_SYSTEM');
  take('TELL_SYSTEM_FILE');
  take('TELL_TEMPERATURE');
  take('TELL_PROFILE');
  return env;
}

/**
 * Resolves runtime limits with `flag > env > project > user > default`.
 *
 * Reuses the tellrc file layers (no second parser) and the runtime env
 * reader; flag/env values fail with exit 2 via `parse_runtime_limits`.
 *
 * @param opts - Commander options carrying limit flags.
 * @param cwd - Working directory for the project layer.
 * @returns The resolved limits.
 */
function resolve_runtime_limits(opts: CliOptions, cwd: string): RuntimeLimits {
  const no_timeout = opts.noStdinTimeout === true || (opts.stdinTimeout as unknown) === false;
  const layers = load_tellrc(cwd, os.homedir());
  const user = layers.find((layer) => layer.rank === 1);
  const project = layers.find((layer) => layer.rank === 2);
  return parse_runtime_limits({
    flags: {
      ...(opts.contextMaxChars !== undefined ? { context_max_chars: opts.contextMaxChars } : {}),
      ...(opts.stdinTimeout !== undefined && (opts.stdinTimeout as unknown) !== false
        ? { stdin_timeout_ms: opts.stdinTimeout as string }
        : {}),
      ...(no_timeout ? { no_stdin_timeout: true } : {}),
      ...(opts.stdinMaxBytes !== undefined ? { stdin_max_bytes: opts.stdinMaxBytes } : {}),
      ...(opts.execTimeout !== undefined ? { exec_timeout_ms: opts.execTimeout } : {}),
      ...(opts.maxChain !== undefined ? { max_chain_steps: opts.maxChain } : {}),
      ...(opts.maxBuffer !== undefined ? { max_buffer_bytes: opts.maxBuffer } : {}),
      ...(opts.outputMaxBytes !== undefined ? { output_max_bytes: opts.outputMaxBytes } : {}),
      ...(opts.maxDelegations !== undefined ? { max_delegations: opts.maxDelegations } : {}),
      ...(opts.delegationRepost !== undefined ? { delegation_repost_chars: opts.delegationRepost } : {}),
    },
    env: runtime_env_from_process(process.env),
    ...(project ? { project: { source: project.source, limits: project.limits } } : {}),
    ...(user ? { user: { source: user.source, limits: user.limits } } : {}),
  });
}

/**
 * Resolves the invocation tellrc (files + env + flags) for the CLI.
 *
 * @param opts - Commander options carrying flag overrides.
 * @param cwd - Working directory for the project layer.
 * @param quiet - Skip stderr warnings (the caller re-resolves and prints).
 * @returns The resolved tellrc with provenance and warnings.
 */
function resolve_invocation_tellrc(opts: CliOptions, cwd: string, quiet = false): ReturnType<typeof resolve_tellrc> {
  const layers = load_tellrc(cwd, os.homedir());
  const flags: { model?: string; system?: string; system_file?: string; temperature?: number; profile?: string } = {};
  const flag_warnings: string[] = [];
  if (opts.model) flags.model = opts.model;
  if (opts.system) flags.system = opts.system;
  if (opts.systemFile) flags.system_file = opts.systemFile;
  if (opts.profile) flags.profile = opts.profile;
  if (opts.temperature !== undefined) {
    const value = validate_temperature(opts.temperature);
    if (value !== undefined) {
      flags.temperature = value;
    } else {
      flag_warnings.push(`--temperature ${opts.temperature} invalid (expected 0..2), ignored`);
    }
  } else {
    // No flag temperature.
  }
  const resolved = resolve_tellrc(layers, flags, tellrc_env_from_process());
  for (const warning of flag_warnings) resolved.warnings.push(warning);
  if (!quiet) {
    for (const warning of resolved.warnings) process.stderr.write(`\x1b[33mWarning: ${warning}\x1b[0m\n`);
  } else {
    // Quiet: the caller re-resolves and prints warnings itself.
  }
  return resolved;
}

// `--quiet` keeps the terminal clean without hiding the run: the progress
// (task line, Thinking..., commands, delegation lines) prints on stderr as
// usual, and the block is erased when the model's text starts, like the
// `Thinking...` line. The text then prints on the clean line and the terminal
// keeps its own content above the run. No alternate screen.
const SAVE_CURSOR = '\x1b7';
const RESTORE_CURSOR = '\x1b8';
const ERASE_BELOW_CURSOR = '\x1b[0J';
let is_progress_marked = false;

function is_progress_erase_supported(): boolean {
  // Both streams must be the terminal: a piped stdout cannot be erased.
  return process.stdout.isTTY === true && process.stderr.isTTY === true && process.env['TERM'] !== 'dumb';
}

/**
 * Marks where the next progress block starts (the run start, and the end of
 * every printed round).
 */
function mark_progress_region(): void {
  process.stderr.write(SAVE_CURSOR);
  is_progress_marked = true;
}

/**
 * Returns to the mark and erases the progress block: the `Thinking...` clear
 * for every line. Called before visible text, so a long answer never pushes
 * the block past the saved position. Idempotent: an error path may erase
 * before printing its message.
 */
function erase_progress_region(): void {
  if (!is_progress_marked) {
    return;
  } else {
    is_progress_marked = false;
    process.stderr.write(`${RESTORE_CURSOR}${ERASE_BELOW_CURSOR}`);
  }
}

async function run_tell(
  model: string,
  prompt: string,
  opts: CliOptions,
  has_positional_prompt: boolean,
  task?: TaskPlan,
): Promise<void> {
  // `--quiet` runs loud on a terminal and erases the progress when the answer
  // arrives; a pipe has no terminal to erase, so it keeps the silent one-answer
  // path (stdout gets exactly the final answer).
  const wants_clean = Boolean(opts.quiet);
  const is_erase = wants_clean && is_progress_erase_supported();
  const is_silent = wants_clean && !is_erase;
  // Tellrc resolution (files + env + flags): aliases resolve without
  // mutating MODELS; temperature and custom system flow into the run;
  // deny/limits stay validated data (enforcement lives elsewhere).
  const tellrc = resolve_invocation_tellrc(opts, process.cwd());
  let limits: RuntimeLimits;
  try {
    limits = resolve_runtime_limits(opts, process.cwd());
  } catch (error) {
    console.error('\x1b[31m%s\x1b[0m', error instanceof Error ? error.message : String(error));
    process.exitCode = EXIT_CONFIG_ERROR;
    return;
  }
  // The model is already resolved by the caller (flag > positional alias >
  // env/tellrc > default); re-resolving only expands a tellrc alias.
  const effective_model = resolve_model_input(model, tellrc.aliases, MODELS);
  let label = '';
  let plan: ContextPlan;
  try {
    label = model_label(effective_model);
    if (task !== undefined) {
      // Task mode owns its own context plan: `main.txt` is the file, and the
      // id is the label (`-n` still starts empty).
      plan = task.resumed
        ? { $: 'existing', file: task.file, label: task.id }
        : { $: 'create', file: task.file, label: task.id };
    } else {
      const entries = typeof opts.ctx === 'string' ? list_context_entries() : [];
      plan = build_context_plan(opts, effective_model, entries, has_positional_prompt);
    }
  } catch (error) {
    console.error('\x1b[31m%s\x1b[0m', error instanceof Error ? error.message : String(error));
    process.exitCode = EXIT_MODEL_ERROR;
    return;
  }

  // The announcement prints with the run (the erase mode removes it). A
  // resumed task is already on disk, so its line can print up front; a
  // created task waits for its first successful save (`announce_created_task`
  // in `save_incremental_context`, TASK-9): a model failure before that
  // would otherwise report a task that was never persisted (a retry reuses
  // the same id, so the early message also lied twice).
  let announcement: string | null = null;
  if (task !== undefined) {
    announcement = task.resumed ? `Using task: ${sanitize_label(task.id)}${task.reset ? ' (reset)' : ''}` : null;
  } else if (plan.$ === 'create') {
    announcement = `Created context: ${sanitize_label(plan.label)}`;
  } else if (plan.$ === 'existing') {
    announcement = `Using context: ${sanitize_label(plan.label)}`;
  } else {
    // 'none' and 'default' reuse the legacy per-directory/model context silently — nothing to announce.
  }

  // Prompt text carried by the `--ctx` value (after a ref, or a bare value
  // with no positional prompt) is prepended to the positional prompt. Refs
  // themselves never reach `expand_mentions`.
  const ctx_prompt = plan_prompt_from_ref(plan);
  const raw_prompt = [ctx_prompt, prompt].filter(Boolean).join(' ').trim();
  // `@path` mentions resolve against the working directory; the expanded
  // text is what reaches the log, the timeline, and the saved context. The
  // mention read gate ignores `-y` and task mode: outside-cwd and
  // credential-named targets ask on a TTY and are denied without one.
  const full_prompt = await expand_mentions(raw_prompt, process.cwd(), {
    yes: Boolean(opts.yes),
  });
  const save_context = plan.$ !== 'none';
  // Core config resolved once per invocation (exec/chain only — provider
  // keys and URLs stay in `./env` until the explicit tellkey handoff).
  // Core config resolved once per invocation (exec/chain only — provider
  // keys and URLs stay in `./env` until the explicit tellkey handoff).
  // `--no-exec` wins over everything; `-y` sets auto (low and medium run);
  // `--require-approval` sets approve_high (high asks instead of denying).
  // Task mode forces exec (never `--no-exec`) and `--require-approval` (high
  // asks, like the Web host) but never forces `-y`: without it every command
  // asks, with it safe commands auto-run.
  const core_config =
    task !== undefined
      ? resolve_cli_core_config({ exec: true, chain: true, exec_timeout_ms: limits.exec_timeout_ms })
      : resolve_cli_core_config({ exec: opts.exec, chain: opts.chain, exec_timeout_ms: limits.exec_timeout_ms });
  const exec_input: CliExecInput =
    task !== undefined
      ? resolve_cli_exec_input({ exec: true, yes: opts.yes, requireApproval: true })
      : resolve_cli_exec_input({ exec: opts.exec, yes: opts.yes, requireApproval: opts.requireApproval });
  const always_patterns = Object.entries(tellrc.permissions ?? {})
    .filter(([, effect]) => effect === 'allow')
    .map(([pattern]) => pattern);
  if (always_patterns.length > 0) {
    exec_input.always = always_patterns;
  } else {
    // No stored grant: every ask prompts.
  }
  exec_input.on_error = (error) => {
    process.stderr.write(
      `\x1b[33mWarning: approval prompt failed (${error instanceof Error ? error.message : String(error)}); command denied\x1b[0m\n`,
    );
  };
  // A `-n` reset starts empty in memory (`previous_context` below) but the
  // on-disk wipe waits for the first save (TASK-1, `flush_pending_task_reset`):
  // nothing here touches the saved task, so a run that fails before its
  // first save leaves the previous context and child records intact.
  const context_path = task !== undefined ? task.file : plan.$ === 'none' ? context_file(effective_model) : plan.file;
  const previous_context =
    task !== undefined
      ? task.reset
        ? ''
        : read_text(task.file)
      : plan.$ === 'default' || plan.$ === 'existing'
        ? read_text(plan.file)
        : '';
  // Tellrc custom text resolves in one shared helper (`resolve_tellrc_system_text`):
  // every system-file carries the same gates (64 KB cap, regular file,
  // project-cwd escape), profile data keep their fill-if-empty rule, and the
  // full composed text is exactly what the Web host forwards (F1/F2/F10).
  const custom_system_text = resolve_tellrc_system_text(tellrc, process.cwd());
  // The prompt stays unwrapped: the core runtime composes the identical
  // `Previous context:` wrapper from the seeded storage on round one.
  const state: ConversationState = {
    firstPrompt: full_prompt,
    timeline: [`User:\n${full_prompt}`],
    autoContinue: task !== undefined ? true : core_config.chain,
    exec_input: exec_input,
    saveContext: save_context,
    saved_context_chars: previous_context.length,
    // A pipe has no screen to erase: hold the text and print one answer. The
    // terminal keeps the normal stream, narration and child display.
    stream: !is_silent && (task !== undefined || Boolean(opts.stream)),
    think: !is_silent && Boolean(opts.think),
    showTags: Boolean(opts.tags),
    showOutput: Boolean(opts.output),
    showDelegation: Boolean(opts.delegation),
    silent: is_silent,
    erase: is_erase,
    coreConfig: core_config,
    limits,
    ...(custom_system_text ? { customSystemText: custom_system_text } : {}),
    ...(opts.envPassthrough
      ? {
          envPassthrough: opts.envPassthrough
            .split(',')
            .map((name) => name.trim())
            .filter(Boolean),
        }
      : {}),
    ...(tellrc.temperature !== undefined ? { temperature: tellrc.temperature } : {}),
    ...(task !== undefined ? { task } : {}),
  };
  if (plan.$ === 'none') fs.rmSync(context_path, { force: true });
  const log = log_file();
  append_log(log, `Model: ${label}\nUser:\n${full_prompt}`);

  let ai: AskInstance | null = null;
  let final_answer = '';
  let run_failed = false;
  if (is_erase) {
    mark_progress_region();
  } else {
    // No terminal to erase, or no `--quiet`.
  }
  try {
    const config = await load_sdk_config();
    const spec = resolve_model_spec(effective_model);
    const missing = missing_vendor_key(spec.vendor, config.keys);
    if (missing !== undefined) {
      // Erase the progress before the error, or the message goes with it.
      erase_progress_region();
      release_task_claim(task);
      console.error(
        `\x1b[31mMissing API key for ${spec.vendor}. Set ${missing.env_names.join(' or ')}, or create ~/.config/${missing.token_file}.token.\x1b[0m`,
      );
      process.exitCode = EXIT_MODEL_ERROR;
      return;
    } else {
      ai = await create_ask_ai(effective_model, config);
    }
    // Collect process secrets before the lock scrubs them; the redactor masks
    // them in delegation summaries (the child env is already sanitized).
    const key_values: string[] = [];
    for (const value of Object.values(config.keys ?? {})) {
      if (typeof value === 'string' && value.length > 0) {
        key_values.push(value);
      }
    }
    const secret_values = [
      ...collect_exec_secrets(process.env),
      ...key_values,
      // Credential-named workspace files: shell globs/loops can read them even
      // when the literal name never reaches the risk classifier. Mask their
      // values in command output before it reaches feedback/log/context.
      ...collect_sensitive_file_secrets(process.cwd()),
    ];
    const redact = create_secret_redactor(secret_values);
    if (announcement !== null && !is_silent) {
      process.stderr.write(`\x1b[2m${announcement}\x1b[0m\n`);
    } else {
      // The pipe fallback prints no progress line.
    }
    lock_process_environment();
    const loop_result = await run_response_loop(ai, state, log, context_path, previous_context, redact);
    final_answer = loop_result.text;
    run_failed = loop_result.failed;
  } catch (error) {
    // Erase the progress before the error, then drop a task that never ran.
    active_run_token = undefined;
    erase_progress_region();
    release_task_claim(task);
    console.error('\x1b[31m%s\x1b[0m', format_model_error(error));
    process.exitCode = EXIT_MODEL_ERROR;
    return;
  } finally {
    // The run is over: the progress block is erased. The caller prints the
    // answer (and the empty-answer warning) below.
    erase_progress_region();
  }

  // Summarize if context grew too large; otherwise incremental saves already handled it
  if (save_context && !cli_signal_interrupted) {
    await maybe_summarize_context(ai, state, previous_context, context_path);
  } else {
    // No save, or a signal interrupted the run — no post-run model call.
  }
  active_run_token = undefined;
  // Single exit-code owner: a failed run or an empty answer exits 1
  // (STR-6 — never a silent exit 0). A failed run already printed its
  // `Model error:` line inside the loop; the warning below is only for a
  // completed run that still has nothing visible. A signal-cancelled run
  // keeps the handler's 128+n instead: it is neither failed nor empty.
  if (cli_signal_interrupted) {
    // Exit code already set by handle_cli_signal.
  } else if (run_failed || final_answer.trim() === '') {
    process.exitCode = EXIT_MODEL_ERROR;
    if (!run_failed) {
      process.stderr.write('\x1b[33mNo visible answer — the model returned no text.\x1b[0m\n');
    } else {
      // The loop already reported the failure (or the pipe exit code is the signal).
    }
  } else {
    // The loop already printed it (stream, or console.log after the erase).
  }
}

async function main() {
  install_cli_signal_release();
  if (wants_model_help(process.argv)) {
    print_model_help();
    return;
  }

  const task_flag = extract_task_flag(process.argv);
  if (task_flag.error !== undefined) {
    console.error('\x1b[31m%s\x1b[0m', task_flag.error);
    process.exitCode = EXIT_MODEL_ERROR;
    return;
  } else {
    // The flag is usable; commander parses the clean argv below.
  }
  const program = build_program(task_flag.argv);
  const opts = {
    ...program.opts<CliOptions>(),
    ...(task_flag.task !== undefined ? { task: task_flag.task } : {}),
  };

  if (opts.history !== undefined) {
    run_history_dispatch(opts.history);
    return;
  }

  if (opts.models) {
    await print_custom_models();
    return;
  }

  if (opts.task !== undefined) {
    if (opts.exec === false) {
      console.error('\x1b[31merror: --task cannot be combined with --no-exec\x1b[0m');
      process.exitCode = EXIT_CONFIG_ERROR;
      return;
    } else if (opts.ctx !== undefined || opts.context) {
      console.error('\x1b[31merror: --task cannot be combined with --ctx/-c\x1b[0m');
      process.exitCode = EXIT_CONFIG_ERROR;
      return;
    } else {
      // Task mode owns the context, the chain and the execution flags.
    }
  }

  const positional_args = program.args;
  if (opts.ctx !== undefined && opts.context) {
    console.error('\x1b[31merror: --ctx cannot be combined with -c\x1b[0m');
    process.exitCode = EXIT_MODEL_ERROR;
    return;
  }

  // Tellrc-aware model default: `-m` flag > positional alias > env
  // (`TELL_MODEL`) and tellrc files > host default (`g`). The positional
  // alias beats env/tellrc (`parse_args` drops a positional model spec only
  // when `-m` is present); aliases resolve without mutating MODELS.
  // Trust is an explicit flag, never inferred (task_077 PERM-4): record it
  // before any tellrc read so this invocation already applies the grants.
  if (opts.trustProject === true) {
    if (!trust_project(process.cwd(), os.homedir())) {
      process.stderr.write('\x1b[33mWarning: cannot record project trust in ~/.tell/trust.json\x1b[0m\n');
    } else {
      // Recorded: project permissions apply from this run on.
    }
  } else {
    // No flag: an untrusted project keeps inert permissions.
  }
  // Quiet unless this is a web launch (run_tell re-resolves and prints).
  const early_tellrc = resolve_invocation_tellrc(opts, process.cwd(), !opts.web);
  let early_limits: RuntimeLimits;
  try {
    early_limits = resolve_runtime_limits(opts, process.cwd());
  } catch (error) {
    console.error('\x1b[31m%s\x1b[0m', error instanceof Error ? error.message : String(error));
    process.exitCode = EXIT_CONFIG_ERROR;
    return;
  }
  const opt_model = opts.model ?? early_tellrc.model;
  const input = parse_args(
    positional_args,
    opts.model,
    opt_model ?? DEFAULT_MODEL,
    Boolean(opts.input),
    early_tellrc.aliases,
  );
  const effective_model = resolve_model_input(input.model, early_tellrc.aliases, MODELS);
  if (!process.stdin.isTTY && !input.readStdin) {
    process.stderr.write('\x1b[33mWarning: piped stdin ignored (use -i/--input to include it)\x1b[0m\n');
  } else {
    // Stdin is a TTY or will be read — nothing to warn.
  }
  let stdin_text = '';
  if (input.readStdin) {
    try {
      stdin_text = await read_stdin(early_limits);
    } catch (error) {
      if (error instanceof StdinLimitError) {
        console.error('\x1b[31m%s\x1b[0m', error.message);
        process.exitCode = error.kind === 'timeout' ? EXIT_TIMEOUT : EXIT_LIMIT;
        return;
      } else {
        console.error('\x1b[31m%s\x1b[0m', error instanceof Error ? error.message : String(error));
        process.exitCode = EXIT_LIMIT;
        return;
      }
    }
  } else {
    // No piped input — nothing to read.
  }
  const prompt = format_prompt(input.parts.join(' '), stdin_text, opts);
  // Task mode resolves before the web branch: the child host gets the same
  // prompt and the same raw `-t` value, so both hosts compute the same id.
  let task: TaskPlan | undefined;
  let final_prompt = prompt;
  if (opts.task !== undefined) {
    const { first, rest } = split_task_value(typeof opts.task === 'string' ? opts.task : '');
    const has_ref = first.startsWith('%');
    const task_prompt = [rest, prompt].filter(Boolean).join(' ').trim();
    if (task_prompt === '' && !has_ref) {
      console.error(format_missing_prompt_error(program));
      process.exitCode = EXIT_MODEL_ERROR;
      return;
    } else {
      try {
        task = build_task_plan(opts, prompt, opts.web !== true);
        if (opts.web !== true) {
          active_task_plan = task;
        } else {
          // Web mode: the child server installs its own holder lock.
        }
        // Web mode forwards the raw prompt: the child host resolves the same
        // id from it, and a resume keeps the chat inbox empty.
        final_prompt = opts.web === true ? prompt : task.prompt;
      } catch (error) {
        console.error('\x1b[31m%s\x1b[0m', error instanceof Error ? error.message : String(error));
        process.exitCode = EXIT_MODEL_ERROR;
        return;
      }
    }
  } else {
    // Not task mode: the legacy prompt rules apply.
  }
  if (opts.web) {
    // The full custom text (inline, file, profile) resolves HERE, against
    // the CLI cwd (process.cwd(), never `--cwd` — F10); the sandbox only
    // ever receives the resolved text, never a raw path (F1/F2).
    const web_system_text = resolve_tellrc_system_text(early_tellrc, process.cwd());
    // Limit forwarding prefers explicit CLI flags/env (already validated
    // into `early_limits`) over tellrc; absent layers stay absent so the web
    // server keeps its own defaults. `--stdin-max-bytes` stays CLI-only (the
    // sandbox has no piped stdin); a disabled stdin deadline (0) is omitted
    // because the web parser drops non-positive values.
    const web_env = runtime_env_from_process(process.env);
    const web_stdin_flag_set =
      (opts.stdinTimeout !== undefined && (opts.stdinTimeout as unknown) !== false) ||
      opts.noStdinTimeout === true ||
      web_env.TELL_STDIN_TIMEOUT_MS !== undefined;
    const web_stdin_timeout = web_stdin_flag_set
      ? early_limits.stdin_timeout_ms > 0
        ? early_limits.stdin_timeout_ms
        : undefined
      : early_tellrc.limits.stdin_timeout_ms;
    await launch_web({
      model: effective_model,
      prompt: final_prompt,
      cwd: opts.cwd,
      noExec: opts.exec === false,
      requireApproval: opts.requireApproval,
      chain: opts.chain,
      yes: opts.yes,
      stream: opts.stream,
      think: opts.think,
      profile: opts.profile ?? early_tellrc.profile,
      systemText: web_system_text,
      maxChainSteps:
        opts.maxChain !== undefined || web_env.TELL_MAX_CHAIN_STEPS !== undefined
          ? early_limits.max_chain_steps
          : early_tellrc.limits.max_chain_steps,
      maxBufferBytes:
        opts.maxBuffer !== undefined || web_env.TELL_MAX_BUFFER_BYTES !== undefined
          ? early_limits.max_buffer_bytes
          : early_tellrc.limits.max_buffer_bytes,
      outputMaxBytes:
        opts.outputMaxBytes !== undefined || web_env.TELL_OUTPUT_MAX_BYTES !== undefined
          ? early_limits.output_max_bytes
          : early_tellrc.limits.output_max_bytes,
      contextChars:
        opts.contextMaxChars !== undefined || web_env.TELL_CONTEXT_MAX_CHARS !== undefined
          ? early_limits.context_max_chars
          : early_tellrc.limits.context_chars,
      stdinTimeoutMs: web_stdin_timeout,
      execTimeout:
        opts.execTimeout !== undefined || web_env.TELL_EXEC_TIMEOUT_MS !== undefined
          ? early_limits.exec_timeout_ms
          : early_tellrc.limits.exec_timeout_ms,
      maxDelegations:
        opts.maxDelegations !== undefined || web_env.TELL_MAX_DELEGATIONS !== undefined
          ? early_limits.max_delegations
          : early_tellrc.limits.max_delegations,
      delegationRepostChars:
        opts.delegationRepost !== undefined || web_env.TELL_DELEGATION_REPOST_CHARS !== undefined
          ? early_limits.delegation_repost_chars
          : early_tellrc.limits.delegation_repost_chars,
      delegationMaxRounds:
        web_env.TELL_DELEGATION_MAX_ROUNDS !== undefined
          ? early_limits.delegation_max_rounds
          : early_tellrc.limits.delegation_max_rounds,
      temperature: early_tellrc.temperature,
      task: opts.task,
      taskReset: Boolean(opts.name),
    });
    return;
  }
  const ctx_has_prompt = typeof opts.ctx === 'string' && ctx_value_has_prompt(opts.ctx);
  if (task === undefined && !final_prompt && !ctx_has_prompt) {
    console.error(format_missing_prompt_error(program));
    process.exitCode = EXIT_MODEL_ERROR;
    return;
  }
  // `input.parts` is the positional prompt with any leading model spec already
  // stripped, so a positional model (`tell g --ctx ola`) does not count as a
  // prompt. A bare `--ctx` token (no `%`/`@`) is prompt text only when there
  // is no positional prompt; naming a context requires `%`.
  try {
    await run_tell(effective_model, final_prompt, opts, input.parts.length > 0, task);
  } catch (error) {
    // Unexpected throws bypass the internal cleanup; release the claim here.
    release_task_claim(task);
    active_task_plan = undefined;
    throw error;
  }
  // `run_tell` reports most failures by setting `process.exitCode`, and every
  // early return after the claim must release the lock too. The discard part
  // only drops a claim that never persisted `main.txt`.
  release_task_claim(task);
  active_task_plan = undefined;
}

main().catch((error: unknown) => {
  console.error('\x1b[31m%s\x1b[0m', format_model_error(error));
  process.exitCode = EXIT_MODEL_ERROR;
});
