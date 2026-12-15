/**
 * Node-only task store: ids, claim, read, reset on disk.
 *
 * One owner for the task-dir lifecycle both hosts use: the CLI (`-t/--task`)
 * and the Web sandbox (`tell-web -t`) share `~/.ai/tell_context`, so the
 * atomic claim (F4), the directory-only id listing (F6), the prompt rule for
 * a new task (F5) and the full-wipe reset (F3) must live in exactly one
 * module. Pure naming stays in `./task-naming` (browser-safe); this module
 * reads and writes the filesystem and never runs in the browser. It also owns
 * the live-run lock (`.run-<id>.lock`): a run marks its task while it runs,
 * and a reset refuses to wipe under a live foreign lock.
 */

import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { CONTEXT_OBJECTIVE_MAX_CHARS, DEFAULT_CONTEXT_MAX_CHARS, truncate_context } from './runtime-limits';
import {
  assert_task_value,
  find_task_id,
  format_task_id,
  is_task_id,
  next_task_number,
  resolve_task_id,
  split_task_value,
  task_name_from_ref,
  task_name_of_id,
} from './task-naming';

/** Name of the context file inside one task directory. */
const MAIN_CONTEXT_FILE = 'main.txt';
/** Pattern of a delegation child record (`delegate-NNN.txt`, optionally `-<runid>` suffixed). */
const CHILD_RECORD_PATTERN = /^(delegate|subtask)-\d+(?:-[a-z0-9]+)?\.txt$/;
/** File inside a claim marker carrying the holder identity. */
const CLAIM_HOLDER_FILE = 'holder';
/**
 * Age after which a holder-less claim marker counts as stale, in ms.
 *
 * The marker-to-directory claim takes milliseconds; the holder file lands
 * one write after the marker mkdir, so only a crash in that narrow window
 * leaves a holder-less marker. Thirty seconds is far beyond any real claim
 * and far below a human noticing a burned number.
 */
const CLAIM_MARKER_STALE_MS = 30_000;
/** In-flight number claim marker (`.task-NNN.claim` in the context root). */
const CLAIM_MARKER_PATTERN = /^\.task-(\d+)\.claim$/;
/** Number prefix of one claimed id (`task-001-...`), for the claim marker. */
const CLAIM_NUMBER_PATTERN = /^task-(\d+)-/;
/** Live-run lock file inside a task directory (`.run-<runid>.lock`, content = holder pid). */
const RUN_LOCK_PATTERN = /^\.run-(.+)\.lock$/;
/** Claim retries before giving up (a concurrent storm should never hit 8). */
const RESERVE_MAX_ATTEMPTS = 8;
/** Sidecar file inside a task directory holding the cwd that created it (PATH-3). */
const ORIGIN_CWD_FILE = 'cwd.txt';
/**
 * Age after which a holder-less context lock counts as stale, in ms.
 *
 * Mirrors the claim-marker window: a lock holder writes its identity in
 * the same create, so a holder-less lock is a crash between create and
 * write, and thirty seconds is far beyond any real save.
 */
const CONTEXT_LOCK_STALE_MS = 30_000;
/** Default wait for the context file lock, in ms (the critical section is one capped write). */
const CONTEXT_LOCK_TIMEOUT_MS = 10_000;
/** Poll interval while waiting for the context file lock, in ms. */
const CONTEXT_LOCK_POLL_MS = 10;
/** Length of the prompt-hash task name, in hex characters (TASK-6; legacy tasks used 8). */
const TASK_HASH_NAME_HEX_CHARS = 12;
/** Length of the legacy prompt-hash task name, in hex characters (pre-TASK-6 tasks). */
const LEGACY_TASK_HASH_NAME_HEX_CHARS = 8;

/**
 * Returns the context file path of one task id (`<context_dir>/<id>/main.txt`).
 *
 * @param context_dir - Context root (`~/.ai/tell_context`).
 * @param id - The task id.
 * @returns The `main.txt` path of the task.
 */
export function task_context_file(context_dir: string, id: string): string {
  return path.join(context_dir, id, MAIN_CONTEXT_FILE);
}

/** A task directory claimed on disk (the store's minimal plan shape). */
export type ReservedTask = {
  /** The task id (`task-NNN-name`). */
  id: string;
  /** The task directory (`<context_dir>/<id>`). */
  dir: string;
  /** The task context file (`<dir>/main.txt`). */
  file: string;
  /** True when the id already existed (a resume, not a create). */
  resumed: boolean;
};

/** Resolved pieces of one `--task` value, with the id it addresses. */
export type TaskValue = ReservedTask & {
  /** The reference after `%`, or null for a hash-named task. */
  reference: string | null;
  /** Normalized task name (from the ref, or the prompt hash). */
  name: string;
  /** Prompt text carried by this value (`rest` + prompt). */
  task_prompt: string;
};

