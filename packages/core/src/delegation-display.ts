/**
 * Terminal rendering of one delegated child run.
 *
 * Owned by `@tell-ai/core` so every host (CLI, Web, community agents) shares
 * one renderer. The module never reads the process, so the caller injects the
 * writer and the TTY flag. Events and facts are structural (`DisplayEvent`,
 * `DisplayFacts`): any host whose shapes carry the same fields renders without
 * importing the core delegation domain types. Kind labels and glyphs are
 * injectable (`DisplayTheme`); the defaults are the CLI look. The message
 * shape is the contract: one live line while the child works, one summary
 * line with the host facts, and optional tree lines under `--delegation`
 * (never inside the parent context or log).
 */

import type { DelegationStatus } from './delegation-status';
import type { DelegationKind } from './delegation-tags';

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
/** Narrowest live line kept, whatever the terminal reports. */
const MIN_LIVE_COLUMNS = 20;
/** Width assumed when the terminal does not report one. */
const DEFAULT_COLUMNS = 80;
/** Loud seconds stay fractional only below this value. */
const FRACTIONAL_SECONDS_MAX = 10;
/** Milliseconds in one minute. */
const MINUTE_MS = 60_000;

/** Kind labels shown to the user (the tag name wins over the internal id). */
const KIND_LABELS: Record<DelegationKind, string> = {
  research: 'research',
  build: 'subtask',
};

/**
 * One child activity a host can render, in structural form.
 *
 * Only the discriminant and the fields of the handled shapes are read;
 * unknown shapes (approval life-cycle events, community extensions) render
 * no detail lines. Core's `DelegationChildEvent` stays assignable, and any
 * community shape carrying the same fields renders the same way.
 */
export type DisplayEvent = {
  /** Discriminant (`command`, `text`, `skipped`, `error`, others pass through). */
  type: string;
  /** Script of a `command`, `skipped` or `error` event. */
  script?: string | undefined;
  /** Output of a `command` event. */
  output?: string | undefined;
  /** Body of a `text` event. */
  text?: string | undefined;
  /** Outcome label of a `skipped` event. */
  status?: string | undefined;
  /** Detail of a `skipped` event. */
  reason?: string | undefined;
  /** Message of an `error` event. */
  error?: string | undefined;
};

/**
 * Host facts of a finished child run, in structural form.
 *
 * Core's `DelegationFacts` stays assignable; community hosts report the
 * subset they track.
 */
export type DisplayFacts = {
  /** How many model rounds the child ran. */
  rounds: number;
  /** How many commands actually ran. */
  commands_run: number;
  /** How many commands were blocked. */
  denied: number;
  /** True when the round cap stopped the child with work pending. */
  hit_cap?: boolean | undefined;
};

/** Glyph set of the delegation renderer. */
export type DisplayGlyphs = {
  /** Glyph shown while the child works. */
  running: string;
  /** Glyph of a finished child. */
  done: string;
  /** Glyph of a child blocked by policy or by an empty answer. */
  blocked: string;
  /** Glyph of a child stopped by its round cap. */
  progress: string;
  /** Glyph of a reused record (dedup hit, no child ran). */
  reused: string;
};

/**
 * Display overrides a host can inject (absent keeps the CLI defaults).
 *
 * Another lib or agent sets its own glyphs or kind labels without forking
 * the renderer.
 */
export type DisplayTheme = {
  /** Glyph overrides (missing glyphs keep the defaults). */
  glyphs?: Partial<DisplayGlyphs> | undefined;
  /** Kind label overrides, keyed by kind (unknown kinds print as-is). */
  kind_labels?: Record<string, string> | undefined;
};

