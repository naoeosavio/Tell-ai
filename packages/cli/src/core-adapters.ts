import * as os from 'os';
import * as path from 'path';
import {
  type ApprovalPort,
  type CommandExecutor,
  type CoreConfig,
  create_core_runtime,
  create_node_executor,
  create_text_animation,
  decide_permission,
  DEFAULT_STORAGE_KEY,
  derive_always_prefix,
  EXEC_DEFAULT_TIMEOUT_MS,
  extract_think_content,
  fit_round_line,
  is_token_real_inside_cwd,
  LOOP_MAX_ROUNDS,
  matches_always_pattern,
  MemoryStorageAdapter,
  type ModelPort,
  resolve_path_token,
  type RiskAssessment,
  type RuntimeCallbacks,
  resolve_core_config,
  SENSITIVE_ENV_NAMES,
  SENSITIVE_ENV_SUFFIX,
  THINKING_FRAMES,
  THINKING_RATE,
  type StoragePort,
  type TellResult,
} from '@tell-ai/core';
import { type AskInstance, sanitize_reasoning } from '@tell-ai/sdk';
import { create_terminal_sanitizer, sanitize_terminal_text } from './history';

/** Re-exported core runtime factory so the CLI consumes a single seam. */
export { create_core_runtime, LOOP_MAX_ROUNDS };
export type { CoreConfig, RuntimeCallbacks, TellResult };

/** Readline confirmation budget in milliseconds (mirrors the exec timeout, as before). */
export const READLINE_CONFIRM_TIMEOUT_MS = EXEC_DEFAULT_TIMEOUT_MS;

/** Input for the CLI permission gate (resolved once from the flags). */
export type CliExecInput = {
  /** False when `--no-exec` is present (blocks every class first). */
  enabled?: boolean | undefined;
  /** True when `-y` is present (low and medium run). */
  auto?: boolean | undefined;
  /** True when `--require-approval` is present (high asks). */
  approve_high?: boolean | undefined;
  /** Stored `<prefix> *` patterns from the user `.tellrc` (ask only). */
  always?: readonly string[] | undefined;
  /**
   * Cause reporter for a failed prompt (the CLI analog of the core park
   * `on_error`). A throwing `confirm` resolves `denied`; the hook only makes
   * the cause visible to the host.
   */
  on_error?: ((error: unknown) => void) | undefined;
  /**
   * Repository root for a `cd` (child runs only). A `cd` inside the root is
   * medium, so `-y` runs it. The parent gate gets no root and keeps its class.
   */
  root?: string | undefined;
};

/** Answer of the CLI prompt (once runs one command, always stores it). */
export type CliConfirmAnswer = 'once' | 'always' | 'reject';

/** User confirmation callback (readline prompt in the CLI, stubbed in tests). */
export type CliConfirmFn = (script: string, justification?: string) => Promise<boolean | CliConfirmAnswer>;

/** Flag subset resolved once into a `CoreConfig` (keys stay in `env.ts`). */
export type CliCoreConfigFlags = {
  /** Commander `exec` flag (`false` when `--no-exec` is passed). */
  exec?: boolean | undefined;
  /** Commander `chain` flag. */
  chain?: boolean | undefined;
  /** Per-command timeout override in milliseconds. */
  exec_timeout_ms?: number | undefined;
};

/**
 * Deletes sensitive variables from the current process environment.
 *
 * Runs once before the response loop so later `spawn` calls (web sandbox
 * included) never inherit provider keys or loader variables.
 */
export function lock_process_environment(): void {
  for (const name of Object.keys(process.env)) {
    if (SENSITIVE_ENV_NAMES.has(name) || SENSITIVE_ENV_SUFFIX.test(name)) {
      delete process.env[name];
    } else {
      // Non-secret variable — kept for the process and its children.
    }
  }
}