/**
 * Computes the hash name of a prompt-derived task.
 *
 * Both hosts use `sha256(cwd + "\n" + prompt)` and the first `12` hex
 * characters (TASK-6; 8 hex could collide and fuse two tasks). The owner
 * lives here so the CLI and the Web can never derive a different id from
 * the same value. Tasks saved under the legacy 8-char name still resume
 * through the prefix fallback in `resolve_claim`/`resolve_task_id`.
 *
 * @param cwd - Working directory the run is anchored to.
 * @param prompt - Full task prompt text.
 * @returns The first 12 hex characters of the hash.
 */
export function task_name_from_prompt(cwd: string, prompt: string): string {
  return createHash('sha256').update(`${cwd}\n${prompt}`).digest('hex').slice(0, TASK_HASH_NAME_HEX_CHARS);
}

/**
 * Lists the task ids that exist under a context root.
 *
 * Only directories count (F6): a stray `task-001-name.txt` file must never
 * address a task, and a directory counts even before `main.txt` exists —
 * another run may have claimed the number and still be in flight.
 *
 * @param context_dir - Context root (`~/.ai/tell_context`).
 * @returns The task ids on disk, empty when the root is missing.
 */
export function list_task_ids(context_dir: string): string[] {
  let dirents: fs.Dirent[] = [];
  try {
    dirents = fs.readdirSync(context_dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return dirents.filter((dirent) => dirent.isDirectory() && is_task_id(dirent.name)).map((dirent) => dirent.name);
}

/**
 * Resolves one `--task` value into the task it addresses.
 *
 * Reuses the naming owners: `split_task_value` splits the raw value and
 * `task_name_from_ref` normalizes a `%ref`; the id rules are the claim rules
 * (`resolve_claim`). A new task without any prompt text fails closed (F5):
 * the CLI stops with "missing prompt" and the Web exits 2, instead of
 * creating a task that can never run.
 *
 * @param raw - The raw `-t/--task` value (empty when the flag is bare).
 * @param prompt - The positional prompt of this invocation.
 * @param cwd - Working directory for the hash name.
 * @param context_dir - Context root (the id rules read the same listing the
 * claim will see, so a caller that claims next gets the same id).
 * @returns The resolved pieces and the id it addresses.
 * @throws Error without prompt text on a brand-new task, or an empty name.
 */
export function resolve_task_value(raw: string, prompt: string, cwd: string, context_dir: string): TaskValue {
  assert_task_value(raw, prompt.trim() !== '', list_task_ids(context_dir));
  const { first, rest } = split_task_value(raw);
  const reference = first.startsWith('%') ? first.slice(1) : null;
  const task_prompt = [rest, prompt].filter(Boolean).join(' ').trim();
  const name = reference !== null ? task_name_from_ref(reference) : task_name_from_prompt(cwd, task_prompt);
  if (name === '') {
    throw new Error('Invalid task name — use letters, digits and dashes');
  } else {
    // The name is usable; resolve the id below.
  }
  const claim = resolve_claim(reference, name, context_dir);
  if (!claim.resumed && task_prompt === '') {
    throw new Error('missing prompt — a new task needs an objective');
  } else {
    // A resume without a prompt continues from the saved context.
  }
  return {
    reference,
    name,
    task_prompt,
    id: claim.id,
    dir: claim.dir,
    file: claim.file,
    resumed: claim.resumed,
  };
}

// ---------------------------------------------------------------------------
// Disk lifecycle: claim, read, reset, release.
// ---------------------------------------------------------------------------

/**
 * Best-effort tightening of one store permission.
 *
 * `mkdir`/`open` only apply `mode` at creation, so a store written by an
 * older version (or with a lax umask) would otherwise stay group/other
 * readable forever. A chmod failure must never fail the actual write.
 *
 * @param target - File or directory to tighten.
 * @param mode - Target permission bits.
 */
function tighten_permissions(target: string, mode: number): void {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // Exotic filesystems (and some Windows setups) reject chmod.
  }
}

/**
 * Returns the claim marker path for one task number (`<context_dir>/.task-NNN.claim`).
 *
 * @param context_dir - Context root.
 * @param number - The candidate task number.
 * @returns The marker directory path.
 */
function claim_marker_file(context_dir: string, number: number): string {
  return path.join(context_dir, `.task-${String(number).padStart(3, '0')}.claim`);
}

/**
 * Lists the numbers held by in-flight claim markers.
 *
 * A marker holds its number only while its holder lives: a crashed claim
 * (marker written, task directory never created) must not burn the number
 * forever, so stale markers are skipped here and reclaimed by the claim.
 *
 * @param context_dir - Context root.
 * @returns The claimed numbers, empty when the root is missing.
 */
function list_claim_numbers(context_dir: string): number[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(context_dir);
  } catch {
    return [];
  }
  const numbers: number[] = [];
  for (const name of names) {
    const match = CLAIM_MARKER_PATTERN.exec(name);
    if (match?.[1] === undefined) {
      // Not a claim marker: it cannot hold a task number.
    } else if (is_stale_claim_marker(path.join(context_dir, name))) {
      // The claiming run is gone: the number is free again.
    } else {
      numbers.push(Number(match[1]));
    }
  }
  return numbers;
}

