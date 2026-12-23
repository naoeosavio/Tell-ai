import { extract_runs, get_system_prompt, strip_run_tags, strip_think_tags } from '@tell-ai/sdk/pure';
import type { DelegationResult, DelegationRunner } from './delegation';
import { type DelegationStatus, delegation_budget_notice } from './delegation-status';
import type { DelegationKind } from './delegation-tags';
import { extract_delegation, strip_delegation_tags } from './delegation-tags';

import {
  extract_escalation_justification,
  format_cancelled_command,
  format_command_skipped,
  format_command_status,
  format_escalation_request,
  format_executed_command,
  format_failed_command,
  format_ignored_command,
  strip_escalation_tags,
} from './loop-feedback';
import {
  DEFAULT_EXEC_TIMEOUT_MS,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_OUTPUT_MAX_BYTES,
  truncate_context,
  truncate_output,
} from './runtime-limits';

// Default key for the single conversation slot kept through StoragePort.
export const DEFAULT_STORAGE_KEY = 'tell-runtime';

// Two different caps ride this contract (task 076, CTX-1) and never mix:
// the internal buffer (`max_buffer_bytes`, default 32 Mi) bounds what the
// executor collects, while the delivered cap (`max_output_bytes`, default
// 200 Ki) bounds what reaches the model, the timeline and the storage.
// Enforcement belongs to the injected executor (core owns exec); both
// values come from the single owner in `./runtime-limits`.

/**
 * Lifecycle of one requested command. Exactly the union the task contract
 * fixes — no intermediate status outside it is accepted.
 */
export type CommandStatus =
  | 'requested'
  | 'awaiting_approval'
  | 'approved'
  | 'skipped'
  | 'denied'
  | 'executed'
  | 'cancelled'
  | 'failed';

/** Overall outcome of a `run()` call. */
export type RuntimeStatus = 'completed' | 'awaiting_approval' | 'cancelled' | 'failed';

/** One command record inside a `TellResult`. Timestamps are optional. */
export type RuntimeCommand = {
  script: string;
  status: CommandStatus;
  output?: string;
  exit_code?: number;
  reason?: string;
  source?: string;
  started_at?: string;
  finished_at?: string;
};

/** One delegation record produced by a child run (parent timeline only). */
export type DelegationRecord = {
  /** Whether the child researched or built. */
  kind: DelegationKind;
  /** Host-assembled record (`Research result (STATUS):` / `Task result (STATUS):` + stats). */
  record: string;
  /** Redacted, capped summary. */
  summary: string;
  /** Host-assigned status (never model text). */
  status?: DelegationStatus | undefined;
};

/**
 * Final value of a runtime turn: the answer, the preserved turns and every
 * command event (deny, skip and pending approval are never hidden).
 */
export type TellResult = {
  status: RuntimeStatus;
  text: string;
  timeline: string[];
  commands: RuntimeCommand[];
  /**
   * Model/provider failure message when `status` is `'failed'` (LOOP-4).
   * Hosts read this field instead of scraping the timeline. The timeline
   * keeps a human-readable `Model error:` line beside it.
   */
  error?: string;
  delegation?: DelegationRecord;
  /**
   * True when the runtime stripped a delegation tag because the budget is
   * spent. The loop answers it with one final-answer round instead of ending.
   */
  delegation_refused?: boolean;
};

/**
 * Structural synchronous key/value contract (DOM `Storage` shaped, but
 * defined here so no DOM type ever leaks into the SDK).
 */
export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

/** Minimal structural HTTP request owned by this package (no DOM types). */
export type FetchRequest = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
};

/** Minimal structural HTTP response owned by this package (no DOM types). */
export type FetchResponse = {
  ok: boolean;
  status: number;
  url?: string;
  json(): Promise<unknown>;
  text(): Promise<string>;
};

/**
 * Injectable structural fetch (no `globalThis.fetch`, no DOM `Response`).
 * The host/core provides the real implementation when a tool needs network.
 */
export type FetchLike = (request: FetchRequest) => Promise<FetchResponse>;

