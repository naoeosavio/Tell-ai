import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { StringDecoder } from 'string_decoder';

import type { CancellationToken, CommandExecutor, ExecutorOptions, ExecutorResult, Redactor } from './runtime-api';
import { DEFAULT_EXEC_TIMEOUT_MS, DEFAULT_MAX_BUFFER_BYTES } from './runtime-limits';
import { is_sensitive_rel_path } from './read-only';

/** Explicit shell for every executed script (mirrors the CLI executor). */
export const EXEC_SHELL = '/bin/bash';

/** Default per-command timeout (owned by `./runtime-limits`, aliased for the port API). */
export const EXEC_DEFAULT_TIMEOUT_MS = DEFAULT_EXEC_TIMEOUT_MS;

/**
 * Default internal exec buffer in bytes (owned by `./runtime-limits`).
 *
 * This is the cap the executor accumulates into, not the delivered-output cap
 * the host applies afterwards (`DEFAULT_OUTPUT_MAX_BYTES`).
 */
export const EXEC_MAX_OUTPUT_BYTES = DEFAULT_MAX_BUFFER_BYTES;

/** Exit code reported when a command exceeds its timeout (mirrors the CLI). */
export const EXEC_TIMEOUT_EXIT_CODE = 124;

/**
 * Formats the canonical timeout message for one script.
 *
 * The script travels with the message because it becomes model context: the
 * model needs to see *what* timed out to correct itself. Every host (core
 * executor, CLI transport, Web sandbox) reports timeouts this way.
 *
 * @param script - Script that exceeded its timeout.
 * @param timeout_ms - Timeout budget in milliseconds.
 * @returns The timeout message.
 */
export function format_timeout_message(script: string, timeout_ms: number): string {
  const seconds = Math.round(timeout_ms / 1000);
  return `Command timed out after ${seconds}s:\n${script}`;
}

/** Exit code reported when a command is cancelled mid-run. */
export const EXEC_CANCELLED_EXIT_CODE = 130;

/** Grace delay before SIGKILL after SIGTERM, in milliseconds. */
export const EXEC_KILL_GRACE_MS = 2_000;

/**
 * Waits `ms` milliseconds, or rejects when `signal` aborts.
 *
 * Module export for the tmp conformity test only — not re-exported in
 * `index.ts`, so it stays out of the public API. The timer handle is
 * inferred, never annotated.
 *
 * @param ms - Delay in milliseconds.
 * @param signal - AbortSignal cancelling the wait.
 * @returns Resolves after the delay; rejects with `cancelled` on abort.
 */
export const delay = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('cancelled'));
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      signal.removeEventListener('abort', cancel);
      resolve();
    }
    function cancel(): void {
      clearTimeout(timer);
      reject(new Error('cancelled'));
    }
    signal.addEventListener('abort', cancel, { once: true });
  });

/** Marker replacing redacted secret values in scripts and outputs. */
export const EXEC_REDACTED_MARKER = '[redacted]';

/**
 * Environment names never forwarded to a child process.
 *
 * Reuses the CLI/Web denylist verbatim: provider-agnostic loader
 * variables (`TELL_KEY`, `TELL_TOKEN`), dynamic-loader and interpreter
 * preload variables (`NODE_OPTIONS`, `BASH_ENV`, `LD_PRELOAD`, ...).
 */
export const SENSITIVE_ENV_NAMES: ReadonlySet<string> = new Set([
  'BASH_ENV',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'ENV',
  'GPG_AGENT_INFO',
  'GPG_KEY',
  'LD_AUDIT',
  'LD_LIBRARY_PATH',
  'LD_PRELOAD',
  'NODE_OPTIONS',
  'PERL5LIB',
  'PYTHONPATH',
  'RUBYLIB',
  'SSH_AUTH_SOCK',
  'TELL_KEY',
  'TELL_TOKEN',
]);

/**
 * Environment name suffixes never forwarded (vendor keys, package tokens).
 *
 * Matches `*_API_KEY`, `*_APIKEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, and
 * friends, case-insensitively, so per-vendor keys (`AZURE_OPENAI_APIKEY`)
 * and `CUSTOM_API_KEY` never reach an executed command.
 */
export const SENSITIVE_ENV_SUFFIX =
  /(?:^|_)(?:ACCESS_KEY(?:_ID)?|API_?KEY|AUTH_TOKEN|CREDENTIALS?|PASSWORD|PASSWD|PRIVATE_KEY|SECRET(?:_KEY)?|TOKEN)$/i;

/**
 * Environment names a child command may inherit (the EXEC-1 allowlist).
 *
 * Only these names, `LC_*`/`XDG_*` prefixed names and host-declared
 * passthrough names reach an executed command. Every other name is dropped
 * by construction, so a secret-shaped variable the denylist never named
 * (`CUSTOM_HEADERS`, `AUTH`, `PAT`, `PASS`, `BASH_FUNC_*`, ...) cannot leak
 * through `env` / `printenv` or a shell function import. A name that reads
 * as a secret is still dropped even when the host lists it as passthrough.
 */
export const SAFE_ENV_NAMES: ReadonlySet<string> = new Set([
  'CLICOLOR',
  'CLICOLOR_FORCE',
  'COLORTERM',
  'DISPLAY',
  'EDITOR',
  'FORCE_COLOR',
  'HOME',
  'HOSTNAME',
  'LANG',
  'LANGUAGE',
  'LOGNAME',
  'NO_COLOR',
  'PAGER',
  'PATH',
  'SHELL',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'TZ',
  'USER',
  'VISUAL',
]);

/** Name segments that mark a value as secret material even off the denylist. */
const SECRET_ENV_NAME_SEGMENT =
  /(?:^|_)(?:AUTH|CREDENTIALS?|HEADERS?|KEY|PASSWORD|PASSWD|PASSPHRASE|PASS|PAT|SECRET|TOKEN)(?:_|$)/i;

