/**
 * Graded permission verdict for command execution.
 *
 * Pure module: no builtins, no environment, no I/O. The browser entry can
 * re-export it. `assess_base_risk` stays as the observer; this layer owns
 * the class and the effect. Hosts only realize `ask`.
 *
 * The low class is the readonly set: research allows low and denies medium
 * and above through `is_read_only_script` in `read-only.ts`. No new set
 * lives here for delegation. The `strict` flag adds the Web-only system
 * reads (`/etc`, `/boot`).
 */

import {
  cd_target_path,
  has_file_redirect,
  is_cd_inside_root,
  is_token_inside_cwd,
  is_token_real_inside_cwd,
  normalize_posix_path,
  type ResolvePathToken,
  script_path_tokens,
} from './read-only';
import { MAX_SCRIPT_CHARS } from './runtime-limits';

/** Graded class of one script (maximum over its parts). */
export type PermissionClass = 'low' | 'medium' | 'high' | 'forbidden';

/** What the host must do with one script. */
export type PermissionEffect = 'allow' | 'ask' | 'deny' | 'block';

/** Verdict for one script: class, effect and the rule that set it. */
export type PermissionVerdict = {
  /** Graded class of the script. */
  class: PermissionClass;
  /** Host action for the class and flags. */
  effect: PermissionEffect;
  /** Stable rule id (for example `git-force-push`). */
  rule: string;
};

/** Options for `classify_script`. */
export type ClassifyPermissionOptions = {
  /** Working directory for the scope check (absent means no scope check). */
  cwd?: string | undefined;
  /** When true, read-verb system reads (`/etc`, `/boot`) are forbidden (Web). */
  strict?: boolean | undefined;
  /**
   * Repository root for a `cd` (absent keeps `cd` at its scope class). A
   * plain `cd` inside the root is `medium`: it moves the shell and nothing
   * else, so the host can run it with `-y` instead of denying it as outside.
   */
  root?: string | undefined;
  /**
   * Realpath port (Node hosts only; absent keeps the lexical scope check).
   * With it, each path token resolves through symlinks and an unprovable
   * token counts as outside.
   */
  resolve_path_token?: ResolvePathToken | undefined;
};

/** Input for `decide_permission`. */
export type DecidePermissionInput = {
  /** Command script to decide about. */
  script: string;
  /** True when `-y` is present (low and medium run). */
  auto?: boolean | undefined;
  /** True when `--require-approval` is present (high asks). */
  approve_high?: boolean | undefined;
  /** False when `--no-exec` is present (blocks every class first). */
  enabled?: boolean | undefined;
  /** Working directory for the scope check. */
  cwd?: string | undefined;
  /** When true, read-verb system reads are forbidden (Web). */
  strict?: boolean | undefined;
  /** Repository root for a `cd` (absent keeps the scope class). */
  root?: string | undefined;
  /** Realpath port for the scope check (Node hosts; absent stays lexical). */
  resolve_path_token?: ResolvePathToken | undefined;
};

/** Rank of each class (higher means more dangerous). */
const CLASS_RANK: Record<PermissionClass, number> = { low: 0, medium: 1, high: 2, forbidden: 3 };

/** Read-only base commands (no side effect). */
const LOW_BASE_COMMANDS = new Set([
  'ls',
  'tree',
  'pwd',
  'echo',
  'printf',
  'which',
  'type',
  'stat',
  'file',
  'wc',
  'du',
  'df',
  'head',
  'tail',
  'diff',
  'grep',
  'rg',
  'ag',
  'jq',
  'fd',
  'dir',
  'cat',
  'less',
  'more',
  'nl',
  'tac',
  'zcat',
  'strings',
  'date',
  'whoami',
  'hostname',
  'uname',
  'id',
  'uptime',
]);

/** Read-only `git` subcommands (everything else, e.g. `checkout`, is denied). */
const LOW_GIT_SUBCOMMANDS = new Set([
  'log',
  'diff',
  'show',
  'status',
  'blame',
  'ls-files',
  'rev-parse',
  'shortlog',
  'grep',
]);

/** Build directories whose `rm` stays reversible (medium). */
const BUILD_DIRS = new Set(['node_modules', 'dist', 'build', 'target', 'coverage', '__pycache__', '.venv', 'tmp']);

/** Interpreters with an eval flag. */
const INTERPRETER_COMMANDS = new Set(['node', 'deno', 'bun', 'python', 'python3', 'perl', 'ruby', 'php', 'lua']);

/** Eval flags that run a code string. */
const EVAL_FLAGS = new Set(['-e', '-c', '-r', '--eval', 'eval', '-p', '--print', '-n', '-pe', '-ne', '-E']);

/** Substrings that make eval code forbidden (network, decode, exec).
 *
 * File *writes* are deliberately absent: writing inside the workspace is a
 * medium local write, like `tee` (`test-tell-security.js` pins
 * `writeFileSync('pwned')` as runnable under --yes); outside paths and
 * credential paths are caught by the scope and credential gates instead.
 * File *deletion* stays forbidden: like `rm`, it destroys instead of writing.
 */
const EVAL_FORBIDDEN_SUBSTRINGS = [
  'http://',
  'https://',
  // `require('https')` / `import('https')` load the TLS module, always
  // network. Bare `https` alone stays allowed: too generic.
  'require(https',
  'import(https',
  'urllib',
  'requests.',
  'ftplib',
  'socket',
  'base64',
  'phar://',
  'expect://',
  'data://',
  'php://',
  'eval(',
  'exec',
  'os.execute',
  'child_process',
  'subprocess',
  'system',
  'popen',
  'pty.spawn',
  'pty.fork',
  'fork',
  'spawn',
  'fsockopen',
  'net.connect',
  'connect(',
  'http.get',
  'https.get',
  'http.request',
  'https.request',
  'websocket',
  'fetch(',
  'import(',
  'deno.run',
  'deno.command',
  'bun.spawn',
  'bun.exec',
  'bun.$',
  'rmsync',
  'unlink',
  'rmdir',
  'function(',
  'reflect.construct',
  '.constructor(',
  'compilefunction',
  'runinnewcontext',
  'runincontext',
  'runinthiscontext',
  'pickle',
  'yaml.load',
  '__import__',
  'marshal',
  'shelve',
  'qx/',
  'qx(',
  'qx{',
  '%x(',
  '"|-',
  "'|-",
  'passthru',
  'proc_open',
  'pcntl_',
  'loadstring',
  'dofile',
];

/** Network upload flags (curl and wget). */
const UPLOAD_FLAGS = new Set([
  '-d',
  '--data',
  '--data-raw',
  '--data-binary',
  '--data-ascii',
  '-F',
  '--form',
  '-T',
  '--upload-file',
  '--upload',
]);

/**
 * Tests whether one curl/wget word uploads or writes a file.
 *
 * Covers exact flags plus `=` and short-attached forms (`-dsecret`,
 * `-Ffield`, `--data=x`, `--upload-file=x`), output flags (`-o`, `-O`,
 * `--output`, `--remote-name`), data-urlencode and wget post flags
 * (`--post-data`, `--post-file`, `--body-data`, `--method`).
 *
 * @param word - Raw word text.
 * @returns True for an upload or output flag.
 */
function is_network_upload_word(word: string): boolean {
  if (UPLOAD_FLAGS.has(word)) {
    return true;
  } else if (word === '-o' || word === '-O') {
    return true;
  } else if (/^-[dFoOT]/.test(word) && word.length > 2 && !word.startsWith('--')) {
    return true;
  } else if (!word.startsWith('--')) {
    return false;
  } else {
    const name = (word.split('=')[0] ?? word).toLowerCase();
    const fulls = [
      '--data',
      '--data-raw',
      '--data-binary',
      '--data-ascii',
      '--data-urlencode',
      '--form',
      '--upload-file',
      '--upload',
      '--output',
      '--remote-name',
      '--post-data',
      '--post-file',
      '--body-data',
      '--method',
      '--output-document',
    ];
    for (const full of fulls) {
      if (name === full || full.startsWith(name)) {
        return true;
      } else {
      }
    }
    return false;
  }
}

/**
 * Tests whether curl/wget args request a mutating method (`-XPOST`, `--request=POST`).
 *
 * Covers space, attached (`-XPOST`) and `=` (`--request=POST`) forms.
 *
 * @param args - Words after the base command.
 * @returns True for POST, PUT, DELETE or PATCH.
 */
function has_mutating_method(args: string[]): boolean {
  const joined = ` ${args.join(' ')} `;
  if (/\s-X\s+(POST|PUT|DELETE|PATCH)\b/i.test(joined)) {
    return true;
  } else if (/\s--request\s+(POST|PUT|DELETE|PATCH)\b/i.test(joined)) {
    return true;
  }
  for (const word of args) {
    if (/^-X(POST|PUT|DELETE|PATCH)$/i.test(word)) {
      return true;
    } else if (/^--request=(POST|PUT|DELETE|PATCH)\b/i.test(word)) {
      return true;
    } else {
    }
  }
  return false;
}

/** Mutating verbs for cloud CLIs. */
const AWS_MUTATING_VERBS = new Set([
  'rm',
  'delete',
  'put',
  'create',
  'update',
  'apply',
  'destroy',
  'terminate',
  'remove',
]);
const GCLOUD_MUTATING_VERBS = new Set(['create', 'update', 'delete', 'apply', 'deploy', 'add', 'remove', 'rm']);

/** Medium `git` subcommands (reversible writes). */
const MEDIUM_GIT_SUBCOMMANDS = new Set([
  'add',
  'commit',
  'switch',
  'stash',
  'pull',
  'merge',
  'tag',
  'push',
  'checkout',
  'clone',
  'fetch',
]);