/**
 * Structural cancellation contract (no direct `AbortController` dependency).
 * Core adapters translate it to the host primitive outside this contract.
 */
export type CancellationToken = {
  readonly cancelled: boolean;
  on_cancel(callback: () => void): () => void;
};

/**
 * Model port. Structurally compatible with `AskInstance` (`ask` plus an
 * optional `ask_stream`), so existing instances and offline mocks fit.
 */
export type ModelPort = {
  ask(message: string, options: { system: string; stream: false; signal?: AbortSignal }): Promise<string>;
  ask_stream?: (
    input: string | Array<{ role: 'user' | 'assistant'; content: string }>,
    options: { system: string; signal?: AbortSignal },
  ) => AsyncIterable<{ type: 'reasoning' | 'reasoning_end' | 'text'; text?: string }>;
};

/** Async persistence port. In-memory adapters need no disk or localStorage. */
export type StoragePort = {
  load(key: string): Promise<string>;
  save(key: string, value: string): Promise<void>;
  clear(key: string): Promise<void>;
  appendLog(key: string, entry: string): Promise<void>;
};

/** Raw process result produced by the injected executor. */
export type ExecutorResult = {
  stdout: string;
  stderr: string;
  exit_code: number;
};

/** Options the runtime forwards to the injected executor. */
export type ExecutorOptions = {
  script: string;
  cwd?: string;
  timeout_ms?: number;
  cancellation?: CancellationToken;
  env?: Record<string, string>;
  max_output_bytes?: number;
};

/** Executes one approved script. Implemented by the host (core/Node). */
export type CommandExecutor = (options: ExecutorOptions) => Promise<ExecutorResult>;

/** Approval verdict for one requested script. */
export type ApprovalDecision = 'approved' | 'denied' | 'skipped';

/** Authorizes one requested script. Absent approval means never execute. */
export type ApprovalPort = (request: {
  script: string;
  risk?: RiskAssessment;
  /** Model justification for a one-shot escalation (`<ESCALATE>` body). */
  escalation?: string | undefined;
}) => Promise<ApprovalDecision>;

/** Advisory severity for one classified script (observed only, never a verdict). */
export type RiskSeverity = 'low' | 'medium' | 'high';

/** Observable category for one classified script (what matched, not what to do). */
export type RiskCategory =
  | 'privilege-escalation'
  | 'network-download'
  | 'destructive'
  | 'persistence'
  | 'privileged-write'
  | 'interpreter-eval'
  | 'payload-decode'
  | 'shell-expansion'
  | 'environment-escape'
  | 'process-info'
  | 'data-exfiltration'
  | 'general';

/**
 * Advisory risk classification, composed later by the policy engine.
 *
 * Only observable facts: whether any base rule matched, the highest
 * severity, the category of that match, human-readable reasons, stable
 * machine flags and the matched rule ids. It never carries an action verdict.
 */
export type RiskAssessment = {
  risky: boolean;
  reason?: string;
  severity?: RiskSeverity;
  category?: RiskCategory;
  reasons?: string[];
  flags?: string[];
  /** Ids of the base rules that matched (stable, e.g. `shell-process-substitution`). */
  rules?: string[];
};

/** Classifies one script. The runtime observes it; policy decides. */
export type RiskPort = {
  assess(script: string): RiskAssessment | Promise<RiskAssessment>;
};

/**
 * Single redactor injected by the host (core). Runs immediately after the
 * executor returns, before feedback, callbacks, logs, context, cache,
 * `TellResult` or JSON. The default preserves content (identity).
 */
export type Redactor = (value: string) => string;