/**
 * Tells whether one claim marker no longer represents a live claim.
 *
 * With a readable holder identity the marker is stale exactly when the
 * holder is not alive (dead pid, recycled pid, or a previous boot). A
 * holder-less marker is the crash window between the marker mkdir and the
 * holder write: it counts as live until it is older than
 * `CLAIM_MARKER_STALE_MS`, so a claim in that window still dodges.
 *
 * @param marker - The marker directory path.
 * @returns True when the number may be reclaimed.
 */
function is_stale_claim_marker(marker: string): boolean {
  let holder_text = '';
  try {
    holder_text = fs.readFileSync(path.join(marker, CLAIM_HOLDER_FILE), 'utf8');
  } catch {
    holder_text = '';
  }
  const identity = parse_holder_identity(holder_text);
  if (identity !== null) {
    return !is_holder_alive(identity);
  } else {
    try {
      return Date.now() - fs.statSync(marker).mtimeMs > CLAIM_MARKER_STALE_MS;
    } catch {
      // The marker raced away; its number is free either way.
      return true;
    }
  }
}

/**
 * Claims a task directory atomically.
 *
 * A plain `mkdir` (never `recursive`) fails with `EEXIST` when a concurrent
 * run took the number first; the claim then retries with a fresh id listing
 * so two runs can never share one task directory (F4). Two different names
 * would both pass that mkdir (distinct paths), so a fresh claim first takes
 * the number itself through a `.task-NNN.claim` marker: exactly one run wins
 * the number cross-name, the loser re-lists and dodges (TASK-5). An existing
 * directory id resumes without claiming anything.
 *
 * @param context_dir - Context root (`~/.ai/tell_context`).
 * @param reference - The `%ref` value, or null for a hash-named task.
 * @param name - Normalized task name for this invocation.
 * @returns The claimed (or resumed) task pointer.
 * @throws Error when no number could be claimed after the retries.
 */
export function reserve_task_dir(context_dir: string, reference: string | null, name: string): ReservedTask {
  for (let attempt = 0; attempt < RESERVE_MAX_ATTEMPTS; attempt += 1) {
    const resolved = resolve_claim(reference, name, context_dir);
    if (resolved.resumed) {
      return resolved;
    } else {
      try {
        fs.mkdirSync(context_dir, { recursive: true, mode: 0o700 });
      } catch {
        // Root exists or is unwritable: the claim below surfaces the error.
      }
      const number_match = CLAIM_NUMBER_PATTERN.exec(resolved.id);
      if (number_match?.[1] === undefined) {
        throw new Error('Could not allocate a task number — retry the run');
      } else {
        const marker = claim_marker_file(context_dir, Number(number_match[1]));
        let marker_claimed = false;
        try {
          fs.mkdirSync(marker, { mode: 0o700 });
          fs.writeFileSync(path.join(marker, CLAIM_HOLDER_FILE), `${holder_identity()}\n`, {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx',
          });
          marker_claimed = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            // A rival holds this number right now — or crashed holding it:
            // reclaim a stale marker, then the next pass re-lists (its
            // directory or its live marker both count) and settles.
            if (is_stale_claim_marker(marker)) {
              try {
                fs.rmSync(marker, { recursive: true, force: true });
              } catch {
                // A rival reclaimed it first; the retry re-lists anyway.
              }
            } else {
              // Live holder: the next pass dodges to the next number.
            }
          } else {
            try {
              fs.rmSync(marker, { recursive: true, force: true });
            } catch {
              // Nothing landed; the error below is the real signal.
            }
            throw error;
          }
        }
        if (!marker_claimed) {
          // Number lost this pass; retry with a fresh listing.
        } else {
          try {
            fs.mkdirSync(resolved.dir, { mode: 0o700 });
            tighten_permissions(resolved.dir, 0o700);
            return resolved;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
              // The directory appeared between the listing and this mkdir.
            } else {
              throw error;
            }
          } finally {
            try {
              fs.rmSync(marker, { recursive: true, force: true });
            } catch {
              // The marker is gone already; the number stays taken by the dir.
            }
          }
        }
      }
    }
  }
  throw new Error('Could not allocate a task number — retry the run');
}

/**
 * Lists every id-pattern name on disk, files included (claim allocation).
 *
 * A task-named file can never be *resumed* (`list_task_ids`, F6), but its
 * name still blocks a plain `mkdir`: the number allocator reads both lists
 * so a stray `task-002-x` file pushes the next claim to `task-003` instead
 * of colliding forever.
 *
 * @param context_dir - Context root (`~/.ai/tell_context`).
 * @returns Every `task-NNN-*` name on disk, directories and files alike.
 */