/** Caller surfaces the display writes to and the detail switches. */
export type DelegationDisplayOptions<E extends DisplayEvent = DisplayEvent> = {
  /** Writes one chunk to the terminal (stderr in the CLI). */
  write: (text: string) => void;
  /** True when the writer is a TTY and the live line can be rewritten. */
  is_tty: boolean;
  /** True with `--delegation`: show the child activity in a tree. */
  is_verbose: boolean;
  /** True with `--output` (without `--delegation`): show command output only. */
  is_show_output: boolean;
  /** Terminal width; the live line never wraps past it. */
  columns: number;
  /** Glyph and kind-label overrides (absent keeps the CLI defaults). */
  theme?: DisplayTheme | undefined;
  /** Custom event renderer (defaults to `format_child_event_lines`). */
  format_event_lines?: ((event: E) => string[]) | undefined;
};

/** Host facts printed by the summary line. */
export type DelegationSummary<F extends DisplayFacts = DisplayFacts> = {
  /** Host-assigned status of the finished child. */
  status: DelegationStatus;
  /** Kind of the delegation (unknown kinds print as-is). */
  kind: string;
  /** One-line objective (already sanitized by the caller). */
  objective: string;
  /** Wall time of the child run in milliseconds. */
  elapsed_ms: number;
  /** Host-observed facts of the child run. */
  facts: F;
};

/** Stateful renderer of one delegation on the terminal. */
export type DelegationDisplay<E extends DisplayEvent = DisplayEvent, F extends DisplayFacts = DisplayFacts> = {
  /** Opens the delegation (live line on a TTY, persistent line otherwise). */
  begin: (kind: string, objective: string) => void;
  /** Renders one live child event. */
  event: (event: E) => void;
  /** Replaces the live line with the summary line. */
  finish: (summary: DelegationSummary<F>) => void;
  /** Advances the live glyph and rewrites the line (call a few times a second). */
  tick: () => void;
  /** Erases the live line when the child ends without a summary. */
  close: () => void;
};

/** Narrowest frame rate the thinking animation accepts. */
export const MIN_ANIMATION_RATE = 1;
/** Fastest frame rate: every frame is written and erased in place. */
export const MAX_ANIMATION_RATE = 10;
/** Frames of the delegation live glyph. */
export const SPINNER_FRAMES: readonly string[] = ['⋮', '⋰', '⋯', '⋱'];
/** Spinner frames per second while the child works. */
export const SPINNER_RATE = 4;

/** Default thinking frames. */
export const THINKING_FRAMES: readonly string[] = ['Thinking.', 'Thinking..', 'Thinking...'];
/** Default thinking frames per second. */
export const THINKING_RATE = 4;

/** Frames, rate and order of one in-place text animation. */
export type TextAnimationOptions = {
  /** Frames to cycle (an empty list falls back to `Thinking.` / `..` / `...`). */
  frames: readonly string[];
  /** Frames per second, clamped to 1..10 (default 4). */
  per_second?: number;
  /** True to pick random frames instead of the list order (default false). */
  random?: boolean;
};

/** One in-place text animation (the caller owns the timer). */
export type TextAnimation = {
  /** Next frame and how long it stays on screen. */
  next: () => { frame: string; delay_ms: number };
};

/**
 * Resolves the glyph set, filling missing overrides with the CLI defaults.
 *
 * @param theme - Host overrides (absent keeps every default).
 * @returns The effective glyph set.
 */
function resolve_glyphs(theme?: DisplayTheme): DisplayGlyphs {
  return {
    running: theme?.glyphs?.running ?? RUNNING_GLYPH,
    done: theme?.glyphs?.done ?? DONE_GLYPH,
    blocked: theme?.glyphs?.blocked ?? BLOCKED_GLYPH,
    progress: theme?.glyphs?.progress ?? PROGRESS_GLYPH,
    reused: theme?.glyphs?.reused ?? REUSED_GLYPH,
  };
}

/**
 * Labels one delegation kind, falling back to the kind id for unknown kinds.
 *
 * @param kind - Delegation kind (community agents may use their own ids).
 * @param theme - Host label overrides.
 * @returns The label shown before the objective.
 */