/**
 * True when an environment name reads as secret material.
 *
 * Covers the EXEC-1 holes the suffix rule misses: `CUSTOM_HEADERS` (an
 * `Authorization` may ride in the JSON), bare `AUTH`/`PAT`/`PASS`, and
 * `BASH_FUNC_*` shell function definitions imported by the child shell.
 *
 * @param name - Environment variable name.
 * @returns Whether the name itself marks the value as a secret.
 */
function is_secret_env_name(name: string): boolean {
  if (/^BASH_FUNC_/i.test(name) || SECRET_ENV_NAME_SEGMENT.test(name)) {
    return true;
  } else {
    return false;
  }
}

/**
 * Shortest secret worth masking in an output.
 *
 * A shorter value would match almost every character and shred the output
 * the model has to read, so such values are dropped instead of masked.
 */
export const EXEC_MIN_SECRET_LENGTH = 4;
/** Min secret length that also gets the encoded and squashed masks. */
const EXEC_ENCODED_MIN_SECRET_LENGTH = 8;
/** Min alphanumeric size of a squashed secret before the whole text is masked. */
const EXEC_SQUASH_MIN_SECRET_LENGTH = 10;
/** Min secret length whose prefix may also mask on its own (EXEC-5). */
const EXEC_PREFIX_MIN_SECRET_LENGTH = 16;
/** Leading chars masked on their own for distinctive long secrets. */
const EXEC_PREFIX_MASK_LENGTH = 8;
/** Longest prefix masked on its own (the minimal-unique-prefix cap). */
const EXEC_PREFIX_MASK_MAX_LENGTH = 16;

/**
 * Removes every non-alphanumeric character from a value.
 *
 * A dump tool can separate the characters of a secret (`od -An -c`). The
 * squashed form keeps the characters in order.
 *
 * @param value - Text to squash.
 * @returns The alphanumeric characters only.
 */
function squash_alphanumeric(value: string): string {
  return value.replace(/[^A-Za-z0-9]/g, '');
}

/**
 * Counts the character classes present in a short value.
 *
 * A distinctive secret prefix mixes classes (letters with digits, or a
 * symbol); a dictionary word prefix stays in one class and must not mask.
 *
 * @param value - Text to classify (a secret prefix).
 * @returns How many of lower/upper/digit/other appear.
 */
function char_class_count(value: string): number {
  let classes = 0;
  if (/[a-z]/.test(value)) {
    classes += 1;
  } else {
    // No lowercase letters.
  }
  if (/[A-Z]/.test(value)) {
    classes += 1;
  } else {
    // No uppercase letters.
  }
  if (/[0-9]/.test(value)) {
    classes += 1;
  } else {
    // No digits.
  }
  if (/[^A-Za-z0-9]/.test(value)) {
    classes += 1;
  } else {
    // No symbols.
  }
  return classes;
}

/**
 * Keeps only the characters at one index parity of a value.
 *
 * A secret dumped with one junk character between each of its characters
 * (`CxAxN…`) becomes contiguous in one parity view. Callers downsample the
 * raw text and squash each view: squashing first would collapse parity
 * around the secret's own non-alphanumeric characters.
 *
 * @param value - Raw text to downsample.
 * @param parity - 0 for even indexes, 1 for odd indexes.
 * @returns The characters at that parity, in order.
 */
/**
 * Counts the leading characters two values share.
 *
 * In sorted order only the neighbours bound how long a prefix must be to
 * identify one secret (longest common neighbour prefix + 1).
 *
 * @param first - First value to compare.
 * @param second - Second value to compare.
 * @returns The shared leading character count.
 */
function common_prefix_length(first: string, second: string): number {
  const limit = Math.min(first.length, second.length);
  let at = 0;
  while (at < limit && first.charAt(at) === second.charAt(at)) {
    at += 1;
  }
  return at;
}

function chars_at_parity(value: string, parity: 0 | 1): string {
  let out = '';
  for (let at = parity; at < value.length; at += 2) {
    out += value.charAt(at);
  }
  return out;
}

/**
 * Builds the encoded forms of one secret value.
 *
 * The forms cover base64 (padded and unpadded), base64url and hexadecimal
 * (lower and upper). An encoder can emit any of these forms.
 *
 * @param secret - Raw secret value.
 * @returns Encoded forms that differ from the raw value (deduplicated).
 */
function encoded_secret_forms(secret: string): string[] {
  const forms: string[] = [];
  const add = (candidate: string): void => {
    if (candidate !== secret && candidate.length > 0 && !forms.includes(candidate)) {
      forms.push(candidate);
    } else {
      // Duplicate or empty form — skip it.
    }
  };
  const base64 = Buffer.from(secret, 'utf8').toString('base64');
  add(base64);
  add(base64.replace(/=+$/, ''));
  add(base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  const hex = Buffer.from(secret, 'utf8').toString('hex');
  add(hex);
  add(hex.toUpperCase());
  return forms;
}

/**
 * True when a URL-shaped value carries inline credentials.
 *
 * `postgres://user:password@host/db` is a credential, not just an address.
 *
 * @param value - Candidate environment value.
 * @returns Whether the value embeds user/password credentials.
 */
function has_inline_credentials(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]*@/i.test(value);
}

/**
 * True when an environment entry must never reach a child process.
 *
 * @param name - Environment variable name.
 * @param value - Environment variable value.
 * @returns Whether the entry is sensitive.
 */
function is_sensitive_env(name: string, value: string): boolean {
  if (SENSITIVE_ENV_NAMES.has(name) || SENSITIVE_ENV_SUFFIX.test(name)) {
    return true;
  } else if (/_URL$/i.test(name) && has_inline_credentials(value)) {
    return true;
  } else {
    return false;
  }
}

/**
 * True when an entry must never reach a child, on either rule.
 *
 * The denylist rule (`is_sensitive_env`) and the secret-shaped name rule
 * (`is_secret_env_name`) both win over the allowlist and over an explicit
 * passthrough declaration: a host can pass a plain setting through, never
 * a credential.
 *
 * @param name - Environment variable name.
 * @param value - Environment variable value.
 * @returns Whether the entry is secret material.
 */
function is_env_secret(name: string, value: string): boolean {
  if (is_sensitive_env(name, value) || is_secret_env_name(name)) {
    return true;
  } else {
    return false;
  }
}