function list_task_names(context_dir: string): string[] {
  let dirents: fs.Dirent[] = [];
  try {
    dirents = fs.readdirSync(context_dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return dirents.filter((entry) => is_task_id(entry.name)).map((entry) => entry.name);
}

/**
 * Returns the last-activity time of one task directory, in milliseconds.
 *
 * `main.txt` is the activity: every save bumps it. A claimed directory
 * without a context file yet falls back to the directory mtime.
 *
 * @param context_dir - Context root.
 * @param id - The task id.
 * @returns The activity time, or 0 when nothing can be stated.
 */
function task_activity_ms(context_dir: string, id: string): number {
  try {
    return fs.statSync(task_context_file(context_dir, id)).mtimeMs;
  } catch {
    try {
      return fs.statSync(path.join(context_dir, id)).mtimeMs;
    } catch {
      return 0;
    }
  }
}

/**
 * Finds the homonym task a name addresses, newest first (TASK-3).
 *
 * Several saved tasks can carry one normalized name; `%name` used to
 * resume the first in readdir order, which is arbitrary. The most
 * recently used homonym wins (latest `main.txt` activity). An exact tie
 * at the newest activity is ambiguity the user must resolve: the error
 * names every candidate and sends them to the full id, never a silent
 * pick. Legacy 8-hex hash names match a 12-hex prompt name by prefix
 * (TASK-6), so an old hash task still resumes.
 *
 * @param context_dir - Context root.
 * @param dirs - The directory id listing.
 * @param name - Normalized task name for this invocation.
 * @returns The newest matching id, or null when no homonym exists.
 * @throws Error when the newest activity ties between homonyms.
 */
function newest_homonym(context_dir: string, dirs: string[], name: string): string | null {
  const legacy_prefix = /^[0-9a-f]{12,}$/.test(name) ? name.slice(0, LEGACY_TASK_HASH_NAME_HEX_CHARS) : null;
  const candidates = dirs.filter((id) => {
    const carried = task_name_of_id(id);
    return carried === name || (legacy_prefix !== null && carried === legacy_prefix);
  });
  if (candidates.length === 0) {
    return null;
  } else if (candidates.length === 1) {
    return candidates[0] ?? null;
  } else {
    let newest_id = candidates[0] as string;
    let newest_ms = task_activity_ms(context_dir, newest_id);
    let tied = false;
    for (const id of candidates.slice(1)) {
      const activity = task_activity_ms(context_dir, id);
      if (activity > newest_ms) {
        newest_id = id;
        newest_ms = activity;
        tied = false;
      } else if (activity === newest_ms) {
        tied = true;
      } else {
        // Older than the current newest: irrelevant to the tie.
      }
    }
    if (tied) {
      throw new Error(
        `Ambiguous task name "%${name}" — ${candidates.join(', ')} were used at the same time; ` +
          `use the full id (for example --task %${candidates[0]})`,
      );
    } else {
      return newest_id;
    }
  }
}

/**
 * Resolves one pointer over the current disk state, then dodges file shadows.
 *
 * Resume semantics read directories only (`find_task_id` over the dir list,
 * plus `resolve_task_id` for the by-name rule). A new claim takes the next
 * free number over *all* id-pattern names, so a task-named file never makes
 * the same `task-NNN-name` allocation retry until the attempt budget dies.
 *
 * @param reference - The `%ref` value, or null for a hash-named task.
 * @param name - Normalized task name.
 * @param context_dir - Context root.
 * @returns The resolved pointer (resumed or freshly numbered, unclaimed).
 */
function resolve_claim(reference: string | null, name: string, context_dir: string): ReservedTask {
  const dirs = list_task_ids(context_dir);
  const exited = reference !== null ? find_task_id(reference, dirs) : null;
  if (exited !== null) {
    const dir = path.join(context_dir, exited);
    return { id: exited, dir, file: task_context_file(context_dir, exited), resumed: true };
  } else {
    // Not an exact id on disk: the by-name rule decides resume-or-create
    // below (directories only, so a file never absorbs a task name).
  }
  // Homonyms by name resume newest-first (TASK-3); a tie throws before
  // anything is claimed, so a resume never picks one in silence.
  const homonym = newest_homonym(context_dir, dirs, name);
  if (homonym !== null) {
    const dir = path.join(context_dir, homonym);
    return { id: homonym, dir, file: task_context_file(context_dir, homonym), resumed: true };
  } else {
    // No homonym on disk: the by-name rule below creates a fresh number.
  }
  const resolved = resolve_task_id(reference, name, dirs);
  if (resolved.resumed) {
    const dir = path.join(context_dir, resolved.id);
    return { id: resolved.id, dir, file: task_context_file(context_dir, resolved.id), resumed: true };
  }
  // A fresh number: skip every id-pattern name on disk (a file included) and
  // every in-flight claim marker, so two names can never take one number and
  // the claim above never runs into a standing EEXIST wall of shadows. The
  // marker numbers ride in as pseudo ids, which `next_task_number` reads.
  const taken = list_task_names(context_dir);
  const marker_numbers = list_claim_numbers(context_dir);
  const candidate_number = Number(CLAIM_NUMBER_PATTERN.exec(resolved.id)?.[1]);
  const shadowed = taken.includes(resolved.id) || marker_numbers.includes(candidate_number);
  if (!shadowed) {
    const dir = path.join(context_dir, resolved.id);
    return { id: resolved.id, dir, file: task_context_file(context_dir, resolved.id), resumed: false };
  } else {
    // The number is taken by an entry `resolve_task_id` cannot see, or held
    // by a rival claim marker: dodge past every taken number.
  }
  const marker_ids = marker_numbers.map((number) => format_task_id(number, 'claim'));
  const free = format_task_id(next_task_number([...new Set([...dirs, ...taken, ...marker_ids])]), name);
  const dir = path.join(context_dir, free);
  return { id: free, dir, file: task_context_file(context_dir, free), resumed: false };
}

/**
 * Writes the empty context file of a freshly claimed task.
 *
 * Anchors the task for the other host: a task the Web opened must exist on
 * disk, or the CLI would allocate the same number again. Call this after
 * `reserve_task_dir` — the claim owns the directory, this only seeds it.
 *
 * @param task - The claimed task pointer.
 */
export function init_task_context(task: ReservedTask): void {
  try {
    fs.writeFileSync(task.file, '', { encoding: 'utf8', mode: 0o600 });
    tighten_permissions(task.file, 0o600);
  } catch (error) {
    console.error('Task context could not be created:', error instanceof Error ? error.message : String(error));
  }
}

/**
 * Reads one byte range of a file as UTF-8 text.
 *
 * @param file - The file to read.
 * @param start - Byte offset of the range.
 * @param length - Number of bytes to read.
 * @returns The decoded range (a split character at a seam decodes as U+FFFD).
 */
function read_file_range(file: string, start: number, length: number): string {
  const handle = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(handle, buffer, 0, length, start);
    return buffer.toString('utf8', 0, read);
  } finally {
    fs.closeSync(handle);
  }
}

/**
 * Reads the saved task context (`main.txt`), trimmed and capped.
 *
 * The read itself is bounded (TASK-4): a file far larger than the cap is
 * read as a head range (the objective turn, `CONTEXT_OBJECTIVE_MAX_CHARS`)
 * plus a tail range (the newest turns), never whole — a planted or legacy
 * giant file must not load fully just to be truncated. Byte ranges are
 * `4x` the char budgets (the UTF-8 maximum), so the head and tail always
 * carry at least their char budgets. The joined ranges then go through
 * the same `truncate_context` owner as a whole-file read.
 *
 * @param task - The task pointer.
 * @param max_chars - Delivered-context cap (defaults to `DEFAULT_CONTEXT_MAX_CHARS`).
 * @returns The stored text, empty when the file is absent.
 */
export function read_task_context(task: ReservedTask, max_chars?: number): string {
  const limit = max_chars ?? DEFAULT_CONTEXT_MAX_CHARS;
  let size = 0;
  try {
    size = fs.statSync(task.file).size;
  } catch {
    return '';
  }
  const head_bytes = CONTEXT_OBJECTIVE_MAX_CHARS * 4;
  const tail_bytes = limit * 4;
  try {
    if (size <= head_bytes + tail_bytes) {
      return truncate_context(fs.readFileSync(task.file, 'utf8').trim(), limit);
    } else {
      const head = read_file_range(task.file, 0, head_bytes);
      const tail = read_file_range(task.file, size - tail_bytes, tail_bytes);
      return truncate_context(`${head.trim()}\n${tail.trim()}`, limit);
    }
  } catch {
    return '';
  }
}

/**
 * Records the working directory that owns one task (`cwd.txt` sidecar).
 *
 * The task context is global by id, so a resume from another directory
 * replays one repo's history inside another (PATH-3). The sidecar lets
 * the hosts warn on a divergent resume; approvals still gate execution.
 * Recording overwrites: a reset run re-anchors the task to its own cwd.
 *
 * @param task - The task pointer.
 * @param cwd - The working directory of the current run.
 */
export function record_task_origin_cwd(task: ReservedTask, cwd: string): void {
  try {
    fs.writeFileSync(path.join(task.dir, ORIGIN_CWD_FILE), `${cwd}\n`, { encoding: 'utf8', mode: 0o600 });
    tighten_permissions(path.join(task.dir, ORIGIN_CWD_FILE), 0o600);
  } catch (error) {
    console.error('Task origin cwd could not be recorded:', error instanceof Error ? error.message : String(error));
  }
}

/**
 * Reads the recorded origin cwd of one task.
 *
 * @param task - The task pointer.
 * @returns The recorded cwd, or null when none was recorded (legacy task).
 */
export function read_task_origin_cwd(task: ReservedTask): string | null {
  try {
    const text = fs.readFileSync(path.join(task.dir, ORIGIN_CWD_FILE), 'utf8').trim();
    return text === '' ? null : text;
  } catch {
    return null;
  }
}

/**
 * Tells whether one context lock file no longer represents a live holder.
 *
 * Mirrors the claim-marker rule: a readable holder identity is stale
 * exactly when its process is gone; a holder-less lock (a crash between
 * create and identity write) is stale once older than
 * `CONTEXT_LOCK_STALE_MS`, so a young lock still blocks.
 *
 * @param lock - The lock file path.
 * @returns True when the lock may be reclaimed.
 */
function is_stale_context_lock(lock: string): boolean {
  const identity = read_lock_identity(lock);
  if (identity !== null) {
    return !is_holder_alive(identity);
  } else {
    try {
      return Date.now() - fs.statSync(lock).mtimeMs > CONTEXT_LOCK_STALE_MS;
    } catch {
      // The lock raced away; acquiring again is free either way.
      return true;
    }
  }
}

/**
 * Acquires the exclusive lock of one context file (`<file>.lock`).
 *
 * The lock covers one read-modify-write of a shared context file: two
 * runs saving at once otherwise merge from the same stale base and the
 * later rename erases the earlier delta (CONC-1). Creates are exclusive
 * (`wx`) with the holder identity as content, polls until the deadline,
 * and reclaims a lock whose holder is dead (or holder-less and old), so
 * a crash never wedges the file. The release function is idempotent.
 * Never hold this across an `await`: the critical section is one
 * synchronous read and capped write.
 *
 * @param file - The context file to lock (`main.txt` or a context path).
 * @param timeout_ms - Max wait in ms (defaults to `CONTEXT_LOCK_TIMEOUT_MS`).
 * @returns The release function (safe to call twice).
 * @throws Error when the lock is not free within the timeout.
 */
export function acquire_context_file_lock(file: string, timeout_ms: number = CONTEXT_LOCK_TIMEOUT_MS): () => void {
  const lock = `${file}.lock`;
  try {
    // The locked file may not exist yet (a first save creates its
    // directory through the write below); the lock needs the parent.
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch {
    // Unwritable parent: the exclusive create below surfaces the error.
  }
  const deadline = Date.now() + Math.max(0, timeout_ms);
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      fs.writeFileSync(lock, `${holder_identity()}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      tighten_permissions(lock, 0o600);
      let is_released = false;
      return (): void => {
        if (is_released) {
          // Already released: releasing twice changes nothing.
        } else {
          is_released = true;
          try {
            fs.unlinkSync(lock);
          } catch {
            // The lock is already gone; releasing twice changes nothing.
          }
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      } else if (is_stale_context_lock(lock)) {
        try {
          fs.unlinkSync(lock);
        } catch {
          // A rival reclaimed it first; the next pass retries the create.
        }
      } else if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring the context lock for ${file} — another run is saving; retry the run`);
      } else {
        Atomics.wait(wait, 0, 0, CONTEXT_LOCK_POLL_MS);
      }
    }
  }
}

