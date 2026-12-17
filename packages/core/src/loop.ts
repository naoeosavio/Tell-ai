import { delegation_budget_notice } from './delegation-status';
import {
  COMMAND_FEEDBACK_INSTRUCTION,
  format_command_feedback,
  format_denied_feedback,
  format_skipped_feedback,
} from './loop-feedback';
import type { CancellationToken, RuntimeCommand, TellResult, TellRuntime, TellRuntimeOptions } from './runtime-api';
import { DEFAULT_MAX_CHAIN_STEPS, DELEGATION_MAX_DELEGATIONS } from './runtime-limits';

/** Default model turns per run (owned by `./runtime-limits`). */
export const LOOP_MAX_ROUNDS = DEFAULT_MAX_CHAIN_STEPS;

/** Chain-limit notice recorded when rounds run out (CLI `finish_round` wording). */
export const CHAIN_LIMIT_NOTICE = `Chain limit reached (${LOOP_MAX_ROUNDS}); ignoring further requested commands.`;

/**
 * Builds the chain-limit notice for the turn cap actually in effect.
 *
 * The notice must name the budget the run really had (`--max-chain N`),
 * never the default.
 *
 * @param max_rounds - Model-turn cap of the running loop.
 * @returns The notice recorded in the timeline.
 */
export function chain_limit_notice(max_rounds: number): string {
  return `Chain limit reached (${max_rounds}); ignoring further requested commands.`;
}

/** Follow-up instruction for rounds that may still request a command (owned by `./loop-feedback`). */
export const CONTINUE_INSTRUCTION = COMMAND_FEEDBACK_INSTRUCTION;

/** Follow-up message that asks for the final answer after a refused delegation tag. */
export const DELEGATION_REFUSED_FOLLOW_UP =
  'Delegation budget exceeded. Answer now in plain text, without <RUN>, <DELEGATE> or <SUBTASK> tags.';

/** Follow-up that asks for one final visible answer (no tags). */
export const FINAL_ANSWER_INSTRUCTION =
  'Provide the final visible answer now in plain text, without <RUN>, <DELEGATE> or <SUBTASK> tags.';

/** Inputs of the final-answer rule (the same predicate in both hosts). */
export type FinalAnswerInput = {
  /** True when at least one command executed (or failed) this run. */
  commands_ran: boolean;
  /** True when a delegation record climbed into the context this run. */
  delegated: boolean;
  /** Current visible answer (tag-stripped). */
  text: string;
};

/**
 * Returns true when one more model request must fetch the final answer.
 *
 * The CLI legacy rule (`handle_final_answer`) and the Web chain follow the
 * same rule: commands ran but the visible answer is empty, so the run would
 * end with nothing on screen otherwise. Delegations count like commands —
 * a tag-only parent answer strips to empty text with no commands.
 *
 * Budget semantics (LOOP-2, one rule in both hosts): this host-side final
 * ask is the documented `max_rounds + 1` turn — the cap bounds the command
 * loop, and exactly one extra plain-text ask may follow it when this rule
 * fires. Turns the loop itself spends (command, delegation and its own
 * delegation-refused final ask) are always charged inside the cap.
 *
 * @param input - What ran so far and the current visible text.
 * @returns True when the final-answer request is required.
 */
export function needs_final_answer(input: FinalAnswerInput): boolean {
  return (input.commands_ran || input.delegated) && input.text === '';
}

/** Options for `run_primitive_loop` (ports arrive inside the injected runner). */
export type CoreLoopOptions = {
  /**
   * The host options the loop reads.
   *
   * Only the cancellation token matters here: the ports themselves are
   * already baked into the injected `single_turn` runner, so the loop never
   * constructs a runtime of its own. Partial on purpose — a browser host has
   * no `TellRuntimeOptions` to build (no model, no executor); it passes the
   * token alone.
   */
  runtime_options: Partial<TellRuntimeOptions>;
  /**
   * Injected single-turn runner (`createTellRuntime` on Node, a hand-made
   * turn in the browser).
   *
   * The loop never builds one: it stays import-pure and Node-free, and the
   * host owns the wiring (including the SDK main entry on Node).
   */
  single_turn: TellRuntime;
  /** Model-turn cap for one run (defaults to `LOOP_MAX_ROUNDS`, minimum 1). */
  max_rounds?: number;
  /** Delegation rounds the loop accepts (defaults to `DELEGATION_MAX_DELEGATIONS`). */
  max_delegations?: number;
  /** Whether a denied command feeds back to the model instead of ending the loop. */
  retry_denied?: boolean;
};