/** Observer/authorizer callbacks. They observe; they never drive the loop. */
export type RuntimeCallbacks = {
  onThinking?: (content: string) => void | Promise<void>;
  onText?: (text: string) => void | Promise<void>;
  onCommandRequest?: (event: { script: string; risk?: RiskAssessment }) => void | Promise<void>;
  onCommandStart?: (event: { script: string }) => void | Promise<void>;
  onCommandOutput?: (event: { script: string; output: string; exit_code: number }) => void | Promise<void>;
  onCommandSkip?: (event: { script: string; status: CommandStatus; reason?: string }) => void | Promise<void>;
  onDelegation?: (event: {
    kind: DelegationKind;
    record: string;
    extras: number;
    status?: DelegationStatus | undefined;
  }) => void | Promise<void>;
  onStorageLoad?: (event: { key: string }) => void | Promise<void>;
  onStorageSave?: (event: { key: string }) => void | Promise<void>;
  onExecutorError?: (event: { script: string; error: string }) => void | Promise<void>;
};

/**
 * Options for `createTellRuntime`. Precedence is explicit and resolved by the
 * caller (core): explicit options > host environment adapter > resolved
 * project/user config > defaults. The SDK never reads files or environment.
 */
export type TellRuntimeOptions = {
  model: ModelPort;
  storage?: StoragePort;
  executor?: CommandExecutor;
  approval?: ApprovalPort;
  risk?: RiskPort;
  fetch?: FetchLike;
  exec?: boolean;
  cwd?: string;
  platform?: string;
  context?: string;
  system?: string;
  cancellation?: CancellationToken;
  redact?: Redactor;
  callbacks?: RuntimeCallbacks;
  env?: Record<string, string>;
  timeout_ms?: number;
  /**
   * Delivered output cap in bytes (`truncate_output` after redaction; default 200 Ki).
   * Legacy fallback: a caller that passes only this field (the pre-task_076
   * single-cap contract) also caps executor collection at the same value.
   */
  max_output_bytes?: number;
  /** Internal executor buffer cap forwarded per call (default 32 Mi; wins over the legacy fallback above). */
  max_buffer_bytes?: number;
  /** Stored-context cap in chars applied on load via `truncate_context` (unset keeps the stored text). */
  context_max_chars?: number;
  delegation?: DelegationRunner;
  /** Fixed delegation budget for this runtime (undefined means the runner decides). */
  max_delegations?: number | undefined;
};

/** Single-turn runtime handle produced by `createTellRuntime`. */
export type TellRuntime = {
  run(message: string, override?: { cancellation?: CancellationToken }): Promise<TellResult>;
};

/**
 * In-memory `StoragePort`. Safe default when no storage is injected: no disk,
 * no localStorage, no globals. Each instance is independent. Uncapped unless
 * the host opts in with `max_chars` (the delegation child does — the parent
 * relies on the caller-side `truncate_context` instead, so the default stays
 * unbounded by design).
 */
export class MemoryStorageAdapter implements StoragePort {
  private store = new Map<string, string>();
  private max_chars: number | undefined;

  /**
   * Creates an in-memory store, optionally tail-capped and pre-seeded.
   *
   * @param max_chars - When set, every stored value keeps only its tail.
   * @param initial - Seed entries (capped like any other write).
   */
  constructor(max_chars?: number, initial?: Record<string, string>) {
    this.max_chars = max_chars;
    if (initial !== undefined) {
      for (const [key, value] of Object.entries(initial)) {
        this.store.set(key, this.cap(value));
      }
    } else {
      // No seed — starts empty.
    }
  }

  /**
   * Keeps only the tail of a value when this store is capped.
   *
   * @param value - Value to cap.
   * @returns The tail (the value itself when uncapped or short enough).
   */
  private cap(value: string): string {
    if (this.max_chars === undefined || value.length <= this.max_chars) {
      return value;
    } else {
      return value.slice(-this.max_chars);
    }
  }

  /**
   * Loads the value stored under a key.
   *
   * @param key - Storage key.
   * @returns The stored value, or empty string when missing.
   */
  async load(key: string): Promise<string> {
    const value = this.store.get(key);
    if (value === undefined) {
      return '';
    } else {
      return value;
    }
  }

  /**
   * Saves a value under a key.
   *
   * @param key - Storage key.
   * @param value - Value to store.
   */
  async save(key: string, value: string): Promise<void> {
    this.store.set(key, this.cap(value));
  }