// Matches path-like tokens inside a command script: absolute (`/x`), home
// (`~/x`, `$HOME/x`, bare `$HOME`), relative with traversal (`../x`, `./x`,
// bare `..`), optionally after `=` (`--output=/x`) and inside quotes. The
// token body stops at whitespace or shell separators. The prefix class also
// covers the redirection operators (`<`, `>`) so `cat</etc/passwd` cannot
// smuggle an outside path past the gate.
const OUTSIDE_PATH_TOKEN =
  /(?:^|[\s;&|("'`=<>])((?:\/|~\/|(?:\$\{HOME\}|\$HOME)\/?|\.{1,2}\/)[^\s;&|'"]*|\$\{HOME\}|\$HOME|[~.]{1,2})(?=$|[\s;&|'")=<>])/g;
const FILE_ARGUMENT_TOKEN =
  /(?:^|[\s;&|])(?:cat|head|tail|less|more|file|stat|cp|mv|rm|ln|chmod|chown|truncate|tar)\b([^;&|]*)/g;
const SHELL_ARGUMENT_TOKEN = /"([^"]*)"|'([^']*)'|([^\s]+)/g;

/**
 * Returns true when a script references any path outside `cwd`.
 *
 * Reads included, mirroring the `@path` mention read gate. Resolution uses
 * the core realpath port fail-closed: a token that cannot be proven inside
 * counts as outside, even when the final file does not exist yet. `~`/`$HOME`
 * expand via `os.homedir()`, so when cwd IS `$HOME` a `~/x` reference
 * resolves inside and stays allowed.
 *
 * @param script - Command script to inspect.
 * @param cwd - Working directory paths resolve against.
 * @returns True when any referenced path escapes `cwd`.
 */
export function script_touches_outside_cwd(script: string, cwd: string): boolean {
  const home = os.homedir();
  const compact = script
    .replace(/\\\n/g, ' ')
    .replace(/\\\//g, '/')
    .replace(/\$\{PWD\}|\$PWD/g, cwd);
  if (/\$\{(?:PWD|HOME)(?::[-=+?]|\+)/.test(compact)) {
    return true;
  }
  for (const match of compact.matchAll(OUTSIDE_PATH_TOKEN)) {
    const token = match[1];
    if (!token) {
      continue;
    }
    const expanded = token
      .replace(/^\$\{HOME\}/, home)
      .replace(/^\$HOME/, home)
      .replace(/^~(?=\/|$)/, home);
    const resolved = path.resolve(cwd, expanded);
    if (!is_token_real_inside_cwd(resolved, cwd, resolve_path_token)) {
      return true;
    }
  }
  for (const match of compact.matchAll(FILE_ARGUMENT_TOKEN)) {
    const args = match[1];
    if (!args) {
      continue;
    }
    for (const argument of args.matchAll(SHELL_ARGUMENT_TOKEN)) {
      const token = argument[1] ?? argument[2] ?? argument[3];
      if (!token || token.startsWith('-')) {
        continue;
      }
      const resolved = path.resolve(cwd, token);
      if (!is_token_real_inside_cwd(resolved, cwd, resolve_path_token)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Creates the CLI command executor port (the core Node executor).
 *
 * Honors per-call `cwd`/`timeout_ms`/`max_output_bytes`/`env`/`cancellation`
 * overrides; constructor defaults mirror the historical CLI behavior (120s,
 * 32 MB) while per-call values win. A pre-cancelled token rejects without
 * spawning.
 *
 * @returns A `CommandExecutor` for runtime wiring (the only CLI executor).
 */
export function create_cli_executor(defaults?: {
  timeout_ms?: number;
  max_output_bytes?: number;
  env_passthrough?: readonly string[];
}): CommandExecutor {
  return create_node_executor({
    ...(defaults?.timeout_ms !== undefined ? { timeout_ms: defaults.timeout_ms } : {}),
    ...(defaults?.max_output_bytes !== undefined ? { max_output_bytes: defaults.max_output_bytes } : {}),
    ...(defaults?.env_passthrough !== undefined ? { env_passthrough: defaults.env_passthrough } : {}),
  });
}

/**
 * Resolves the CLI flags once into the permission gate input.
 *
 * Task mode forces `exec` through its own call (it never reaches
 * `--no-exec`); `-y` only sets `auto` and never approves high commands.
 *
 * @param flags - Commander `exec`/`yes`/`requireApproval` subset.
 * @returns The gate input for `create_cli_approval`.
 */
export function resolve_cli_exec_input(flags: {
  exec?: boolean | undefined;
  yes?: boolean | undefined;
  requireApproval?: boolean | undefined;
}): CliExecInput {
  return {
    enabled: flags.exec !== false,
    auto: flags.yes === true,
    approve_high: flags.requireApproval === true,
  };
}

/**
 * Creates the CLI approval port over the core permission verdict.
 *
 * The core `decide_permission` owns the class and the effect; this port only
 * realizes it. `allow` runs without asking. `deny` and `block` stop without
 * asking. `ask` checks the stored `always` list first, then follows the
 * callback. An `always` answer stores `<prefix> *` and runs once. On the
 * escalation path `always` runs once and stores nothing (task_077 APPR-4).
 * A decline is `skipped`. An ask with no TTY is `denied`: a missing channel fails
 * closed, as DSH does with an unavailable answerer. The host never decides
 * the class again. A stored pattern never grants `deny` or `block`.
 * A `high` denial with a model justification escalates once per script:
 * the port prompts the human a single time; a second request for the same
 * script denies. Forbidden and block never escalate.
 *
 * @param input - Effective gate input (`enabled`, `auto`, `approve_high`, `always`).
 * @param confirm - Interactive confirmation (readline in the CLI).
 * @param cwd - Working directory the scope check resolves against.
 * @param is_tty - TTY override for tests (default reads `process.stdin`).
 * @param on_always - Called with the stored pattern after an `always` answer.
 * @returns An `ApprovalPort` authorizing one requested script.
 */
export function create_cli_approval(
  input: CliExecInput,
  confirm: CliConfirmFn,
  cwd?: string,
  is_tty?: boolean,
  on_always?: (pattern: string) => void,
): ApprovalPort {
  const escalated = new Set<string>();
  // A dead prompt channel fails closed as a denial (like a missing TTY),
  // never as a crash. The cause reaches the host through `input.on_error`.
  async function ask_confirm(script: string, justification?: string): Promise<boolean | CliConfirmAnswer | null> {
    try {
      return justification === undefined ? await confirm(script) : await confirm(script, justification);
    } catch (error) {
      try {
        input.on_error?.(error);
      } catch {
        // A broken error hook never changes the verdict.
      }
      return null;
    }
  }
  return async (request: {
    script: string;
    risk?: RiskAssessment;
    escalation?: string | undefined;
  }): Promise<'approved' | 'denied' | 'skipped'> => {
    const verdict = decide_permission({
      script: request.script,
      auto: input.auto,
      approve_high: input.approve_high,
      enabled: input.enabled,
      cwd: cwd ?? process.cwd(),
      resolve_path_token,
      ...(input.root !== undefined ? { root: input.root } : {}),
    });
    if (verdict.effect === 'allow') {
      return 'approved';
    } else if (verdict.effect === 'deny' || verdict.effect === 'block') {
      const justification = request.escalation?.trim() ?? '';
      if (verdict.effect !== 'deny' || verdict.class !== 'high' || justification === '') {
        return 'denied';
      }
      const key = request.script.trim();
      if (escalated.has(key)) {
        return 'denied';
      }
      escalated.add(key);
      const tty = is_tty ?? process.stdin?.isTTY === true;
      if (!tty) {
        return 'denied';
      }
      const answer = await ask_confirm(request.script, justification);
      if (answer === null) {
        return 'denied';
      } else if (answer === true || answer === 'once' || answer === 'always') {
        return 'approved';
      } else {
        return 'skipped';
      }
    } else {
      const stored = input.always ?? [];
      for (const pattern of stored) {
        // The grant binds argv and class (task_077): the scoped verdict class
        // must not exceed the class of the stored prefix.
        if (
          matches_always_pattern(request.script, pattern, {
            cwd: cwd ?? process.cwd(),
            script_class: verdict.class,
            ...(input.root !== undefined ? { root: input.root } : {}),
            resolve_path_token,
          })
        ) {
          return 'approved';
        }
      }
      const tty = is_tty ?? process.stdin?.isTTY === true;
      if (!tty) {
        return 'denied';
      }
      const answer = await ask_confirm(request.script);
      if (answer === null) {
        return 'denied';
      } else if (answer === true || answer === 'once') {
        return 'approved';
      } else if (answer === 'always') {
        const pattern = derive_always_prefix(request.script);
        if (pattern !== null) {
          try {
            on_always?.(pattern);
          } catch {
            // A failed store still runs once; the next ask prompts again.
          }
        } else {
          // No stored prefix: an unstoreable script still runs once.
        }
        return 'approved';
      } else {
        return 'skipped';
      }
    }
  };
}

/**
 * Resolves CLI flags once into a core config (no keys involved).
 *
 * Only `exec`/`chain`/timeout flow here; provider keys and URLs stay in
 * `packages/cli/src/env.ts` until the explicit tellkey handoff owns
 * `packages/core/src/config.ts`. Deny wins: `--no-exec` disables
 * execution regardless of every other layer.
 *
 * @param flags - Commander flag subset for this invocation.
 * @returns The resolved core config for host `cli` (default model `g`).
 */
export function resolve_cli_core_config(flags: CliCoreConfigFlags): CoreConfig {
  return resolve_core_config({
    host: 'cli',
    flag: {
      ...(flags.exec !== undefined ? { exec_enabled: flags.exec } : {}),
      ...(flags.chain !== undefined ? { chain: flags.chain } : {}),
      ...(flags.exec_timeout_ms !== undefined ? { exec_timeout_ms: flags.exec_timeout_ms } : {}),
    },
  });
}

/** IO surfaces for the CLI model port (streaming UX lives inside `ask`). */
export type CliModelIO = {
  /** Live token streaming (mirrors `--stream`). */
  stream: boolean;
  /** Dim reasoning on stderr (mirrors `--think`). */
  think: boolean;
  /** Hide `<RUN>`/`<DELEGATE>`/`<SUBTASK>`/`<think>` blocks from the live stream (default off = show). */
  hide_tags?: boolean;
  /** True in chain/task mode: route a round's prose after the round decides. */
  is_chain?: boolean;
  /** Receives the full raw response of every round (feeds log/timeline). */
  on_raw?: (response: string) => void;
  /** Sampling temperature 0..2, forwarded only when present. */
  temperature?: number;
  /** Abort signal bridging the run token to the provider call (EXEC-2). */
  signal?: AbortSignal;
  /** Silent port for delegation children (no stdout/stderr writes, no `on_raw`). */
  silent?: boolean;
  /** Silent host (the delegation child or the `--quiet` pipe fallback): no progress indicator. */
  is_silent?: boolean;
  /** `--quiet` on a terminal: stream live and erase the progress when text starts. */
  is_erase?: boolean;
  /** Erase mode: called once, before the first visible chunk of the round. */
  on_visible_start?: () => void;
  /**
   * Erase mode: called after the round's visible text. `is_narration` tells
   * the host the text led to a tag, so it can drop it and keep only answers.
   */
  on_visible_end?: (is_narration: boolean) => void;
};

/**
 * Sanitizes a wrapped `<think>` reasoning span for terminal display.
 *
 * @param response - Raw model response.
 * @returns The response with its reasoning span sanitized.
 */
function sanitize_wrapped_reasoning(response: string): string {
  const lower = response.toLowerCase();
  const start = lower.indexOf('<think>');
  const end = lower.lastIndexOf('</think>');
  if (start < 0 || end < start + '<think>'.length) {
    return response;
  } else {
    const reasoning = response.slice(start + '<think>'.length, end);
    return `${response.slice(0, start)}<think>${sanitize_reasoning(reasoning)}</think>${response.slice(end + '</think>'.length)}`;
  }
}

/**
 * Prints model reasoning dimmed on stderr (no-op for empty reasoning).
 *
 * @param reasoning - Reasoning text to display.
 */
function print_reasoning(reasoning: string): void {
  if (!reasoning) {
    return;
  } else {
    process.stderr.write(`\x1b[2m${sanitize_terminal_text(reasoning)}\x1b[0m\n`);
  }
}

/**
 * Calls the model once without streaming (legacy `tell_silently` path).
 *
 * @param ai - SDK ask instance.
 * @param message - Composed user message.
 * @param system - Fully composed system prompt.
 * @param io - Stream/think/raw surfaces.
 * @returns The raw model response (sanitized reasoning span).
 */
async function ask_silently(ai: AskInstance, message: string, system: string, io: CliModelIO): Promise<string> {
  // The delegation child and `--quiet` print no progress line.
  const is_silent = io.silent === true || io.is_silent === true;
  if (is_silent) {
    // Nothing on stderr.
  } else {
    process.stderr.write('\x1b[2mThinking...\x1b[0m');
  }
  let response: string;
  try {
    response = await ai.ask(message, {
      system,
      stream: false,
      ...(io.temperature !== undefined ? { temperature: io.temperature } : {}),
      ...(io.signal !== undefined ? { signal: io.signal } : {}),
    });
  } finally {
    if (is_silent) {
      // Nothing on screen to clear.
    } else {
      process.stderr.write('\r\x1b[K');
    }
  }
  response = repair_tell_tags(sanitize_wrapped_reasoning(response));
  if (io.silent === true) {
    return response;
  }
  if (io.think && io.is_silent !== true) {
    print_reasoning(extract_think_content(response));
  } else {
    // Reasoning stays hidden without --think, and in quiet mode.
  }
  io.on_raw?.(response);
  return response;
}

/** Protocol tags whose live text is hidden by default (`--tags` shows them). */
const HIDDEN_STREAM_TAGS = ['run', 'delegate', 'subtask', 'think'] as const;
/** Longest opener (`<delegate>` / `<subtask>`), used for cross-chunk tails. */
const MAX_STREAM_OPENER = Math.max(...HIDDEN_STREAM_TAGS.map((tag) => tag.length + 2));
/** Withheld chars after which an opener is prose, not a block (`<RUN>` in a sentence). */
const MAX_HIDDEN_BLOCK_CHARS = 16 * 1024;

/** Streaming filter that drops protocol tag blocks while keeping prose. */
type TagHider = {
  /** Feeds a delta and returns the visible prefix. */
  push(chunk: string): string;
  /** Returns the remaining visible text (an unclosed tag is prose). */
  flush(): string;
  /** True when the round is narration: a closed block and no text after it. */
  is_narration(): boolean;
};

/**
 * Builds a stateful filter for the live stream.
 *
 * The model emits `<RUN>`, `<DELEGATE>` and `<SUBTASK>` blocks as protocol, not
 * prose, and an in-band `<think>` block as reasoning. Hiding them by default
 * removes the duplicate command copy (the approval prompt keeps the script)
 * and the delegation objective noise. The
 * filter is deliberately simple: case-insensitive opener/closer pairs
 * (spaced forms like `< RUN >` included, mirroring the extractor), a small
 * tail buffer for tags split across deltas, and no markdown-fence awareness —
 * a literal tag inside a fence is hidden too (use `--tags` to see it). Only a
 * closed pair is a block: an opener that never closes is prose (`use <RUN> to
 * ...`), so its text comes back instead of truncating the answer.
 *
 * @returns A push/flush filter.
 */
/** A native tool-call closer some models emit instead of `</RUN>`. */
const TOOL_CALL_CLOSE_PATTERN = /\n?<\/[^\n<>]*(?:DSML|｜)[^\n<>]*>/i;

/** Longest tool-call marker kept buffered across deltas (whole line enough). */
const TOOL_CALL_TAIL = 64;

/** The same markers, for stripping them out of the visible stream. */
const TOOL_CALL_CLOSE_ALL = /\n?<\/[^\n<>]*(?:DSML|｜)[^\n<>]*>/gi;

/** One line that is only a tool-call closer (DSML or the full-width bar). */
const TOOL_CALL_CLOSE_LINE = /^\s*<\/[^\n<>]*(?:DSML|｜)[^\n<>]*>\s*$/im;

/** A tell protocol tag (opener or closer). */
const TELL_TAG_PATTERN = /<(\/?)(RUN|DELEGATE|SUBTASK)>/gi;

/** Live-stream opener, spaced forms included (`< RUN >`), like the extractor. */
const STREAM_OPENER_PATTERN = new RegExp(`<\\s*(${HIDDEN_STREAM_TAGS.join('|')})\\s*>`, 'i');

/**
 * Start of a partial spaced tag at the buffer tail, or -1.
 *
 * A split tag can carry arbitrarily much whitespace (`<` + 80 spaces +
 * `RUN`), so a fixed-size tail would drop its `<` and leak the block as
 * prose. Only the partial shape qualifies: `<`, whitespace, an optional
 * `/`, whitespace, a partial tag name, whitespace — nothing else yet.
 * Decided prose (`a < b and ...`) never matches and emits normally.
 *
 * @param text - Buffer that ends mid-tag.
 * @returns Index of the `<`, or -1 when the tail is not a partial tag.
 */
function partial_tag_start(text: string): number {
  const at = text.lastIndexOf('<');
  if (at === -1) {
    return -1;
  } else {
    const tail = text.slice(at);
    return /^<\s*\/?\s*[a-z]*\s*$/i.test(tail) ? at : -1;
  }
}

/**
 * Repairs the native tool-call closers some models emit.
 *
 * DeepSeek-style models sometimes close a tell block with their own markup
 * (`</|<bar>DSML<bar> parameter>`) instead of `</RUN>`. The lines are model
 * noise: a closer while a tell tag is open becomes the matching closer, and a
 * stray closer line is dropped. Everything else is left untouched.
 *
 * @param text - Raw model response.
 * @returns The response with well-formed tell tags.
 */
export function repair_tell_tags(text: string): string {
  if (!TOOL_CALL_CLOSE_LINE.test(text)) {
    return text;
  } else {
    const lines = text.split('\n');
    const out: string[] = [];
    let open: string | null = null;
    for (const line of lines) {
      if (TOOL_CALL_CLOSE_LINE.test(line)) {
        if (open !== null) {
          out.push(`</${open}>`);
          open = null;
        } else {
          // Stray tool-call markup: drop it.
        }
      } else {
        out.push(line);
        for (const match of line.matchAll(TELL_TAG_PATTERN)) {
          open = match[1] === '/' ? null : (match[2] ?? '').toUpperCase();
        }
      }
    }
    return out.join('\n');
  }
}

function create_tag_hider(): TagHider {
  let buffer = '';
  let closer: RegExp | null = null;
  let hidden = '';
  let saw_tag = false;
  let has_tail = false;

  const find_opener = (text: string): { at: number; length: number; tag: string } | null => {
    const match = STREAM_OPENER_PATTERN.exec(text);
    if (match === null) {
      return null;
    } else {
      return { at: match.index, length: match[0].length, tag: (match[1] ?? '').toLowerCase() };
    }
  };

  return {
    push(chunk: string): string {
      buffer += chunk;
      let out = '';
      for (;;) {
        if (closer !== null) {
          const closer_match = closer.exec(buffer);
          const at = closer_match === null ? -1 : closer_match.index;
          const closer_length = closer_match === null ? 0 : closer_match[0].length;
          const tool_call = TOOL_CALL_CLOSE_PATTERN.exec(buffer);
          if (tool_call !== null && (at === -1 || tool_call.index < at)) {
            // A native tool-call closer ends the block: drop the marker.
            hidden = '';
            saw_tag = true;
            buffer = buffer.slice(tool_call.index + tool_call[0].length);
            closer = null;
            continue;
          }
          if (at === -1) {
            // Withhold the body. Keep a possible partial closer anchored at
            // its `<` (spaced closers carry arbitrary whitespace); the fixed
            // tail covers tool-call markers.
            const keep = Math.max(0, TOOL_CALL_TAIL - 1);
            const partial_at = partial_tag_start(buffer);
            const keep_from = partial_at === -1 ? Math.max(0, buffer.length - keep) : partial_at;
            if (buffer.length > keep_from) {
              hidden += buffer.slice(0, keep_from);
              buffer = buffer.slice(keep_from);
            }
            if (hidden.length + buffer.length > MAX_HIDDEN_BLOCK_CHARS) {
              // The opener never closed: it is prose that names the tag.
              out += hidden + buffer;
              hidden = '';
              buffer = '';
              closer = null;
            } else {
              // Still inside a possible block.
            }
            return out;
          }
          // A closed pair is a block: drop it and resume after the closer.
          hidden = '';
          saw_tag = true;
          buffer = buffer.slice(at + closer_length);
          closer = null;
        } else {
          // Model tool-call markup outside a block is noise, never prose.
          buffer = buffer.replace(TOOL_CALL_CLOSE_ALL, '');
          const opener = find_opener(buffer);
          if (opener === null) {
            // Emit text but keep a tail that could start a split opener/marker.
            // A partial spaced opener stays anchored at its `<`, whatever
            // the split point.
            const keep = Math.max(0, Math.max(MAX_STREAM_OPENER, TOOL_CALL_TAIL) - 1);
            const partial_at = partial_tag_start(buffer);
            const keep_from = partial_at === -1 ? Math.max(0, buffer.length - keep) : partial_at;
            if (buffer.length > keep_from) {
              const emitted = buffer.slice(0, keep_from);
              out += emitted;
              if (saw_tag && emitted.trim() !== '') {
                // Text after a block is the same-round answer, not narration.
                has_tail = true;
              } else {
                // Text before the first block is narration.
              }
              buffer = buffer.slice(keep_from);
            }
            return out;
          }
          const before = buffer.slice(0, opener.at);
          out += before;
          if (saw_tag && before.trim() !== '') {
            // Text after a closed block and before this opener is the
            // same-round answer, not narration (STR-4).
            has_tail = true;
          } else {
            // Text before the first block is narration.
          }
          hidden = buffer.slice(opener.at, opener.at + opener.length);
          buffer = buffer.slice(opener.at + opener.length);
          closer = new RegExp(`</\\s*${opener.tag}\\s*>`, 'i');
        }
      }
    },
    flush(): string {
      // An unclosed opener is prose: give the withheld text back.
      const out = closer === null ? buffer : hidden + buffer;
      if (out.trim() !== '' && saw_tag) {
        // Text held after a closed block is the same-round answer.
        has_tail = true;
      } else {
        // Nothing held, or no block yet.
      }
      buffer = '';
      hidden = '';
      closer = null;
      return out;
    },
    is_narration(): boolean {
      return saw_tag && !has_tail;
    },
  };
}

/**
 * Prints one chain round once it ends.
 *
 * A narration round contributes one stderr line per paragraph, cut to the
 * terminal width. The answer round prints its text whole on stdout. An empty
 * round prints nothing.
 *
 * @param visible - Visible text collected during the round.
 * @param is_narration - True when the round is narration (a closed block and no
 * text after it).
 */
function finish_round_streams(visible: string, is_narration: boolean): void {
  const body = visible.trimEnd();
  if (body.trim() === '') {
    return;
  } else if (is_narration) {
    const columns = process.stderr.columns ?? 0;
    for (const paragraph of body.split('\n')) {
      const line = paragraph.trim();
      if (line !== '') {
        process.stderr.write(`${fit_round_line(line, columns)}\n`);
      } else {
        // Blank line inside the round: nothing to print.
      }
    }
  } else {
    process.stdout.write(body.endsWith('\n') ? body : `${body}\n`);
  }
}

/**
 * Calls the model with live token streaming (legacy `tell_streaming` path).
 *
 * Text deltas go to stdout as they arrive (markup included, exactly like the
 * historical path); reasoning prints dimmed on stderr only with `--think`.
 * With a redirected stdout, chain/task mode streams the round's prose on
 * stderr and writes the answer to stdout at the round end.
 * Returns the reconstructed raw response so log/context/`<RUN>` extraction
 * stay identical to the non-streaming path.
 *
 * @param ai - SDK ask instance.
 * @param message - Composed user message.
 * @param system - Fully composed system prompt.
 * @param io - Stream/think/raw surfaces.
 * @returns The reconstructed raw model response.
 */
async function ask_streaming(ai: AskInstance, message: string, system: string, io: CliModelIO): Promise<string> {
  let is_indicator_active = false;
  let is_reasoning_open = false;
  let indicator_timer: ReturnType<typeof setInterval> | null = null;
  let text = '';
  let visible = '';
  let reasoning = '';
  let did_print_visible = false;
  // The first visible chunk replaces the progress block (the Thinking... clear,
  // for the whole block), so the answer starts on a clean line.
  const print_visible = (chunk: string): void => {
    if (!did_print_visible) {
      did_print_visible = true;
      io.on_visible_start?.();
    } else {
      // The block is already gone.
    }
    process.stdout.write(chunk);
  };
  const hider = io.hide_tags === true ? create_tag_hider() : null;
  // Model escapes are stripped at this write edge (stateful, so a sequence
  // split across deltas is still dropped whole); the raw text below keeps
  // feeding log/context/extraction unchanged.
  const terminal_text_sanitizer = create_terminal_sanitizer();
  const terminal_reasoning_sanitizer = create_terminal_sanitizer();
  // Chain/task mode holds the round's prose until it ends: narration then
  // prints one line per paragraph on stderr (cut to the terminal width) and
  // the answer prints on stdout, so `tell … > answer.txt` keeps only the
  // answer. `--tags` keeps the live raw stream. The erase mode streams the
  // answer as it arrives; the block (and this live text) is wiped after it.
  const holds_prose = io.is_chain === true && hider !== null && io.is_erase !== true;
  // The animated indicator is the live signal while a held round runs.
  const animation =
    holds_prose && process.stderr.isTTY === true
      ? create_text_animation({ frames: THINKING_FRAMES, per_second: THINKING_RATE, random: false })
      : null;

  const clear_indicator = (): void => {
    if (indicator_timer !== null) {
      clearInterval(indicator_timer);
      indicator_timer = null;
    } else {
      // No animation to stop.
    }
    if (is_indicator_active) {
      process.stderr.write('\r\x1b[K');
      is_indicator_active = false;
    } else {
      // Nothing on screen.
    }
  };

  const start_indicator = (): void => {
    if (animation === null) {
      process.stderr.write('\x1b[2mThinking...\x1b[0m');
      is_indicator_active = true;
    } else {
      const first = animation.next();
      process.stderr.write(`\x1b[2m${first.frame}\x1b[0m`);
      is_indicator_active = true;
      indicator_timer = setInterval(() => {
        process.stderr.write('\r\x1b[K');
        const frame = animation.next();
        process.stderr.write(`\x1b[2m${frame.frame}\x1b[0m`);
      }, first.delay_ms);
      indicator_timer.unref?.();
    }
  };

  start_indicator();

  // Reasoning is a dim stderr block; close its line before text or at the end.
  const close_reasoning_line = (): void => {
    if (!is_reasoning_open) {
      return;
    } else {
      if (!reasoning.endsWith('\n')) {
        process.stderr.write('\n');
      } else {
        // Reasoning already ends its line — nothing to close.
      }
      is_reasoning_open = false;
    }
  };

  try {
    const stream_options = {
      system,
      ...(io.temperature !== undefined ? { temperature: io.temperature } : {}),
      ...(io.signal !== undefined ? { signal: io.signal } : {}),
    };
    for await (const event of ai.ask_stream(message, stream_options)) {
      if (event.type === 'reasoning') {
        const safe_reasoning = sanitize_reasoning(terminal_reasoning_sanitizer.push(event.text));
        reasoning += safe_reasoning;
        if (io.think) {
          clear_indicator();
          process.stderr.write(`\x1b[2m${safe_reasoning}\x1b[0m`);
          is_reasoning_open = true;
        } else {
          // Hidden reasoning still accumulates for the reconstruction.
        }
      } else if (event.type === 'text') {
        if (holds_prose) {
          // Held: the indicator keeps animating until the round ends.
        } else {
          clear_indicator();
        }
        close_reasoning_line();
        text += event.text;
        const clean_text = terminal_text_sanitizer.push(event.text);
        const chunk = hider === null ? clean_text : hider.push(clean_text);
        if (chunk !== '') {
          visible += chunk;
          if (holds_prose) {
            // Printed at the round end, one line per paragraph.
          } else {
            print_visible(chunk);
          }
        }
      } else {
        // reasoning_end: nothing to print, just close the dim block.
        close_reasoning_line();
      }
    }
  } finally {
    if (hider !== null) {
      const tail = hider.flush();
      if (tail !== '') {
        visible += tail;
        if (holds_prose) {
          // Printed at the round end with the rest of the round.
        } else {
          print_visible(tail);
        }
      }
    }
    clear_indicator();
    close_reasoning_line();
  }

  if (holds_prose) {
    finish_round_streams(visible, hider?.is_narration() === true);
  } else {
    const printed = hider === null ? text : visible;
    if (printed && !printed.endsWith('\n')) {
      process.stdout.write('\n');
    } else {
      // Already terminated (or empty) — no extra newline.
    }
    if (did_print_visible) {
      // Narration (a tag followed) is dropped by the host; an answer stays.
      io.on_visible_end?.(hider?.is_narration() === true);
    } else {
      // No visible text: the block stays up for the next phase.
    }
  }
  const repaired = repair_tell_tags(text);
  const reconstructed = reasoning ? `<think>${reasoning}</think>\n${repaired}` : repaired;
  io.on_raw?.(reconstructed);
  return reconstructed;
}

/**
 * Creates the CLI model port over an SDK ask instance.
 *
 * Streaming is a transport detail inside `ask`: with `stream` the port
 * consumes `ask_stream` and prints live (recording stream calls exactly
 * like the historical path); otherwise it calls `ask` once. Either way the
 * full raw response is reported through `on_raw` and returned for the
 * core wiring (which strips/extracts downstream).
 *
 * @param ai - SDK ask instance (real or mocked).
 * @param io - Stream/think/raw surfaces for this invocation.
 * @returns A `ModelPort` for the core runtime.
 */
export function create_cli_model(ai: AskInstance, io: CliModelIO): ModelPort {
  return {
    async ask(message: string, options: { system: string; stream: false; signal?: AbortSignal }): Promise<string> {
      // The core bridges the run token to this signal per ask (EXEC-2); the
      // port only forwards it into the io surface the ask paths read.
      const turn_io = options.signal !== undefined ? { ...io, signal: options.signal } : io;
      if (turn_io.silent === true) {
        return ask_silently(ai, message, options.system, turn_io);
      } else if (turn_io.stream) {
        return ask_streaming(ai, message, options.system, turn_io);
      } else {
        return ask_silently(ai, message, options.system, turn_io);
      }
    },
  };
}

/**
 * Creates an in-memory storage port seeded with previous context.
 *
 * Delegates to the core `MemoryStorageAdapter` (single storage owner): the
 * seed rides the default context key, so `load` serves the context file
 * content and the core prompt composition matches the legacy `Previous
 * context:` wrapper byte for byte. Per-turn writes stay in memory while the
 * CLI mirrors its own log and context files through the runtime callbacks.
 *
 * @param seed - Previous context text (empty when no context applies).
 * @param max_chars - Optional in-flight cap (task 076, CTX-1): when set, the
 *   store keeps only the tail, so a chain never accumulates an unbounded
 *   conversation in memory. Unset keeps the historical uncapped behavior.
 * @returns A `StoragePort` for the core runtime.
 */
export function create_cli_memory_storage(seed: string, max_chars?: number): StoragePort {
  return new MemoryStorageAdapter(max_chars, { [DEFAULT_STORAGE_KEY]: seed });
}