/**
 * Normalizes the model-turn cap of one run.
 *
 * @param value - Requested cap.
 * @returns A finite cap of at least one.
 */
function normalize_max_rounds(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : LOOP_MAX_ROUNDS;
}

/**
 * Normalizes the delegation cap of one run.
 *
 * @param value - Requested cap.
 * @returns A finite cap of at least zero.
 */
function normalize_max_delegations(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : DELEGATION_MAX_DELEGATIONS;
}

/**
 * Tests one denial reason for escalation.
 *
 * The loop never classifies (no cwd here): it reuses the host rule id the
 * single turn already recorded. `high-*` and `opaque-parse` can ask once
 * with a justification; forbidden, strict, medium and low never escalate.
 *
 * @param reason - Denial reason (stable rule id), or undefined.
 * @returns True when the denial can escalate.
 */
function is_escalatable_reason(reason: string | undefined): boolean {
  if (reason === undefined) {
    return false;
  } else if (reason === 'opaque-parse') {
    return true;
  } else {
    return reason.startsWith('high-');
  }
}

/**
 * Builds the self-healing follow-up prompt from a round command result.
 *
 * Delegates the wording to `format_command_feedback` (`./loop-feedback`, the
 * single owner) so every consumer (CLI chain, Web chain) sees one protocol:
 * an `Executed command` (or `Command failed`) header with the redacted
 * script and output, a FAILED preamble when the exit code is non-zero, then
 * the continuation instruction. History itself travels through the storage
 * port, so only the new feedback is returned. Raw output never reaches
 * here — the SDK redaction boundary already ran right after the executor
 * returned.
 *
 * @param script - Redacted command script of the finished round.
 * @param output - Redacted combined command output.
 * @param exit_code - Command exit code (0 means success).
 * @returns The next user message for the model.
 */
function build_loop_feedback(script: string, output: string, exit_code: number): string {
  return format_command_feedback(script, output, exit_code, { with_instruction: true });
}

/**
 * Merges one SDK round into the aggregated run (skips the repeated `User:` line).
 *
 * @param aggregated - Timeline accumulator owned by the loop.
 * @param round_timeline - Timeline of the finished round.
 * @param first_round - True for round one (keeps its `User:` line).
 */
function merge_timeline(aggregated: string[], round_timeline: string[], first_round: boolean): void {
  const entries = first_round ? round_timeline : round_timeline.slice(1);
  for (const entry of entries) {
    aggregated.push(entry);
  }
}

/**
 * Merges one continuation run into the aggregated run.
 *
 * The text and the status come from the new run (it decided the final state);
 * the new timeline's repeated `User:` line is dropped the same way the loop
 * drops it per round. One owner for the merge: the CLI resume loop and any
 * host-side chain that aggregates runs must stay identical.
 *
 * @param aggregated - Run accumulated so far.
 * @param next - Finished continuation run.
 * @returns The merged result.
 */
export function merge_tell_results(aggregated: TellResult, next: TellResult): TellResult {
  const timeline = [...aggregated.timeline];
  merge_timeline(timeline, next.timeline, false);
  return {
    status: next.status,
    text: next.text,
    timeline,
    commands: [...aggregated.commands, ...next.commands],
    ...(next.error !== undefined ? { error: next.error } : {}),
  };
}