/**
 * True when an environment name is on the child allowlist.
 *
 * @param name - Environment variable name.
 * @param passthrough - Extra names the host declared explicitly.
 * @returns Whether the name may reach a child process.
 */
function is_safe_env_name(name: string, passthrough: ReadonlySet<string>): boolean {
  if (SAFE_ENV_NAMES.has(name) || name.startsWith('LC_') || name.startsWith('XDG_') || passthrough.has(name)) {
    return true;
  } else {
    return false;
  }
}

/** Defaults injected into every `create_node_executor` command. */
export type NodeExecutorDefaults = {
  /** Override shell (defaults to `EXEC_SHELL`). */
  shell?: string;
  /** Fallback working directory (defaults to `process.cwd()`). */
  cwd?: string;
  /** Fallback timeout in milliseconds. */
  timeout_ms?: number;
  /** Fallback output cap in bytes. */
  max_output_bytes?: number;
  /** Extra environment merged under `options.env` before scrubbing. */
  env?: Record<string, string>;
  /**
   * Extra environment names allowed through the allowlist (EXEC-1).
   * A name that reads as a secret is still dropped; passthrough never
   * overrides the secret rule.
   */
  env_passthrough?: readonly string[];
  /**
   * Cgroup v2 root for the best-effort membership kill (defaults to
   * `/sys/fs/cgroup`). Hosts with a delegated subtree point this at it;
   * tests point it at a fake root to exercise the plumbing.
   */
  cgroup_root?: string;
  /**
   * Opt out of the subreaper launcher (default on when python3+prctl is
   * available). With it, double-fork daemons reparent to the leader shell
   * and the tree kill reaches them even without a cgroup.
   */
  subreaper?: boolean;
};

/**
 * Returns a scrubbed environment for a child process (EXEC-1 allowlist).
 *
 * Only `SAFE_ENV_NAMES`, `LC_*`/`XDG_*` prefixed names and the host-declared
 * `passthrough` names survive; everything else is dropped by construction,
 * so an arbitrary inherited variable never reaches the child. A name that
 * reads as a secret (`is_env_secret`) is dropped even when passthrough asks
 * for it, and entries with `undefined` values are dropped too.
 *
 * @param env - Candidate environment (usually `process.env` merged with options).
 * @param passthrough - Extra plain names the host allows through (default none).
 * @returns The sanitized environment forwarded to `spawn`.
 */
export function sanitize_exec_env(
  env: Record<string, string | undefined>,
  passthrough: readonly string[] = [],
): Record<string, string> {
  const allowed_extra = new Set(passthrough);
  const sanitized: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) {
    } else if (is_env_secret(name, value)) {
    } else if (is_safe_env_name(name, allowed_extra)) {
      sanitized[name] = value;
    } else {
      // Off the allowlist — the child does not inherit this variable.
    }
  }
  return sanitized;
}

/**
 * Resolves a working directory to its real path, fail-closed.
 *
 * @param cwd - Candidate directory (defaults to `process.cwd()`).
 * @returns The canonical absolute directory.
 * @throws When the directory is missing or its realpath cannot be proven.
 */