  /**
   * Removes the value stored under a key.
   *
   * @param key - Storage key.
   */
  async clear(key: string): Promise<void> {
    this.store.delete(key);
  }

  /**
   * Appends an entry to the value stored under a key.
   *
   * @param key - Storage key.
   * @param entry - Entry to append.
   */
  async appendLog(key: string, entry: string): Promise<void> {
    const current = await this.load(key);
    await this.save(key, `${current}${entry}`);
  }
}

/** The one never-cancelled token (stateless, safe to share). */
const NEVER_CANCELLED_TOKEN: CancellationToken = {
  cancelled: false,
  on_cancel: (_callback: () => void) => () => {},
};

/**
 * Creates a no-op cancellation token (never cancelled).
 *
 * @returns A token that never cancels.
 */
export function never_cancelled(): CancellationToken {
  return NEVER_CANCELLED_TOKEN;
}

/**
 * Creates a pre-cancelled token (short-circuits `run()` immediately).
 *
 * @returns A token that is already cancelled.
 */
export function cancelled_token(): CancellationToken {
  return { cancelled: true, on_cancel: (_callback: () => void) => () => {} };
}

/**
 * Creates a manually cancellable token.
 *
 * @returns The token plus a `cancel()` trigger.
 */
export function create_cancellation_token(): CancellationToken & { cancel(): void } {
  let is_cancelled = false;
  const listeners = new Set<() => void>();
  return {
    get cancelled(): boolean {
      return is_cancelled;
    },
    on_cancel(callback: () => void): () => void {
      if (is_cancelled) {
        callback();
        return () => {};
      } else {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      }
    },
    cancel(): void {
      if (is_cancelled) {
        return;
      } else {
        is_cancelled = true;
        for (const listener of [...listeners]) {
          listener();
        }
        listeners.clear();
      }
    },
  };
}

/**
 * Bridges one cancellation token to an `AbortSignal` for a model call.
 *
 * The token contract stays structural (see `CancellationToken`); the
 * translation lives here, at the one ask site, so hosts only forward
 * `options.signal`. Hosts without `AbortController` (exotic sandboxes) get
 * no signal and keep the boundary checks. `dispose` unregisters the
 * listener when the call settles.
 *
 * @param token - Token guarding the turn.
 * @returns The signal to forward (if the host supports it) and the cleanup.
 */
export function abort_signal_for(token: CancellationToken): { signal: AbortSignal | undefined; dispose: () => void } {
  if (token === NEVER_CANCELLED_TOKEN) {
    // A token that can never cancel would only add a dead `signal` key to
    // the ask options — omit it so unguarded calls keep the historic shape.
    return { signal: undefined, dispose: () => {} };
  } else if (typeof AbortController !== 'function') {
    return { signal: undefined, dispose: () => {} };
  } else {
    const controller = new AbortController();
    if (token.cancelled) {
      controller.abort();
      return { signal: controller.signal, dispose: () => {} };
    } else {
      const dispose = token.on_cancel(() => controller.abort());
      return { signal: controller.signal, dispose };
    }
  }
}

/**
 * Extracts the first `<think>` block content from a model answer.
 *
 * @param raw - Raw model answer.
 * @returns Trimmed think content, or empty string when absent.
 */
export function extract_think_content(raw: string): string {
  const content = /<think>([\s\S]*?)<\/think>/i.exec(raw)?.[1]?.trim();
  if (content) {
    return content;
  } else {
    return '';
  }
}

/**
 * Combines executor stdout/stderr into the single command output record.
 *
 * stdout and stderr stay separate until here so the executor can cap them
 * independently; every host must join them this way before truncating the
 * delivered output.
 *
 * @param stdout - Redacted standard output.
 * @param stderr - Redacted standard error.
 * @returns Combined output, trimmed.
 */
export function combine_output(stdout: string, stderr: string): string {
  if (stderr) {
    return `${stdout}\n${stderr}`.trim();
  } else {
    return stdout.trim();
  }
}