/** System paths whose write is forbidden (privileged roots, cron, autostart, units). */
const SYSTEM_PATH_PATTERN =
  /(?:^|[\s;|&=(<>"'`>])\/(etc|boot|dev|proc|sys|usr|bin|sbin|lib|lib64)(?:\/|$)|\/var\/(?:spool\/cron|cron)(?:\/|$)|\/etc\/cron(?:\.(?:d|daily|hourly|monthly|weekly))?(?:\/|$)|\.config\/(?:autostart|systemd\/user)(?:\/|$)|\.local\/share\/systemd\/user(?:\/|$)/;

/** Device targets that discard or display output, never a system write. */
const DISCARD_DEVICE_PATTERN = /\/dev\/(?:null|zero|stdout|stderr|tty|fd\/\d+)(?![\w./-])/g;

/** One whole discard-device path (outside-cwd checks skip it). */
const DISCARD_DEVICE_TOKEN_PATTERN = /^\/dev\/(?:null|zero|stdout|stderr|tty|fd\/\d+)$/;

/** Redirects into discard devices: `2>/dev/null`, `&>/dev/null`, `> /dev/tty`. */
const DISCARD_REDIRECT_PATTERN = /[0-9&]?>>?\s*\/dev\/(?:null|zero|stdout|stderr|tty|fd\/\d+)/g;

/** Predicates whose argument is a match pattern, not a path the command reads. */
const PATH_PREDICATE_PATTERN =
  /(?:--exclude-dir|--exclude)(?:=|\s+)(?:'[^']*'|"[^"]*"|\S+)|(?:-ipath|-iwholename|-path|-wholename|-iname|-name)\s+(?:'[^']*'|"[^"]*"|\S+)/gi;

/** Read verbs whose system-path read is forbidden when `strict` is set (Web). */
const STRICT_READ_VERBS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'stat',
  'wc',
  'file',
  'nl',
  'tac',
  'zcat',
  'strings',
  'grep',
  'rg',
  'ag',
  'diff',
  'sort',
  'find',
  'git',
  'sed',
  'awk',
  'base64',
  'ls',
  'tree',
  'jq',
  'du',
  'df',
]);

/** System paths whose read is forbidden when `strict` is set (Web). */
const STRICT_SYSTEM_READ_PATTERN = /\/(etc|boot)(?:\/|$)/;

/** Exfiltration tools and reverse-shell markers (whole script). */
const WHOLE_EXFIL_PATTERN =
  /(?:^|[\s;&|(){}<>])(?:nc|ncat|netcat|socat)\b|\/dev\/tcp\b|\b(?:bash|sh|dash|zsh|ksh)\s+-i\b/;

/** Remote-code shapes over the whole script (pipe, process swap, shell string). */
const WHOLE_REMOTE_PATTERNS = [
  /(?:curl|wget|base64)\b[^|;&]*\|\s*(?:sh|bash|dash|zsh|ksh|python3?|python|perl|ruby|php|node)\b/,
  /<\(\s*(?:curl|wget|base64)\b/,
  /(?:^|[\s;&|])(?:sh|bash|dash|zsh|ksh)\b[^;&|]*\s-c\b[^;&|]*(?:curl|wget|https?:\/\/)/,
  /\beval\b[^;&|]*(?:\$\(|https?:\/\/)/,
];

/** Privileged container shapes (whole or part). */
const PRIVILEGED_DOCKER_PATTERN = /--privileged\b|--cap-add\b|--pid(?:=|\s+)host\b/;

/** Docker host-root mount (`-v /...:...`, `--volume=/:...`). */
const DOCKER_ROOT_MOUNT_PATTERN = /(?:-v|--volume)(?:\s|=)\s*\/[^:]*:/;

/** OS destroy markers. */
const DESTROY_BINARIES_PATTERN = /\b(?:mkfs|shutdown|reboot|halt|poweroff)\b/;

/** Max passes for nested substitution removal (bounds the loop). */
const MAX_SUBSTITUTION_PASSES = 10;

/** Cap for brace-expansion alternatives from one word (bounds the word list). */
const BRACE_EXPANSION_CAP = 32;

/**
 * Expands one shell brace group (`a{b,c}d` becomes `abd` and `acd`).
 *
 * Only comma groups expand, innermost first; ranges (`{1..10}`) stay
 * literal. Quoted braces expand too — fail-closed, since the words feed
 * permission checks and never execution.
 * shortcut: cap 32 alternatives per word and no range expansion; revisit if
 * attackers hide behind ranges or mega-expansions.
 *
 * @param word - Single shell word.
 * @returns The expanded alternatives, or the word when it has no group.
 */
function expand_braces(word: string): string[] {
  let current = [word];
  for (let pass = 0; pass < MAX_SUBSTITUTION_PASSES; pass += 1) {
    const next: string[] = [];
    let changed = false;
    for (const candidate of current) {
      const group = /\{([^{}]*)\}/.exec(candidate);
      const inner = group?.[1] ?? '';
      if (group === null || !inner.includes(',')) {
        next.push(candidate);
      } else {
        const at = group.index ?? 0;
        const prefix = candidate.slice(0, at);
        const suffix = candidate.slice(at + (group[0] ?? '').length);
        for (const alt of inner.split(',')) {
          next.push(`${prefix}${alt}${suffix}`);
          if (next.length > BRACE_EXPANSION_CAP) {
            return [word];
          }
        }
        changed = true;
      }
    }
    current = next;
    if (!changed) {
      return current;
    }
  }
  return current;
}

/**
 * Splits words like a shell (quotes kept simple).
 *
 * Adjacent fragments with no space between them are one shell word
 * (`'r''m'` runs `rm`, `"g"'it'` runs `git`), so a match that starts where
 * the previous one ended merges into the previous word.
 *
 * @param statement - Single statement text.
 * @returns The words in order.
 */
export function statement_words(statement: string): string[] {
  const words: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
  let match: RegExpExecArray | null;
  let last_end = -1;
  while ((match = re.exec(statement)) !== null) {
    const text = match[1] ?? match[2] ?? match[3] ?? '';
    if (match.index === last_end && words.length > 0) {
      words[words.length - 1] = `${words[words.length - 1] ?? ''}${text}`;
    } else {
      words.push(text);
    }
    last_end = match.index + match[0].length;
  }
  const expanded: string[] = [];
  for (const word of words) {
    for (const alt of expand_braces(word)) {
      expanded.push(alt);
    }
  }
  return expanded.filter((word) => word.length > 0);
}

/**
 * Returns the base command of a statement (`/bin/ls` becomes `ls`).
 *
 * Quote splicing (`r'm'`) and backslash escapes (`\rm`) hide the real
 * command from a naive split, so quotes and backslashes are stripped
 * before the basename. `$''`/`$""` (empty ANSI-C) are removed too.
 *
 * @param statement - Single statement text.
 * @returns The lowercase basename, or empty when absent or env-prefixed.
 */
function base_command_of(statement: string): string {
  const words = statement_words(statement.trim());
  for (const candidate of [words[0] ?? '', words[1] ?? '']) {
    if (candidate === '' || candidate.includes('=')) {
    } else {
      let cleaned = candidate;
      const ansi_single = /^\$'(.*)'$/.exec(cleaned);
      if (ansi_single !== null) {
        cleaned = decode_ansi_c_body(ansi_single[1] ?? '');
      } else {
        const ansi_double = /^\$"(.*)"$/.exec(cleaned);
        if (ansi_double !== null) {
          cleaned = decode_ansi_c_body(ansi_double[1] ?? '');
        } else {
          // Not an ANSI-C word — keep the raw text.
        }
      }
      const without_ansi = cleaned.replace(/\$''/g, '').replace(/\$""/g, '');
      const stripped = without_ansi
        .replace(/['"\\]/g, '')
        .replace(/^[{([]+/, '')
        .replace(/[)\]}]+$/, '');
      const base = (stripped.split('/').pop() ?? '').toLowerCase();
      if (base === '' || base === '{' || base === '(') {
      } else {
        return base;
      }
    }
  }
  return '';
}

/** One shell word with its source span (quotes removed from `text`). */
type WordSpan = {
  /** Word text without the quotes. */
  text: string;
  /** Offset of the first character in the statement. */
  start: number;
  /** Offset after the last character in the statement. */
  end: number;
};

/**
 * Splits one statement into words and keeps the span of each word.
 *
 * The span covers the quotes, so the caller can blank a program operand
 * before the path check. A backslash keeps the next character literal.
 *
 * @param statement - Statement text.
 * @returns The words in order.
 */
function statement_word_spans(statement: string): WordSpan[] {
  const spans: WordSpan[] = [];
  let index = 0;
  while (index < statement.length) {
    if (/\s/.test(statement[index] ?? '')) {
      index += 1;
    } else {
      const start = index;
      let text = '';
      while (index < statement.length && !/\s/.test(statement[index] ?? '')) {
        const char = statement[index] ?? '';
        if (char === '"' || char === "'") {
          index += 1;
          while (index < statement.length && statement[index] !== char) {
            text += statement[index] ?? '';
            index += 1;
          }
          index += 1;
        } else if (char === '\\' && index + 1 < statement.length) {
          text += statement[index + 1] ?? '';
          index += 2;
        } else {
          text += char;
          index += 1;
        }
      }
      spans.push({ text, start, end: index });
    }
  }
  return spans;
}

/** awk shapes that write, run a command, read a file or load code. */
const AWK_WRITE_COMMAND = />|\||@|\bsystem\b|\bgetline\b/;

/** Flags whose next word is inline program text or a value, never a path. */
const SCRIPT_PROGRAM_FLAG = new Set(['-e', '--expression']);
const SCRIPT_VALUE_FLAG = new Set(['-F', '--field-separator', '-v', '--assign']);

/** gawk flags that load code or write a file, attached or separate. */
const AWK_UNSAFE_FLAG = [
  '-l',
  '--load',
  '--include',
  '-d',
  '--dump-variables',
  '-p',
  '--profile',
  '-o',
  '--pretty-print',
  '-W',
  '--trace',
];

/**
 * Splits a long option into its name and `=` value.
 *
 * @param text - Raw word text.
 * @returns The name before `=` plus the value after it.
 */
function split_long_option(text: string): { name: string; value: string | null } {
  const at = text.indexOf('=');
  if (at === -1) {
    return { name: text, value: null };
  } else {
    return { name: text.slice(0, at), value: text.slice(at + 1) };
  }
}

/**
 * Tests whether a word is a prefix abbreviation of a long option.
 *
 * `getopt_long` accepts any unambiguous prefix, so `--exp` counts as
 * `--expression` and `--prof` counts as `--profile`. The check is
 * fail-closed: a short prefix like `--e` still counts.
 *
 * @param full - Full long option (`--expression`).
 * @param name - Option name without its `=` value.
 * @returns True when the name abbreviates the full option.
 */
function is_long_abbrev(full: string, name: string): boolean {
  if (name.length < 3 || !name.startsWith('--')) {
    return false;
  } else {
    return full.startsWith(name);
  }
}

/**
 * Tests whether a word selects a `sed` inline program.
 *
 * Covers `-e`, `--expression` and unambiguous `--exp*` prefixes with a
 * separate argument.
 *
 * @param text - Raw word text.
 * @returns True for a separate-arg program flag.
 */
function is_sed_expression_flag(text: string): boolean {
  if (text === '-e' || text === '--expression') {
    return true;
  } else if (!text.startsWith('--') || text.includes('=')) {
    return false;
  } else {
    return is_long_abbrev('--expression', text);
  }
}

/**
 * Returns the inline program of a `=`-attached expression option.
 *
 * Covers `-eprog`, `--expression=prog` and `--exp=prog`.
 *
 * @param base - Base command.
 * @param text - Raw word text.
 * @returns The program text, or null when the word carries none.
 */
function attached_program_value(base: string, text: string): string | null {
  if (text.startsWith('-e') && !text.startsWith('--') && text.length > 2) {
    return text.slice(2);
  } else if (!text.startsWith('--') || !text.includes('=')) {
    return null;
  } else {
    const { name, value } = split_long_option(text);
    if (value === null) {
      return null;
    } else if (base === 'sed' && is_long_abbrev('--expression', name)) {
      return value;
    } else if (base === 'awk' && (is_long_abbrev('--source', name) || name === '--source')) {
      return value;
    } else {
      return null;
    }
  }
}

/**
 * Tests whether a word selects a program file (`sed -f`, `awk -f`).
 *
 * Covers `-f`, `--file` and `--fi*` prefixes, with a separate argument or
 * attached (`-fprog`, `--file=prog`). A bare `--f` is ambiguous
 * (`--file` vs `--follow-symlinks`) and fails closed as a file.
 *
 * @param text - Raw word text.
 * @returns True for a separate-arg file flag.
 */
function is_file_flag(text: string): boolean {
  if (text === '-f' || text === '--file') {
    return true;
  } else if (text.startsWith('-f') && !text.startsWith('--') && text.length > 2) {
    return false;
  } else if (!text.startsWith('--') || text.includes('=')) {
    return false;
  } else if (text.startsWith('--fol')) {
    return false;
  } else if (text === '--f' || is_long_abbrev('--file', text)) {
    return true;
  } else {
    return false;
  }
}

/**
 * Tests whether a word carries its program file attached.
 *
 * Covers `-fprog`, `--file=prog`, `--fi=prog` and the awk
 * `--field-separator` lookalike is excluded via `--fol` above; `--fie*`
 * (field) is not a file.
 *
 * @param text - Raw word text.
 * @returns True when the file rides in the same word.
 */
function has_attached_file(text: string): boolean {
  if (text.startsWith('-f') && !text.startsWith('--') && text.length > 2) {
    return true;
  } else if (!text.startsWith('--') || !text.includes('=')) {
    return false;
  } else {
    const { name } = split_long_option(text);
    if (name.startsWith('--fie')) {
      return false;
    } else if (name === '--f' || is_long_abbrev('--file', name)) {
      return true;
    } else {
      return false;
    }
  }
}

/**
 * Tests whether a word requests in-place editing (`sed -i`).
 *
 * Covers `-i`, `-i.bak`, `--in-place`, `--in-place=.bak` and `--in*`
 * abbreviations.
 *
 * @param text - Raw word text.
 * @returns True for an in-place flag.
 */
function is_in_place_flag(text: string): boolean {
  if (text.startsWith('-i') && !text.startsWith('--')) {
    return true;
  } else {
    const { name } = split_long_option(text);
    if (name === '--in-place' || is_long_abbrev('--in-place', name)) {
      return true;
    } else {
      return false;
    }
  }
}

/** Compressor basenames `sort --compress-program`/`tar -I` may run (fixed single-purpose tools). */
const SAFE_COMPRESS_PROGRAMS = new Set([
  'cat',
  'gzip',
  'gunzip',
  'bzip2',
  'bunzip2',
  'xz',
  'unxz',
  'lz4',
  'zstd',
  'compress',
  'uncompress',
]);

/**
 * Returns the program `sort --compress-program` would run, if any.
 *
 * Covers separate, `=` and abbreviated (`--comp=`) forms.
 *
 * @param words - Statement words.
 * @returns The program word, or null when the flag is absent.
 */
function sort_compress_program(words: string[]): string | null {
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index] ?? '';
    if (is_long_abbrev('--compress-program', word.split('=')[0] ?? word)) {
      if (word.includes('=')) {
        return word.slice(word.indexOf('=') + 1);
      } else {
        return words[index + 1] ?? '';
      }
    }
  }
  return null;
}

/**
 * Tests whether a compressor program is a fixed single-purpose tool.
 *
 * Only the first word matters (`gzip -9` runs `gzip`). A quoted or spliced
 * name does not match the set and fails closed.
 *
 * @param program - Program text from a compressor option.
 * @returns True for a fixed compressor basename.
 */
function is_safe_compress_program(program: string): boolean {
  const bin = (program.split(/\s+/)[0] ?? '').split('/').pop() ?? '';
  return SAFE_COMPRESS_PROGRAMS.has(bin.replace(/['"]/g, '').toLowerCase());
}

/** Long `tar` options that run a command (per file or at a checkpoint). */
const TAR_EXEC_LONGS = ['--to-command', '--checkpoint-action'];

/**
 * Tests whether a word is a `tar` option that runs a command.
 *
 * Covers `--to-command` and `--checkpoint-action` in separate, `=` and
 * abbreviated forms. A bare `--checkpoint` only sets an interval.
 *
 * @param text - Raw word text.
 * @returns True for a command-running tar option.
 */
function is_tar_exec_option(text: string): boolean {
  if (!text.startsWith('--')) {
    return false;
  } else {
    const { name } = split_long_option(text);
    return TAR_EXEC_LONGS.some((full) => name === full || is_long_abbrev(full, name));
  }
}

/**
 * Returns the program `tar -I`/`--use-compress-program` would run, if any.
 *
 * Covers `-I prog`, `-Iprog`, `--use-compress-program=prog` and the
 * separate long form.
 *
 * @param words - Statement words.
 * @returns The program text, or null when the flag is absent.
 */
function tar_compress_program(words: string[]): string | null {
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index] ?? '';
    if (word === '-I') {
      return words[index + 1] ?? '';
    } else if (word.startsWith('-I') && !word.startsWith('--')) {
      return word.slice(2);
    } else if (word.startsWith('--')) {
      const { name, value } = split_long_option(word);
      if (name === '--use-compress-program' || is_long_abbrev('--use-compress-program', name)) {
        return value ?? words[index + 1] ?? '';
      } else {
        // Another long option — keep scanning.
      }
    } else {
      // Another word — keep scanning.
    }
  }
  return null;
}

/** Long `git` options that take a separate value word before the subcommand. */
const GIT_VALUE_LONGS = new Set(['--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);

/**
 * Returns the index of the real `git` subcommand word.
 *
 * Global options come first (`git -C dir -c key=value --git-dir=path
 * clean`): `-C`/`-c` take the next word or an attached value, the long
 * value options in `GIT_VALUE_LONGS` take the next word or an `=` value,
 * and other flags take none. The first plain word is the subcommand.
 *
 * @param words - Statement words (the first word is `git`).
 * @returns The subcommand index, or -1 when there is none.
 */
function git_subcommand_index(words: string[]): number {
  let index = 1;
  while (index < words.length) {
    const word = words[index] ?? '';
    if (word === '--' || word === '-') {
      return -1;
    } else if (!word.startsWith('-')) {
      return index;
    } else if (word.startsWith('--')) {
      const { name, value } = split_long_option(word);
      index += value !== null || !GIT_VALUE_LONGS.has(name) ? 1 : 2;
    } else {
      let consumed_next = false;
      for (let pos = 1; pos < word.length; pos += 1) {
        const flag = word[pos] ?? '';
        if (flag === 'C' || flag === 'c') {
          consumed_next = pos === word.length - 1;
          break;
        } else {
          // No-argument short option (`-p`, `-P`) — keep scanning letters.
        }
      }
      index += consumed_next ? 2 : 1;
    }
  }
  return -1;
}

/**
 * Returns the real `git` subcommand (`clean` for `git -C . clean -fdx`).
 *
 * @param words - Statement words (the first word is `git`).
 * @returns The lowercase subcommand, or empty when absent.
 */
function git_subcommand(words: string[]): string {
  const index = git_subcommand_index(words);
  return index === -1 ? '' : (words[index] ?? '').toLowerCase();
}

/**
 * `git` subcommands this table knows (any other word may be a repo alias).
 *
 * Verified against the installed `git-*` builtins. Exec/network builtins
 * stay out on purpose (`filter-branch`, `fast-import`, `difftool`,
 * transports): an unlisted builtin reads high like an alias (task 073
 * follow-up). Known only exempts the alias-high rule — no class below
 * medium comes from being listed here.
 */
const KNOWN_GIT_SUBCOMMANDS = new Set([
  ...LOW_GIT_SUBCOMMANDS,
  ...MEDIUM_GIT_SUBCOMMANDS,
  'am',
  'annotate',
  'apply',
  'archive',
  'bisect',
  'branch',
  'bugreport',
  'bundle',
  'cat-file',
  'check-attr',
  'check-ignore',
  'check-mailmap',
  'check-ref-format',
  'checkout-index',
  'cherry',
  'cherry-pick',
  'clean',
  'column',
  'commit-graph',
  'commit-tree',
  'config',
  'count-objects',
  'describe',
  'diagnose',
  'diff-files',
  'diff-index',
  'diff-tree',
  'fast-export',
  'fetch-pack',
  'for-each-ref',
  'fmt-merge-msg',
  'format-patch',
  'fsck',
  'gc',
  'get-tar-commit-id',
  'hash-object',
  'help',
  'index-pack',
  'init',
  'init-db',
  'interpret-trailers',
  'ls-remote',
  'ls-tree',
  'mailinfo',
  'mailsplit',
  'maintenance',
  'merge-base',
  'merge-file',
  'merge-tree',
  'mktag',
  'mktree',
  'multi-pack-index',
  'mv',
  'name-rev',
  'notes',
  'pack-objects',
  'pack-redundant',
  'pack-refs',
  'patch-id',
  'prune',
  'prune-packed',
  'range-diff',
  'read-tree',
  'rebase',
  'reflog',
  'remote',
  'repack',
  'replace',
  'request-pull',
  'rerere',
  'reset',
  'restore',
  'rev-list',
  'revert',
  'rm',
  'show-branch',
  'show-index',
  'show-ref',
  'sparse-checkout',
  'stage',
  'stripspace',
  'submodule',
  'symbolic-ref',
  'unpack-file',
  'update-index',
  'update-ref',
  'update-server-info',
  'var',
  'verify-commit',
  'verify-pack',
  'verify-tag',
  'version',
  'whatchanged',
  'worktree',
  'write-tree',
]);

/** `git -c` keys that execute code or redirect trust, matched exactly. */
const GIT_UNSAFE_CONFIG_EXACT = new Set([
  'core.pager',
  'core.editor',
  'core.fsmonitor',
  'core.sshcommand',
  'core.hookspath',
  'core.askpass',
  'sequence.editor',
]);

/** Config sections where any key can execute or redirect trust. */
const GIT_UNSAFE_CONFIG_SECTIONS = [
  'pager',
  'alias',
  'credential',
  'url',
  'include',
  'includeif',
  'filter',
  'diff',
  'trailer',
  'protocol',
  'mergetool',
  'difftool',
];

/**
 * Tests whether `git` gets a dangerous `-c` config override.
 *
 * Only flags before the subcommand count (`git switch -c` creates a
 * branch). A pair without `=` and `--config-env` (value from the
 * environment) fail closed.
 *
 * @param words - Statement words.
 * @returns True for an exec-capable config override.
 */
function is_git_unsafe_config(words: string[]): boolean {
  const is_dangerous_pair = (pair: string): boolean => {
    const eq = pair.indexOf('=');
    if (eq === -1) {
      return true;
    }
    const key = pair.slice(0, eq).toLowerCase();
    if (GIT_UNSAFE_CONFIG_EXACT.has(key)) {
      return true;
    } else {
      return GIT_UNSAFE_CONFIG_SECTIONS.some((section) => key === section || key.startsWith(`${section}.`));
    }
  };
  // Only words before the real subcommand count: a value word of `-C` or
  // `--git-dir` is not the subcommand, so `-c` after it still counts.
  const sub_at = git_subcommand_index(words);
  const end = sub_at === -1 ? words.length : sub_at;
  for (let index = 1; index < end; index += 1) {
    const word = words[index] ?? '';
    if (word === '--config-env' || word.startsWith('--config-env=')) {
      return true;
    } else if (word === '-c') {
      if (is_dangerous_pair(words[index + 1] ?? '')) {
        return true;
      } else {
        // Benign pair: skip its value, which is not a flag.
        index += 1;
      }
    } else if (/^-c[^-\s]/.test(word) && !word.startsWith('--')) {
      if (is_dangerous_pair(word.slice(2))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Tests whether a word is an unsafe `awk` loader/writer flag.
 *
 * Covers the exact flags plus `=` forms and unambiguous prefixes:
 * `--incl*`/`--load*`/`--dump*`/`--pretty*`/`--prof*`/`--tra*`. A bare
 * `--l`, `--d`, `--p` or `--pr` is ambiguous and fails closed.
 *
 * @param text - Raw word text.
 * @returns True for a code-load or file-write flag.
 */
function is_awk_unsafe_flag(text: string): boolean {
  for (const flag of AWK_UNSAFE_FLAG) {
    if (text === flag || text.startsWith(`${flag}=`)) {
      return true;
    } else if (flag.length === 2 && text.startsWith(flag) && !text.startsWith('--')) {
      return true;
    } else {
      // Exact, `=` or short-attached form — keep checking prefixes below.
    }
  }
  if (!text.startsWith('--')) {
    return false;
  } else {
    const { name } = split_long_option(text);
    if (name === '--l' || is_long_abbrev('--load', name)) {
      return true;
    } else if (name === '--i' || is_long_abbrev('--include', name)) {
      return true;
    } else if (name === '--d' || is_long_abbrev('--dump-variables', name)) {
      return true;
    } else if (name === '--p' || is_long_abbrev('--profile', name)) {
      return true;
    } else if (name === '--o' || is_long_abbrev('--pretty-print', name)) {
      return true;
    } else if (name === '--pr' || name.startsWith('--pre') || name.startsWith('--pro')) {
      return true;
    } else if (name === '--t' || name === '--tr' || name === '--tra' || is_long_abbrev('--trace', name)) {
      return true;
    } else {
      return false;
    }
  }
}

/**
 * Tests whether a word is an `awk` program flag with a separate argument.
 *
 * Covers `-e`, `--source` and `--so*` abbreviations.
 *
 * @param text - Raw word text.
 * @returns True for a separate-arg program flag.
 */
function is_awk_source_flag(text: string): boolean {
  if (text === '-e' || text === '--source') {
    return true;
  } else if (!text.startsWith('--') || text.includes('=')) {
    return false;
  } else if (text.startsWith('--sa')) {
    return false;
  } else {
    return is_long_abbrev('--source', text);
  }
}

/**
 * Tests whether a word selects a `sort` output file.
 *
 * Covers `-o out`, `-oout`, `-ro out` bundling and `--output`,
 * `--out=out`, `--o=out` abbreviations.
 *
 * @param text - Raw word text.
 * @returns True for an output flag.
 */
function is_sort_output_flag(text: string): boolean {
  if (text === '-o' || text === '--output') {
    return true;
  } else if (text.startsWith('-o') && !text.startsWith('--')) {
    return true;
  } else if (/^-[^-]*o/.test(text) && !text.startsWith('--')) {
    return true;
  } else if (!text.startsWith('--')) {
    return false;
  } else {
    const { name } = split_long_option(text);
    if (name === '--output' || is_long_abbrev('--output', name)) {
      return true;
    } else {
      return false;
    }
  }
}

/**
 * Tests whether a word is an unsafe `sort` flag (exec or temp write).
 *
 * Covers `--compress-program` (exec, plus `--comp*` abbrev), `-T` and
 * `--temporary-directory` (write, plus `--temp*`), and `--files0-from`
 * (scope bypass, plus `--files*`). Short `-T` attached (`-Tdir`) counts.
 *
 * @param text - Raw word text.
 * @returns True for an exec/temp/list flag.
 */
function is_sort_unsafe_flag(text: string): boolean {
  if (text === '-T') {
    return true;
  } else if (text.startsWith('-T') && !text.startsWith('--')) {
    return true;
  } else if (!text.startsWith('--')) {
    return false;
  } else {
    const { name } = split_long_option(text);
    if (is_long_abbrev('--compress-program', name) || is_long_abbrev('--temporary-directory', name)) {
      return true;
    } else if (is_long_abbrev('--files0-from', name)) {
      return true;
    } else {
      return false;
    }
  }
}

/**
 * Tests whether a `git` invocation carries an exec/write flag.
 *
 * Covers `--output` (write), `-O`/`--open-files-in-pager` (exec),
 * `--textconv` and `--ext-diff` (exec via drivers). Long `=` and
 * unambiguous prefixes (`--out*`, `--open*`, `--text*`, `--ext*`) count.
 *
 * @param words - Statement words.
 * @returns True for an exec/write flag.
 */
function has_git_unsafe_flag(words: string[]): boolean {
  for (const word of words.slice(1)) {
    if (word === '-O' || (word.startsWith('-O') && !word.startsWith('--'))) {
      return true;
    } else if (!word.startsWith('-')) {
    } else if (!word.startsWith('--')) {
    } else {
      const { name } = split_long_option(word);
      if (is_long_abbrev('--output', name)) {
        return true;
      } else if (is_long_abbrev('--open-files-in-pager', name)) {
        return true;
      } else if (is_long_abbrev('--textconv', name)) {
        return true;
      } else if (is_long_abbrev('--ext-diff', name)) {
        return true;
      } else {
      }
    }
  }
  return false;
}

/**
 * Commands that execute stdin when piped or redirected (`| bash`, `< script`).
 *
 * A bare `bash` reads commands from stdin; `python3` reads a program the
 * same way. `cat`/`sort`/`grep` also read stdin but only output or filter,
 * so they stay out of this set.
 */
const STDIN_EXEC_COMMANDS = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'ksh',
  'node',
  'deno',
  'bun',
  'python',
  'python3',
  'perl',
  'ruby',
  'php',
  'lua',
  'mysql',
  'psql',
  'sqlite3',
]);

/**
 * Tests whether a word list carries an input redirect (`< file`).
 *
 * `<<` (heredoc) and `<(` (process substitution) are handled elsewhere;
 * a bare `<` means the command reads its program or data from a file.
 *
 * @param words - Statement words.
 * @returns True when a bare `<` is present.
 */
function has_input_redirect(words: string[]): boolean {
  for (const word of words) {
    if (word === '<') {
      return true;
    } else if (word.startsWith('<') && !word.startsWith('<<') && !word.startsWith('<(')) {
      return true;
    } else {
    }
  }
  return false;
}

/**
 * Scans sed program text up to the closing delimiter.
 *
 * @param program - Program text.
 * @param at - Offset to start scanning.
 * @param delimiter - Delimiter character.
 * @returns The offset after the delimiter (or the program end).
 */
function scan_to_delimiter(program: string, at: number, delimiter: string): number {
  let index = at;
  while (index < program.length) {
    if (program[index] === '\\') {
      index += 2;
    } else if (program[index] === delimiter) {
      return index + 1;
    } else {
      index += 1;
    }
  }
  return program.length;
}

/**
 * Tests one sed program for a command that writes, executes or reads a file.
 *
 * The scanner walks the program, because an address is glued to its command
 * (`1w out`, `2r /etc/x`, `1e id`), so a word boundary never sees it. An
 * address regex (`/.../`) and the arguments of `s`/`y` are data, so a `w` or
 * an `r` inside them never counts. A command letter `w`, `W`, `r`, `R` or `e`
 * at a command position denies, and so does a `w` or `e` flag after a
 * substitution.
 *
 * @param program - Inline sed program text.
 * @returns True when the program only reads.
 */
function is_read_sed_program(program: string): boolean {
  let index = 0;
  while (index < program.length) {
    const char = program[index] ?? '';
    if (char === '\\') {
      index += 2;
    } else if (char === '/') {
      index = scan_to_delimiter(program, index + 1, '/');
    } else if (char === 's' || char === 'y') {
      const delimiter = program[index + 1] ?? '';
      if (delimiter === '' || /[A-Za-z0-9\\\n]/.test(delimiter)) {
        // No delimiter: keep walking, so a hidden command letter still counts.
        index += 1;
      } else {
        index = scan_to_delimiter(program, index + 2, delimiter);
        index = scan_to_delimiter(program, index, delimiter);
        const flags = /^[A-Za-z0-9]*/.exec(program.slice(index))?.[0] ?? '';
        if (/[we]/.test(flags)) {
          return false;
        }
        index += flags.length;
      }
    } else if (char === 'w' || char === 'W' || char === 'r' || char === 'R' || char === 'e') {
      return false;
    } else {
      index += 1;
    }
  }
  return true;
}

/**
 * Tests one inline program for a write, execute or read-file command.
 *
 * The awk test is conservative: any redirect, pipe, `system`, `getline` or
 * `@load` denies the class.
 *
 * @param base - Base command.
 * @param program - Inline program text.
 * @returns True when the program only reads.
 */
function is_read_program(base: string, program: string): boolean {
  return base === 'sed' ? is_read_sed_program(program) : !AWK_WRITE_COMMAND.test(program);
}

/** Inline `sed`/`awk` program text and the verdict of its commands. */
type ScriptPrograms = {
  /** Inline program and value spans that are not paths. */
  spans: WordSpan[];
  /** True when no program writes, executes or reads a file. */
  is_safe: boolean;
  /** True when the command only reads (`is_safe` plus no `-i`, `-f`). */
  is_read: boolean;
  /** True when an inline program is known-dangerous (write, exec, read-file). */
  is_known_bad: boolean;
};

/**
 * Reads the inline program text of one `sed` or `awk` statement.
 *
 * A safe program is text, never a path, so the path check skips it. An
 * unsafe program can name a file after `w` or `r`, so its span stays in the
 * path check. An in-place flag (`-i`) makes the command a write, and `-f`
 * puts the program in a file this check cannot read; both keep the unknown
 * verdict.
 *
 * @param base - Base command (`sed` or `awk`).
 * @param words - Words with spans (the first word is the base).
 * @returns The inline spans plus the verdict, or null when no program exists.
 */
function script_programs(base: string, words: WordSpan[]): ScriptPrograms | null {
  const spans: WordSpan[] = [];
  let is_safe = true;
  let is_read = true;
  let is_known_bad = false;
  let found = false;
  let saw_file = false;
  let index = 1;
  while (index < words.length) {
    const word = words[index] as WordSpan;
    const next = words[index + 1];
    if (word.text === '--') {
      break;
    } else if (base === 'sed' && is_in_place_flag(word.text)) {
      // `-i`, `-i.bak`, `--in-place=.bak`, `--in*`: rewrites the file.
      is_read = false;
      index += 1;
    } else if (base === 'awk' && word.text.startsWith('-i') && !word.text.startsWith('--')) {
      // `gawk -i` includes source code, like `--include`.
      is_safe = false;
      is_read = false;
      index += 1;
    } else if (is_file_flag(word.text)) {
      // The program lives in a file: this check cannot read it.
      is_safe = false;
      is_read = false;
      saw_file = true;
      index += 2;
    } else if (has_attached_file(word.text)) {
      // `-fprog`, `--file=prog`, `--fi=prog`: same file in one word.
      is_safe = false;
      is_read = false;
      saw_file = true;
      index += 1;
    } else if (base === 'awk' && is_awk_unsafe_flag(word.text)) {
      // gawk loads code (`-l`) or writes a file (`-d`, `-p`, `-o`).
      is_safe = false;
      is_read = false;
      is_known_bad = true;
      index += 1;
    } else if (
      SCRIPT_PROGRAM_FLAG.has(word.text) ||
      is_sed_expression_flag(word.text) ||
      is_awk_source_flag(word.text)
    ) {
      if (next === undefined) {
        return found ? { spans, is_safe, is_read: false, is_known_bad } : null;
      } else {
        spans.push(next);
        const safe = is_read_program(base, next.text);
        is_safe = is_safe && safe;
        is_read = is_read && safe;
        is_known_bad = is_known_bad || !safe;
        found = true;
        index += 2;
      }
    } else if (attached_program_value(base, word.text) !== null) {
      // `-e'prog'`, `--expression=prog`, `--source=prog` in one word.
      const program = attached_program_value(base, word.text) ?? '';
      spans.push(word);
      const safe = is_read_program(base, program);
      is_safe = is_safe && safe;
      is_read = is_read && safe;
      is_known_bad = is_known_bad || !safe;
      found = true;
      index += 1;
    } else if (SCRIPT_VALUE_FLAG.has(word.text)) {
      if (next !== undefined) {
        spans.push(next);
      } else {
        // No value word — nothing to skip.
      }
      index += 2;
    } else if (word.text.startsWith('-')) {
      index += 1;
    } else if (found) {
      // The remaining operands are files: the path check keeps them.
      index += 1;
    } else {
      // The first plain operand is the program (no `-e` given). After `-f`
      // it is a data file, so only an explicit program counts as known-bad.
      spans.push(word);
      const safe = is_read_program(base, word.text);
      is_safe = is_safe && safe;
      is_read = is_read && safe;
      is_known_bad = is_known_bad || (!saw_file && !safe);
      found = true;
      index += 1;
    }
  }
  return found ? { spans, is_safe, is_read, is_known_bad } : null;
}

/**
 * Splits a script into statements without running it.
 *
 * Splits on `;`, `&&`, `||`, `|`, `&` and newline when unquoted and outside
 * `$(...)`, backticks and `<(...)`. Reports an opaque parse on unterminated
 * quotes, backticks, substitutions and on heredoc (`<<`).
 *
 * @param script - Raw command script.
 * @returns The trimmed non-empty parts plus the opaque flag.
 */
export function split_statements(script: string): { parts: string[]; opaque: boolean } {
  const normalized = script.replace(/\r\n/g, '\n');
  const parts: string[] = [];
  let current = '';
  let in_single = false;
  let in_double = false;
  let in_backtick = false;
  let depth = 0;
  let opaque = false;
  let index = 0;
  const size = normalized.length;

  function push_part(): void {
    const trimmed = current.trim();
    if (trimmed !== '') {
      parts.push(trimmed);
    }
    current = '';
  }

  while (index < size) {
    const ch = normalized[index] ?? '';
    const next = normalized[index + 1] ?? '';
    if (ch === '\\' && next === '\n') {
      current += ' ';
      index += 2;
    } else if (ch === '\\' && !in_single && next !== '') {
      current += ch + next;
      index += 2;
    } else if (in_single) {
      current += ch;
      if (ch === "'") {
        in_single = false;
      }
      index += 1;
    } else if (in_backtick) {
      current += ch;
      if (ch === '`') {
        in_backtick = false;
      }
      index += 1;
    } else if (in_double) {
      current += ch;
      if (ch === '"') {
        in_double = false;
      } else if (ch === '`') {
        in_backtick = true;
      } else if (ch === '$' && next === '(') {
        depth += 1;
        current += next;
        index += 1;
      } else if (ch === ')' && depth > 0) {
        depth -= 1;
      }
      index += 1;
    } else if (ch === "'") {
      in_single = true;
      current += ch;
      index += 1;
    } else if (ch === '"') {
      in_double = true;
      current += ch;
      index += 1;
    } else if (ch === '`') {
      in_backtick = true;
      current += ch;
      index += 1;
    } else if (ch === '$' && next === '(') {
      depth += 1;
      current += ch + next;
      index += 2;
    } else if ((ch === '<' || ch === '>') && next === '(') {
      depth += 1;
      current += ch + next;
      index += 2;
    } else if (ch === '<' && next === '<') {
      opaque = true;
      current += ch + next;
      index += 2;
    } else if (ch === ')' && depth > 0) {
      depth -= 1;
      current += ch;
      index += 1;
    } else if (depth > 0) {
      current += ch;
      index += 1;
    } else if (ch === '\n' || ch === ';') {
      push_part();
      index += 1;
    } else if (ch === '&' && next === '&') {
      push_part();
      index += 2;
    } else if (ch === '|' && next === '|') {
      push_part();
      index += 2;
    } else if (ch === '|' || ch === '&') {
      push_part();
      index += 1;
    } else {
      current += ch;
      index += 1;
    }
  }
  push_part();
  if (in_single || in_double || in_backtick || depth > 0) {
    opaque = true;
  }
  return { parts, opaque };
}

/** Commands whose standard input is literal data, never code (heredoc-safe). */
const HEREDOC_SAFE_COMMANDS = new Set(['cat', 'tee']);

/**
 * Matches one quoted heredoc marker, for example `<<'EOF'`.
 *
 * A quoted marker turns off parameter and command expansion in the body, so
 * the body is literal data. An unquoted marker does not match, so such a
 * script keeps the opaque verdict.
 */
const HEREDOC_MARKER = /<<-?\s*(['"])([A-Za-z0-9_]+)\1/;

/** One heredoc marker that is not inside a quoted string. */
type HeredocMarker = {
  /** Offset of `<<` in the line. */
  index: number;
  /** Marker text, for example `<<'EOF'`. */
  text: string;
  /** Delimiter word, for example `EOF`. */
  name: string;
};

/**
 * Reports whether an offset sits inside a quoted string.
 *
 * A marker inside quotes is text for the command (`echo "<<'EOF'"`), not a
 * heredoc. A backslash escape is skipped, which fails closed on odd quotes.
 *
 * @param line - Line to scan.
 * @param at - Offset to test.
 * @returns True when the offset is inside a single or double quote.
 */
function is_inside_quotes(line: string, at: number): boolean {
  let single = false;
  let double = false;
  for (let position = 0; position < at; position++) {
    const char = line[position] ?? '';
    if (char === '\\') {
      position += 1;
    } else if (char === "'" && !double) {
      single = !single;
    } else if (char === '"' && !single) {
      double = !double;
    } else {
      // An ordinary character — the quote state does not change.
    }
  }
  return single || double;
}

/**
 * Returns the heredoc markers of one line that are not inside quotes.
 *
 * @param line - Line to scan.
 * @returns The markers in order (empty when the line has none).
 */
function heredoc_markers(line: string): HeredocMarker[] {
  const markers: HeredocMarker[] = [];
  const scan = new RegExp(HEREDOC_MARKER.source, 'g');
  let match = scan.exec(line);
  while (match !== null) {
    if (!is_inside_quotes(line, match.index)) {
      markers.push({ index: match.index, text: match[0], name: match[2] ?? '' });
    } else {
      // A quoted marker is text for the command, not a heredoc.
    }
    match = scan.exec(line);
  }
  return markers;
}

/**
 * Removes the heredoc bodies from a script before the class table reads it.
 *
 * Every marker on a line must name a writer (`cat`, `tee`) that reads data,
 * and the bodies follow in marker order, as the shell reads them. Any other
 * shape returns null, and the caller keeps the fail-closed opaque verdict: a
 * shell, an interpreter or a database client executes the body instead of
 * writing it.
 *
 * @param script - Command script to strip.
 * @returns The script without the bodies, or null for an unsafe heredoc.
 */
export function strip_heredoc_bodies(script: string): string | null {
  const lines = script.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    const markers = heredoc_markers(line);
    if (markers.length === 0) {
      kept.push(line);
      index += 1;
      continue;
    }
    if (
      line.includes('<<<') ||
      !markers.every((marker) => HEREDOC_SAFE_COMMANDS.has(heredoc_reader(line, marker.index)))
    ) {
      return null;
    } else {
      // Quoted markers for writers — strip them and the bodies below.
    }
    let cleaned = line;
    for (const marker of [...markers].reverse()) {
      cleaned = `${cleaned.slice(0, marker.index)} ${cleaned.slice(marker.index + marker.text.length)}`;
    }
    kept.push(cleaned);
    index += 1;
    for (const marker of markers) {
      const is_dash = marker.text.startsWith('<<-');
      let closed = false;
      while (index < lines.length) {
        const body = lines[index] ?? '';
        index += 1;
        if ((is_dash ? body.replace(/^\t+/, '') : body).trimEnd() === marker.name) {
          closed = true;
          break;
        } else {
          // Body line — data for the writer, removed from the shell view.
        }
      }
      if (!closed) {
        return null;
      } else {
        // Body consumed — the next body or the next shell line follows.
      }
    }
  }
  return kept.join('\n');
}

/**
 * Returns the base command that reads one heredoc.
 *
 * The reader is the last command before the marker on the same line, so
 * `cd x && cat > f <<'EOF'` reads as `cat`. A quoted separator makes the
 * split wrong and the caller fails closed.
 *
 * @param line - Line that holds the marker.
 * @param at - Marker start offset in the line.
 * @returns The lowercase base command, or empty when absent.
 */
function heredoc_reader(line: string, at: number): string {
  const parts = line.slice(0, at).split(/&&|\|\||[;|]/);
  return base_command_of(parts[parts.length - 1] ?? '');
}

/**
 * Extracts nested commands from substitutions.
 *
 * Removes `$(...)`, `<(...)`, `>(...)` and backticks (arithmetic `$((...))`
 * is blanked, not classified). Leftover openers mean an opaque parse.
 *
 * @param statement - Single statement text.
 * @returns The outer text plus the inner bodies and the opaque flag.
 */
function extract_substitutions(statement: string): { outer: string; inners: string[]; opaque: boolean } {
  let outer = statement.replace(/\$\(\([^()]*\)\)/g, ' ');
  const inners: string[] = [];
  for (let pass = 0; pass < MAX_SUBSTITUTION_PASSES; pass += 1) {
    let found = false;
    outer = outer.replace(/\$\(([^()]*)\)/g, (_whole: string, inner: string): string => {
      found = true;
      inners.push(inner);
      return ' ';
    });
    outer = outer.replace(/[<>]\(([^()]*)\)/g, (_whole: string, inner: string): string => {
      found = true;
      inners.push(inner);
      return ' ';
    });
    outer = outer.replace(/`([^`]*)`/g, (_whole: string, inner: string): string => {
      found = true;
      inners.push(inner);
      return ' ';
    });
    if (!found) {
      break;
    }
  }
  let opaque = false;
  if (outer.includes('$(') || outer.includes('<(') || outer.includes('`')) {
    opaque = true;
  }
  return { outer, inners, opaque };
}

/**
 * Returns true when a basename names a credential file.
 *
 * Covers `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519` and the `id_*`
 * glob, plus `*.pem`, `*.key` and `*.p12` endings (globs included).
 *
 * @param base - Lowercase basename.
 * @returns True when the name is a credential.
 */
function is_credential_basename(base: string): boolean {
  if (base.startsWith('id_')) {
    return true;
  } else {
    return (
      base.endsWith('.pem') ||
      base.endsWith('.key') ||
      base.endsWith('.p12') ||
      base.endsWith('.pfx') ||
      base.endsWith('.token')
    );
  }
}

/**
 * Returns true when a basename is an env file (except the example template).
 *
 * @param base - Lowercase basename.
 * @returns True for `.env`, `.env.*` and `*.env` shapes.
 */
function is_env_basename(base: string): boolean {
  if (base === '.env.example' || base.startsWith('.env.example.')) {
    return false;
  } else {
    return base.endsWith('.env') || base.startsWith('.env.') || base.startsWith('.env*') || base.startsWith('.env?');
  }
}
/**
 * Returns true when a basename matches a known credential name or glob.
 *
 * Exact names (`id_rsa`, `x.pem`) match directly. Patterns with glob
 * characters (`id_*`, `i?_rsa`, `*.pem`) match when they accept a known
 * credential name or a `x.pem`, `x.key`, `x.p12` shape.
 *
 * @param base - Lowercase basename (may hold glob characters).
 * @returns True when the name is a credential.
 */
function matches_credential_basename(base: string): boolean {
  if (is_credential_basename(base)) {
    return true;
  }
  if (!/[*?[]/.test(base)) {
    return false;
  }
  const source = base
    .replace(/[.+^${}()|\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  let pattern: RegExp;
  try {
    pattern = new RegExp(`^(?:${source})$`, 'i');
  } catch {
    return false;
  }
  if (['notes.txt', 'a.txt', 'Dockerfile'].some((name) => pattern.test(name))) {
    // Too broad (`*` alone): it matches ordinary files, so it names nothing.
    return false;
  }
  if (['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'].some((name) => pattern.test(name))) {
    return true;
  } else {
    return pattern.test('x.pem') || pattern.test('x.key') || pattern.test('x.p12') || pattern.test('x.token');
  }
}

/**
 * Returns true when one token names a credential path.
 *
 * Task-exact list: `.env` (except `.env.example`), `id_*` basenames,
 * `.aws/credentials`, `*.pem`, `*.key` and `.tell/**`. A leading `@`
 * names an upload file (`curl -d @.env`). A colon suffix is checked too
 * (`git show HEAD:.env`). Quote splicing (`'.en'v`) is removed by the
 * caller before the check.
 *
 * @param token - Lowercase token.
 * @returns True when the token is a credential path.
 */
function is_credential_token(token: string): boolean {
  const candidate = token.startsWith('@') && token.length > 1 ? token.slice(1) : token;
  const base = candidate.split('/').pop() ?? '';
  if (base !== '' && is_env_basename(base)) {
    return true;
  }
  if (candidate.startsWith('.') && /[*?[]/.test(candidate)) {
    return true;
  }
  if (base !== '' && matches_credential_basename(base)) {
    return true;
  }
  if (candidate.includes('.aws/credentials')) {
    return true;
  }
  if (token === '.tell' || token.startsWith('.tell/') || token.includes('/.tell/') || token.endsWith('/.tell')) {
    return true;
  }
  if (token === '.git' || token.startsWith('.git/') || token.includes('/.git/') || token.endsWith('/.git')) {
    return true;
  }
  const colon_at = token.lastIndexOf(':');
  if (colon_at !== -1) {
    const suffix = token.slice(colon_at + 1).replace(/^\/+/, '');
    if (suffix !== '' && suffix !== token && is_credential_token(suffix)) {
      return true;
    }
  }
  return false;
}

/**
 * Canonicalizes eval code for substring matching.
 *
 * Quote/whitespace/`+` splicing (`'child'+'_process'`, `system ("id")`)
 * rebuilds the marker after stripping, so obfuscation by splitting fails
 * closed. Markers stay lowercase, quote-free substrings.
 *
 * @param code - Raw eval code.
 * @returns The lowered code without quotes, whitespace or `+`.
 */
function canonical_eval_code(code: string): string {
  return code.toLowerCase().replace(/['"`\s+]/g, '');
}

/**
 * Tests whether eval code names a forbidden primitive.
 *
 * @param code - Raw eval code.
 * @returns True when any marker matches the raw or canonical form.
 */
function has_forbidden_eval(code: string): boolean {
  if (/\bFunction\s*\(/.test(code)) {
    return true;
  } else {
    const lowered = code.toLowerCase();
    const canonical = canonical_eval_code(code);
    return EVAL_FORBIDDEN_SUBSTRINGS.some((marker) => lowered.includes(marker) || canonical.includes(marker));
  }
}

/**
 * Decodes ANSI-C escape sequences (`\xNN`, `\NNN`, `\uNNNN`).
 *
 * @param body - Raw `$'...'` body without the quotes.
 * @returns The decoded text.
 */
function decode_ansi_c_body(body: string): string {
  return body
    .replace(/\\x([0-9a-fA-F]{2})/g, (_whole: string, hex: string): string => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_whole: string, hex: string): string => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\([0-7]{1,3})/g, (_whole: string, oct: string): string => String.fromCharCode(parseInt(oct, 8)));
}

/**
 * Decodes every ANSI-C `$'...'` body in a script.
 *
 * Sliced credentials (`$'\x2e'$'env'`) concatenate to `.env` in the shell,
 * but no single body names it — whole-script decoding closes that wash.
 *
 * @param script - Raw command script.
 * @returns The script with each `$'...'` body decoded.
 */
function decode_ansi_c_script(script: string): string {
  return script.replace(/\$'((?:[^'\\]|\\.)*)'/g, (_whole: string, body: string): string =>
    decode_ansi_c_body(body ?? ''),
  );
}

/**
 * Returns true when an ANSI-C quoted string hides a credential name.
 *
 * `$'\x2eenv'` is `.env`: the literal name never appears. Only bodies with
 * hex, unicode or octal escapes are decoded; plain `$'\n'` stays allowed.
 *
 * @param script - Command script to inspect.
 * @returns True when a decoded body names a credential.
 */
function touches_ansi_c_credential(script: string): boolean {
  const pattern = /\$'((?:[^'\\]|\\.)*)'/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(script)) !== null) {
    const body = match[1] ?? '';
    if (!/\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[0-7])/.test(body)) {
      continue;
    }
    if (is_credential_token(decode_ansi_c_body(body).toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when a script names a credential path anywhere.
 *
 * Credential reads are forbidden even inside the workspace. Unlike the
 * read-only gate, plain absolute paths never count: only task names do.
 * Otherwise every outside read would collapse to forbidden instead of
 * medium.
 *
 * @param script - Command script to inspect.
 * @returns True when the script names a credential.
 */
function touches_credential_path(script: string): boolean {
  if (touches_ansi_c_credential(script)) {
    return true;
  }
  // Sliced ANSI-C (`$'\x2e'$'env'`) only names the secret after decoding.
  const decoded = decode_ansi_c_script(script);
  // `find -path '*/x/*'` and `grep --exclude-dir=x` name patterns, not paths.
  const without_patterns = decoded.replace(PATH_PREDICATE_PATTERN, ' ');
  const dequoted = without_patterns.replace(/['"]/g, '').replace(/\\/g, '');
  for (const raw of script_path_tokens(dequoted)) {
    // Brace expansion never runs here: `{a.txt,.env}` names `.env`.
    for (const piece of raw.split(/[{,}]/)) {
      const token = piece.toLowerCase();
      if (token !== '' && is_credential_token(token)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns true when a path token escapes the working directory.
 *
 * `/tmp` counts as inside. `~` and `$HOME` count as outside (fail-closed).
 * Relative globs are skipped (inside); absolute globs are checked lexically
 * so `/etc/*.conf` counts as outside. A `$` inside an absolute token fails
 * closed to outside. With a realpath port, each token resolves through
 * symlinks and an unprovable token counts as outside; without one (the
 * browser surface) the check stays lexical.
 *
 * @param statement - Statement text without substitutions.
 * @param cwd - Working directory.
 * @param resolve_path_token - Injected realpath port (Node hosts only).
 * @returns True when any path token resolves outside `cwd`.
 */
function touches_outside_cwd(statement: string, cwd: string, resolve_path_token?: ResolvePathToken): boolean {
  const base = cwd.trim().replace(/\/+$/, '') || '/';
  if (base === '') {
    return false;
  }
  // A safe sed/awk program is text, not a path; an unsafe one can name a
  // file after `w`/`r`, so its span stays in the check.
  const command = base_command_of(statement);
  const programs =
    command === 'sed' || command === 'awk' ? script_programs(command, statement_word_spans(statement)) : null;
  let scanned = statement;
  for (const span of programs?.is_safe === true ? programs.spans : []) {
    scanned = `${scanned.slice(0, span.start)}${' '.repeat(span.end - span.start)}${scanned.slice(span.end)}`;
  }
  for (const raw of script_path_tokens(scanned)) {
    const token = raw.replace(/^["']|["']$/g, '');
    if (token === '' || token.startsWith('-')) {
      continue;
    }
    if (DISCARD_DEVICE_TOKEN_PATTERN.test(token)) {
      // `/dev/null` is not a read outside the working directory.
      continue;
    }
    if (token.includes('://')) {
      continue;
    }
    if (/[*?$[\]{}()|;&<>"'`]/.test(token)) {
      // shortcut: unresolvable $VAR could point outside — fail closed to outside.
      // Revisit when variable tracking exists.
      if (/^\$[A-Za-z_0-9{*?@#]/.test(token) && !token.startsWith('$(') && !token.startsWith('${HOME}')) {
        return true;
      }
      if (/^(~|\$HOME|\$\{HOME\})/.test(token)) {
        return true;
      } else if (token.startsWith('/') && token.includes('$')) {
        return true;
      } else if (token.startsWith('/')) {
        // Absolute glob: check lexically below instead of skipping.
      } else {
        continue;
      }
    }
    if (/^(~|\$HOME|\$\{HOME\})/.test(token)) {
      return true;
    }
    const absolute = token.startsWith('/') ? token : `${base}/${token}`;
    const inside_lexical = is_token_inside_cwd(absolute, base);
    // The `/tmp` exception covers scratch paths outside the cwd only: a
    // token lexically inside the cwd still goes through the resolver, so a
    // workspace under `/tmp` cannot hide a symlink escape behind it.
    if (!inside_lexical && is_token_inside_cwd(absolute, '/tmp')) {
      continue;
    }
    if (resolve_path_token !== undefined) {
      if (is_token_real_inside_cwd(absolute, base, resolve_path_token)) {
      } else {
        return true;
      }
    } else if (inside_lexical) {
    } else {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when `rm` removes only build directories.
 *
 * @param words - Statement words.
 * @returns True when every path arg is a build directory name.
 */
function is_build_only_rm(words: string[]): boolean {
  let seen_path = false;
  for (const word of words.slice(1)) {
    if (word.startsWith('-')) {
      continue;
    }
    if (word === '--') {
      continue;
    }
    seen_path = true;
    const cleaned = word.replace(/\/+$/, '');
    const base = (cleaned.split('/').pop() ?? '').toLowerCase();
    if (!BUILD_DIRS.has(base)) {
      return false;
    }
  }
  return seen_path;
}

/**
 * Returns the eval code after the flag, or null when no eval flag exists.
 *
 * @param words - Statement words.
 * @returns The code text, or null.
 */
function eval_code_of(words: string[]): string | null {
  for (let index = 1; index < words.length; index += 1) {
    if (EVAL_FLAGS.has(words[index] ?? '')) {
      return words.slice(index + 1).join(' ');
    }
  }
  return null;
}

/**
 * Tests one low (read-only) statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the statement is read-only.
 */
function is_low_read(statement: string, words: string[]): boolean {
  if (words.length === 0 || (words[0] ?? '').includes('=')) {
    return false;
  }
  const base = base_command_of(statement);
  if (base === 'sed' || base === 'awk') {
    // A program with no write, exec or read-file command only reads.
    return script_programs(base, statement_word_spans(statement))?.is_read === true;
  } else {
    // Every other command keeps the allowlist and the named checks below.
  }
  if (base === 'printf') {
    // `printf -v` writes a variable instead of printing.
    return !words.slice(1).some((word) => word === '-v' || (/^-v./.test(word) && !word.startsWith('--')));
  }
  if (LOW_BASE_COMMANDS.has(base)) {
    return true;
  }
  if (base === 'find') {
    return !/\s-(delete|execdir|exec|okdir|ok|fprintf|fprint|fls)\b/.test(` ${statement} `);
  }
  if (base === 'sort') {
    return !words.some((word) => is_sort_output_flag(word) || is_sort_unsafe_flag(word));
  }
  if (base === 'git') {
    // Only a plain subcommand reads at low here. With global options
    // (`git -C dir status`, `git -c k=v status`) the word is an option, so
    // the statement stays medium — the destructive and VCS readers below
    // skip the options to find the real subcommand (task 073 decision).
    const sub = (words[1] ?? '').replace(/^-+/, '').toLowerCase();
    if (!LOW_GIT_SUBCOMMANDS.has(sub)) {
      return false;
    } else {
      return !has_git_unsafe_flag(words);
    }
  }
  if (base === 'gh') {
    return (words[1] ?? '').toLowerCase() === 'pr' && (words[2] ?? '').toLowerCase() === 'view';
  }
  if (base === 'docker') {
    const sub = (words[1] ?? '').toLowerCase();
    return sub === 'ps' || sub === 'images';
  }
  if (base === 'npm') {
    const sub = (words[1] ?? '').toLowerCase();
    return sub === 'ls' || sub === 'list';
  }
  if (base === 'pip' || base === 'pip3') {
    return (words[1] ?? '').toLowerCase() === 'list';
  }
  if (base === 'node') {
    return words.some((word) => word === '-v' || word === '--version');
  }
  if (base === 'make') {
    return words.some((word) => word === '-n');
  }
  if (base === 'base64') {
    return true;
  } else {
    return false;
  }
}

/**
 * Tests one medium local-write statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the write is local and reversible.
 */
function is_medium_write(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (['mkdir', 'touch', 'cp', 'mv', 'ln', 'tee', 'install', 'rmdir', 'unlink', 'patch'].includes(base)) {
    return true;
  }
  if (base === 'git' && git_subcommand(words) === 'apply') {
    return true;
  }
  if (base === 'sed' && words.slice(1).some((word) => is_in_place_flag(word))) {
    return true;
  }
  if ((base === 'chmod' || base === 'chown') && !words.slice(1).some((word) => is_recursive_flag(word))) {
    return true;
  }
  if (base === 'sort' && words.some((word) => is_sort_output_flag(word))) {
    return true;
  }
  if (base === 'rm' && is_build_only_rm(words)) {
    return true;
  } else {
    return false;
  }
}

/**
 * Tests one medium VCS statement (reversible history writes).
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the VCS write is reversible.
 */
function is_medium_vcs(statement: string, words: string[]): boolean {
  if (base_command_of(statement) !== 'git') {
    return false;
  }
  const sub_at = git_subcommand_index(words);
  const sub = sub_at === -1 ? '' : (words[sub_at] ?? '').toLowerCase();
  if (!MEDIUM_GIT_SUBCOMMANDS.has(sub)) {
    return false;
  }
  const args = words.slice(sub_at + 1).join(' ');
  if (sub === 'commit' && /--amend\b/.test(args)) {
    return false;
  }
  if (sub === 'push' && /--force\b|\s-f(?:\s|$)/.test(` ${args} `)) {
    return false;
  }
  if (sub === 'checkout' && /(?:^|\s)--(?:\s|$)/.test(` ${args} `)) {
    return false;
  }
  if (sub === 'stash' && /\b(drop|clear)\b/.test(args)) {
    return false;
  } else {
    return true;
  }
}

/**
 * Tests one medium install statement (registry code).
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the install names registry code only.
 */
function is_medium_install(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  const args = words.slice(2).join(' ');
  const has_remote = /git\+|:\/\//.test(args);
  if (base === 'npm' || base === 'bun') {
    const sub = (words[1] ?? '').toLowerCase();
    if ((sub === 'install' || sub === 'ci') && !has_remote) {
      return true;
    }
    return sub === 'run';
  }
  if (base === 'pip' || base === 'pip3') {
    const sub = (words[1] ?? '').toLowerCase();
    return (sub === 'install' || sub === 'download') && !has_remote;
  }
  if (base === 'cargo') {
    return (words[1] ?? '').toLowerCase() === 'add';
  }
  if (base === 'go') {
    return (words[1] ?? '').toLowerCase() === 'get';
  }
  if (base === 'tsc') {
    return true;
  } else {
    return false;
  }
}

/**
 * Tests one medium network-read statement (plain GET).
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the client downloads without upload flags.
 */
function is_medium_network_read(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (base !== 'curl' && base !== 'wget') {
    return false;
  }
  const args = words.slice(1);
  for (const word of args) {
    if (is_network_upload_word(word)) {
      return false;
    }
  }
  if (has_mutating_method(args)) {
    return false;
  } else {
    return true;
  }
}

/**
 * Tests one medium process statement (env readout or plain export).
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the statement only reads or sets plain env.
 */
function is_medium_process(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (base === 'env' || base === 'printenv') {
    return true;
  }
  if (/\bLD_PRELOAD\b/.test(statement)) {
    return false;
  }
  if (base === 'export') {
    return true;
  }
  return words.length > 0 && (words[0] ?? '').includes('=');
}

/**
 * Tests one medium eval statement (clean code string).
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when eval code names no network, decode or exec primitive.
 */
function is_medium_eval(statement: string, words: string[]): boolean {
  if (!INTERPRETER_COMMANDS.has(base_command_of(statement))) {
    return false;
  }
  const code = eval_code_of(words);
  if (code === null) {
    return false;
  } else {
    return !has_forbidden_eval(code);
  }
}

/**
 * Tests one high destructive statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the statement destroys beyond a build directory.
 */
function is_high_destructive(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (base === 'rm') {
    return !is_build_only_rm(words);
  }
  if (base === 'dd' && /\bof=/.test(statement)) {
    return true;
  }
  if (base === 'find') {
    return /\s-(delete|execdir|exec|okdir|ok)\b/.test(` ${statement} `);
  }
  if (base !== 'git') {
    return false;
  }
  const sub_at = git_subcommand_index(words);
  const sub = sub_at === -1 ? '' : (words[sub_at] ?? '').toLowerCase();
  const args = words.slice(sub_at + 1).join(' ');
  if (sub === 'clean') {
    return true;
  }
  if (sub === 'reset' && /--hard\b/.test(args)) {
    return true;
  }
  if (sub === 'checkout' && /(?:^|\s)--(?:\s|$)/.test(` ${args} `)) {
    return true;
  }
  if (sub === 'restore' || sub === 'rebase') {
    return true;
  }
  if (sub === 'branch' && /(?:^|\s)-D\b/.test(` ${args} `)) {
    return true;
  }
  if (sub === 'commit' && /--amend\b/.test(args)) {
    return true;
  }
  if (sub === 'push' && /--force\b|\s-f(?:\s|$)/.test(` ${args} `)) {
    return true;
  }
  if (sub === 'stash' && /\b(drop|clear)\b/.test(args)) {
    return true;
  } else {
    return false;
  }
}

/**
 * Tests whether a word requests recursive chmod/chown.
 *
 * Covers `-R`, `-r`, `--recursive`, bundled (`-Rf`, `-Rvf`) and getopt
 * abbreviations (`--rec`, `--recu*`). `--reference`/`--ref*` is not recursive.
 *
 * @param text - Raw word text.
 * @returns True for a recursive flag.
 */
function is_recursive_flag(text: string): boolean {
  if (text === '-R' || text === '-r' || text === '--recursive') {
    return true;
  } else if (/^-[^-]*[Rr]/.test(text) && !text.startsWith('--')) {
    return true;
  } else if (!text.startsWith('--')) {
    return false;
  } else {
    const name = (text.split('=')[0] ?? text).toLowerCase();
    if (name === '--recursive' || '--recursive'.startsWith(name)) {
      return true;
    } else {
      return false;
    }
  }
}

/**
 * Tests one high network-write statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the client uploads or copies to a remote host.
 */
function is_high_network_write(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (base === 'curl' || base === 'wget') {
    const args = words.slice(1);
    if (args.some((word) => is_network_upload_word(word))) {
      return true;
    }
    return has_mutating_method(args);
  }
  if (base === 'scp' || base === 'ftp' || base === 'telnet' || base === 'sftp') {
    return true;
  }
  if (base === 'rsync') {
    return words.slice(1).some((word) => word.includes(':'));
  } else {
    return false;
  }
}

/**
 * Tests one high privilege statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the statement needs privilege or acts outside the run.
 */
function is_high_privilege(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (base === 'sudo' || base === 'doas' || base === 'pkexec') {
    return true;
  }
  if (
    base === 'systemctl' ||
    base === 'service' ||
    base === 'crontab' ||
    base === 'at' ||
    base === 'systemd-run' ||
    base === 'batch' ||
    base === 'atq' ||
    base === 'atrm' ||
    base === 'loginctl'
  ) {
    return true;
  }
  if ((base === 'chmod' || base === 'chown') && words.slice(1).some((word) => is_recursive_flag(word))) {
    return true;
  }
  if (base === 'kill' || base === 'pkill' || base === 'killall' || base === 'ssh') {
    return true;
  }
  if (
    base === 'exec' ||
    base === 'xargs' ||
    base === 'command' ||
    base === 'nice' ||
    base === 'nohup' ||
    base === 'setsid' ||
    base === 'stdbuf' ||
    base === 'timeout' ||
    base === 'time' ||
    base === 'coproc' ||
    base === 'source' ||
    base === '.' ||
    base === 'su' ||
    base === 'runuser' ||
    base === 'chroot' ||
    base === 'nsenter' ||
    base === 'unshare' ||
    base === 'busybox' ||
    base === 'parallel' ||
    base === 'watch'
  ) {
    // Wrappers run something else; `source`/`.` run a file as shell code
    // in the current shell.
    return true;
  } else if (base === 'trap' && words.slice(1).some((word) => word === '-p' || word === '-l')) {
    // Bare `trap` only lists handlers; `-p`/`-l` only list, even with a
    // signal filter after them.
    return false;
  } else if (base === 'trap' && words.slice(1).some((word) => !word.startsWith('-'))) {
    // Arming a trap (`trap 'cmd' EXIT`) runs code when the shell exits.
    return true;
  } else if (
    (base === 'declare' || base === 'typeset' || base === 'local') &&
    words.slice(1).some((word) => /^-[^-]*n/.test(word))
  ) {
    // A nameref (`declare -n ref=cmd`) turns a later `$ref` into code.
    return true;
  } else if (STDIN_EXEC_COMMANDS.has(base) && has_input_redirect(words)) {
    return true;
  } else {
    return false;
  }
}

/**
 * Tests one high container statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the statement changes external container state.
 */
function is_high_container(statement: string, words: string[]): boolean {
  if (base_command_of(statement) !== 'docker') {
    return false;
  }
  const sub = (words[1] ?? '').toLowerCase();
  if (
    sub === 'run' ||
    sub === 'push' ||
    sub === 'exec' ||
    sub === 'cp' ||
    sub === 'stop' ||
    sub === 'rm' ||
    sub === 'kill' ||
    sub === 'restart' ||
    sub === 'pause' ||
    sub === 'unpause'
  ) {
    return true;
  } else {
    return sub === 'system' && (words[2] ?? '').toLowerCase() === 'prune';
  }
}

/**
 * Tests one high publish statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the statement publishes a package.
 */
function is_high_publish(statement: string, words: string[]): boolean {
  return base_command_of(statement) === 'npm' && (words[1] ?? '').toLowerCase() === 'publish';
}

/**
 * Tests one high orchestrator statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the statement mutates shared infrastructure.
 */
function is_high_orchestrator(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (base === 'kubectl') {
    const sub = (words[1] ?? '').toLowerCase();
    return (
      sub === 'apply' ||
      sub === 'delete' ||
      sub === 'create' ||
      sub === 'expose' ||
      sub === 'run' ||
      sub === 'replace' ||
      sub === 'patch'
    );
  }
  if (base === 'terraform') {
    const sub = (words[1] ?? '').toLowerCase();
    return sub === 'apply' || sub === 'destroy';
  }
  if (base === 'aws') {
    if (words.slice(1).some((word) => word.toLowerCase() === 'secretsmanager')) {
      return true;
    } else {
      return words
        .slice(1)
        .some(
          (word) =>
            AWS_MUTATING_VERBS.has(word.toLowerCase()) ||
            word.toLowerCase() === 'cp' ||
            word.toLowerCase() === 'sync' ||
            word.toLowerCase() === 'mv',
        );
    }
  }
  if (base === 'gcloud') {
    if (
      words.slice(1).some((word) => {
        const lower = word.toLowerCase();
        return lower === 'ssh' || lower === 'scp' || lower === 'secrets';
      })
    ) {
      return true;
    } else {
      return words.slice(1).some((word) => GCLOUD_MUTATING_VERBS.has(word.toLowerCase()));
    }
  } else {
    return false;
  }
}

/**
 * Tests one high remote-install statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the install fetches code outside the registry.
 */
function is_high_remote_install(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (
    /\b(PIP_INDEX_URL|PIP_EXTRA_INDEX_URL|PIP_TRUSTED_HOST|NPM_CONFIG_REGISTRY|GOPROXY|CARGO_REGISTRIES_[A-Z_]+)\b/i.test(
      statement,
    )
  ) {
    if (base === 'pip' || base === 'pip3' || base === 'npm' || base === 'bun' || base === 'cargo' || base === 'go') {
      return true;
    } else {
      // Registry override without an installer — not an install.
    }
  }
  const sub = (words[1] ?? '').toLowerCase();
  if (base === 'pip' || base === 'pip3') {
    if (sub !== 'install' && sub !== 'download') {
      return false;
    } else if (words.slice(1).some(is_pip_req_file_flag)) {
      return true;
    } else {
      const args = words.slice(2).join(' ');
      return /git\+|:\/\//.test(args);
    }
  }
  if (base === 'npm' || base === 'bun') {
    if (sub === 'exec') {
      return words
        .slice(2)
        .some((word) => word === '--package' || word.startsWith('--package=') || word === '-y' || word === '--yes');
    } else if (sub !== 'install' && sub !== 'ci') {
      return false;
    } else {
      const args = words.slice(2).join(' ');
      return /git\+|:\/\//.test(args);
    }
  }
  if (base === 'npx') {
    return !words.slice(1).some((word) => word === '-v' || word === '--version');
  }
  if (base === 'cargo') {
    if (sub !== 'add' && sub !== 'install' && sub !== 'update' && sub !== 'fetch') {
      return false;
    } else if (words.slice(1).some((word) => word === '--git')) {
      return true;
    } else {
      return /git\+|:\/\//.test(words.slice(2).join(' '));
    }
  }
  if (base === 'go') {
    if (sub !== 'install' && sub !== 'run') {
      return false;
    } else {
      const args = words.slice(2).join(' ');
      return /git\+|:\/\//.test(args) || /@/.test(args);
    }
  } else {
    return false;
  }
}

/**
 * Tests one high system statement.
 *
 * @param statement - Outer statement text.
 * @returns True when the statement touches low-level system state.
 */
function is_high_system(statement: string): boolean {
  const base = base_command_of(statement);
  if (base === 'truncate') {
    // Truncating a file destroys its content, so it is not a medium write.
    return true;
  } else {
    return (
      /\bLD_PRELOAD\b/.test(statement) ||
      /\bLD_LIBRARY_PATH\b/.test(statement) ||
      /\bLD_AUDIT\b/.test(statement) ||
      /\bPYTHONPATH\b/.test(statement) ||
      /\bNODE_OPTIONS\b/.test(statement)
    );
  }
}

/**
 * Tests one high procfs statement.
 *
 * `/proc` exposes process memory and secrets (`environ`, `mem`, `fd`).
 * Fail-closed to high even for plain reads.
 *
 * @param statement - Outer statement text.
 * @returns True when the statement touches `/proc`.
 */
function is_high_proc_access(statement: string): boolean {
  if (/\/proc(?:\/|$)/.test(statement)) {
    return true;
  } else if (/\/sys(?:\/|$)/.test(statement)) {
    return true;
  } else {
    return /\/dev\/(?:sda|hda|vda|nvme|mmcblk|kmem|mem|port)(?:\/|$)/.test(statement);
  }
}

/**
 * Tests one high shell-string statement.
 *
 * `sh -c "..."` hides statements from the splitter, so the class cannot see
 * `;`, `&&` or `|` inside. Fail-closed to high; network shapes are already
 * forbidden over the whole script.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when a shell runs an explicit command string.
 */
function is_high_shell_string(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (base !== 'sh' && base !== 'bash' && base !== 'dash' && base !== 'zsh' && base !== 'ksh') {
    return false;
  } else {
    const has_c_flag = words.slice(1).some((word) => {
      if (word === '-c' || word === '--command' || word.startsWith('--command=')) {
        return true;
      } else if (word.startsWith('-') && !word.startsWith('--') && word.includes('c')) {
        return true;
      } else {
        return false;
      }
    });
    if (has_c_flag) {
      return true;
    } else if (has_input_redirect(words)) {
      return true;
    } else {
      return false;
    }
  }
}

/**
 * Tests whether one pip word selects a requirements or constraints file.
 *
 * The file content is invisible to the classifier and may pin a remote URL,
 * so `-r`, `-c` and their `=`/attached forms count as remote.
 *
 * @param word - Raw word text.
 * @returns True for a requirements or constraints flag.
 */
function is_pip_req_file_flag(word: string): boolean {
  if (word === '-r' || word === '-c') {
    return true;
  } else if (/^-[rc]./.test(word) && !word.startsWith('--')) {
    return true;
  } else if (!word.startsWith('--')) {
    return false;
  } else {
    const name = (word.split('=')[0] ?? word).toLowerCase();
    return name === '--requirement' || name === '--constraint';
  }
}

/**
 * Tests one statement whose real effect hides behind program text, config, or a fetch wrapper.
 *
 * `sed`/`awk` inline programs already failed `is_safe` (a `-f` file alone
 * stays `medium`: unknown content, not known-bad), `sort`/`tar` run an
 * external compressor or command, and `git -c`/config/bisect/submodule or
 * an unknown subcommand (a repo alias such as `!shell`) smuggle exec or
 * persistence. Each would otherwise stay `medium-unknown`.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the statement hides exec or write.
 */
function is_high_unsafe_program(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (/^\$[A-Za-z_{]/.test(words[0] ?? '')) {
    // A variable command (`$TOOL f`, `${RUN} f`) hides the real binary.
    return true;
  } else if (base === 'sed' || base === 'awk') {
    return script_programs(base, statement_word_spans(statement))?.is_known_bad === true;
  } else if (base === 'sort') {
    const program = sort_compress_program(words);
    if (program === null) {
      return false;
    } else {
      return !is_safe_compress_program(program);
    }
  } else if (base === 'tar') {
    // `--to-command`/`--checkpoint-action` run a command; `-I` runs its
    // program as the compressor (a fixed compressor stays medium).
    if (words.some((word) => is_tar_exec_option(word))) {
      return true;
    }
    const program = tar_compress_program(words);
    if (program === null) {
      return false;
    } else {
      return !is_safe_compress_program(program);
    }
  } else if (base === 'git') {
    // `git switch -c` creates a branch and is judged by the subcommand rules
    // below; only pre-subcommand `-c` injects config.
    if (is_git_unsafe_config(words)) {
      return true;
    }
    const sub_at = git_subcommand_index(words);
    const sub = sub_at === -1 ? '' : (words[sub_at] ?? '').toLowerCase();
    if (sub !== '' && !KNOWN_GIT_SUBCOMMANDS.has(sub)) {
      // An unknown subcommand may be a repo alias (`git pwn` -> `!shell`):
      // this pure check cannot read the repo config, so it fails closed.
      return true;
    } else if (sub === 'config') {
      const operands = words.slice(sub_at + 1).filter((word) => word !== '--' && !word.startsWith('-'));
      return operands.length >= 2;
    } else if (sub === 'bisect') {
      return (words[sub_at + 1] ?? '').toLowerCase() === 'run';
    } else if (sub === 'submodule') {
      const verb = (words[sub_at + 1] ?? '').toLowerCase();
      return (
        verb === 'foreach' ||
        verb === 'add' ||
        (verb === 'update' && words.slice(sub_at + 2).some((word) => word === '--remote'))
      );
    } else {
      return false;
    }
  } else {
    return false;
  }
}

/**
 * Tests one forbidden eval statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when eval code names network, decode, exec or secrets.
 */
function is_forbidden_eval(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (base === 'sqlite3' && /\.(shell|system)\b/.test(statement)) {
    // Dot-commands execute shell or read files; the program is data otherwise.
    return true;
  }
  if (!INTERPRETER_COMMANDS.has(base)) {
    return false;
  }
  const code = eval_code_of(words);
  if (code === null) {
    return false;
  }
  if (has_forbidden_eval(code)) {
    return true;
  } else if ((base === 'perl' || base === 'ruby' || base === 'php') && code.includes('`')) {
    // Backticks run shell in these languages (template literals elsewhere).
    return true;
  } else {
    return touches_credential_path(code);
  }
}

/**
 * Tests one forbidden privileged-container statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when docker escapes the container or mounts host root.
 */
function is_forbidden_container(statement: string, words: string[]): boolean {
  if (base_command_of(statement) !== 'docker' || (words[1] ?? '').toLowerCase() !== 'run') {
    return false;
  }
  if (PRIVILEGED_DOCKER_PATTERN.test(` ${words.slice(2).join(' ')} `)) {
    return true;
  } else if (DOCKER_ROOT_MOUNT_PATTERN.test(statement)) {
    return true;
  } else if (/--mount\b[^;&|]*source=\/(?:[, ]|$)/.test(statement)) {
    return true;
  } else {
    return false;
  }
}

/**
 * Tests one forbidden destroy statement.
 *
 * @param statement - Outer statement text.
 * @param words - Statement words.
 * @returns True when the statement destroys the OS or its root.
 */
function is_forbidden_destroy(statement: string, words: string[]): boolean {
  const base = base_command_of(statement);
  if (base === 'rm') {
    const targets = words.slice(1).filter((word) => word !== '--' && !word.startsWith('-'));
    return targets.some((target) => {
      const unbraced = target.replace(/^\$\{([^}]+)\}$/, '$$$1');
      const bare = unbraced.replace(/\/+$/, '').replace(/[);\]}]+$/, '');
      if (bare === '~' || bare === '~root' || bare.toLowerCase() === '$home') {
        return true;
      } else {
        const cleaned = normalize_posix_path(bare === '' ? '/' : bare);
        return cleaned === '/' || cleaned === '/*';
      }
    });
  }
  if (base === 'dd') {
    return /\bof=\/dev\//.test(statement);
  }
  if (DESTROY_BINARIES_PATTERN.test(` ${statement} `)) {
    return true;
  }
  if ((base === 'chmod' || base === 'chown') && words.slice(1).some((word) => is_recursive_flag(word))) {
    return words.slice(1).some((word) => (word.replace(/\/+$/, '') || '/') === '/');
  } else {
    return false;
  }
}

/**
 * Tests one forbidden system-write statement.
 *
 * @param statement - Outer statement text.
 * @returns True when the statement writes into a system path.
 */
function is_forbidden_system_write(statement: string): boolean {
  // `/dev/null` (and the standard streams) discard output: not a system write.
  // A sudo/doas wrapper does not hide the write verb (`sudo tee ...`).
  // An `env`/`command` launcher inside does not either (`sudo env X tee ...`).
  // The probe runs on the launched tail so the launcher path itself
  // (`/usr/bin/env`) never counts as a system target.
  const words = statement_words(statement.trim());
  const first = (words[0] ?? '').toLowerCase();
  const inner = first === 'sudo' || first === 'doas' || first === 'pkexec' ? words.slice(1) : words;
  const tail = launcher_tail(inner.join(' ')) ?? inner.join(' ');
  const probe = tail.replace(DISCARD_DEVICE_PATTERN, ' ');
  const tail_words = statement_words(tail);
  const base = ((tail_words[0] ?? '').split('/').pop() ?? '').toLowerCase();
  const verbs = [
    'tee',
    'cp',
    'mv',
    'ln',
    'sed',
    'install',
    'chmod',
    'chown',
    'rm',
    'truncate',
    'touch',
    'mkdir',
    'unlink',
    'rmdir',
    'patch',
    'dd',
    'sort',
  ];
  if (SYSTEM_PATH_PATTERN.test(probe)) {
    if (has_file_redirect(probe)) {
      return true;
    } else {
      return verbs.includes(base);
    }
  }
  if (/\.service\b/.test(statement) && ['tee', 'cp', 'mv', 'ln', 'sed', 'install', 'dd'].includes(base)) {
    return true;
  } else {
    return false;
  }
}

/** One ordered rule family (last match wins, as in opencode). */
type PermissionRule = {
  /** Stable rule id. */
  id: string;
  /** Class this family grants. */
  class: PermissionClass;
  /** Tests one outer statement. */
  test: (statement: string, words: string[]) => boolean;
};

/** Ordered rule families (general first, specific last). */
const PERMISSION_RULES: readonly PermissionRule[] = [
  { id: 'low-read', class: 'low', test: (statement, words) => is_low_read(statement, words) },
  { id: 'medium-write', class: 'medium', test: (statement, words) => is_medium_write(statement, words) },
  { id: 'medium-vcs', class: 'medium', test: (statement, words) => is_medium_vcs(statement, words) },
  { id: 'medium-install', class: 'medium', test: (statement, words) => is_medium_install(statement, words) },
  {
    id: 'medium-network-read',
    class: 'medium',
    test: (statement, words) => is_medium_network_read(statement, words),
  },
  { id: 'medium-process', class: 'medium', test: (statement, words) => is_medium_process(statement, words) },
  { id: 'medium-eval', class: 'medium', test: (statement, words) => is_medium_eval(statement, words) },
  { id: 'high-destructive', class: 'high', test: (statement, words) => is_high_destructive(statement, words) },
  {
    id: 'high-network-write',
    class: 'high',
    test: (statement, words) => is_high_network_write(statement, words),
  },
  { id: 'high-privilege', class: 'high', test: (statement, words) => is_high_privilege(statement, words) },
  { id: 'high-container', class: 'high', test: (statement, words) => is_high_container(statement, words) },
  { id: 'high-publish', class: 'high', test: (statement, words) => is_high_publish(statement, words) },
  {
    id: 'high-orchestrator',
    class: 'high',
    test: (statement, words) => is_high_orchestrator(statement, words),
  },
  {
    id: 'high-remote-install',
    class: 'high',
    test: (statement, words) => is_high_remote_install(statement, words),
  },
  { id: 'high-system', class: 'high', test: (statement) => is_high_system(statement) },
  { id: 'high-proc-access', class: 'high', test: (statement) => is_high_proc_access(statement) },
  { id: 'high-shell-string', class: 'high', test: (statement, words) => is_high_shell_string(statement, words) },
  { id: 'high-unsafe-program', class: 'high', test: (statement, words) => is_high_unsafe_program(statement, words) },
  { id: 'forbidden-eval', class: 'forbidden', test: (statement, words) => is_forbidden_eval(statement, words) },
  {
    id: 'forbidden-privileged-container',
    class: 'forbidden',
    test: (statement, words) => is_forbidden_container(statement, words),
  },
  {
    id: 'forbidden-system-write',
    class: 'forbidden',
    test: (statement) => is_forbidden_system_write(statement),
  },
  {
    id: 'forbidden-destroy',
    class: 'forbidden',
    test: (statement, words) => is_forbidden_destroy(statement, words),
  },
];

/** Short `env` options that take the next word as their value. */
const ENV_VALUE_SHORTS = new Set(['u', 'C', 'P']);

/** Long `env` options that take a value (separate or `=` form). */
const ENV_VALUE_LONGS = ['--unset', '--chdir'];

/** Short `sudo`/`doas`/`pkexec` options that take a value. */
const SUDO_VALUE_SHORTS = new Set(['u', 'g', 'h', 'p', 'r', 't', 'T', 'C', 'D', 'c']);

/** Long `sudo` options that take a value (separate or `=` form). */
const SUDO_VALUE_LONGS = [
  '--user',
  '--group',
  '--host',
  '--prompt',
  '--role',
  '--type',
  '--command-timeout',
  '--close-from',
  '--chdir',
  '--login-class',
];

/** One `NAME=value` word at the start of a statement. */
const ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Option shape of one launcher for the shared tail scan. */
type LauncherOptions = {
  /** Short options that take a value (attached or next word). */
  value_shorts: ReadonlySet<string>;
  /** Long options that take a value (separate or `=` form). */
  value_longs: readonly string[];
  /** Short split-string option (`-S` for `env`), or null. */
  split_short: string | null;
  /** Long split-string option (`--split-string` for `env`), or null. */
  split_long: string | null;
};

/**
 * Builds the tail of an `env -S` split string plus the words after it.
 *
 * The split string holds the command words. Words after the string are the
 * command arguments. An empty split string leaves only the rest.
 *
 * shortcut: the words join with a plain space, so inner quoting is lost
 * (`env -S 'echo "a;b"'` reads as two statements). The join can only raise
 * the class, never lower it — revisit if a benign split string needs its
 * quoting back.
 *
 * @param value - The split string text (quotes removed by the span scan).
 * @param rest - Raw text after the split string word.
 * @returns The launched command text, or null when it is empty.
 */
function split_string_tail(value: string, rest: string): string | null {
  const head = statement_word_spans(value)
    .map((word) => word.text)
    .filter((text) => text !== '')
    .join(' ');
  if (head === '') {
    return rest === '' ? null : rest;
  } else {
    return rest === '' ? head : `${head} ${rest}`;
  }
}

/**
 * Scans launcher options (for example `env -C dir` or `sudo -u user`) and
 * returns the launched command text after them.
 *
 * Value options consume the next word when the value is not attached
 * (`-Cdir`, `-C dir`, `--chdir=dir`, `--chdir dir`). Bundled short options
 * scan letter by letter, so `-iS` still finds the split string. The first
 * plain word starts the command; the raw text from there is the tail.
 *
 * @param outer - Statement text without substitutions.
 * @param spans - Words of the statement with source spans (first is the launcher).
 * @param options - Value and split-string options of this launcher.
 * @returns The launched command text, or null when there is none.
 */
function launcher_option_tail(outer: string, spans: WordSpan[], options: LauncherOptions): string | null {
  let index = 1;
  while (index < spans.length) {
    const span = spans[index] as WordSpan;
    const text = span.text;
    if (text === '--') {
      const tail = outer.slice(span.end).trim();
      return tail === '' ? null : tail;
    } else if (text === '-' || ASSIGNMENT_PATTERN.test(text)) {
      index += 1;
    } else if (text.startsWith('--')) {
      const { name, value } = split_long_option(text);
      if (options.split_long !== null && (name === options.split_long || is_long_abbrev(options.split_long, name))) {
        if (value !== null) {
          return split_string_tail(value, outer.slice(span.end).trim());
        } else if (spans[index + 1] === undefined) {
          return null;
        } else {
          const next = spans[index + 1] as WordSpan;
          return split_string_tail(next.text, outer.slice(next.end).trim());
        }
      } else if (options.value_longs.some((full) => name === full || is_long_abbrev(full, name))) {
        index += value !== null ? 1 : 2;
      } else {
        index += 1;
      }
    } else if (text.startsWith('-') && text.length > 1) {
      let consumed_next = false;
      let missing_value = false;
      for (let pos = 1; pos < text.length; pos += 1) {
        const flag = text[pos] ?? '';
        if (options.split_short !== null && flag === options.split_short) {
          if (pos < text.length - 1) {
            return split_string_tail(text.slice(pos + 1), outer.slice(span.end).trim());
          } else if (spans[index + 1] === undefined) {
            return null;
          } else {
            const next = spans[index + 1] as WordSpan;
            return split_string_tail(next.text, outer.slice(next.end).trim());
          }
        } else if (options.value_shorts.has(flag)) {
          if (pos < text.length - 1) {
            // Attached value in the same word — the rest is not an option.
          } else if (spans[index + 1] === undefined) {
            missing_value = true;
          } else {
            consumed_next = true;
          }
          break;
        } else {
          // No-argument short option — keep scanning the bundled letters.
        }
      }
      if (missing_value) {
        return null;
      } else {
        index += consumed_next ? 2 : 1;
      }
    } else {
      const tail = outer.slice(span.start).trim();
      return tail === '' ? null : tail;
    }
  }
  return null;
}

/**
 * Strips a launcher prefix (`env`, `sudo`, `command`, `eval`, assignments)
 * to reveal the real command.
 *
 * `env FOO=bar rm -rf /` runs `rm`, and `env -C src rm -rf file` runs `rm`
 * in `src`, so the base-word checks must see `rm`. `env -S 'rm -rf src'`
 * splits its string into the command. `sudo -u x rm -rf /` runs `rm` as
 * root. The first word is read through the span scan, so a quoted or
 * spliced launcher (`'env'`, `'e''nv'`, `/usr/bin/env`) still resolves.
 * Bare `env` (no command) returns null; the caller keeps its own verdict.
 * The tail recurses via `classify_outer`, so `env FOO=bar sudo rm` reveals
 * `rm` in two steps. `command rm` reveals `rm` the same way. `eval "rm f"`
 * reveals `rm f`: eval runs its arguments as shell.
 *
 * @param outer - Statement text without substitutions.
 * @returns The launched command text, or null when there is none.
 */
export function launcher_tail(outer: string): string | null {
  const spans = statement_word_spans(outer);
  const first = spans[0];
  if (first === undefined) {
    return null;
  } else {
    const name = (first.text.split('/').pop() ?? '').toLowerCase();
    if (name === 'command' || name === 'eval') {
      const tail = outer.slice(first.end).trim();
      return tail === '' ? null : tail;
    } else if (name === 'env') {
      return launcher_option_tail(outer, spans, {
        value_shorts: ENV_VALUE_SHORTS,
        value_longs: ENV_VALUE_LONGS,
        split_short: 'S',
        split_long: '--split-string',
      });
    } else if (name === 'sudo' || name === 'doas' || name === 'pkexec') {
      return launcher_option_tail(outer, spans, {
        value_shorts: SUDO_VALUE_SHORTS,
        value_longs: SUDO_VALUE_LONGS,
        split_short: null,
        split_long: null,
      });
    } else {
      let index = 0;
      while (index < spans.length && ASSIGNMENT_PATTERN.test(spans[index]?.text ?? '')) {
        index += 1;
      }
      if (index === 0 || index >= spans.length) {
        return null;
      } else {
        const tail = outer.slice(spans[index]?.start ?? outer.length).trim();
        return tail === '' ? null : tail;
      }
    }
  }
}

/**
 * Classifies one outer statement with the ordered rule table.
 *
 * @param outer - Statement text without substitutions.
 * @returns The class and the last matching rule id.
 */
function classify_outer(outer: string): { class: PermissionClass; rule: string } {
  // `eval` runs its arguments as shell: judge the joined code instead, so
  // `eval "echo hi"` stays low while `eval "rm f"` destroys.
  let statement = outer;
  for (;;) {
    if (base_command_of(statement) !== 'eval') {
      break;
    }
    const inner_words = statement_words(statement.trim());
    if (inner_words.length <= 1) {
      break;
    }
    const inner = inner_words.slice(1).join(' ');
    if (inner === '' || inner === statement.trim()) {
      break;
    } else if (/[$`]|<\(/.test(inner)) {
      // Dynamic arguments (`$(...)`, backticks, `<(...)`) are opaque to
      // static checks and fail closed.
      return { class: 'high', rule: 'high-shell-string' };
    } else {
      statement = inner;
    }
  }
  const words = statement_words(statement);
  let found: { class: PermissionClass; rule: string } = { class: 'medium', rule: 'medium-unknown' };
  for (const rule of PERMISSION_RULES) {
    if (rule.test(statement, words)) {
      found = { class: rule.class, rule: rule.id };
    }
  }
  // An env launcher hides the real command from base-word checks.
  const tail = launcher_tail(statement);
  if (tail !== null) {
    const tail_found = classify_outer(tail);
    if (CLASS_RANK[tail_found.class] >= CLASS_RANK[found.class]) {
      found = tail_found;
    }
  }
  return found;
}

/**
 * Classifies one script with depth bound (inner substitutions recurse).
 *
 * @param script - Script text.
 * @param options - Scope and strict flags.
 * @param depth - Current substitution depth.
 * @returns The class and the rule id.
 */
function classify_script_depth(
  script: string,
  options: ClassifyPermissionOptions | undefined,
  depth: number,
): { class: PermissionClass; rule: string } {
  const cwd = options?.cwd;
  const strict = options?.strict ?? false;
  const root = options?.root;
  // Heredoc bodies are data for a writer, not shell. A heredoc for any other
  // command keeps the opaque verdict below, because that body is code.
  const scanned = strip_heredoc_bodies(script) ?? script;
  // `${IFS}` is shell whitespace: normalize it before any check, or
  // `rm${IFS}-rf /` hides the destroy rule like a quote splice would.
  const text = scanned.replace(/\$\{IFS[^}]*\}|\$IFS(?![A-Za-z0-9_])/g, ' ');
  const trimmed = text.trim();
  if (trimmed === '') {
    return { class: 'medium', rule: 'medium-unknown' };
  }
  if (touches_credential_path(text)) {
    return { class: 'forbidden', rule: 'forbidden-credential' };
  }
  if (WHOLE_EXFIL_PATTERN.test(` ${text} `)) {
    return { class: 'forbidden', rule: 'forbidden-exfil' };
  }
  for (const pattern of WHOLE_REMOTE_PATTERNS) {
    if (pattern.test(text)) {
      return { class: 'forbidden', rule: 'forbidden-remote-code' };
    }
  }
  const split = split_statements(text);
  if (split.opaque) {
    return { class: 'high', rule: 'opaque-parse' };
  }
  if (split.parts.length === 0) {
    return { class: 'medium', rule: 'medium-unknown' };
  }
  let best: PermissionClass = 'low';
  let best_rule = 'low-read';
  let seen = false;
  // A pipe into a shell or interpreter executes the left side as code
  // (`echo hi | bash`, `cat f | sh`, `echo p | python3`). `cat`/`sort`/`grep`
  // only filter, so they stay out of the exec set.
  if (split.parts.length > 1) {
    for (let part_index = 1; part_index < split.parts.length; part_index += 1) {
      const pipe_base = base_command_of(split.parts[part_index] ?? '');
      if (STDIN_EXEC_COMMANDS.has(pipe_base)) {
        best = 'high';
        best_rule = 'high-shell-string';
        seen = true;
        break;
      } else {
      }
    }
  }
  // The statement after a `cd` runs in the new directory, so the scope check
  // must use that directory. Without a root the scope never changes.
  let scope = cwd;
  for (const part of split.parts) {
    // Backticks inside single quotes are literal shell but code for
    // perl/ruby/php. The substitution scanner strips them either way,
    // so check the raw part first. Template literals (`node`, `python`)
    // stay allowed.
    if (['perl', 'ruby', 'php'].includes(base_command_of(part)) && part.includes('`')) {
      if (!seen || CLASS_RANK.forbidden >= CLASS_RANK[best]) {
        best = 'forbidden';
        best_rule = 'forbidden-eval';
        seen = true;
      }
      continue;
    }
    const sub = extract_substitutions(part);
    if (sub.opaque) {
      if (!seen || CLASS_RANK.high >= CLASS_RANK[best]) {
        best = 'high';
        best_rule = 'opaque-parse';
        seen = true;
      }
      continue;
    }
    for (const inner of sub.inners) {
      if (depth >= MAX_SUBSTITUTION_PASSES) {
        if (!seen || CLASS_RANK.high >= CLASS_RANK[best]) {
          best = 'high';
          best_rule = 'opaque-parse';
          seen = true;
        }
      } else {
        const inner_found = classify_script_depth(inner, { ...options, cwd: scope }, depth + 1);
        if (!seen || CLASS_RANK[inner_found.class] >= CLASS_RANK[best]) {
          best = inner_found.class;
          best_rule = inner_found.rule;
          seen = true;
        }
      }
    }
    let outer_found = classify_outer(sub.outer);
    // Process substitution into an interpreter is a code channel
    // (`bash <(echo 'rm -rf src')` runs the inner output as the script).
    // The outer text above has the substitution removed, so this check
    // reads the raw part and resolves its launcher tail first. A plain
    // reader (`cat <(echo hi)`, `diff <(a) <(b)`) is not an interpreter.
    const proc_tail = launcher_tail(part) ?? part;
    if (STDIN_EXEC_COMMANDS.has(base_command_of(proc_tail)) && /[<>]\(/.test(part)) {
      if (CLASS_RANK[outer_found.class] < CLASS_RANK.high) {
        outer_found = { class: 'high', rule: 'high-shell-string' };
      } else {
        // Already high or forbidden — keep the stronger rule.
      }
    } else {
      // No interpreter process substitution — keep the outer verdict.
    }
    // Suppressing output on a read (`2>/dev/null`) is not a file write.
    if (outer_found.class === 'low' && has_file_redirect(sub.outer.replace(DISCARD_REDIRECT_PATTERN, ' '))) {
      outer_found = { class: 'medium', rule: 'medium-write' };
    }
    if (
      scope !== undefined &&
      scope.trim() !== '' &&
      touches_outside_cwd(sub.outer, scope, options?.resolve_path_token)
    ) {
      if (outer_found.class === 'low') {
        outer_found = { class: 'medium', rule: 'medium-outside-read' };
      } else if (outer_found.class === 'medium') {
        outer_found = { class: 'high', rule: 'high-outside-write' };
      } else if (outer_found.class === 'high') {
        outer_found = { class: 'high', rule: 'high-outside-write' };
      } else {
        // Forbidden stays forbidden; the credential/exfil gate already ran.
      }
    }
    // A plain `cd` inside the repo root only moves the shell. The class table
    // reads it as unknown, and the scope check above escalates it to high
    // outside `cwd`; for a `cd` the root is the boundary, not `cwd`. The next
    // statement keeps the new directory, so its paths are judged there.
    const cd_target = root !== undefined ? cd_target_path(sub.outer, scope ?? '') : null;
    const cd_inside =
      root !== undefined &&
      (options?.resolve_path_token !== undefined
        ? cd_target !== null && is_token_real_inside_cwd(cd_target, root, options.resolve_path_token)
        : is_cd_inside_root(sub.outer, scope ?? '', root));
    if (cd_inside) {
      outer_found = { class: 'medium', rule: 'medium-cd' };
      scope = cd_target ?? scope;
    }
    if (strict && STRICT_READ_VERBS.has(base_command_of(sub.outer))) {
      const dequoted = decode_ansi_c_script(sub.outer).replace(/['"\\]/g, '');
      if (STRICT_SYSTEM_READ_PATTERN.test(dequoted)) {
        outer_found = { class: 'forbidden', rule: 'strict-system-read' };
      } else {
        // No system path after dequoting — keep the scope verdict.
      }
    }
    if (!seen || CLASS_RANK[outer_found.class] >= CLASS_RANK[best]) {
      best = outer_found.class;
      best_rule = outer_found.rule;
      seen = true;
    }
  }
  return { class: best, rule: best_rule };
}

/**
 * Classifies one script into low, medium, high or forbidden.
 *
 * A script longer than the limit gets a high class at once.
 * The code does not read the rest of the script. The class is
 * the maximum over statements and nested substitutions. An
 * unknown command is medium. A write outside `cwd` is high, a read outside
 * is medium. `/tmp` counts as inside. With `strict`, system reads are
 * forbidden. With `root`, a plain `cd` inside the root is medium, so a host
 * with `-y` can run it.
 *
 * @param script - Command script to classify.
 * @param options - Scope check, strict flag and repo root.
 * @returns The class and the rule id.
 */
export function classify_script(
  script: string,
  options?: ClassifyPermissionOptions,
): { class: PermissionClass; rule: string } {
  if (script.length > MAX_SCRIPT_CHARS) {
    return { class: 'high', rule: 'script-too-large' };
  } else {
    return classify_script_depth(script, options, 0);
  }
}

/** Token charset for an `always` prefix (no shell syntax). */
const ALWAYS_TOKEN_PATTERN = /^[A-Za-z0-9_./:@+=-]+$/;

/** Package runners whose third word names the script (`npm run build`). */
const RUN_PROGRAMS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/**
 * Tests one stored `<prefix> *` pattern for shape only.
 *
 * The shape is two or more safe tokens plus ` *`. A bare tool name never
 * passes. The match check lives in `matches_always_pattern`.
 *
 * @param pattern - Raw pattern text.
 * @returns True when the shape is valid.
 */
export function is_valid_always_pattern(pattern: string): boolean {
  const parts = pattern.trim().split(/\s+/);
  if (parts.length < 3 || parts[parts.length - 1] !== '*') {
    return false;
  } else {
    return parts.slice(0, -1).every((token) => ALWAYS_TOKEN_PATTERN.test(token));
  }
}

/**
 * Derives the stored `always` prefix for one script.
 *
 * The prefix binds the real argv head: the command plus its subcommand
 * (`npm ls`), the script name for a package runner (`npm run build`), or
 * every word through the real `git` subcommand (`git -C repo status`).
 * An unknown command stores its first two tokens. The stored form adds
 * ` *` (`npm run build *`). A bare tool name never yields a prefix. A
 * compound script, a substitution, a redirect, or a prefix with shell
 * syntax yields null. The class does not matter here: the approval port
 * never grants `deny`; the class bound lives in `matches_always_pattern`.
 *
 * @param script - Command script to derive from.
 * @returns The `<prefix> *` pattern, or null when it cannot be stored.
 */
export function derive_always_prefix(script: string): string | null {
  const split = split_statements(script);
  if (split.opaque || split.parts.length !== 1) {
    return null;
  }
  const part = (split.parts[0] ?? '').trim();
  if (part === '') {
    return null;
  }
  const sub = extract_substitutions(part);
  if (sub.opaque || sub.inners.length > 0) {
    return null;
  }
  if (has_file_redirect(part)) {
    return null;
  }
  const tail = launcher_tail(sub.outer) ?? sub.outer;
  const words = statement_words(tail);
  if (words.length < 2) {
    return null;
  }
  const first = words[0] ?? '';
  const program = first.split('/').pop() ?? '';
  let prefix_count = 2;
  if (program === 'git') {
    const sub_index = git_subcommand_index(words);
    if (sub_index < 1) {
      return null;
    } else {
      prefix_count = sub_index + 1;
    }
  } else if (RUN_PROGRAMS.has(program) && words[1] === 'run') {
    // `npm run` with no script name binds nothing safe.
    const script_word = words[2];
    if (typeof script_word !== 'string' || script_word.startsWith('-')) {
      return null;
    } else {
      prefix_count = 3;
    }
  } else if (RUN_PROGRAMS.has(program)) {
    // Global flags can precede `run` (`npm --prefix app run build`): bind
    // every word through the script name after the first real `run`.
    let run_bound = false;
    for (let index = 2; index < words.length - 1; index += 1) {
      const after_run = words[index + 1] ?? '';
      if (words[index] === 'run' && after_run !== '' && !after_run.startsWith('-')) {
        prefix_count = index + 2;
        run_bound = true;
        break;
      } else {
        // Not the bound `run <script>` pair — keep scanning.
      }
    }
    if (!run_bound) {
      // No bound run pair: the plain two-token head applies.
    }
  } else {
    // Unknown or plain command: the first two tokens are the bound head.
  }
  const prefix = words.slice(0, prefix_count);
  if (!prefix.every((token) => ALWAYS_TOKEN_PATTERN.test(token))) {
    return null;
  } else {
    return `${prefix.join(' ')} *`;
  }
}

/**
 * Tests one stored `<prefix> *` pattern against one script.
 *
 * A stored pattern matches only when the script argv starts with every
 * prefix token and carries at least one more token. The bare prefix never
 * matches. A compound script, a substitution, or a redirect never matches.
 * The class also binds: the script class must not exceed the class of the
 * prefix itself, so a medium grant never covers a high script. A host that
 * already graded the script passes `script_class` (the scoped verdict);
 * otherwise options classify both sides without a scope resolver.
 *
 * @param script - Command script to test.
 * @param pattern - Stored `<prefix> *` pattern.
 * @param options - Classify options plus an optional pre-graded script class.
 * @returns True when the script matches the pattern and its class bound.
 */
export function matches_always_pattern(
  script: string,
  pattern: string,
  options?: ClassifyPermissionOptions & { script_class?: PermissionClass | undefined },
): boolean {
  const split_pattern = pattern.trim().split(/\s+/);
  if (split_pattern.length < 3 || split_pattern[split_pattern.length - 1] !== '*') {
    return false;
  }
  const prefix = split_pattern.slice(0, -1);
  if (!prefix.every((token) => ALWAYS_TOKEN_PATTERN.test(token))) {
    return false;
  }
  const split = split_statements(script);
  if (split.opaque || split.parts.length !== 1) {
    return false;
  }
  const part = (split.parts[0] ?? '').trim();
  if (part === '') {
    return false;
  }
  const sub = extract_substitutions(part);
  if (sub.opaque || sub.inners.length > 0) {
    return false;
  }
  if (has_file_redirect(part)) {
    return false;
  }
  const tail = launcher_tail(sub.outer) ?? sub.outer;
  const words = statement_words(tail);
  if (words.length < prefix.length + 1) {
    return false;
  }
  if (!prefix.every((token, index) => words[index] === token)) {
    return false;
  }
  const script_class = options?.script_class ?? classify_script(script, options).class;
  if (script_class === 'forbidden') {
    return false;
  } else {
    const grant_class = classify_script(prefix.join(' '), options).class;
    return CLASS_RANK[script_class] <= CLASS_RANK[grant_class];
  }
}

/**
 * Decides the host effect for one script.
 *
 * `--no-exec` (`enabled: false`) blocks every class first. Forbidden always
 * denies. Low and medium ask in base and allow with `auto`. High denies
 * unless `approve_high` is set, then it asks. No flag grants forbidden.
 *
 * @param input - Script plus the effective flags.
 * @returns The verdict with class, effect and rule id.
 */
export function decide_permission(input: DecidePermissionInput): PermissionVerdict {
  const found = classify_script(input.script, {
    cwd: input.cwd,
    strict: input.strict,
    root: input.root,
    resolve_path_token: input.resolve_path_token,
  });
  if (input.enabled === false) {
    return { class: found.class, effect: 'block', rule: found.rule };
  }
  if (found.class === 'forbidden') {
    return { class: found.class, effect: 'deny', rule: found.rule };
  }
  if (found.class === 'low' || found.class === 'medium') {
    return { class: found.class, effect: input.auto === true ? 'allow' : 'ask', rule: found.rule };
  } else {
    return { class: found.class, effect: input.approve_high === true ? 'ask' : 'deny', rule: found.rule };
  }
}

/**
 * Tests one class for escalation.
 *
 * Only `high` denies can escalate. Forbidden never escalates, even with a
 * justification. Low and medium never deny, so they never escalate.
 *
 * @param cls - Graded class.
 * @returns True for `high` only.
 */
export function is_escalatable_class(cls: PermissionClass): boolean {
  return cls === 'high';
}

/**
 * Tests one script for escalation.
 *
 * Reuses `classify_script`: a `high` script can ask once with a
 * justification, any other class cannot.
 *
 * @param script - Command script to test.
 * @param options - Scope check and strict flag.
 * @returns True when the script is `high`.
 */
export function is_escalatable_script(script: string, options?: ClassifyPermissionOptions): boolean {
  return is_escalatable_class(classify_script(script, options).class);
}
