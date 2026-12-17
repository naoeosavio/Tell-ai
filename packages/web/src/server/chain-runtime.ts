/**
 * Pure chain helpers for the Web server (`server.ts`).
 *
 * The loop, TTL, replay, auth and concurrency stay in the host; everything
 * that shapes wording or budgets comes from `@tell-ai/core` here, so the
 * server chain and the core primitive loop speak one protocol. No builtins,
 * no environment reads, no state — every budget arrives as a parameter.
 */

import type { PermissionClass } from '@tell-ai/core';
import {
  classify_script,
  combine_output,
  format_command_result,
  resolve_path_token,
  truncate_output,
} from '@tell-ai/core';
import { extract_runs } from '@tell-ai/sdk';

/**
 * Extracts every `<RUN>` script from a model answer, trimmed and non-empty.
 *
 * Single owner for tag scanning on the server (the SDK parser, never a
 * second regex): the first entry runs, the rest are reported skipped.
 *
 * @param text - Raw model answer (reasoning already stripped by the caller).
 * @returns All requested scripts in order.
 */
export function extract_run_scripts(text: string): string[] {
  return extract_runs(text)
    .scripts.map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Tails huge output before it enters the model context.
 *
 * @param text - Already capped and redacted output.
 * @param max_chars - Tail budget (host-resolved).
 * @returns The tail with a truncation marker, or the text itself.
 */
export function tail_chain_output(text: string, max_chars: number): string {
  if (text.length > max_chars) {
    return `…[truncated]\n${text.slice(-max_chars)}`;
  } else {
    return text;
  }
}

/** Input for `build_chain_command_record` (all budgets explicit). */
export type ChainCommandRecordInput = {
  /** Script that ran (or failed to run). */
  script: string;
  /** Raw standard output. */
  stdout: string;
  /** Raw standard error. */
  stderr: string;
  /** Exit code, or null when no status is known (executor error). */
  exit_code: number | null;
  /** Delivered output cap in bytes (host-resolved). */
  max_bytes: number;
  /** Model-context tail budget in chars (host-resolved). */
  max_tail_chars: number;
  /** Host redactor (runs before the tail, like the core boundary). */
  redact: (value: string) => string;
};

/** One chain command record: model message, stored output, core verdict. */
export type ChainCommandRecord = {
  /** Model-visible record (`Executed command:` or `Command failed…`). */
  message: string;
  /** Stored output (capped + redacted, untailored). */
  output: string;
  /** True unless the exit code is exactly 0. */
  failed: boolean;
};

/**
 * Builds the chain record for one finished command.
 *
 * Join order, redaction boundary and wording are the core's
 * (`combine_output`, `format_command_result`): a non-zero exit (or a missing
 * status) records the failed variant with the FAILED self-healing preamble,
 * never the executed wording.
 *
 * @param input - Script, streams, status and host budgets.
 * @returns The message for the model plus the stored output and verdict.
 */
export function build_chain_command_record(input: ChainCommandRecordInput): ChainCommandRecord {
  const output = input.redact(truncate_output(combine_output(input.stdout, input.stderr), input.max_bytes));
  if (input.exit_code === 0) {
    return {
      message: format_command_result(input.script, tail_chain_output(output, input.max_tail_chars), 0),
      output,
      failed: false,
    };
  } else {
    return {
      message: format_command_result(input.script, tail_chain_output(output, input.max_tail_chars), input.exit_code),
      output,
      failed: true,
    };
  }
}

/** Input for `decide_chain_gate` (host policy as data, no environment). */
export type ChainGateInput = {
  /** Server runs with `--no-exec`. */
  no_exec: boolean;
  /** Server runs with `--require-approval` (high parks instead of denying). */
  require_approval: boolean;
  /** Server auto-runs low scripts (`-y` only, like the CLI host). */
  auto_execute: boolean;
  /** Graded class of the script (one table, same as the CLI). */
  permission_class: PermissionClass;
  /** Model justification for a one-shot escalation (`<ESCALATE>` body). */
  escalation?: string | undefined;
};

/** Verdict of the chain approval gate (texts stay at the call sites). */
export type ChainGateDecision =
  | { action: 'execute' }
  | { action: 'park' }
  | { action: 'deny'; reason: 'no-exec' | 'high-risk' };

/**
 * Decides one chain command without running it.
 *
 * Mirrors the core fail-closed order: `--no-exec` denies first, `forbidden`
 * denies second, `high` denies unless `--require-approval` parks it. A
 * `high` denial with a model justification parks once instead of denying
 * (the run tracks the one-shot); forbidden never parks, even with one. Low
 * and medium run with `-y` (like the CLI host) and park without it.
 *
 * @param input - Host policy flags and the permission class.
 * @returns The gate verdict (call sites keep their exact texts).
 */
export function decide_chain_gate(input: ChainGateInput): ChainGateDecision {
  if (input.no_exec) {
    return { action: 'deny', reason: 'no-exec' };
  } else if (input.permission_class === 'forbidden') {
    return { action: 'deny', reason: 'high-risk' };
  } else if (input.permission_class === 'high') {
    if (input.require_approval) {
      return { action: 'park' };
    } else if ((input.escalation?.trim() ?? '') !== '') {
      return { action: 'park' };
    } else {
      return { action: 'deny', reason: 'high-risk' };
    }
  } else if (input.permission_class === 'medium') {
    if (input.auto_execute) {
      return { action: 'execute' };
    } else {
      return { action: 'park' };
    }
  } else if (input.auto_execute) {
    return { action: 'execute' };
  } else {
    return { action: 'park' };
  }
}

/**
 * Classifies one script for the Web gate (strict reads, host cwd).
 *
 * Single call site for the class the gate consumes: the Web passes the
 * strict rule set to the one table and resolves paths against its anchored
 * working directory.
 *
 * @param script - Command script to classify.
 * @param cwd - Server working directory.
 * @param root - Repository root for a `cd` (child routes only; absent keeps the scope class).
 * @returns The graded class.
 */
export function classify_web_script(script: string, cwd: string, root?: string): PermissionClass {
  return classify_script(script, {
    cwd,
    strict: true,
    resolve_path_token,
    ...(root !== undefined ? { root } : {}),
  }).class;
}

/**
 * Tests one script for the stateless Web block checks.
 *
 * Single owner for every route that cannot park (`/api/execute`,
 * `/api/risk-check`, delegate and chain confirms): high and forbidden block,
 * low and medium pass. The scope check runs against the server working
 * directory, so an outside write blocks here exactly like it parks in the
 * chain gate. The chain gate stays the only path that parks.
 *
 * @param script - Command script to test.
 * @param cwd - Server working directory.
 * @param root - Repository root for a `cd` (child routes only).
 * @returns True for high and forbidden scripts.
 */
export function is_web_blocked_script(script: string, cwd: string, root?: string): boolean {
  const found = classify_web_script(script, cwd, root);
  if (found === 'high' || found === 'forbidden') {
    return true;
  } else {
    return false;
  }
}

/**
 * Builds the follow-up message for an answer with extra `<RUN>` tags.
 *
 * The server runs only the first script. A per-extra `Skipped by user:`
 * message asks the model to retry the whole answer. One instruction stops
 * that loop and asks for the final text.
 *
 * @param scripts - Scripts that were ignored (never empty).
 * @returns The instruction for the model.
 */
export function format_extras_instruction(scripts: readonly string[]): string {
  const list = scripts.map((script) => `- ${script}`).join('\n');
  return `Only the first <RUN> block ran. The extra blocks below were ignored. Do not repeat them. If the goal is complete, answer now in plain text without <RUN> tags.\n${list}`;
}

/**
 * Checks the execution concurrency guard before starting one command.
 *
 * @param active - Commands currently running on this server.
 * @param max - Host concurrency cap.
 * @returns True when one more command may start.
 */
export function can_start_chain_execution(active: number, max: number): boolean {
  if (active < max) {
    return true;
  } else {
    return false;
  }
}

/** Mutable execution counter owned by the server (one slot per live command). */
export type ChainExecutionCounter = {
  /** Commands currently running on this server. */
  active: number;
};

/**
 * Reserves one execution slot in a single synchronous gesture.
 *
 * Check and increment happen together with no await between them, so a
 * simultaneous burst cannot slip past the cap (WEB-3/16). The caller owns
 * the counter and must release the slot in a `finally`.
 *
 * @param counter - Server-owned execution counter.
 * @param max - Host concurrency cap.
 * @returns True when the slot was reserved; false leaves the counter unchanged.
 */
export function reserve_chain_execution(counter: ChainExecutionCounter, max: number): boolean {
  if (can_start_chain_execution(counter.active, max)) {
    counter.active += 1;
    return true;
  } else {
    return false;
  }
}

/**
 * Releases one previously reserved execution slot.
 *
 * @param counter - Server-owned execution counter.
 */
export function release_chain_execution(counter: ChainExecutionCounter): void {
  if (counter.active > 0) {
    counter.active -= 1;
  } else {
    // Already at zero — a double release must not drive the counter negative.
  }
}
