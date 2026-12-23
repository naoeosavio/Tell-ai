/** One `<RUN>` block found in a model answer. */
type RunBlock = {
  /** Index of the opening tag. */
  start: number;
  /** Index just after the closing tag. */
  end: number;
  /** Raw command body between the tags. */
  body: string;
};

/** Opening tag matcher (case-insensitive, keeps the original indices). */
const RUN_OPENER = /<[\s]*RUN[\s]*>/gi;
/** Closing tag matcher (case-insensitive, keeps the original indices). */
const RUN_CLOSER = /<\/[\s]*RUN[\s]*>/gi;

/**
 * Finds every `<RUN>` block in a text.
 *
 * The matcher accepts spaces inside the tag (`< RUN >`, `</ RUN >`): real
 * models emit them, and the command must not become invisible text. A block
 * ends at the **last** closing tag before the next opening tag, so a command
 * whose body contains the literal `</RUN>` (e.g. `echo "</RUN>"`) is not
 * truncated mid-script. An unterminated block is ignored. The scan is a
 * single forward pass (task 084 LIM-1): no per-opener rescans.
 *
 * @param text - Text to scan.
 * @returns The blocks in order.
 */
/** Combined opener-or-closer token scan (group 1 = opener, group 2 = closer). */
const RUN_TOKEN = new RegExp(`(${RUN_OPENER.source})|(${RUN_CLOSER.source})`, 'gi');

function find_run_blocks(text: string): RunBlock[] {
  // Single pass over the token stream: an opener arms a pending block, a
  // closer extends it, and the next opener (or EOF) settles it — emitted
  // only when a closer was seen. The scan position only moves forward, so
  // adversarial input (many openers, never a closer) stays linear.
  const blocks: RunBlock[] = [];
  let pending: { start: number; body_start: number; closer_start: number; end: number } | null = null;
  RUN_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null = null;
  while ((match = RUN_TOKEN.exec(text)) !== null) {
    if (match[1] !== undefined) {
      if (pending !== null && pending.end >= 0) {
        blocks.push({
          start: pending.start,
          end: pending.end,
          body: text.slice(pending.body_start, pending.closer_start),
        });
      } else {
        // The previous opener never closed: dead prose, drop it.
      }
      pending = { start: match.index, body_start: match.index + match[0].length, closer_start: -1, end: -1 };
    } else if (pending !== null) {
      pending.closer_start = match.index;
      pending.end = match.index + match[0].length;
    } else {
      // Stray closer outside a block: inert.
    }
  }
  if (pending !== null && pending.end >= 0) {
    blocks.push({
      start: pending.start,
      end: pending.end,
      body: text.slice(pending.body_start, pending.closer_start),
    });
  } else {
    // Unterminated trailing opener: ignored.
  }
  return blocks;
}

/**
 * Removes every markdown code fence from a text.
 *
 * A fence starts with three backticks. Text after an unclosed fence
 * also gets removed. The rest of the text does not change.
 *
 * @param text - Text to clean.
 * @returns The text without fenced blocks.
 */
export function strip_markdown_code_blocks(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, '');
}

/**
 * Removes every balanced `<think>` block from a text.
 *
 * @param text - Text to clean.
 * @returns The text without reasoning blocks.
 */
export function strip_think_tags(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

/**
 * Removes every `<RUN>` block from a text.
 *
 * @param text - Text to clean.
 * @returns The text without command blocks.
 */
export function strip_run_tags(text: string): string {
  let out = '';
  let cursor = 0;
  for (const block of find_run_blocks(text)) {
    out += text.slice(cursor, block.start);
    cursor = block.end;
  }
  return `${out}${text.slice(cursor)}`.trim();
}

/**
 * Neutralizes angle brackets inside reasoning text.
 *
 * @param text - Reasoning text.
 * @returns The text with `‹`/`›` instead of `<`/`>`.
 */
export function sanitize_reasoning(text: string): string {
  return text.replace(/</g, '‹').replace(/>/g, '›');
}

/**
 * Extracts every command a model asked to run.
 *
 * Fenced code blocks are ignored. A command inside a fence is
 * documentation, not an instruction. Both outputs use the same clean
 * text. Scripts come from text without fences. Visible text also
 * comes from text without fences and without command blocks.
 * The array is empty only when the answer asks for no command.
 *
 * @param text - Model answer.
 * @returns The requested scripts and the answer without them.
 */
export function extract_runs(text: string): { scripts: string[]; visible: string } {
  const sanitized = strip_markdown_code_blocks(text);
  const scripts = find_run_blocks(sanitized)
    .map((block) => block.body.trim())
    .filter((body) => body.length > 0);
  return { scripts, visible: strip_run_tags(sanitized) };
}
