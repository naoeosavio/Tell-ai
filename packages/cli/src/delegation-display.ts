/**
 * Terminal rendering of one delegated child run.
 *
 * The module never reads the process, so the caller injects the writer and the
 * TTY flag. The message shape is the contract: one live line while the child
 * works, one summary line with the host facts, and optional tree lines under
 * `--delegation` (never inside the parent context or log).
 */

import type { DelegationChildEvent, DelegationFacts, DelegationKind, DelegationStatus } from '@tell-ai/core';

/** Glyph shown while the child works. */
const RUNNING_GLYPH = '⋮';
/** Glyph of a finished child. */
const DONE_GLYPH = '✓';
/** Glyph of a child blocked by policy or by an empty answer. */
const BLOCKED_GLYPH = '!';
/** Glyph of a child stopped by its round cap. */
const PROGRESS_GLYPH = '…';
/** Glyph of a reused record (dedup hit, no child ran). */
const REUSED_GLYPH = '↻';
/** Dim attribute for status and detail lines. */
const DIM = '\x1b[2m';
/** Reset attribute after a dim block. */
const RESET = '\x1b[0m';
/** Carriage return plus erase to end of line (live line rewrite). */
const CLEAR_LINE = '\r\x1b[K';
/** Tree prefix of one child detail line. */
const DETAIL_PREFIX = '  │ ';
/** Branch prefix of the result record. */
const RECORD_PREFIX = '  └ ';
/** Continuation prefix of the result record. */
const RECORD_INDENT = '     ';
/** Display cap of the objective in the status line. */
const OBJECTIVE_MAX_CHARS = 80;
/** Display cap of a script inside the live line. */
const LIVE_SCRIPT_MAX_CHARS = 40;
/** Display cap of one child command line. */
const DETAIL_SCRIPT_MAX_CHARS = 100;
/** Display cap of one command output block. */
const OUTPUT_MAX_LINES = 12;
/** Display cap of one child text block. */
const TEXT_MAX_LINES = 8;
/** Milliseconds in one second. */
const SECOND_MS = 1000;
/** Loud seconds stay fractional only below this value. */
const FRACTIONAL_SECONDS_MAX = 10;
/** Milliseconds in one minute. */
const MINUTE_MS = 60_000;

/** Kind labels shown to the user (the tag name wins over the internal id). */
const KIND_LABELS: Record<DelegationKind, string> = {
  research: 'research',
  build: 'subtask',
};

/** Glyph of one status line. */
const STATUS_GLYPHS: Record<DelegationStatus, string> = {
  DONE: DONE_GLYPH,
  BLOCKED: BLOCKED_GLYPH,
  'IN PROGRESS': PROGRESS_GLYPH,
  SUPERSEDED: REUSED_GLYPH,
};

/** Caller surfaces the display writes to and the two detail switches. */
export type DelegationDisplayOptions = {
  /** Writes one chunk to the terminal (stderr in the CLI). */
  write: (text: string) => void;
  /** True when the writer is a TTY and the live line can be rewritten. */
  is_tty: boolean;
  /** True with `--delegation`: show the child activity in a tree. */
  is_verbose: boolean;
  /** True with `--output` (without `--delegation`): show command output only. */
  is_show_output: boolean;
};

/** Host facts printed by the summary line. */
export type DelegationSummary = {
  /** Host-assigned status of the finished child. */
  status: DelegationStatus;
  /** Kind of the delegation. */
  kind: DelegationKind;
  /** One-line objective (already sanitized by the caller). */
  objective: string;
  /** Wall time of the child run in milliseconds. */
  elapsed_ms: number;
  /** Host-observed facts of the child run. */
  facts: DelegationFacts;
};

/** Stateful renderer of one delegation on the terminal. */
export type DelegationDisplay = {
  /** Opens the delegation (live line on a TTY, persistent line otherwise). */
  begin: (kind: DelegationKind, objective: string) => void;
  /** Renders one live child event. */
  event: (event: DelegationChildEvent) => void;
  /** Replaces the live line with the summary line. */
  finish: (summary: DelegationSummary) => void;
  /** Erases the live line when the child ends without a summary. */
  close: () => void;
};

/**
 * Collapses whitespace and caps one untrusted single-line label.
 *
 * @param text - Text to shorten.
 * @param max_chars - Display cap in characters.
 * @returns The single-line text, with a final ellipsis when capped.
 */
export function one_line(text: string, max_chars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max_chars) {
    return collapsed;
  } else {
    return `${collapsed.slice(0, max_chars - 1).trimEnd()}…`;
  }
}