export function resolve_exec_cwd(cwd?: string): string {
  const candidate = cwd ?? process.cwd();
  const resolved = path.resolve(candidate);
  try {
    const stats = fs.statSync(resolved);
    if (stats.isDirectory()) {
      return fs.realpathSync(resolved);
    } else {
      throw new Error(`exec cwd is not a directory: ${candidate}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('exec cwd is not a directory')) {
      throw error;
    } else {
      throw new Error(`exec cwd is unusable: ${candidate}`);
    }
  }
}

/** Most secret values kept as redaction candidates (LIM-2 cap). */
export const EXEC_REDACT_MAX_SECRETS = 2048;
/** Most literal/squashed masks kept after encoded-form expansion (LIM-2 cap). */
export const EXEC_REDACT_MAX_MASKS = 8192;

/** One Aho-Corasick automaton node (transition, failure link, pattern ids). */
type AhoNode = {
  next: Map<string, number>;
  fail: number;
  out: number[];
};

/**
 * Builds one Aho-Corasick automaton over the patterns (LIM-2).
 *
 * A single left-to-right scan then finds every pattern in O(text) time, so
 * redaction no longer costs one pass per mask. Failure links are completed
 * with breadth-first search and each node inherits the pattern ids of its
 * failure target, so a scan only checks the node it lands on.
 *
 * @param patterns - Patterns to find (duplicates already removed by the caller).
 * @returns The automaton nodes; node 0 is the root.
 */
function build_aho_corasick(patterns: readonly string[]): AhoNode[] {
  const nodes: AhoNode[] = [{ next: new Map(), fail: 0, out: [] }];
  patterns.forEach((pattern, pattern_id) => {
    let node = 0;
    for (let at = 0; at < pattern.length; at += 1) {
      const ch = pattern.charAt(at);
      let child = nodes[node]?.next.get(ch);
      if (child === undefined) {
        child = nodes.length;
        nodes[node]?.next.set(ch, child);
        nodes.push({ next: new Map(), fail: 0, out: [] });
      } else {
        // Existing edge — descend it.
      }
      node = child;
    }
    nodes[node]?.out.push(pattern_id);
  });
  const queue: number[] = [];
  for (const child of nodes[0]?.next.values() ?? []) {
    queue.push(child);
  }
  for (let head = 0; head < queue.length; head += 1) {
    const node_id = queue[head] ?? 0;
    const node = nodes[node_id];
    if (node === undefined) {
      // Queue ids always come from the trie — no node can be missing.
    } else {
      for (const [ch, child_id] of node.next) {
        let link = node.fail;
        while (link !== 0 && nodes[link]?.next.get(ch) === undefined) {
          link = nodes[link]?.fail ?? 0;
        }
        const linked = nodes[link]?.next.get(ch);
        const child_node = nodes[child_id];
        if (child_node !== undefined) {
          child_node.fail = linked !== undefined && linked !== child_id ? linked : 0;
          child_node.out.push(...(nodes[child_node.fail]?.out ?? []));
        }
        queue.push(child_id);
      }
    }
  }
  return nodes;
}

/**
 * Finds the non-overlapping matches of one automaton in one text.
 *
 * Only the longest match ending at each position is kept, then matches are
 * taken leftmost first (longest first on a shared start) without overlap.
 * The result holds at most one match per text position, so a pathological
 * pattern set cannot force a quadratic match list.
 *
 * @param nodes - Automaton from `build_aho_corasick`.
 * @param patterns - Patterns the automaton indexes.
 * @param text - Text to scan.
 * @returns Selected matches as `[start, length]` pairs, leftmost first.
 */
function aho_matches(
  nodes: readonly AhoNode[],
  patterns: readonly string[],
  text: string,
): Array<readonly [number, number]> {
  const longest_at_end: Array<readonly [number, number]> = [];
  let node = 0;
  for (let at = 0; at < text.length; at += 1) {
    const ch = text.charAt(at);
    while (node !== 0 && nodes[node]?.next.get(ch) === undefined) {
      node = nodes[node]?.fail ?? 0;
    }
    node = nodes[node]?.next.get(ch) ?? 0;
    let longest = 0;
    for (const pattern_id of nodes[node]?.out ?? []) {
      longest = Math.max(longest, patterns[pattern_id]?.length ?? 0);
    }
    if (longest > 0) {
      longest_at_end.push([at - longest + 1, longest]);
    } else {
      // No pattern ends here.
    }
  }
  longest_at_end.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const selected: Array<readonly [number, number]> = [];
  let cursor = 0;
  for (const [start, length] of longest_at_end) {
    if (start >= cursor) {
      selected.push([start, length]);
      cursor = start + length;
    } else {
      // Overlaps a match already taken — skip it.
    }
  }
  return selected;
}

/**
 * Replaces every selected match span with the redaction marker.
 *
 * @param text - Text holding the matches.
 * @param matches - Non-overlapping `[start, length]` pairs, leftmost first.
 * @returns The text with each match span replaced by `EXEC_REDACTED_MARKER`.
 */
function apply_redaction_matches(text: string, matches: ReadonlyArray<readonly [number, number]>): string {
  let out = '';
  let cursor = 0;
  for (const [start, length] of matches) {
    out += text.slice(cursor, start) + EXEC_REDACTED_MARKER;
    cursor = start + length;
  }
  return out + text.slice(cursor);
}

/**
 * Creates a redactor masking known secret values.
 *
 * Each secret value found verbatim in a script or output is replaced with
 * `EXEC_REDACTED_MARKER`. Values shorter than `EXEC_MIN_SECRET_LENGTH` are
 * ignored: masking them would replace almost every character and destroy the
 * output. A value of `EXEC_ENCODED_MIN_SECRET_LENGTH` or more also masks its
 * base64 and hexadecimal forms. A long secret also masks its shortest
 * distinctive prefix alone (8 to 16 chars, two or more character classes,
 * identifying only that secret), for truncated displays. If the text holds a squashed copy
 * of a longer secret or of one of its encoded forms, the redactor masks the
 * whole text; `od -An -c`, line-wrapped base64 and space-separated hex emit
 * those forms. One junk character between each secret character also masks
 * whole: parity downsampling of the squashed text makes it contiguous.
 * Variable-gap interleaving stays a documented residual.
 * Candidate volume is capped at `EXEC_REDACT_MAX_SECRETS` /
 * `EXEC_REDACT_MAX_MASKS` in caller order, so hosts keep their priority
 * (environment and config secrets before file-scan values), and matching
 * runs in one Aho-Corasick pass per text, so cost stays linear in the
 * output (LIM-2).
 * Non-secret content is preserved.
 *
 * @param secrets - Secret values to mask (empty or too short entries are ignored).
 * @returns A `Redactor` for the runtime redaction boundary.
 */
export function create_secret_redactor(secrets: readonly string[]): Redactor {
  const seen = new Set<string>();
  const values: string[] = [];
  for (const secret of secrets) {
    if (secret.length >= EXEC_MIN_SECRET_LENGTH && !seen.has(secret)) {
      seen.add(secret);
      values.push(secret);
    } else {
      // Too short or a duplicate — one copy is enough.
    }
  }
  const kept = values.slice(0, EXEC_REDACT_MAX_SECRETS);
  // Minimal prefix length identifying exactly one kept secret: in sorted
  // order only the neighbours bound uniqueness (longest common prefix + 1).
  // A shared family head (`sk-proj-…`) needs one more char per sibling rank;
  // past the cap the head stays unmasked (it appears in ordinary output).
  const sorted_secrets = [...kept].sort();
  const unique_prefix_len = new Map<string, number>();
  for (let at = 0; at < sorted_secrets.length; at += 1) {
    const secret = sorted_secrets[at] ?? '';
    const before = at > 0 ? common_prefix_length(secret, sorted_secrets[at - 1] ?? '') : 0;
    const after = at < sorted_secrets.length - 1 ? common_prefix_length(secret, sorted_secrets[at + 1] ?? '') : 0;
    unique_prefix_len.set(secret, Math.max(before, after) + 1);
  }
  const mask_set = new Set<string>();
  const squashed_set = new Set<string>();
  for (const secret of kept) {
    mask_set.add(secret);
    if (secret.length >= EXEC_PREFIX_MIN_SECRET_LENGTH) {
      const unique_len = unique_prefix_len.get(secret) ?? EXEC_PREFIX_MASK_LENGTH;
      if (unique_len <= EXEC_PREFIX_MASK_MAX_LENGTH && unique_len < secret.length) {
        const prefix = secret.slice(0, Math.max(unique_len, EXEC_PREFIX_MASK_LENGTH));
        if (char_class_count(prefix) >= 2) {
          // Distinctive truncated display (`sk-proj-A…`): mask the leaked head.
          mask_set.add(prefix);
        } else {
          // Dictionary-like prefix — masking it shreds ordinary text.
        }
      } else {
        // No prefix up to the cap identifies only this secret.
      }
    } else {
      // Short value — no prefix mask.
    }
    if (secret.length >= EXEC_ENCODED_MIN_SECRET_LENGTH) {
      for (const form of encoded_secret_forms(secret)) {
        mask_set.add(form);
        const flat_form = squash_alphanumeric(form);
        if (flat_form.length >= EXEC_SQUASH_MIN_SECRET_LENGTH) {
          squashed_set.add(flat_form);
        } else {
          // Short squashed form — no whole-text mask from it.
        }
      }
      const flat = squash_alphanumeric(secret);
      if (flat.length >= EXEC_SQUASH_MIN_SECRET_LENGTH) {
        squashed_set.add(flat);
      } else {
        // Short squashed form — no whole-text mask from it.
      }
    } else {
      // Short value — literal masking only.
    }
  }
  const masks = [...mask_set].slice(0, EXEC_REDACT_MAX_MASKS);
  const squashed = [...squashed_set].slice(0, EXEC_REDACT_MAX_MASKS);
  const mask_automaton = masks.length > 0 ? build_aho_corasick(masks) : null;
  const squashed_automaton = squashed.length > 0 ? build_aho_corasick(squashed) : null;
  return (value: string): string => {
    let redacted = value;
    if (mask_automaton !== null) {
      const found = aho_matches(mask_automaton, masks, redacted);
      if (found.length > 0) {
        redacted = apply_redaction_matches(redacted, found);
      } else {
        // No literal or encoded form present.
      }
    } else {
      // No masks — nothing to replace literally.
    }
    if (squashed_automaton !== null) {
      const flat = squash_alphanumeric(redacted);
      const flat_no_hex_prefix = flat.replace(/0x/gi, '');
      if (
        aho_matches(squashed_automaton, squashed, flat).length > 0 ||
        (flat_no_hex_prefix !== flat && aho_matches(squashed_automaton, squashed, flat_no_hex_prefix).length > 0) ||
        aho_matches(squashed_automaton, squashed, squash_alphanumeric(chars_at_parity(redacted, 0))).length > 0 ||
        aho_matches(squashed_automaton, squashed, squash_alphanumeric(chars_at_parity(redacted, 1))).length > 0
      ) {
        return EXEC_REDACTED_MARKER;
      } else {
        // No spaced or reformatted copy of this secret.
      }
    } else {
      // No squashed forms — no whole-text mask.
    }
    return redacted;
  };
}

/**
 * Collects secret values from an environment record for redaction.
 *
 * Any variable whose name reads as secret material (`is_env_secret`) with a
 * non-empty value becomes a redaction source. A merely off-allowlist plain
 * variable is dropped from the child but never harvested, so its value
 * cannot shred unrelated output.
 *
 * @param env - Environment record to harvest secrets from.
 * @returns The secret values worth redacting.
 */
export function collect_exec_secrets(env: Record<string, string | undefined>): string[] {
  const secrets: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value === '') {
    } else if (is_env_secret(name, value)) {
      secrets.push(value);
    } else {
      // Non-secret variable — never used as a redaction source.
    }
  }
  return secrets;
}

/** Max sensitive files scanned in the workspace for redaction sources. */
export const SENSITIVE_SCAN_MAX_FILES = 64;
/** Max bytes read from one sensitive file for redaction sources. */
export const SENSITIVE_SCAN_MAX_BYTES = 64 * 1024;
/** Max directory depth walked by the sensitive-file scan. */
export const SENSITIVE_SCAN_MAX_DEPTH = 3;
/** Directories never descended into by the sensitive-file scan. */
const SENSITIVE_SCAN_SKIP_DIRS: ReadonlySet<string> = new Set(['node_modules', 'dist', '.git']);
/** Longest single line kept as a secret candidate. */
const SENSITIVE_SCAN_MAX_LINE = 512;
/** Min length for a value whose key name does not look sensitive (avoid masking `true`/`3000`). */
const SENSITIVE_SCAN_PLAIN_VALUE_MIN = 12;
/** Min length for a standalone line in a key file (PEM body, raw key). */
const SENSITIVE_SCAN_LINE_MIN = 8;

/**
 * Extracts the secret-looking values from one sensitive file's text.
 *
 * `KEY=value` lines contribute the value (quotes stripped) when the key name
 * looks sensitive or the value is long; other lines contribute themselves
 * when they look like payload (key material, tokens) and not like a PEM
 * header or a comment. Values shorter than `EXEC_MIN_SECRET_LENGTH` are
 * skipped by `create_secret_redactor`.
 *
 * @param text - File content (already byte-capped).
 * @returns The candidate secret strings.
 */
function extract_file_secret_values(text: string): string[] {
  const values: string[] = [];
  for (const raw_line of text.split(/\r?\n/)) {
    const line = raw_line.trim();
    if (line === '' || line.startsWith('#')) {
      // Blank line or comment — no candidate value.
    } else {
      const equals = line.indexOf('=');
      if (equals !== -1) {
        const key = line.slice(0, equals).trim();
        const value = line
          .slice(equals + 1)
          .trim()
          .replace(/^['"]|['"]$/g, '');
        // A sensitive-named key (API_KEY, TOKEN, SECRET, PASSWORD, URL with
        // inline credentials) keeps its short value; other keys need a
        // long/unusual value before it is treated as a secret, so `true`,
        // `development` or `3000` are not shredded out of every output.
        if (value !== '' && (is_sensitive_env(key, value) || value.length >= SENSITIVE_SCAN_PLAIN_VALUE_MIN)) {
          values.push(value);
        }
      } else if (
        line.length >= SENSITIVE_SCAN_LINE_MIN &&
        line.length <= SENSITIVE_SCAN_MAX_LINE &&
        !line.startsWith('-----')
      ) {
        values.push(line);
      }
    }
  }
  return values;
}

/**
 * Collects secrets from credential-named files under a workspace.
 *
 * A command can reach `.env`/keys through shell globs or recursive scans even
 * when the literal name never appears in the script (the lexical rules are a
 * speed bump). Masking the file contents in the output the model receives is
 * the second line: the executor boundary redacts these values the same way it
 * redacts provider keys. Bounded (depth 3, 64 files, 64 KiB each), skips
 * symlinks and `node_modules`/`dist`/`.git`, and never follows the network.
 *
 * @param cwd - Workspace root to scan.
 * @returns The candidate secret values (deduplicated).
 */
export function collect_sensitive_file_secrets(cwd: string): string[] {
  const base = path.resolve(cwd);
  const secrets = new Set<string>();
  let files = 0;

  const scan_dir = (dir: string, depth: number): void => {
    if (depth > SENSITIVE_SCAN_MAX_DEPTH || files >= SENSITIVE_SCAN_MAX_FILES) {
      return;
    } else {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (files >= SENSITIVE_SCAN_MAX_FILES) {
          return;
        } else if (entry.isSymbolicLink()) {
          // Never follow links: the scan must not escape the workspace.
        } else if (entry.isDirectory()) {
          if (!SENSITIVE_SCAN_SKIP_DIRS.has(entry.name)) {
            scan_dir(path.join(dir, entry.name), depth + 1);
          }
        } else if (entry.isFile()) {
          const full = path.join(dir, entry.name);
          const rel = path.relative(base, full);
          if (is_sensitive_rel_path(rel)) {
            try {
              const fd = fs.openSync(full, 'r');
              try {
                const buffer = Buffer.alloc(SENSITIVE_SCAN_MAX_BYTES);
                const read = fs.readSync(fd, buffer, 0, SENSITIVE_SCAN_MAX_BYTES, null);
                for (const value of extract_file_secret_values(buffer.subarray(0, read).toString('utf8'))) {
                  secrets.add(value);
                }
                files += 1;
              } finally {
                fs.closeSync(fd);
              }
            } catch {
              // Unreadable file: skip it, the run continues.
            }
          }
        }
      }
    }
  };

  scan_dir(base, 0);
  return [...secrets];
}

/**
 * Cuts a text to a UTF-8 byte budget without splitting a character.
 *
 * The exec cap is counted in bytes, so the cut must be too — slicing by
 * characters would deliver up to four times the budget for multi-byte text.
 *
 * @param text - Text to cut.
 * @param max_bytes - Byte budget.
 * @returns The cut text.
 */
function cut_to_bytes(text: string, max_bytes: number): string {
  if (max_bytes <= 0) {
    return '';
  }
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= max_bytes) {
    return text;
  }
  let end = max_bytes;
  while (end > 0 && ((buffer[end - 1] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > 0 && ((buffer[end - 1] ?? 0) & 0xc0) === 0xc0) {
    end -= 1;
  }
  return buffer.subarray(0, end).toString('utf8');
}

/** Max descendants collected for a tree kill (bounds the `/proc` scan). */
const EXEC_TREE_KILL_MAX = 512;

/** Unified cgroup v2 root (presence of `cgroup.controllers` marks v2). */
const CGROUP_ROOT = '/sys/fs/cgroup';

/**
 * Cached cgroup probe results per root (`null` = the host cannot create
 * cgroups there and the tree/group kill below is the path).
 */
const cgroup_root_cache = new Map<string, string | null>();

/**
 * Collects descendant pids of a leader from `/proc` (deepest first).
 *
 * A `setsid` escapee keeps its `ppid` pointing at the leader shell, so the
 * tree walk reaches what a process-group kill misses. A double-fork daemon
 * reparents to init and escapes the walk — only the cgroup kill covers it.
 * Non-Linux hosts (no `/proc`) collect nothing and keep the group kill.
 *
 * @param root_pid - Group leader pid to walk from.
 * @returns Descendant pids, deepest first (`SIGTERM`/`SIGKILL` order).
 */
function descendant_pids(root_pid: number): number[] {
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return [];
  }
  const children_of = new Map<number, number[]>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      // Not a pid directory — skip it.
    } else {
      try {
        const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
        // `comm` may contain spaces and parens: fields restart after the
        // last `)` as `state ppid pgrp ...`.
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const ppid = Number(fields[1]);
        if (Number.isInteger(ppid)) {
          const siblings = children_of.get(ppid) ?? [];
          siblings.push(Number(entry));
          children_of.set(ppid, siblings);
        } else {
          // Unparseable stat — the entry contributes no edge.
        }
      } catch {
        // Exited during the scan — no edge to add.
      }
    }
  }
  const collected: number[] = [];
  const queue = [root_pid];
  while (queue.length > 0 && collected.length < EXEC_TREE_KILL_MAX) {
    const current = queue.shift() ?? root_pid;
    for (const child of children_of.get(current) ?? []) {
      collected.push(child);
      queue.push(child);
    }
  }
  return collected.reverse();
}

/**
 * Sends one signal to every descendant (deepest first), then the group.
 *
 * @param pid - Process id of the group leader.
 * @param signal - Signal to send (`SIGTERM` first pass, `SIGKILL` late pass).
 */
function signal_process_tree(pid: number | undefined, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (pid === undefined) {
    return;
  } else {
    for (const target of descendant_pids(pid)) {
      try {
        process.kill(target, signal);
      } catch {
        // Already exited — the next target still gets its signal.
      }
    }
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        // Already exited — nothing to kill.
      }
    }
  }
}

/**
 * Kills a spawned process group (detached `spawn`), then the leader.
 *
 * @param pid - Process id of the group leader.
 */
function kill_process_group(pid: number | undefined): void {
  signal_process_tree(pid, 'SIGTERM');
}

/**
 * Probes whether this host lets the process create cgroups (once per root).
 *
 * @param root - Cgroup root to probe (host default or an injected subtree).
 * @returns The cgroup root when writable, else `null` (tree/group path).
 */
function resolve_cgroup_root(root: string): string | null {
  const cached = cgroup_root_cache.get(root);
  if (cached !== undefined) {
    return cached;
  } else {
    let probed: string | null = null;
    try {
      if (!fs.existsSync(path.join(root, 'cgroup.controllers'))) {
        // Not a unified v2 hierarchy — no cgroup path on this host.
      } else {
        const probe_dir = path.join(root, `.tell-exec-probe-${process.pid}`);
        fs.mkdirSync(probe_dir);
        fs.rmdirSync(probe_dir);
        probed = root;
      }
    } catch {
      // Unwritable cgroupfs (container, non-delegated root) — stay cached off.
    }
    cgroup_root_cache.set(root, probed);
    return probed;
  }
}

/**
 * Moves one spawned leader into its own cgroup (membership survives fork,
 * `setsid` and double-fork, so a later `cgroup.kill` reaches every member).
 *
 * @param pid - Process id of the spawned leader.
 * @param cgroup_root - Cgroup root chosen by the host (defaults to the host root).
 * @returns The cgroup dir, or `null` when cgroups are unavailable.
 */
function join_exec_cgroup(pid: number, cgroup_root: string): string | null {
  const root = resolve_cgroup_root(cgroup_root);
  if (root === null) {
    return null;
  } else {
    const dir = path.join(root, `tell-exec-${pid}`);
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'cgroup.procs'), `${pid}\n`);
      return dir;
    } catch {
      try {
        fs.rmdirSync(dir);
      } catch {
        // Never created or already busy — no cgroup to hand back.
      }
      return null;
    }
  }
}

/**
 * Kills every member of one exec cgroup and removes the empty dir.
 *
 * @param dir - Cgroup dir created by `join_exec_cgroup`.
 */
function kill_exec_cgroup(dir: string): void {
  try {
    fs.writeFileSync(path.join(dir, 'cgroup.kill'), '1\n');
  } catch {
    // Already gone or emptied — the tree/group signals still run.
  }
  try {
    fs.rmdirSync(dir);
  } catch {
    // Busy while members die — the run cleanup retries the removal.
  }
}

/** Python binary probed for the subreaper launcher. */
const SUBREAPER_PYTHON = 'python3';

/**
 * Launcher that marks the leader a child subreaper, then execs the shell.
 *
 * `PR_SET_CHILD_SUBREAPER` (36) survives the exec and keeps the pid, so the
 * spawned process IS the leader shell — but orphaned descendants reparent
 * to it instead of init, and the `/proc` tree kill reaches double-fork
 * daemons that a cgroup-less host would otherwise lose.
 */
const SUBREAPER_LAUNCHER = [
  'import ctypes, os, sys',
  'try:',
  '    libc = ctypes.CDLL("libc.so.6", use_errno=True)',
  'except OSError:',
  '    libc = ctypes.CDLL(None, use_errno=True)',
  'libc.prctl(36, 1, 0, 0, 0)',
  'os.execvp(sys.argv[1], sys.argv[1:])',
].join('\n');

/** Cached subreaper probe result (`undefined` = not probed yet). */
let subreaper_probe_cache: boolean | undefined;

/**
 * Probes whether python3+prctl can mark a child subreaper (once, cached).
 *
 * @returns True when the launcher layer is available on this host.
 */
function subreaper_available(): boolean {
  if (subreaper_probe_cache !== undefined) {
    return subreaper_probe_cache;
  } else {
    try {
      const probe = spawnSync(
        SUBREAPER_PYTHON,
        ['-c', 'import ctypes; ctypes.CDLL("libc.so.6", use_errno=True).prctl(36, 1, 0, 0, 0)'],
        { timeout: 2_000, stdio: 'ignore' },
      );
      subreaper_probe_cache = probe.status === 0;
    } catch {
      // No python3 (or no prctl) — the direct spawn below is the path.
      subreaper_probe_cache = false;
    }
    return subreaper_probe_cache;
  }
}

/** Inputs for the internal shell runner (grouped to stay within param limits). */
type ShellRunInput = {
  /** Approved script (the caller already authorized it). */
  script: string;
  /** Explicit shell binary. */
  shell: string;
  /** Canonical working directory. */
  cwd: string;
  /** Already sanitized environment. */
  env: Record<string, string>;
  /** Timeout budget in milliseconds. */
  timeout_ms: number;
  /** Combined stdout/stderr cap in bytes. */
  max_output_bytes: number;
  /** Structural cancellation token. */
  token?: CancellationToken;
  /** Cgroup root chosen by the host (defaults to the host root). */
  cgroup_root?: string;
  /** False opts out of the subreaper launcher layer. */
  subreaper?: boolean;
};

/**
 * Runs one script through the explicit shell with caps and cancellation.
 *
 * @param input - Script, shell, cwd, env, caps and token in one object.
 * @returns The raw process result (redaction happens at the runtime boundary).
 */
function run_shell_process(input: ShellRunInput): Promise<ExecutorResult> {
  const { script, shell, cwd, env, timeout_ms, max_output_bytes, token, cgroup_root, subreaper } = input;
  return new Promise<ExecutorResult>((resolve, reject) => {
    // Subreaper layer: python3 marks the leader, then execs the shell in
    // the same pid — identical spawn contract, better kill reach.
    const use_subreaper = subreaper !== false && subreaper_available();
    const child = use_subreaper
      ? spawn(SUBREAPER_PYTHON, ['-c', SUBREAPER_LAUNCHER, shell, '-c', script], {
          cwd,
          env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      : spawn(shell, ['-c', script], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    // Best-effort cgroup membership: when the host allows it, a later
    // `cgroup.kill` reaches even `setsid`/double-fork escapees.
    const cgroup_dir = child.pid !== undefined ? join_exec_cgroup(child.pid, cgroup_root ?? CGROUP_ROOT) : null;
    let stdout = '';
    let stderr = '';
    let stdout_bytes = 0;
    let stderr_bytes = 0;
    // One decoder per stream (EXEC-4): a multi-byte character split across
    // pipe chunks is held until its remaining bytes arrive, instead of
    // becoming replacement characters that also break redaction matching.
    const stdout_decoder = new StringDecoder('utf8');
    const stderr_decoder = new StringDecoder('utf8');
    let settled = false;
    let timed_out = false;
    const kill_ctrl = new AbortController();

    const finish = (result: ExecutorResult): void => {
      if (settled) {
        return;
      } else {
        settled = true;
        cleanup();
        resolve(result);
      }
    };

    const fail = (error: Error): void => {
      if (settled) {
        return;
      } else {
        settled = true;
        cleanup();
        reject(error);
      }
    };

    const cleanup = (): void => {
      clearTimeout(timeout);
      unsubscribe_cancel();
      if (cgroup_dir !== null) {
        try {
          fs.rmdirSync(cgroup_dir);
        } catch {
          // Busy or already removed by the kill path — nothing to retry here.
        }
      } else {
        // No cgroup on this path — nothing to remove.
      }
    };

    const stop_tree = (): void => {
      if (cgroup_dir !== null) {
        kill_exec_cgroup(cgroup_dir);
      } else {
        // No cgroup on this host — the tree/group kill below is the path.
      }
      kill_process_group(child.pid);
    };

    const kill_late = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      } else {
        if (cgroup_dir !== null) {
          kill_exec_cgroup(cgroup_dir);
        } else {
          // No cgroup on this host — the tree SIGKILL below is the path.
        }
        signal_process_tree(child.pid, 'SIGKILL');
      }
    };

    const arm_kill_late = (): void => {
      if (kill_ctrl.signal.aborted) {
        return;
      }
      void delay(EXEC_KILL_GRACE_MS, kill_ctrl.signal).then(kill_late, () => {
        // Aborted in cleanup — the process already settled, nothing to force.
      });
    };

    const stop_collecting = (): void => {
      child.stdout?.removeAllListeners('data');
      child.stderr?.removeAllListeners('data');
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    /** Appends any decoder-held tail (a character split at stream end). */
    const flush_decoders = (): void => {
      const stdout_tail = stdout_decoder.end();
      const stderr_tail = stderr_decoder.end();
      if (stdout_tail !== '') {
        stdout += stdout_tail;
      } else {
        // No held stdout bytes.
      }
      if (stderr_tail !== '') {
        stderr += stderr_tail;
      } else {
        // No held stderr bytes.
      }
    };

    const on_bytes = (chunk: Buffer, kind: 'stdout' | 'stderr'): void => {
      const text = kind === 'stdout' ? stdout_decoder.write(chunk) : stderr_decoder.write(chunk);
      if (kind === 'stdout') {
        stdout_bytes += chunk.length;
        stdout += text;
      } else {
        stderr_bytes += chunk.length;
        stderr += text;
      }
      if (stdout_bytes + stderr_bytes > max_output_bytes) {
        stop_tree();
        arm_kill_late();
        flush_decoders();
        const truncated = cut_to_bytes(`${stdout}\n${stderr}`, max_output_bytes);
        stop_collecting();
        finish({ stdout: truncated, stderr: `output exceeded ${max_output_bytes} bytes`, exit_code: 1 });
      } else {
        // Within budget — keep collecting.
      }
    };

    const timeout = setTimeout(
      () => {
        timed_out = true;
        stop_tree();
        arm_kill_late();
        stop_collecting();
        flush_decoders();
        finish({
          stdout,
          stderr: format_timeout_message(script, timeout_ms),
          exit_code: EXEC_TIMEOUT_EXIT_CODE,
        });
      },
      Math.max(1, Math.floor(timeout_ms)),
    );

    const unsubscribe_cancel: () => void =
      token?.on_cancel(() => {
        stop_tree();
        arm_kill_late();
        stop_collecting();
        fail(new Error('cancelled'));
      }) ?? (() => {});

    if (token?.cancelled === true) {
      fail(new Error('cancelled'));
    } else {
      child.stdout?.on('data', (chunk: Buffer) => on_bytes(chunk, 'stdout'));
      child.stderr?.on('data', (chunk: Buffer) => on_bytes(chunk, 'stderr'));
      child.on('error', (error: Error) => {
        fail(error);
      });
      child.on('close', (code: number | null) => {
        // shortcut: the child is dead, so a pending grace kill is pointless —
        // disarm it here instead of holding the loop until it fires.
        kill_ctrl.abort();
        if (timed_out) {
          return;
        } else if (code === null) {
          flush_decoders();
          finish({ stdout, stderr, exit_code: EXEC_CANCELLED_EXIT_CODE });
        } else {
          flush_decoders();
          finish({ stdout, stderr, exit_code: code });
        }
      });
    }
  });
}

/**
 * Creates the Node command executor (the runtime `CommandExecutor` port).
 *
 * The executor runs the approved script through the explicit shell in the
 * canonical cwd, with timeout, output cap, process-group kill, structural
 * cancellation and a scrubbed environment. Raw `stdout`/`stderr` are
 * returned untouched here — the single redaction boundary in
 * `createTellRuntime` masks them immediately after, before feedback,
 * callbacks, logs, context, cache, `TellResult` or JSON.
 *
 * @param defaults - Fallback shell/cwd/timeout/cap/env (options win per call).
 * @returns A `CommandExecutor` for `create_core_runtime`/`createTellRuntime`.
 */
export function create_node_executor(defaults: NodeExecutorDefaults = {}): CommandExecutor {
  return async (options: ExecutorOptions): Promise<ExecutorResult> => {
    const shell = defaults.shell ?? EXEC_SHELL;
    const cwd = resolve_exec_cwd(options.cwd ?? defaults.cwd);
    const timeout_ms = options.timeout_ms ?? defaults.timeout_ms ?? EXEC_DEFAULT_TIMEOUT_MS;
    const max_output_bytes = options.max_output_bytes ?? defaults.max_output_bytes ?? EXEC_MAX_OUTPUT_BYTES;
    const merged: Record<string, string | undefined> = {
      ...process.env,
      ...(defaults.env ?? {}),
      ...(options.env ?? {}),
    };
    const env = sanitize_exec_env(merged, defaults.env_passthrough ?? []);
    if (options.cancellation?.cancelled === true) {
      throw new Error('cancelled');
    } else {
      return run_shell_process({
        script: options.script,
        shell,
        cwd,
        env,
        timeout_ms,
        max_output_bytes,
        ...(options.cancellation !== undefined ? { token: options.cancellation } : {}),
        ...(defaults.cgroup_root !== undefined ? { cgroup_root: defaults.cgroup_root } : {}),
        ...(defaults.subreaper !== undefined ? { subreaper: defaults.subreaper } : {}),
      });
    }
  };
}