/** One live holder of a task directory (its pid answered a liveness probe). */
export type LiveTaskRun = {
  /** The holder run id (from its `.run-<id>.lock` file name). */
  run_id: string;
  /** The holder process id (from the lock file content). */
  pid: number;
};

/**
 * Mints one run id for a task invocation.
 *
 * @returns Twelve hex characters from a random UUID (lock file and child
 * record suffixes share this one id per run).
 */
export function new_task_run_id(): string {
  return randomUUID().replace(/-/g, '').slice(0, 12);
}

/**
 * Returns the run lock path of one run inside one task directory.
 *
 * @param dir - The task directory.
 * @param run_id - The run id.
 * @returns The `.run-<runid>.lock` path.
 */
function run_lock_file(dir: string, run_id: string): string {
  return path.join(dir, `.run-${run_id}.lock`);
}

/**
 * Probes whether one pid currently lives.
 *
 * Signal 0 asks without delivering: success means alive, `EPERM` means alive
 * under another user, anything else (dead, garbage) means not alive.
 *
 * @param pid - The pid to probe.
 * @returns True when the pid answers.
 */
function is_pid_alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  } else {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  }
}

/** Identity of one lock/marker holder: pid + boot id + process starttime. */
type HolderIdentity = {
  /** Holder process id. */
  pid: number;
  /** Kernel boot id at write time ('' where the platform hides it). */
  boot_id: string;
  /** Process starttime ticks since boot ('' where the platform hides it). */
  starttime: string;
};