/**
 * Runs the single primitive exec/loop: at most `max_rounds` model turns.
 *
 * Each turn delegates to the SDK single-turn wiring (storage, thinking/text
 * callbacks, approval, executor, redaction boundary), so the core never
 * duplicates turn logic and the SDK never grows a second loop. The loop only
 * iterates: it feeds redacted command output + exit code back until the model
 * answers without a script, a command is not executed
 * (`denied`/`skipped`/`awaiting_approval`/`cancelled`), cancellation fires, or
 * the model-turn cap is hit. Every model turn spends one round — command,
 * delegation and final-answer turns alike — so a model that keeps thinking
 * without deciding can never spin past the budget. Executor failures self-heal
 * through the FAILED feedback variant. No `PolicyDecision` is fabricated here:
 * without an explicit approval the SDK wiring already fails closed, and the
 * loop stops on whatever non-executed status it reports.
 *
 * A delegation turn spends a parent round like any other turn: the child pays
 * with its own round cap on top, and the record becomes the next parent
 * message. A denied command feeds back to the model only when `retry_denied`
 * is set (delegated children); every other host keeps the fail-closed stop.
 * A child gets one retry per script: the next denial of the same script ends
 * the attempt.
 *
 * Cancellation travels with the runner: the token from `runtime_options` is
 * checked at every turn boundary *and* forwarded to the single turn, so a
 * cancel that fires mid-turn still aborts before the command runs (the
 * runner owns the executor boundary, the loop owns the turn boundary).
 *
 * A throwing turn (model/provider failure) never escapes: the loop records
 * a `Model error:` timeline line, sets the typed `error` field, and returns
 * `failed` with the text, timeline and commands accumulated so far (LOOP-4
 * — the partial answer survives; provider retry policy belongs to a future
 * task). An empty/think-only answer with no commands or delegations behind
 * it spends one charged plain-text retry (`FINAL_ANSWER_INSTRUCTION`) and
 * is `failed` only if that also comes back empty (STR-6), never a silent
 * `completed`; with work behind it the empty text stays `completed` so the
 * host final-answer ask (`needs_final_answer`) can fetch the visible answer.
 *
 * @param message - Initial user message.
 * @param options - Injected single-turn runner plus the round caps.
 * @returns The aggregated `TellResult` (contract type reused from the SDK).
 */