function kind_label(kind: string, theme?: DisplayTheme): string {
  const override = theme?.kind_labels?.[kind];
  if (override !== undefined) {
    return override;
  } else if (kind === 'research' || kind === 'build') {
    return KIND_LABELS[kind];
  } else {
    return kind;
  }
}

/**
 * Returns the glyph of one finished status.
 *
 * @param status - Host status of the finished child.
 * @param glyphs - Effective glyph set.
 * @returns The glyph shown before the summary line.
 */
function status_glyph(status: DelegationStatus, glyphs: DisplayGlyphs): string {
  if (status === 'DONE') {
    return glyphs.done;
  } else if (status === 'BLOCKED') {
    return glyphs.blocked;
  } else if (status === 'IN PROGRESS') {
    return glyphs.progress;
  } else {
    return glyphs.reused;
  }
}

/**
 * Builds the frame generator of an in-place text animation.
 *
 * The caller writes and erases each frame at the same spot; the rate is
 * clamped because a text cannot be redrawn faster than the terminal.
 *
 * @param options - Frames, rate and order.
 * @returns The frame generator.
 */
export function create_text_animation(options: TextAnimationOptions): TextAnimation {
  const frames = options.frames.length > 0 ? options.frames : THINKING_FRAMES;
  const rate = Math.min(
    MAX_ANIMATION_RATE,
    Math.max(MIN_ANIMATION_RATE, Math.round(options.per_second ?? THINKING_RATE)),
  );
  const delay_ms = Math.round(1000 / rate);
  const random = options.random === true;
  let index = -1;
  return {
    next(): { frame: string; delay_ms: number } {
      if (random) {
        let next = Math.floor(Math.random() * frames.length);
        if (frames.length > 1 && next === index) {
          next = (next + 1) % frames.length;
        }
        index = next;
      } else {
        index = (index + 1) % frames.length;
      }
      return { frame: frames[index] ?? '', delay_ms };
    },
  };
}

/**
 * Cuts one line at the last space that fits, adding ` ...`.
 *
 * @param text - Text to cut.
 * @param max_chars - Line budget in characters.
 * @returns The line, trimmed and cut to the budget.
 */
function cut_line(text: string, max_chars: number): string {
  const line = text.trim();
  if (line.length <= max_chars) {
    return line;
  } else {
    const room = Math.max(1, max_chars - 4);
    const space = line.lastIndexOf(' ', room);
    if (space > 0) {
      return `${line.slice(0, space)} ...`;
    } else {
      return `${line.slice(0, room)} ...`;
    }
  }
}

/**
 * Fits one narration line to the terminal width.
 *
 * @param text - Paragraph text.
 * @param columns - Terminal width (0 or less keeps the 80-column default).
 * @returns One line, cut at the last space with ` ...` when it does not fit.
 */
export function fit_round_line(text: string, columns: number): string {
  const width = columns > 0 ? columns : DEFAULT_COLUMNS;
  return cut_line(text, Math.max(MIN_LIVE_COLUMNS, width - 1));
}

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
 * @param facts - Host-observed facts of the finished child.
 * @returns Text such as `2 rounds · 3 commands · 1 denied`.
 */