/**
 * Reads this machine's boot id.
 *
 * @returns The boot id, or '' off Linux / when unreadable.
 */
function read_boot_id(): string {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Reads one process's starttime.
 *
 * Field 22 of `/proc/<pid>/stat` (ticks since boot). The comm field may
 * contain spaces and parentheses, so fields are counted from the last `)`:
 * the remainder starts at field 3 (state), putting starttime at index 19.
 *
 * @param pid - The process to inspect.
 * @returns The starttime text, or '' when unreadable.
 */
function read_process_starttime(pid: number): string {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close === -1) {
      return '';
    } else {
      return stat.slice(close + 2).split(' ')[19] ?? '';
    }
  } catch {
    return '';
  }
}

/**
 * Builds this process's holder identity line.
 *
 * The boot id and starttime bind the pid to this exact process incarnation:
 * after a crash the pid may be recycled by an unrelated process, and a bare
 * pid probe would call that process the holder. Fields the platform hides
 * stay absent, which degrades the check to the bare pid there.
 *
 * @returns `pid boot_id starttime`, present fields only.
 */
function holder_identity(): string {
  const fields = [String(process.pid), read_boot_id(), read_process_starttime(process.pid)].filter(
    (field) => field !== '',
  );
  return fields.join(' ');
}

/**
 * Parses one holder identity line.
 *
 * @param text - The stored identity text (lock content or marker holder).
 * @returns The identity, or null when it carries no usable pid.
 */