export async function run_primitive_loop(message: string, options: CoreLoopOptions): Promise<TellResult> {
  const runtime_options = options.runtime_options;
  const single_turn = options.single_turn;
  const max_rounds = normalize_max_rounds(options.max_rounds);
  const max_delegations = normalize_max_delegations(options.max_delegations);
  const token: CancellationToken | undefined = runtime_options.cancellation;

  const timeline: string[] = [];
  const commands: RuntimeCommand[] = [];
  let text = '';
  let first_round = true;
  let current_message = message;
  // Every model turn spends one round — command, delegation and final-answer
  // turns alike — so a model that keeps thinking without deciding can never
  // spin past the budget.
  let rounds_used = 0;
  let delegations_used = 0;
  let asked_final_answer = false;
  // One escalation per denied script (normalized): a high denial feeds the
  // hint once, the next denial of the same script ends the attempt.
  const escalated = new Set<string>();
  // One retry per denied script (child runs only): a child that repeats the
  // same denied command ends the attempt instead of burning the round cap.
  const retried = new Set<string>();

  while (rounds_used < max_rounds) {
    if (token?.cancelled) {
      return { status: 'cancelled', text, timeline, commands };
    } else {
      // Still live — run the next single turn below.
    }
    let round_result: TellResult;
    try {
      round_result = await single_turn.run(current_message, token !== undefined ? { cancellation: token } : undefined);
    } catch (error) {
      // LOOP-4: a model failure mid-chain must not discard the rounds
      // already accumulated — record it and fail with the partial answer.
      // The typed `error` field is the contract; the timeline line is the
      // human-readable mirror.
      const message_text = error instanceof Error ? error.message : String(error);
      timeline.push(`Model error: ${message_text}`);
      return { status: 'failed', text, timeline, commands, error: message_text };
    }
    merge_timeline(timeline, round_result.timeline, first_round);
    first_round = false;
    text = round_result.text;
    for (const command of round_result.commands) {
      commands.push(command);
    }
    rounds_used += 1;

    if (round_result.status === 'cancelled') {
      return { status: 'cancelled', text, timeline, commands };
    } else if (round_result.status === 'awaiting_approval') {
      return { status: 'awaiting_approval', text, timeline, commands };
    } else if (round_result.status === 'failed' && round_result.commands.length === 0) {
      return {
        status: 'failed',
        text,
        timeline,
        commands,
        ...(round_result.error !== undefined ? { error: round_result.error } : {}),
      };
    } else {
      // Completed or failed-with-command — inspect the command below.
    }

    if (round_result.delegation !== undefined) {
      // The delegation record becomes the next message (same shape as command
      // feedback). The cap only guards a runner without its own budget — and
      // the turn cap guards a model that only ever delegates.
      if (token?.cancelled) {
        return { status: 'cancelled', text, timeline, commands };
      } else if (delegations_used >= max_delegations) {
        timeline.push(delegation_budget_notice(max_delegations));
        return { status: 'completed', text, timeline, commands };
      } else if (rounds_used >= max_rounds) {
        timeline.push(chain_limit_notice(max_rounds));
        return { status: 'completed', text, timeline, commands };
      } else if (round_result.delegation.status === 'SUPERSEDED') {
        // Dedup hit — the cached record climbs but the budget stays.
        current_message = round_result.delegation.record;
        continue;
      } else {
        delegations_used += 1;
        current_message = round_result.delegation.record;
        continue;
      }
    }

    if (round_result.delegation_refused === true) {
      // The budget is spent: ask once for the final visible answer instead of
      // ending the run with the stripped tag text.
      if (asked_final_answer) {
        return { status: 'completed', text, timeline, commands };
      } else if (rounds_used >= max_rounds) {
        timeline.push(chain_limit_notice(max_rounds));
        return { status: 'completed', text, timeline, commands };
      } else {
        asked_final_answer = true;
        current_message = DELEGATION_REFUSED_FOLLOW_UP;
        continue;
      }
    }

    const last = round_result.commands[round_result.commands.length - 1];
    if (last === undefined) {
      if (text === '' && commands.length === 0 && delegations_used === 0) {
        if (asked_final_answer || rounds_used >= max_rounds) {
          // STR-6: nothing ran and nothing was said, even after the one
          // retry — fail explicitly instead of completing silently.
          timeline.push('Model error: empty response (no visible answer).');
          return { status: 'failed', text, timeline, commands, error: 'empty response (no visible answer).' };
        } else {
          // One charged retry: an empty/think-only first reply is often
          // transient — ask once in plain text before failing the run.
          asked_final_answer = true;
          current_message = FINAL_ANSWER_INSTRUCTION;
        }
      } else {
        return { status: 'completed', text, timeline, commands };
      }
    } else if (last.status === 'executed' || last.status === 'failed') {
      if (rounds_used >= max_rounds) {
        timeline.push(chain_limit_notice(max_rounds));
        return { status: 'completed', text, timeline, commands };
      } else {
        current_message = build_loop_feedback(last.script, last.output ?? '', last.exit_code ?? 1);
      }
    } else if (
      (last.status === 'denied' || last.status === 'skipped') &&
      options.retry_denied === true &&
      last.reason !== 'disabled'
    ) {
      // A policy denial or an approval skip is self-healable inside a child
      // run; `--no-exec` is not. The child gets one retry per script, as the
      // child prompt says: a repeat ends the attempt.
      const key = last.script.trim();
      if (retried.has(key)) {
        return { status: 'completed', text, timeline, commands };
      } else if (rounds_used >= max_rounds) {
        timeline.push(chain_limit_notice(max_rounds));
        return { status: 'completed', text, timeline, commands };
      } else {
        retried.add(key);
        if (last.status === 'skipped') {
          current_message = format_skipped_feedback(last.script, last.reason);
        } else {
          current_message = format_denied_feedback(last.script, last.reason);
        }
      }
    } else if (last.status === 'denied' && last.reason !== 'disabled' && is_escalatable_reason(last.reason)) {
      // One-shot escalation (high only, never forbidden): the denial ends
      // the attempt unless the model asks once with a justification. The
      // single turn records the request; the approval port asks the human.
      const key = last.script.trim();
      if (escalated.has(key)) {
        return { status: 'completed', text, timeline, commands };
      } else if (rounds_used >= max_rounds) {
        timeline.push(chain_limit_notice(max_rounds));
        return { status: 'completed', text, timeline, commands };
      } else {
        escalated.add(key);
        current_message = format_denied_feedback(last.script, last.reason, true);
      }
    } else {
      // Confirm pauses, deny ends: non-executed commands stop the loop and
      // stay visible in `commands` (never hidden).
      return { status: 'completed', text, timeline, commands };
    }
  }
  return { status: 'completed', text, timeline, commands };
}