/**
 * Formats a wall time for the summary line.
 *
 * @param elapsed_ms - Wall time in milliseconds.
 * @returns The compact duration (`820ms`, `4.2s`, `42s`, `2m 05s`).
 */
export function format_duration(elapsed_ms: number): string {
  const safe_ms = Math.max(0, elapsed_ms);
  if (safe_ms < SECOND_MS) {
    return `${Math.round(safe_ms)}ms`;
  } else if (safe_ms < FRACTIONAL_SECONDS_MAX * SECOND_MS) {
    return `${(safe_ms / SECOND_MS).toFixed(1)}s`;
  } else if (safe_ms < MINUTE_MS) {
    return `${Math.round(safe_ms / SECOND_MS)}s`;
  } else {
    const minutes = Math.floor(safe_ms / MINUTE_MS);
    const seconds = Math.floor((safe_ms % MINUTE_MS) / SECOND_MS);
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
}

/**
 * Formats the facts of a finished child as one separator-joined fragment.
 *
 * Denied commands appear only when present: the common success line stays
 * short.
 *
 * @param facts - Host-observed facts of the child run.
 * @returns Text such as `2 rounds · 3 commands · 1 denied`.
 */
export function format_facts(facts: DelegationFacts): string {
  const rounds = `${facts.rounds} ${facts.rounds === 1 ? 'round' : 'rounds'}${facts.hit_cap ? ' (cap)' : ''}`;
  const commands = `${facts.commands_run} ${facts.commands_run === 1 ? 'command' : 'commands'}`;
  const parts = [rounds, commands];
  if (facts.denied > 0) {
    parts.push(`${facts.denied} denied`);
  } else {
    // No denial to report.
  }
  return parts.join(' · ');
}

/**
 * Formats one delegation status line.
 *
 * Without a status the line is the running form. A superseded record has no
 * child facts, so it prints the reuse instead of counts and time.
 *
 * @param kind - Delegation kind.
 * @param objective - One-line objective.
 * @param status - Host status (undefined while the child works).
 * @param facts - Host facts of a finished child.
 * @param elapsed_ms - Wall time of the child run.
 * @returns The one-line status text.
 */
export function format_delegation_line(
  kind: DelegationKind,
  objective: string,
  status?: DelegationStatus,
  facts?: DelegationFacts,
  elapsed_ms = 0,
): string {
  const label = `${KIND_LABELS[kind]} — ${one_line(objective, OBJECTIVE_MAX_CHARS)}`;
  if (status === undefined) {
    return `${RUNNING_GLYPH} ${label}`;
  } else if (status === 'SUPERSEDED') {
    return `${REUSED_GLYPH} ${label} · reused record`;
  } else {
    const parts = [label];
    if (facts !== undefined) {
      parts.push(format_facts(facts));
    } else {
      // No facts to print (defensive: the runner always supplies them).
    }
    parts.push(format_duration(elapsed_ms));
    return `${STATUS_GLYPHS[status]} ${parts.join(' · ')}`;
  }
}

/**
 * Splits a text block into capped display lines.
 *
 * @param text - Block to display.
 * @param max_lines - Maximum lines before the trailing `+N` marker.
 * @returns The lines, or an empty array for a blank block.
 */
function cap_lines(text: string, max_lines: number): string[] {
  const clean = text.replace(/\s+$/, '');
  if (clean === '') {
    return [];
  } else {
    const lines = clean.split('\n');
    if (lines.length <= max_lines) {
      return lines;
    } else {
      const hidden = lines.length - max_lines;
      return [...lines.slice(0, max_lines), `… +${hidden} lines`];
    }
  }
}

/**
 * Formats the detail lines of one child event.
 *
 * Approval life-cycle events are dropped: the CLI child never asks, so they
 * would only add noise.
 *
 * @param event - Child event observed by the host.
 * @returns The lines to print, already prefixed; empty when nothing prints.
 */
export function format_child_event_lines(event: DelegationChildEvent): string[] {
  if (event.type === 'command') {
    const lines = [`${DETAIL_PREFIX}$ ${one_line(event.script, DETAIL_SCRIPT_MAX_CHARS)}`];
    for (const line of cap_lines(event.output, OUTPUT_MAX_LINES)) {
      lines.push(`${DETAIL_PREFIX}${line}`);
    }
    return lines;
  } else if (event.type === 'text') {
    return cap_lines(event.text, TEXT_MAX_LINES).map((line) => `${DETAIL_PREFIX}${line}`);
  } else if (event.type === 'skipped') {
    const reason = event.reason === undefined || event.reason.trim() === '' ? '' : ` (${event.reason.trim()})`;
    return [`${DETAIL_PREFIX}${event.status}${reason}: ${one_line(event.script, DETAIL_SCRIPT_MAX_CHARS)}`];
  } else if (event.type === 'error') {
    const message = one_line(event.error, DETAIL_SCRIPT_MAX_CHARS);
    return [`${DETAIL_PREFIX}error: ${one_line(event.script, DETAIL_SCRIPT_MAX_CHARS)}: ${message}`];
  } else {
    return [];
  }
}

/**
 * Indents one result record under the delegation summary.
 *
 * @param record - Multi-line record produced by the core.
 * @returns The record with a branch prefix and a hanging indent.
 */
export function indent_record(record: string): string {
  const lines = record.replace(/\s+$/, '').split('\n');
  const head = lines[0] ?? '';
  const rest = lines.slice(1).map((line) => `${RECORD_INDENT}${line}`);
  return `${[`${RECORD_PREFIX}${head}`, ...rest].join('\n')}\n`;
}

/**
 * Returns the live suffix that names the current child action.
 *
 * @param event - Child event observed by the host.
 * @returns The suffix text, or null when the event adds no action.
 */
function live_action(event: DelegationChildEvent): string | null {
  if (event.type === 'command') {
    return `$ ${one_line(event.script, LIVE_SCRIPT_MAX_CHARS)}`;
  } else if (event.type === 'skipped') {
    return `${event.status}: ${one_line(event.script, LIVE_SCRIPT_MAX_CHARS)}`;
  } else if (event.type === 'error') {
    return `error: ${one_line(event.script, LIVE_SCRIPT_MAX_CHARS)}`;
  } else {
    return null;
  }
}

/**
 * Creates the renderer of one delegation.
 *
 * Only `--delegation` prints text blocks; `--output` prints command output
 * only; the default keeps one live line and one summary line.
 *
 * @param options - Writer and display switches of the host.
 * @returns The display object for one delegation.
 */
export function create_delegation_display(options: DelegationDisplayOptions): DelegationDisplay {
  let label = '';
  let is_line_active = false;
  let is_finished = false;
  let current_action: string | null = null;

  function clear_line(): void {
    if (is_line_active) {
      options.write(CLEAR_LINE);
      is_line_active = false;
    } else {
      // No live line on screen.
    }
    current_action = null;
  }

  function write_line(text: string): void {
    options.write(`${DIM}${text}${RESET}\n`);
  }

  function redraw_line(action: string | null): void {
    if (!options.is_tty) {
      return;
    } else if (is_line_active && action === current_action) {
      // The line already shows this action: a rewrite would only flicker.
      return;
    } else {
      // A rewrite always starts by erasing the previous live line.
      clear_line();
      const suffix = action === null ? '' : ` · ${action}`;
      options.write(`${DIM}${RUNNING_GLYPH} ${label}${suffix}${RESET}`);
      is_line_active = true;
      current_action = action;
    }
  }

  function has_detail(event: DelegationChildEvent): boolean {
    if (options.is_verbose) {
      return true;
    } else if (options.is_show_output) {
      return event.type === 'command' || event.type === 'skipped' || event.type === 'error';
    } else {
      return false;
    }
  }

  return {
    begin(kind: DelegationKind, objective: string): void {
      label = `${KIND_LABELS[kind]} — ${one_line(objective, OBJECTIVE_MAX_CHARS)}`;
      if (options.is_tty && !options.is_verbose) {
        redraw_line(null);
      } else {
        // A pipe or the verbose mode keeps the start line on its own row.
        write_line(`${RUNNING_GLYPH} ${label}`);
      }
    },

    event(child_event: DelegationChildEvent): void {
      if (is_finished) {
        return;
      } else if (has_detail(child_event)) {
        const lines = format_child_event_lines(child_event);
        clear_line();
        for (const line of lines) {
          write_line(line);
        }
        if (!options.is_verbose) {
          redraw_line(live_action(child_event));
        } else {
          // The verbose start line was already printed.
        }
      } else {
        const action = live_action(child_event);
        if (action === null) {
          // Text and approval events keep the last action on screen.
        } else {
          redraw_line(action);
        }
      }
    },

    finish(summary: DelegationSummary): void {
      clear_line();
      const line = format_delegation_line(
        summary.kind,
        summary.objective,
        summary.status,
        summary.facts,
        summary.elapsed_ms,
      );
      options.write(`${line}\n`);
      is_finished = true;
    },

    close(): void {
      clear_line();
    },
  };
}