function parse_holder_identity(text: string): HolderIdentity | null {
  const parts = text.trim().split(/\s+/);
  const pid = Number.parseInt(parts[0] ?? '', 10);
  if (Number.isInteger(pid) && pid > 0) {
    return { pid, boot_id: parts[1] ?? '', starttime: parts[2] ?? '' };
  } else {
    return null;
  }
}

/**
 * Tells whether one holder identity still names a living process.
 *
 * The pid must answer a liveness probe; when the identity carries a boot id
 * it must match this boot, and when it carries a starttime it must match
 * the process now owning the pid — a recycled pid fails both bindings.
 *
 * @param identity - The parsed identity, or null.
 * @returns True only for the very process that wrote the identity.
 */
function is_holder_alive(identity: HolderIdentity | null): boolean {
  if (identity === null || !is_pid_alive(identity.pid)) {
    return false;
  } else if (identity.boot_id !== '' && identity.boot_id !== read_boot_id()) {
    return false;
  } else if (identity.starttime !== '') {
    const current = read_process_starttime(identity.pid);
    return current !== '' && current === identity.starttime;
  } else {
    return true;
  }
}

/**
 * Reads the holder identity stored in one lock file.
 *
 * @param file - The lock file path.
 * @returns The parsed identity, or null when unreadable (a stale lock).
 */