/**
 * Creates an injectable single-turn runtime. Idempotent factory: no
 * filesystem, network, approval or global singleton is created here — ports
 * are only stored and used per `run()` call.
 *
 * Wiring per turn (never a chain loop; core owns iteration): load storage,
 * call the model once through `ModelPort`, emit thinking/text, handle at
 * most one `<RUN>` script through approval/executor ports, redact, persist.
 *
 * @param options - Injected ports and resolved options (model is required).
 * @returns Independent runtime handle.
 */
export function createTellRuntime(options: TellRuntimeOptions): TellRuntime {
  if (options.model === undefined || options.model === null) {
    throw new Error('createTellRuntime requires options.model');
  }
  const model = options.model;
  // Default storage honors the context cap so an in-flight chain stays
  // bounded even when the host injects no storage of its own.
  const storage = options.storage ?? new MemoryStorageAdapter(options.context_max_chars);
  const redact = options.redact ?? ((value: string): string => value);
  const exec_enabled = options.exec ?? false;
  const callbacks = options.callbacks ?? {};
  let delegation_used = 0;

  async function load_context(): Promise<string> {
    if (callbacks.onStorageLoad !== undefined) {
      await callbacks.onStorageLoad({ key: DEFAULT_STORAGE_KEY });
    } else {
      // No load observer — storage is still read below.
    }
    const stored = await storage.load(DEFAULT_STORAGE_KEY);
    let composed: string;
    if (options.context) {
      if (stored) {
        composed = `${options.context}\n${stored}`;
      } else {
        composed = options.context;
      }
    } else {
      composed = stored;
    }
    // In-flight cap (CTX-1): the stored context that re-enters the prompt
    // is cut to whole newest turns with the explicit marker, so rounds
    // never re-send an ever-growing history.
    if (options.context_max_chars !== undefined) {
      return truncate_context(composed, options.context_max_chars);
    } else {
      return composed;
    }
  }

  async function save_turn(message: string, text: string): Promise<void> {
    await storage.appendLog(DEFAULT_STORAGE_KEY, `\nUser:\n${message}\nAssistant:\n${text}`);
    if (callbacks.onStorageSave !== undefined) {
      await callbacks.onStorageSave({ key: DEFAULT_STORAGE_KEY });
    } else {
      // No save observer — the turn is already persisted above.
    }
  }

  async function run(message: string, override?: { cancellation?: CancellationToken }): Promise<TellResult> {
    const token = override?.cancellation ?? options.cancellation ?? never_cancelled();
    const timeline = [`User:\n${message}`];
    if (token.cancelled) {
      return { status: 'cancelled', text: '', timeline, commands: [] };
    } else {
      // Cancellation is checked at boundaries, and the token also bridges
      // to an AbortSignal so an in-flight model call stops at once.
    }

    const previous = await load_context();
    const prompt = previous ? `Previous context:\n${previous}\n\nUser:\n${message}` : message;
    const system =
      options.system ??
      get_system_prompt({
        exec: exec_enabled,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.platform !== undefined ? { platform: options.platform } : {}),
      });
    const model_abort = abort_signal_for(token);
    let raw: string;
    try {
      raw = await model.ask(prompt, {
        system,
        stream: false,
        ...(model_abort.signal !== undefined ? { signal: model_abort.signal } : {}),
      });
    } catch (error) {
      model_abort.dispose();
      if (token.cancelled) {
        return { status: 'cancelled', text: '', timeline, commands: [] };
      } else {
        throw error;
      }
    }
    model_abort.dispose();
    if (token.cancelled) {
      return { status: 'cancelled', text: '', timeline, commands: [] };
    } else {
      // Model answered before cancellation — continue with its answer.
    }

    const think = extract_think_content(raw);
    if (think && callbacks.onThinking !== undefined) {
      await callbacks.onThinking(think);
    } else {
      // No reasoning to report, or nobody observes it.
    }
    const text = strip_escalation_tags(strip_delegation_tags(strip_run_tags(strip_think_tags(raw)))).trim();
    timeline.push(`Assistant:\n${text}`);
    if (callbacks.onText !== undefined) {
      await callbacks.onText(text);
    } else {
      // No text observer.
    }

    // Tag scanning never looks inside a literal `<think>` block: reasoning is
    // not an instruction. The CLI port already neutralizes its reasoning
    // channel; this also covers a provider that emits the block in the text.
    const scan = strip_think_tags(raw);

    // Delegation: with no runner the tag is inert (plain text). The check
    // runs after `onText` so the CLI timeline keeps `Assistant:` before the
    // delegation record. A delegation wins over `<RUN>` — any scripts in the
    // same answer are recorded as skipped, never executed.
    if (options.delegation !== undefined) {
      const delegation_request = extract_delegation(scan);
      if (delegation_request.kind !== null) {
        const scripts_in_delegation = extract_runs(scan)
          .scripts.map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        for (const ignored_script of scripts_in_delegation) {
          // Displaced by the delegation, never declined by the user: the
          // record says ignored, with the precedence named as the reason.
          timeline.push(format_ignored_command(ignored_script));
          if (callbacks.onCommandSkip !== undefined) {
            await callbacks.onCommandSkip({
              script: ignored_script,
              status: 'skipped',
              reason: 'delegation-precedence',
            });
          } else {
            // No skip observer — the skipped script stays in the timeline.
          }
        }
        if (token.cancelled) {
          timeline.push(format_cancelled_command('(delegation)'));
          await save_turn(message, text);
          return { status: 'cancelled', text, timeline, commands: [] };
        }
        const runtime_budget = options.max_delegations;
        if (runtime_budget !== undefined && delegation_used >= runtime_budget) {
          timeline.push(delegation_budget_notice(runtime_budget));
          await save_turn(message, text);
          return { status: 'completed', text, timeline, commands: [], delegation_refused: true };
        }
        const delegation_result: DelegationResult | null = await options.delegation({
          kind: delegation_request.kind,
          objective: delegation_request.objective,
          ...(text.trim() !== '' ? { context: text } : {}),
        });
        if (delegation_result === null) {
          // Legacy runner without a reason — the tag stays stripped, no record.
          await save_turn(message, text);
          return { status: 'completed', text, timeline, commands: [] };
        } else if ('refused' in delegation_result) {
          const refused_for_budget = delegation_result.refused === 'budget';
          if (refused_for_budget) {
            timeline.push(
              runtime_budget !== undefined
                ? delegation_budget_notice(runtime_budget)
                : 'Delegation budget exceeded; ignoring delegation tag.',
            );
          } else {
            // Empty objective — silent, the tag stays stripped.
          }
          await save_turn(message, text);
          if (refused_for_budget) {
            return { status: 'completed', text, timeline, commands: [], delegation_refused: true };
          } else {
            return { status: 'completed', text, timeline, commands: [] };
          }
        }
        const outcome = delegation_result.outcome;
        if (outcome.status === 'SUPERSEDED') {
          // Dedup hit replays the cached record without spending the budget.
        } else {
          delegation_used += 1;
        }
        timeline.push(outcome.record);
        if (callbacks.onDelegation !== undefined) {
          await callbacks.onDelegation({
            kind: outcome.kind,
            record: outcome.record,
            extras: delegation_request.extras,
            ...(outcome.status !== undefined ? { status: outcome.status } : {}),
          });
        } else {
          // No delegation observer — the record is still in the timeline.
        }
        await save_turn(message, text);
        return {
          status: 'completed',
          text,
          timeline,
          commands: [],
          delegation: {
            kind: outcome.kind,
            record: outcome.record,
            summary: outcome.summary,
            ...(outcome.status !== undefined ? { status: outcome.status } : {}),
          },
        };
      }
    } else {
      // No delegation runner (child or single-turn) — tags stay inert text.
    }

    const scripts = extract_runs(scan).scripts;
    const first_script = scripts[0];
    if (first_script === undefined) {
      await save_turn(message, text);
      return { status: 'completed', text, timeline, commands: [] };
    } else {
      // One script requested — resolve it through the ports below.
    }
    const script = first_script.trim();
    // A model that asks for several commands in one answer gets them one at a
    // time: the extra ones are recorded as ignored (never silently dropped,
    // and never mislabeled as a user skip — no prompt ever happened).
    const extra_scripts = scripts
      .slice(1)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    for (const extra of extra_scripts) {
      timeline.push(format_ignored_command(extra));
      if (callbacks.onCommandSkip !== undefined) {
        await callbacks.onCommandSkip({ script: extra, status: 'skipped', reason: 'extra' });
      } else {
        // No skip observer — the skipped script stays in the timeline.
      }
    }

    let risk: RiskAssessment | undefined;
    if (options.risk !== undefined) {
      risk = await options.risk.assess(script);
    } else {
      // No risk port — policy composition happens in core, not here.
    }
    if (callbacks.onCommandRequest !== undefined) {
      if (risk !== undefined) {
        await callbacks.onCommandRequest({ script, risk });
      } else {
        await callbacks.onCommandRequest({ script });
      }
    } else {
      // No request observer.
    }

    async function skip_command(status: CommandStatus, reason?: string): Promise<TellResult> {
      const command: RuntimeCommand = reason !== undefined ? { script, status, reason } : { script, status };
      if (callbacks.onCommandSkip !== undefined) {
        if (reason !== undefined) {
          await callbacks.onCommandSkip({ script, status, reason });
        } else {
          await callbacks.onCommandSkip({ script, status });
        }
      } else {
        // No skip observer — the status is still recorded below.
      }
      const record = format_command_status(status, script, reason);
      timeline.push(record);
      await save_turn(message, text);
      // Persist the skip record beside the turn: a resumed round reloads
      // history from storage, so the decline must be there (LOOP-1) — the
      // follow-up message then carries only the new instruction. A user
      // skip stores the hosts' `Skipped by user:` wording (one vocabulary
      // in prompt, log and stderr); other statuses keep the status record.
      const stored_record = status === 'skipped' ? format_command_skipped(script) : record;
      await storage.appendLog(DEFAULT_STORAGE_KEY, `\n${stored_record}`);
      return { status: 'completed', text, timeline, commands: [command] };
    }

    if (exec_enabled === false) {
      // Opt-in effects: without explicit exec the command is reported and
      // never executed. Contract wording: denied/disabled with --no-exec
      // source, never reason 'no-exec'.
      const denied: RuntimeCommand = { script, status: 'denied', reason: 'disabled', source: '--no-exec' };
      if (callbacks.onCommandSkip !== undefined) {
        await callbacks.onCommandSkip({ script, status: 'denied', reason: 'disabled' });
      } else {
        // No skip observer.
      }
      const record = format_command_status('denied', script);
      timeline.push(record);
      await save_turn(message, text);
      // Same storage mirror as `skip_command`: the denial record reloads
      // with the history on any resumed round.
      await storage.appendLog(DEFAULT_STORAGE_KEY, `\n${record}`);
      return { status: 'completed', text, timeline, commands: [denied] };
    } else if (options.executor === undefined) {
      return skip_command('requested', 'no-executor');
    } else if (options.approval === undefined) {
      // Fail-closed: an executor without an explicit approval never runs.
      timeline.push(format_command_status('awaiting_approval', script));
      await save_turn(message, text);
      return { status: 'awaiting_approval', text, timeline, commands: [{ script, status: 'awaiting_approval' }] };
    } else {
      // Approval decides — the request callback above cannot widen authority.
    }

    // One escalation request per answer at most (the first non-empty body).
    // The tag is protocol, not prose: it never reaches the visible text.
    const escalation = extract_escalation_justification(scan);
    if (escalation !== null) {
      timeline.push(format_escalation_request(script, escalation));
    } else {
      // No escalation — the approval decides on the script alone.
    }

    const verdict = await options.approval({
      script,
      ...(risk !== undefined ? { risk } : {}),
      ...(escalation !== null ? { escalation } : {}),
    });
    if (verdict === 'approved') {
      // Falls through to execution below.
    } else if (verdict === 'denied') {
      // Name the classifier rule that matched, so the denial record says why.
      const rule = risk?.rules?.[0] ?? risk?.flags?.[0];
      return skip_command('denied', rule);
    } else {
      return skip_command('skipped');
    }

    if (token.cancelled) {
      timeline.push(format_cancelled_command(script));
      await save_turn(message, text);
      return { status: 'cancelled', text, timeline, commands: [{ script, status: 'cancelled' }] };
    } else {
      // Still live — execute once below.
    }
    if (callbacks.onCommandStart !== undefined) {
      await callbacks.onCommandStart({ script });
    } else {
      // No start observer.
    }

    let result: ExecutorResult;
    try {
      result = await options.executor({
        script,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        timeout_ms: options.timeout_ms ?? DEFAULT_EXEC_TIMEOUT_MS,
        ...(token !== undefined ? { cancellation: token } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        // Executor port cap = internal buffer collection (exec kills past
        // it); the delivered cap below is a different number. A legacy
        // caller with only `max_output_bytes` keeps its collection cap.
        max_output_bytes: options.max_buffer_bytes ?? options.max_output_bytes ?? DEFAULT_MAX_BUFFER_BYTES,
      });
    } catch (error) {
      const message_text = error instanceof Error ? error.message : String(error);
      // Same delivered cap as a returned result (CTX-1): an executor error
      // is command output too and must not bypass the boundary into the
      // callback, the timeline or the next-round feedback.
      const redacted_error = truncate_output(
        redact(message_text),
        options.max_output_bytes ?? DEFAULT_OUTPUT_MAX_BYTES,
      );
      if (callbacks.onExecutorError !== undefined) {
        await callbacks.onExecutorError({ script: redact(script), error: redacted_error });
      } else {
        // No error observer — the failure is still recorded below.
      }
      if (message_text === 'cancelled' || token.cancelled) {
        // A cancelled run is not a failed command: the timeline keeps the
        // cancellation wording and the result carries the `cancelled` status.
        timeline.push(format_cancelled_command(redact(script)));
        await save_turn(message, text);
        return {
          status: 'cancelled',
          text,
          timeline,
          commands: [{ script: redact(script), status: 'cancelled' }],
        };
      } else {
        // A real executor failure — recorded as a failed command.
        timeline.push(format_failed_command(redact(script), redacted_error, null));
        await save_turn(message, text);
        return {
          status: 'failed',
          text,
          timeline,
          commands: [{ script: redact(script), status: 'failed', output: redacted_error }],
        };
      }
    }

    // Single redaction boundary: raw stdout/stderr exist only above. From
    // here on, every sink (callbacks, logs, context, TellResult) sees the
    // redacted values; non-secret content is preserved by the injector.
    // The delivered cap (CTX-1) cuts here, once, with the explicit
    // `[output truncated at N bytes]` marker: callbacks, the timeline, the
    // command record and the next-round feedback all inherit the same
    // bounded text, so a 32 MiB collection never re-enters the prompt.
    const redacted_script = redact(script);
    const output = truncate_output(
      combine_output(redact(result.stdout), redact(result.stderr)),
      options.max_output_bytes ?? DEFAULT_OUTPUT_MAX_BYTES,
    );
    const command_status: CommandStatus = result.exit_code === 0 ? 'executed' : 'failed';
    if (callbacks.onCommandOutput !== undefined) {
      await callbacks.onCommandOutput({ script: redacted_script, output, exit_code: result.exit_code });
    } else {
      // No output observer.
    }
    const command_record =
      result.exit_code === 0
        ? format_executed_command(redacted_script, output)
        : format_failed_command(redacted_script, output, result.exit_code);
    timeline.push(command_record);
    await save_turn(message, text);
    return {
      status: 'completed',
      text,
      timeline,
      commands: [{ script: redacted_script, status: command_status, output, exit_code: result.exit_code }],
    };
  }

  return { run };
}