export function format_facts(facts: DisplayFacts): string {
  const rounds = `${facts.rounds} ${facts.rounds === 1 ? 'round' : 'rounds'}${facts.hit_cap === true ? ' (cap)' : ''}`;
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
 * @param kind - Delegation kind (unknown kinds print as-is).
 * @param objective - One-line objective.
 * @param status - Host status (undefined while the child works).
 * @param facts - Host facts of a finished child.
 * @param elapsed_ms - Wall time of the child run.
 * @param theme - Glyph and kind-label overrides.
 * @returns The one-line status text.
 */
export function format_delegation_line(
  kind: string,
  objective: string,
  status?: DelegationStatus,
  facts?: DisplayFacts,
  elapsed_ms = 0,
  theme?: DisplayTheme,
): string {
  const glyphs = resolve_glyphs(theme);
  const label = `${kind_label(kind, theme)} — ${one_line(objective, OBJECTIVE_MAX_CHARS)}`;
  if (status === undefined) {
    return `${glyphs.running} ${label}`;
  } else if (status === 'SUPERSEDED') {
    return `${glyphs.reused} ${label} · reused record`;
  } else {
    const parts = [label];
    if (facts !== undefined) {
      parts.push(format_facts(facts));
    } else {
      // No facts to print (defensive: the runner always supplies them).
    }
    parts.push(format_duration(elapsed_ms));
    return `${status_glyph(status, glyphs)} ${parts.join(' · ')}`;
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
 * would only add noise. Unknown shapes render no lines.
 *
 * @param event - Child event observed by the host.
 * @returns The lines to print, already prefixed; empty when nothing prints.
 */
export function format_child_event_lines(event: DisplayEvent): string[] {
  if (event.type === 'command') {
    const lines = [`${DETAIL_PREFIX}$ ${one_line(event.script ?? '', DETAIL_SCRIPT_MAX_CHARS)}`];
    for (const line of cap_lines(event.output ?? '', OUTPUT_MAX_LINES)) {
      lines.push(`${DETAIL_PREFIX}${line}`);
    }
    return lines;
  } else if (event.type === 'text') {
    return cap_lines(event.text ?? '', TEXT_MAX_LINES).map((line) => `${DETAIL_PREFIX}${line}`);
  } else if (event.type === 'skipped') {
    const outcome = event.status ?? 'skipped';
    const reason = event.reason === undefined || event.reason.trim() === '' ? '' : ` (${event.reason.trim()})`;
    return [`${DETAIL_PREFIX}${outcome}${reason}: ${one_line(event.script ?? '', DETAIL_SCRIPT_MAX_CHARS)}`];
  } else if (event.type === 'error') {
    const message = one_line(event.error ?? '', DETAIL_SCRIPT_MAX_CHARS);
    return [`${DETAIL_PREFIX}error: ${one_line(event.script ?? '', DETAIL_SCRIPT_MAX_CHARS)}: ${message}`];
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
 * Caps one rendered line to the terminal width.
 *
 * A live line that wraps occupies several rows, and the carriage-return erase
 * only clears the last one: every rewrite would leave a copy behind. The cap
 * keeps the line on a single row.
 *
 * @param text - Rendered line.
 * @param columns - Terminal width in characters.
 * @returns The line, cut with a final ellipsis when it does not fit.
 */
function fit_line(text: string, columns: number): string {
  const width = columns > 0 ? columns : DEFAULT_COLUMNS;
  const budget = Math.max(MIN_LIVE_COLUMNS, width - 1);
  if (text.length <= budget) {
    return text;
  } else {
    return `${text.slice(0, budget - 1).trimEnd()}…`;
  }
}

/**
 * Builds the summary line within the terminal width.
 *
 * The facts (`2 rounds · 1 command · 22ms`) never give way: the objective is
 * cut at a space instead.
 *
 * @param summary - Finished child facts.
 * @param columns - Terminal width.
 * @param theme - Glyph and kind-label overrides.
 * @returns One actionable line.
 */
function fit_summary_line<F extends DisplayFacts>(
  summary: DelegationSummary<F>,
  columns: number,
  theme?: DisplayTheme,
): string {
  const width = columns > 0 ? columns : DEFAULT_COLUMNS;
  const full = format_delegation_line(
    summary.kind,
    summary.objective,
    summary.status,
    summary.facts,
    summary.elapsed_ms,
    theme,
  );
  if (full.length <= width - 1) {
    return full;
  } else {
    const glyphs = resolve_glyphs(theme);
    const label = `${kind_label(summary.kind, theme)} — `;
    const head = `${status_glyph(summary.status, glyphs)} ${label}`;
    const objective = one_line(summary.objective, OBJECTIVE_MAX_CHARS);
    const tail = full.slice(head.length + objective.length);
    const budget = width - 1 - head.length - tail.length;
    const line = `${head}${cut_line(objective, Math.max(1, budget))}${tail}`;
    if (line.length <= width - 1) {
      return line;
    } else {
      return cut_line(line, width - 1);
    }
  }
}

/**
 * Returns the live suffix that names the current child action.
 *
 * @param event - Child event observed by the host.
 * @returns The suffix text, or null when the event adds no action.
 */
function live_action(event: DisplayEvent): string | null {
  if (event.type === 'command') {
    return `$ ${one_line(event.script ?? '', LIVE_SCRIPT_MAX_CHARS)}`;
  } else if (event.type === 'skipped') {
    return `${event.status ?? 'skipped'}: ${one_line(event.script ?? '', LIVE_SCRIPT_MAX_CHARS)}`;
  } else if (event.type === 'error') {
    return `error: ${one_line(event.script ?? '', LIVE_SCRIPT_MAX_CHARS)}`;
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
export function create_delegation_display<E extends DisplayEvent = DisplayEvent, F extends DisplayFacts = DisplayFacts>(
  options: DelegationDisplayOptions<E>,
): DelegationDisplay<E, F> {
  let label = '';
  let is_line_active = false;
  let is_finished = false;
  let current_action: string | null = null;
  const glyphs = resolve_glyphs(options.theme);
  const format_lines: (event: E) => string[] = options.format_event_lines ?? format_child_event_lines;
  const spinner = create_text_animation({ frames: SPINNER_FRAMES, per_second: SPINNER_RATE, random: false });
  let glyph = spinner.next().frame;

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

  function redraw_line(action: string | null, force = false): void {
    if (!options.is_tty) {
      return;
    } else if (!force && is_line_active && action === current_action) {
      // The line already shows this action: a rewrite would only flicker.
      return;
    } else {
      // A rewrite always starts by erasing the previous live line.
      clear_line();
      const suffix = action === null ? '' : ` · ${action}`;
      const head = `${glyph} `;
      const width = options.columns > 0 ? options.columns : DEFAULT_COLUMNS;
      // The objective gives way first: the action stays visible.
      const label_budget = Math.max(1, width - 1 - head.length - suffix.length);
      const line = fit_line(`${head}${cut_line(label, label_budget)}${suffix}`, width);
      options.write(`${DIM}${line}${RESET}`);
      is_line_active = true;
      current_action = action;
    }
  }

  function has_detail(event: E): boolean {
    if (options.is_verbose) {
      return true;
    } else if (options.is_show_output) {
      return event.type === 'command' || event.type === 'skipped' || event.type === 'error';
    } else {
      return false;
    }
  }

  return {
    begin(kind: string, objective: string): void {
      label = `${kind_label(kind, options.theme)} — ${one_line(objective, OBJECTIVE_MAX_CHARS)}`;
      if (options.is_tty && !options.is_verbose) {
        redraw_line(null);
      } else {
        // A pipe or the verbose mode keeps the start line on its own row.
        write_line(`${glyphs.running} ${label}`);
      }
    },

    tick(): void {
      if (is_finished || !options.is_tty || options.is_verbose) {
        // The verbose mode has no live line to animate.
        return;
      } else {
        glyph = spinner.next().frame;
        redraw_line(current_action, true);
      }
    },

    event(child_event: E): void {
      if (is_finished) {
        return;
      } else if (has_detail(child_event)) {
        const lines = format_lines(child_event);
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

    finish(summary: DelegationSummary<F>): void {
      clear_line();
      const line = fit_summary_line(summary, options.columns, options.theme);
      options.write(`${line}\n`);
      is_finished = true;
    },

    close(): void {
      clear_line();
    },
  };
}