function read_lock_identity(file: string): HolderIdentity | null {
  try {
    return parse_holder_identity(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Lists every live run lock of one task directory.
 *
 * A lock counts only when its holder identity still names the living
 * process that wrote it: a crashed holder leaves a stale lock behind, and
 * dead or recycled pids never block a reset. The directory may not exist
 * yet (a fresh probe), which lists nothing.
 *
 * @param task - The task pointer.
 * @returns The live holders, in directory order.
 */
function list_live_task_runs(task: ReservedTask): LiveTaskRun[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(task.dir);
  } catch {
    return [];
  }
  const live: LiveTaskRun[] = [];
  for (const name of names) {
    const match = RUN_LOCK_PATTERN.exec(name);
    if (match?.[1] === undefined) {
      // Not a run lock: it cannot hold the task.
    } else {
      const identity = read_lock_identity(path.join(task.dir, name));
      if (identity !== null && is_holder_alive(identity)) {
        live.push({ run_id: match[1], pid: identity.pid });
      } else {
        // Stale lock: the holder is gone, so the task is free.
      }
    }
  }
  return live;
}

/**
 * Marks one task as held by the calling run.
 *
 * The lock file is created exclusively (`wx`): a second acquire with the
 * same run id is a no-op, and the content is this process's holder identity
 * (pid + boot id + starttime) so other processes can probe liveness without
 * mistaking a recycled pid for this holder. Callers acquire once per run
 * (the CLI per invocation, the Web per boot) and release with
 * `release_task_run`.
 *
 * @param task - The claimed (or resumed) task pointer.
 * @param run_id - The run id from `new_task_run_id`.
 */
export function acquire_task_run(task: ReservedTask, run_id: string): void {
  const file = run_lock_file(task.dir, run_id);
  try {
    fs.writeFileSync(file, `${holder_identity()}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    tighten_permissions(file, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      // This run id already holds the lock; acquiring again changes nothing.
    } else {
      console.error('Task run lock could not be created:', error instanceof Error ? error.message : String(error));
    }
  }
}

/**
 * Releases one run's lock on one task.
 *
 * @param task - The task pointer the run held.
 * @param run_id - The run id from `new_task_run_id`.
 */
export function release_task_run(task: ReservedTask, run_id: string): void {
  try {
    fs.unlinkSync(run_lock_file(task.dir, run_id));
  } catch {
    // The lock is already gone; releasing twice changes nothing.
  }
}

/**
 * Finds one live holder of a task, when any run currently holds it.
 *
 * @param task - The task pointer to inspect.
 * @returns The first live holder, or null when the task is free.
 */
export function find_live_task_run(task: ReservedTask): LiveTaskRun | null {
  const live = list_live_task_runs(task);
  if (live.length === 0) {
    return null;
  } else {
    return live[0] ?? null;
  }
}

/**
 * Refuses a reset while a foreign run holds the task.
 *
 * The error names the blocking run id and pid: silently queueing or wiping
 * under a live run would destroy work the other run can still save.
 *
 * @param task - The task pointer about to be reset.
 * @param except_run_id - A run id to ignore (the resetting run itself).
 * @throws Error when another live run holds the task.
 */
export function assert_task_resettable(task: ReservedTask, except_run_id?: string): void {
  const blocker = list_live_task_runs(task).find((run) => run.run_id !== except_run_id);
  if (blocker === undefined) {
    // Free, or only the excepted run holds it: the reset may proceed.
  } else {
    throw new Error(`Task ${task.id} is in use by run ${blocker.run_id} (pid ${blocker.pid}) — reset refused`);
  }
}

/**
 * Full-wipe reset of one task directory (`-n` modifier).
 *
 * Removes `main.txt` and every child record (`delegate-NNN.txt` /
 * `subtask-NNN.txt`), keeps the directory (the NNN anchor) and the history
 * files, then writes an empty `main.txt` so the task stays visible. Other
 * files in the directory never get touched.
 *
 * @param task - The task pointer to reset.
 * @param except_run_id - A run id to ignore in the live-run guard (the
 * resetting run itself, when it already holds its lock).
 * @throws Error when a foreign live run holds the task (nothing is wiped).
 */
export function wipe_task_dir(task: ReservedTask, except_run_id?: string): void {
  assert_task_resettable(task, except_run_id);
  let names: string[] = [];
  try {
    names = fs.readdirSync(task.dir);
  } catch {
    return;
  }
  for (const entry of names) {
    if (entry === MAIN_CONTEXT_FILE || CHILD_RECORD_PATTERN.test(entry)) {
      try {
        fs.unlinkSync(path.join(task.dir, entry));
      } catch {
        // Best effort — a missing file races nothing.
      }
    } else {
      // Other files stay.
    }
  }
  try {
    fs.mkdirSync(task.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(task.file, '', { encoding: 'utf8', mode: 0o600 });
    tighten_permissions(task.file, 0o600);
  } catch (error) {
    process.stderr.write(
      `Warning: failed to reset ${task.dir}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

/**
 * Releases a task directory claimed by a run that never persisted `main.txt`.
 *
 * The number is claimed before the model is called, so every failure path
 * (bad model spec, provider error, a crash before the first save) must give
 * it back; otherwise an invisible empty task consumes the number forever.
 * Resumed tasks keep their directory, and a task whose `main.txt` exists was
 * persisted, so neither is removed.
 *
 * The directory is re-read right before the remove, and a live run lock
 * collected in that same pass also keeps it: between the claim and the
 * discard another run may have resumed the directory, and removing the
 * anchor under it loses its later writes. Any entry the rival creates after
 * the re-read still defeats the `rmdir` itself (it only removes empty
 * directories), so a resumed run's files are never deleted here. Stale locks
 * (dead holder pids) are cleaned so they cannot pin the directory forever;
 * callers release their own live lock first, so a lock still present here
 * belongs to someone else or to a crash.
 *
 * @param task - The claimed task plan for this invocation, if any.
 */
export function discard_unused_task(task: ReservedTask | undefined): void {
  if (task === undefined || task.resumed) {
    return;
  } else {
    let names: string[] = [];
    try {
      names = fs.readdirSync(task.dir);
    } catch {
      return;
    }
    if (names.includes(MAIN_CONTEXT_FILE)) {
      // Persisted (`main.txt` exists): the directory stays.
      return;
    } else if (list_live_task_runs(task).length > 0) {
      // A live run holds the directory: it was resumed after our claim.
      return;
    } else {
      for (const name of names) {
        // Store-owned sidecars of a never-persisted claim go too: the
        // origin cwd record (PATH-3) and a leftover context lock must not
        // pin an otherwise empty directory.
        if (RUN_LOCK_PATTERN.test(name) || name === ORIGIN_CWD_FILE || name === `${MAIN_CONTEXT_FILE}.lock`) {
          try {
            fs.unlinkSync(path.join(task.dir, name));
          } catch {
            // A stale lock raced away; the rmdir below decides.
          }
        } else {
          // Another entry stays: the rmdir below refuses a non-empty dir.
        }
      }
      try {
        fs.rmdirSync(task.dir);
      } catch {
        // The directory is gone or not empty — nothing to clean.
      }
    }
  }
}
