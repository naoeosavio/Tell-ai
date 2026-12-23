// test-tell-stream.js
//
// Coverage for `tell --stream` / `--think`. Uses the same approach as the
// other CLI suites: transpile Tell.ts with the real TypeScript compiler, run
// it inside a sandboxed vm context with a mocked "@tell-ai/sdk" (including
// `ask_stream`), and assert on stdout/stderr/exec calls/context and log files.
//
// Invariant under test: streaming only changes *when* the text appears —
// stdout gets the text once (no duplicate final print), the raw response kept
// for log/context/`<RUN>` extraction is byte-identical to the non-stream path.

const assert = require('node:assert');
const { describe, it } = require('node:test');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const util = require('node:util');
const vm = require('node:vm');

const sdk = require('@tell-ai/sdk');
const core = require('@tell-ai/core');

// The sandbox copies the host environment so the CLI sees a realistic one, but
// a `TELL_*` limit exported by the caller's shell would silently change the
// chain cap / timeouts under test. Purge them: only an explicit `opts.env`
// entry may introduce a limit, so the suite stays hermetic.
const tellLimitKeys = core.TELL_LIMIT_ENV_KEYS;

/**
 * Builds the fake process environment for one sandbox run.
 *
 * @param home - Fake home directory for this test.
 * @param overrides - Extra env entries for this specific test.
 * @returns The sanitized environment record.
 */
function sanitizedFakeEnv(home, overrides) {
  const env = { ...process.env };
  for (const key of tellLimitKeys) {
    delete env[key];
  }
  // `--quiet` erase needs a non-dumb TERM (TERM=dumb disables the erase
  // path): pin a capable terminal for every sandbox run.
  return { ...env, HOME: home, TERM: 'xterm-256color', ...(overrides || {}) };
}

const tell_source = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '..', 'packages', 'cli', 'src', 'Tell.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

// `./mentions` is required by Tell.js at load time; compile it into the same
// vm sandbox on demand so it binds to the faked process/fs view per test.
const mentions_source = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '..', 'packages', 'cli', 'src', 'mentions.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

// `./history` is required by Tell.js at load time; compile it into the same
// vm sandbox on demand, like `./mentions`.
const history_source = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '..', 'packages', 'cli', 'src', 'history.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

// `./core-adapters` is required by Tell.js at load time (core-owned risk,
// env and exec ports); compile it into the same vm sandbox on demand, like
// `./mentions`. Its `@tell-ai/core` import falls through to the real built
// package, so the sandboxed CLI exercises the real core classifiers.
const core_adapters_source = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '..', 'packages', 'cli', 'src', 'core-adapters.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

// `./tellrc` is required by Tell.js at load time (INI-only owner of schema,
// precedence and profile data); compile it into the same vm sandbox on
// demand, like `./mentions`.
const tellrc_source = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '..', 'packages', 'cli', 'src', 'tellrc.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

function fake_stdin(text, opts = {}) {
  if (opts.tty === true) {
    // Interactive stdin: a real Readable with isTTY set, so the readline
    // prompt answers from the scripted list (`y` approves, `n` declines).
    // Answers are pre-pushed: readline buffers them until asked.
    const stdin = new Readable({ read() {} });
    stdin.isTTY = true;
    for (const answer of opts.answers || []) {
      stdin.push(`${answer}\n`);
    }
    return stdin;
  }
  const stdin = new EventEmitter();
  stdin.isTTY = false;
  setImmediate(() => {
    if (text) stdin.emit('data', Buffer.from(text));
    stdin.emit('end');
  });
  return stdin;
}

async function wait_for_main() {
  for (let index = 0; index < 6; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function run_block(script) {
  return `<RUN>\n${script}\n</RUN>`;
}

// Splits text into small deltas so tests exercise progressive writes.
function chunk_text(text) {
  return (text.match(/[\s\S]{1,4}/g) || []).map((chunk) => ({ type: 'text', text: chunk }));
}

function log_dir_path(home) {
  return path.join(home, '.ai', 'tell_history');
}

function latest_log(home) {
  const files = fs.readdirSync(log_dir_path(home)).sort();
  return fs.readFileSync(path.join(log_dir_path(home), files[files.length - 1]), 'utf8');
}

function context_dir_path(home) {
  return path.join(home, '.ai', 'tell_context');
}

function saved_context(home) {
  const files = fs.readdirSync(context_dir_path(home)).sort();
  assert.strictEqual(files.length, 1, 'expected exactly one saved context file');
  return fs.readFileSync(path.join(context_dir_path(home), files[0]), 'utf8');
}

function assert_includes(text, substring, message) {
  assert.ok(text.includes(substring), message || `expected to find ${JSON.stringify(substring)} in:\n${text}`);
}

function assert_not_includes(text, substring, message) {
  assert.ok(!text.includes(substring), message || `did not expect to find ${JSON.stringify(substring)} in:\n${text}`);
}

async function run_tell(args, response, opts = {}) {
  const dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'tell-stream-'));
  const home = path.join(dir, 'home');
  const work = path.join(dir, 'work');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });

  let stdout = '';
  let stderr = '';
  const tell_messages = [];
  const tell_calls = [];
  const stream_calls = [];
  const exec_calls = [];
  const responses = Array.isArray(response) ? response.slice() : [response];
  const write_stdout = (text) => {
    stdout += String(text);
    return true;
  };
  const write_stderr = (text) => {
    stderr += String(text);
    return true;
  };
  const log = (...items) => {
    stdout += `${items.join(' ')}\n`;
  };
  const error = (...items) => {
    stderr += `${util.format(...items)}\n`;
  };
  const fake_process = {
    argv: ['node', 'Tell.js', ...args],
    env: sanitizedFakeEnv(home),
    stdin: fake_stdin(opts.stdin || '', opts),
    stdout: { isTTY: Boolean(opts.stdoutTty), write: write_stdout },
    stderr: { isTTY: Boolean(opts.stderrTty), write: write_stderr, columns: opts.columns ?? 80 },
    cwd: () => work,
    platform: process.platform,
    exitCode: undefined,
  };

  function mock_exec() {}
  mock_exec[util.promisify.custom] = async (script) => {
    exec_calls.push(script);
    return { stdout: opts.execStdout || '', stderr: opts.execStderr || '' };
  };

  // The CLI transport is the real core executor (`create_node_executor`), so
  // the vm-loaded `core-adapters` gets a recording stand-in for it: the rest
  // of `@tell-ai/core` stays real, but no command ever runs for real inside
  // the sandbox.
  function mock_create_node_executor() {
    return async (options) => {
      exec_calls.push(options.script);
      return { stdout: opts.execStdout || '', stderr: opts.execStderr || '', exit_code: opts.execExitCode ?? 0 };
    };
  }

  const spawn_calls = [];
  function mock_spawn(cmd, args, options) {
    const child = new EventEmitter();
    spawn_calls.push({ cmd, args, options });
    setImmediate(() => {
      if (opts.spawnError) child.emit('error', opts.spawnError);
      else child.emit('exit', opts.spawnExitCode ?? 0);
    });
    return child;
  }

  const module_obj = { exports: {} };
  let active_context = null;
  function mock_require(name) {
    if (name === './mentions') {
      const mentions_module = { exports: {} };
      const factory = vm.runInContext(`(function(require, module, exports) {${mentions_source}\n})`, active_context);
      factory(mock_require, mentions_module, mentions_module.exports);
      return mentions_module.exports;
    }
    if (name === './history') {
      const history_module = { exports: {} };
      const factory = vm.runInContext(`(function(require, module, exports) {${history_source}\n})`, active_context);
      factory(mock_require, history_module, history_module.exports);
      return history_module.exports;
    }
    if (name === './core-adapters') {
      const adapters_module = { exports: {} };
      const adapters_require = (specifier) => {
        if (specifier === '@tell-ai/core') return { ...core, create_node_executor: mock_create_node_executor };
        return mock_require(specifier);
      };
      const factory = vm.runInContext(
        `(function(require, module, exports) {${core_adapters_source}\n})`,
        active_context,
      );
      factory(adapters_require, adapters_module, adapters_module.exports);
      return adapters_module.exports;
    }
    if (name === './tellrc') {
      const tellrc_module = { exports: {} };
      const factory = vm.runInContext(`(function(require, module, exports) {${tellrc_source}\n})`, active_context);
      factory(mock_require, tellrc_module, tellrc_module.exports);
      return tellrc_module.exports;
    }
    if (name === '@tell-ai/core') {
      // Tell.js reads the limit contract straight from the owner; the pure
      // helpers are real, and `runtime_env_from_process` always receives the
      // fake process env explicitly from Tell.js, never a default binding.
      return core;
    }
    if (name === '@tell-ai/sdk') {
      return {
        ...sdk,
        create_ask_ai: async () => ({
          ask: async (message, options = {}) => {
            tell_messages.push(message);
            tell_calls.push({ message, options });
            const next = responses.length > 1 ? responses.shift() : responses[0];
            if (next instanceof Error) {
              throw next;
            } else {
              return next;
            }
          },
          ask_stream: (message, options = {}) => {
            tell_messages.push(message);
            tell_calls.push({ message, options });
            stream_calls.push({ message, options });
            const scripted = opts.streamEvents?.[stream_calls.length - 1];
            const chosen = scripted ?? (responses.length > 1 ? responses.shift() : responses[0]);
            return (async function* () {
              if (chosen instanceof Error) {
                throw chosen;
              } else {
                const events = Array.isArray(chosen) ? chosen : chunk_text(chosen);
                for (const event of events) yield event;
              }
            })();
          },
        }),
      };
    }
    if (name === './env') {
      // Any vendor key resolves: the model port is mocked and never sends it.
      const fake_keys = new Proxy({}, { get: (_target, key) => `sk-test-${String(key)}` });
      return { load_sdk_config: async () => ({ keys: fake_keys, urls: {} }) };
    }
    if (name === './systemPrompt') {
      return { get_system_prompt: (options) => sdk.get_system_prompt(options) };
    }
    if (name === 'child_process' || name === 'node:child_process') return { exec: mock_exec, spawn: mock_spawn };
    if (name === 'os' || name === 'node:os') return { ...require('node:os'), homedir: () => home };
    return require(name);
  }
  mock_require.main = module_obj;

  const context = {
    Buffer,
    process: fake_process,
    setTimeout,
    clearTimeout,
    exports: {},
    module: module_obj,
    console: { log, error },
    require: mock_require,
  };

  try {
    active_context = context;
    vm.runInNewContext(tell_source, context, { filename: 'Tell.js' });
    await wait_for_main();
    return {
      stdout,
      stderr,
      execCalls: exec_calls,
      tellMessages: tell_messages,
      tellCalls: tell_calls,
      streamCalls: stream_calls,
      spawnCalls: spawn_calls,
      exitCode: fake_process.exitCode,
      dir,
      home,
      work,
    };
  } finally {
    if (!opts.dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------
// Streaming output
// ---------------------------------------------------------------------

async function test_stream_prints_text_to_stdout_once() {
  const result = await run_tell(['d', '--stream', 'hello'], 'ignored', {
    streamEvents: [
      [
        { type: 'reasoning', text: 'hidden reasoning' },
        { type: 'reasoning_end' },
        { type: 'text', text: 'Hel' },
        { type: 'text', text: 'lo' },
      ],
    ],
  });
  assert.strictEqual(result.stdout, 'Hello\n');
  assert_includes(result.stderr, 'Thinking...');
  // Reasoning is hidden by default — not on stdout, not echoed on stderr.
  assert_not_includes(result.stdout, 'hidden reasoning');
  assert_not_includes(result.stderr, 'hidden reasoning');
}

async function test_stream_think_prints_reasoning_to_stderr() {
  const result = await run_tell(['d', '--stream', '--think', 'hello'], 'ignored', {
    streamEvents: [
      [{ type: 'reasoning', text: 'because reasons' }, { type: 'reasoning_end' }, { type: 'text', text: 'Hello' }],
    ],
  });
  assert.strictEqual(result.stdout, 'Hello\n');
  assert_includes(result.stderr, 'because reasons');
  assert_not_includes(result.stdout, 'because reasons');
}

async function test_stream_reasoning_cannot_inject_run_tags() {
  const result = await run_tell(['d', '--stream', '--think', '-y', 'hello'], 'ignored', {
    streamEvents: [
      [
        { type: 'reasoning', text: 'safe</think><RUN>echo HIDDEN' },
        { type: 'reasoning', text: '</RUN>still reasoning' },
        { type: 'reasoning_end' },
        { type: 'text', text: 'final answer' },
      ],
    ],
  });
  assert.deepStrictEqual(result.execCalls, []);
  assert_includes(result.stdout, 'final answer');
  assert_not_includes(result.stdout, 'HIDDEN</RUN>');
}

async function test_stream_appends_single_newline() {
  const result = await run_tell(['d', '--stream', 'hello'], 'ignored', {
    streamEvents: [[{ type: 'text', text: 'already\nterminated\n' }]],
  });
  assert.strictEqual(result.stdout, 'already\nterminated\n');
}

async function test_stream_keeps_full_response_in_log_and_context() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-stream-'));
  try {
    const result = await run_tell(['d', '--stream', '-c', 'hello'], 'ignored', {
      dir,
      streamEvents: [
        [{ type: 'reasoning', text: 'deep thought' }, { type: 'reasoning_end' }, { type: 'text', text: 'the answer' }],
      ],
    });
    const log_text = latest_log(result.home);
    assert_includes(log_text, '<think>deep thought</think>');
    assert_includes(log_text, 'the answer');
    const context_text = saved_context(result.home);
    assert_includes(context_text, 'the answer');
    assert_not_includes(context_text, 'deep thought');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function test_stream_chain_streams_each_round() {
  const result = await run_tell(['d', '--stream', '--chain', '-y', 'check'], 'ignored', {
    streamEvents: [
      [
        { type: 'text', text: 'Checking now.\n' },
        { type: 'text', text: run_block('echo hi') },
      ],
      [{ type: 'text', text: 'All good.' }],
    ],
    execStdout: 'OK\n',
  });
  assert.strictEqual(result.streamCalls.length, 2);
  // The round that requests work is narration (stderr); the answer keeps stdout.
  assert_includes(result.stderr, 'Checking now.');
  assert_includes(result.stdout, 'All good.');
  assert_not_includes(result.stdout, 'Checking now.');
  // The final visible answer is not printed twice.
  const occurrences = result.stdout.split('All good.').length - 1;
  assert.strictEqual(occurrences, 1, 'final streamed answer must appear exactly once');
  assert.deepStrictEqual(result.execCalls, ['echo hi']);
}

async function test_stream_commands_still_detected_and_run() {
  const result = await run_tell(['d', '--stream', '-y', 'run it'], 'ignored', {
    streamEvents: [[{ type: 'text', text: run_block('echo hi') }], [{ type: 'text', text: 'Done.' }]],
    execStdout: 'HIDDEN_OUT\n',
  });
  assert.deepStrictEqual(result.execCalls, ['echo hi']);
  // Tags and command output are hidden by default; the final answer appears once.
  assert_not_includes(result.stdout, '<RUN>');
  assert_not_includes(result.stdout, 'HIDDEN_OUT');
  assert_not_includes(result.stderr, 'HIDDEN_OUT');
  const occurrences = result.stdout.split('Done.').length - 1;
  assert.strictEqual(occurrences, 1, 'final answer must be streamed exactly once');
}

async function test_stream_chain_routes_narration_to_stderr() {
  const result = await run_tell(
    ['d', '--stream', '--chain', '-y', 'run it'],
    ['Checking the tree.\n<RUN>echo hi</RUN>', 'All good.'],
    { execStdout: 'HIDDEN_OUT\n' },
  );
  // Redirected stdout: narration streams on stderr, stdout keeps the answer.
  assert_includes(result.stderr, 'Checking the tree.');
  assert_not_includes(result.stdout, 'Checking the tree.');
  assert.strictEqual(result.stdout.trim(), 'All good.');
  assert_not_includes(result.stdout, '<RUN>');
  assert_not_includes(result.stdout, 'HIDDEN_OUT');
}

async function test_stream_chain_same_round_answer_keeps_stdout() {
  const result = await run_tell(
    ['d', '--stream', '--chain', '-y', 'run it'],
    ['<RUN>echo hi</RUN>Clean answer', 'Done.'],
    { execStdout: 'OK\n' },
  );
  // Text after the last block is the answer of that round, not narration.
  assert_includes(result.stdout, 'Clean answer');
}

async function test_stream_chain_splits_on_a_terminal() {
  const result = await run_tell(
    ['d', '--stream', '--chain', '-y', 'run it'],
    ['Checking the tree.\n<RUN>echo hi</RUN>', 'All good.'],
    { stdoutTty: true },
  );
  // A terminal shows the same layout: narration on stderr, answer on stdout.
  assert_includes(result.stderr, 'Checking the tree.');
  assert_not_includes(result.stdout, 'Checking the tree.');
  assert.strictEqual(result.stdout.trim(), 'All good.');
}

async function test_stream_chain_prints_one_line_per_paragraph() {
  const result = await run_tell(
    ['d', '--stream', '--chain', '-y', 'run it'],
    [
      'First paragraph that is far too long for a narrow terminal and keeps going.\nSecond paragraph.\n<RUN>echo hi</RUN>',
      'Done.',
    ],
    { columns: 40 },
  );
  const clean = result.stderr.replace(/\x1b\[[0-9;]*m/g, '');
  // One line per paragraph, each cut at the terminal width.
  const first = clean.match(/First paragraph[^\r\n]*/);
  assert.ok(first !== null, clean);
  assert.ok(first[0].length <= 39, `narration line was ${first[0].length}`);
  assert.ok(first[0].endsWith(' ...'));
  assert.ok(clean.includes('Second paragraph.'));
  assert.strictEqual((clean.match(/Second paragraph\./g) ?? []).length, 1);
  assert.strictEqual(result.stdout.trim(), 'Done.');
}

async function test_stream_repairs_tool_call_closer() {
  const closer = `</｜DSML｜ parameter>`;
  const result = await run_tell(
    ['d', '--stream', '--chain', '-y', 'run it'],
    [['<RUN>', 'echo hi', closer, `</｜DSML｜ invoke>`].join('\n'), 'done'],
    { execStdout: 'OK\n' },
  );
  // The native closer ends the block: the command runs and the noise is gone.
  assert.deepStrictEqual(result.execCalls, ['echo hi']);
  assert_not_includes(result.stderr, 'DSML');
  assert.strictEqual(result.stdout.trim(), 'done');
}

async function test_stream_chain_keeps_unclosed_mention_on_stdout() {
  const answer = 'Delega sub-tarefas (`<DELEGATE>`) para manter o contexto.\nFim da resposta.';
  const result = await run_tell(['d', '--stream', '--chain', '-y', 'explain it'], [answer, 'All good.']);
  // A mention that never closes is prose: it stays complete on stdout.
  assert_includes(result.stdout, 'Fim da resposta.');
}

async function test_chain_tty_decline_skips_and_resumes() {
  const result = await run_tell(['d', '--stream', '--chain', 'run it'], ['<RUN>\necho hi\n</RUN>', 'All good.'], {
    tty: true,
    answers: ['n'],
  });
  // Base flags ask a low command; the TTY decline records `skipped`
  // (not `denied`) and chain mode resumes with the repeat ban.
  assert_includes(result.stderr, '? Command requested: echo hi');
  assert_includes(result.stderr, 'Command skipped by user.');
  assert.strictEqual(result.tellCalls.length, 2, 'one run plus one resume');
  // The skip record now travels in storage (Previous context), not in the
  // resume message itself — only the instruction is new.
  assert_includes(result.tellMessages[1], 'Skipped by user:');
  assert_includes(result.tellMessages[1], 'Do not request the command above again.');
  assert.deepStrictEqual(result.execCalls, []);
  assert_includes(result.stdout, 'All good.');
}

async function test_chain_tty_accept_runs_high_with_approval() {
  const result = await run_tell(
    ['d', '--stream', '--chain', '-y', '--require-approval', 'run it'],
    ['<RUN>\nsudo ls /\n</RUN>', 'Done.'],
    { tty: true, answers: ['y'], execStdout: 'OK\n' },
  );
  // Supervised mode asks a high command; the TTY accept approves and runs it.
  // The label and the one-line script share the prompt header.
  assert_includes(result.stderr, '? High-risk command requested: sudo ls /');
  assert.deepStrictEqual(result.execCalls, ['sudo ls /']);
  assert.strictEqual(result.tellCalls.length, 2, 'one run plus the follow-up turn');
  assert_includes(result.stdout, 'Done.');
}
async function test_chain_denial_ends_attempt_without_resume() {
  const result = await run_tell(
    ['d', '--stream', '--chain', 'run it'],
    ['<RUN>\nrm -rf /\n</RUN>', 'Cannot run that.'],
  );
  assert_includes(result.stderr, 'Command skipped by user.');
  assert.strictEqual(result.tellCalls.length, 2, 'one run plus the plain-text final answer');
  assert_includes(result.tellMessages[1], 'Skipped by user:');
  assert_includes(result.tellMessages[1], 'without <RUN>, <DELEGATE> or <SUBTASK> tags.');
  assert_not_includes(result.tellMessages[1], 'Do not request the command above again.');
  assert_includes(result.stdout, 'Cannot run that.');
}

async function test_tags_flag_shows_raw_markup() {
  const result = await run_tell(['d', '--stream', '--tags', '-y', 'run it'], 'ignored', {
    streamEvents: [
      [
        { type: 'text', text: '<RU' },
        { type: 'text', text: 'N>\necho hi\n</RUN>Done.' },
      ],
    ],
  });
  assert.deepStrictEqual(result.execCalls, ['echo hi']);
  assert_includes(result.stdout, '<RUN>');
  assert_includes(result.stdout, '</RUN>');
  assert_includes(result.stdout, 'Done.');
}

async function test_default_tag_hider_handles_split_deltas() {
  const result = await run_tell(['d', '--stream', 'hello'], 'ignored', {
    streamEvents: [
      [
        { type: 'text', text: 'before <DEL' },
        { type: 'text', text: 'EGATE>hidden objective</DEL' },
        { type: 'text', text: 'EGATE>after' },
      ],
    ],
  });
  assert.strictEqual(result.stdout, 'before after\n');
}

async function test_output_flag_shows_command_output() {
  const result = await run_tell(['d', '--stream', '--output', '-y', 'run it'], 'ignored', {
    streamEvents: [
      [
        { type: 'text', text: run_block('echo hi') },
        { type: 'text', text: 'Done.' },
      ],
    ],
    execStdout: 'SHOWN_OUT\n',
  });
  assert.deepStrictEqual(result.execCalls, ['echo hi']);
  assert_includes(result.stderr, 'SHOWN_OUT');
  assert_not_includes(result.stdout, '<RUN>');
}

// ---------------------------------------------------------------------
// Reasoning without streaming (`--think` alone)
// ---------------------------------------------------------------------

// The CLI reads reasoning with the core extractor (D4): a printed span must
// equal what the core turn wiring itself treated as reasoning, and the CLI
// adapter must not restate the regex.
async function test_think_extraction_matches_core() {
  const THINK_OPEN = '<' + 'think>';
  const THINK_CLOSE = '<' + '/think>';
  const raw = `${THINK_OPEN}reasoned span\nwith lines /detail and trailing${THINK_CLOSE}\nanswer text`;
  const expected = core.extract_think_content(raw);
  assert.strictEqual(expected, 'reasoned span\nwith lines /detail and trailing');
  const result = await run_tell(['d', '--think', 'hello'], raw);
  assert_includes(result.stderr, 'reasoned span');
  assert_not_includes(result.stderr, 'answer text');
  const adapters_src = fs.readFileSync(
    path.join(__dirname, '..', 'packages', 'cli', 'src', 'core-adapters.ts'),
    'utf8',
  );
  assert.ok(adapters_src.includes('extract_think_content'), 'core-adapters delegates to the core extractor');
  assert.ok(!adapters_src.includes('.exec(response)'), 'core-adapters owns no second think regex');
}

async function test_think_without_stream_prints_reasoning_on_stderr() {
  const result = await run_tell(['d', '--think', 'hello'], '<think>reasoned here</think>\nanswer');
  assert.strictEqual(result.stdout, 'answer\n');
  assert_includes(result.stderr, 'reasoned here');
  assert_not_includes(result.stdout, 'reasoned here');
}

async function test_without_think_reasoning_stays_hidden() {
  const result = await run_tell(['d', 'hello'], '<think>silent thought</think>\nanswer');
  assert.strictEqual(result.stdout, 'answer\n');
  assert_not_includes(result.stderr, 'silent thought');
  assert_not_includes(result.stdout, 'silent thought');
}

async function test_without_stream_prints_answer_once() {
  const result = await run_tell(['d', 'hello'], 'plain answer');
  assert.strictEqual(result.stdout, 'plain answer\n');
  assert_includes(result.stderr, 'Thinking...');
}

async function test_default_hides_tags_from_live_stream() {
  const result = await run_tell(['d', '--stream', '-y', 'run'], `${run_block('echo hi')}Visible answer`, {
    execStdout: 'hi\n',
  });
  assert.strictEqual(result.streamCalls.length, 1);
  assert.deepStrictEqual(result.execCalls, ['echo hi']);
  assert_includes(result.stdout, 'Visible answer');
  assert_not_includes(result.stdout, '<RUN>');
  assert_not_includes(result.stdout, '</RUN>');
}

// ---------------------------------------------------------------------
// Loop correctness (task 083: LOOP-1..4, STR-6)
// ---------------------------------------------------------------------

async function test_loop_model_error_preserves_partial_and_fails() {
  const result = await run_tell(
    ['d', '--chain', '-y', 'run it'],
    ['Checking now.\n<RUN>echo hi</RUN>', new Error('provider down')],
    { execStdout: 'hi\n' },
  );
  // The round-1 visible text survives the round-2 failure instead of the
  // run dying with a bare "Model error" (LOOP-4).
  assert_includes(result.stdout, 'Checking now.');
  assert_includes(result.stderr, 'provider down');
  assert.strictEqual(result.exitCode, 1, 'a model failure exits with EXIT_MODEL_ERROR');
  assert.deepStrictEqual(result.execCalls, ['echo hi']);
}

async function test_resume_after_decline_sends_only_the_new_feedback() {
  const result = await run_tell(['d', '--stream', '--chain', 'run it'], ['<RUN>\necho hi\n</RUN>', 'All good.'], {
    tty: true,
    answers: ['n'],
  });
  assert.strictEqual(result.tellCalls.length, 2, 'one run plus one resume');
  // LOOP-1: the resume prompt carries the stored history once (prompt
  // wrapper) plus only the new skipped record — never the whole
  // conversation re-sent as the new message on top of the storage.
  const resume_prompt = result.tellMessages[1];
  assert.strictEqual(resume_prompt.split('echo hi').length - 1, 1, 'the declined script appears once');
  assert.strictEqual(resume_prompt.split('run it').length - 1, 1, 'the original prompt appears once');
  assert_includes(resume_prompt, 'Skipped by user:');
  assert_includes(resume_prompt, 'Do not request the command above again.');
}

async function test_quiet_stream_prints_the_final_answer_once() {
  const result = await run_tell(
    ['d', '--chain', '-y', '--max-chain', '1', '-q', '--stream', 'run it'],
    ['<RUN>echo hi</RUN>', 'Final answer.'],
    { stdoutTty: true, stderrTty: true, execStdout: 'hi\n' },
  );
  // LOOP-3: the streamed final ask already printed live on the clean line;
  // the erase branch must not print it a second time.
  const occurrences = result.stdout.split('Final answer.').length - 1;
  assert.strictEqual(occurrences, 1, 'the final answer must appear exactly once');
  assert.deepStrictEqual(result.execCalls, ['echo hi']);
}

async function test_final_answer_ask_is_one_documented_extra_turn() {
  const result = await run_tell(
    ['d', '--chain', '-y', '--max-chain', '2', 'run it'],
    ['<RUN>echo a</RUN>', '<RUN>echo b</RUN>', 'final answer'],
    { execStdout: 'OK\n' },
  );
  // LOOP-2 (documented cap+1): two command rounds fill the cap, then the
  // host spends exactly one extra final-answer turn — never more.
  assert.deepStrictEqual(result.execCalls, ['echo a', 'echo b']);
  assert.strictEqual(result.tellCalls.length, 3, 'cap rounds plus one final-answer ask');
  assert.strictEqual(result.stdout, 'final answer\n');
  assert_includes(result.stderr, 'Chain limit reached (2); asking for final answer.');
}

async function test_empty_answer_without_commands_fails() {
  const result = await run_tell(['d', 'hello'], '');
  // STR-6: an empty/think-only reply with nothing run is an explicit
  // failure, never a silent exit 0. Single-turn cap leaves no room for
  // the loop retry, so the typed error is the one reported line.
  assert.strictEqual(result.exitCode, 1, 'an empty answer exits with EXIT_MODEL_ERROR');
  assert_includes(result.stderr, 'Model error: empty response');
}

async function test_empty_answer_after_a_command_asks_for_the_final() {
  const result = await run_tell(['d', '--chain', '-y', 'run it'], ['<RUN>echo hi</RUN>', '', 'recovered'], {
    execStdout: 'hi\n',
  });
  // STR-6: commands ran and the follow-up came back empty — the final ask
  // fetches a visible answer instead of ending blank.
  assert.deepStrictEqual(result.execCalls, ['echo hi']);
  assert.strictEqual(result.tellCalls.length, 3, 'command, empty reply, final-answer ask');
  assert.strictEqual(result.stdout, 'recovered\n');
  assert.strictEqual(result.exitCode, undefined);
}

// ---------------------------------------------------------------------
// Streaming safety (task 084: STR-1..5, LIM-1)
// ---------------------------------------------------------------------

async function test_stream_strips_model_terminal_escapes() {
  const result = await run_tell(['d', '--stream', 'hello'], 'ignored', {
    streamEvents: [
      [
        { type: 'text', text: '\x1b[31mRed\x1b[0m ' },
        { type: 'text', text: '\x1b]8;;https://evil.example\x07Link\x1b]8;;\x07 ' },
        { type: 'text', text: '\x1b[' },
        { type: 'text', text: '32mGreen ' },
        { type: 'text', text: 'a\x07b\x00c\r\nkeep\ttab\x7f' },
      ],
    ],
  });
  // STR-2: no CSI/OSC/control from the model reaches stdout, even when an
  // escape sequence is split across deltas; \n and \t survive, \r does not.
  assert.strictEqual(result.stdout, 'Red Link Green abc\nkeep\ttab\n');
  assert_not_includes(result.stdout, '\x1b');
}

async function test_stream_reasoning_escapes_are_stripped() {
  const result = await run_tell(['d', '--stream', '--think', 'hello'], 'ignored', {
    streamEvents: [
      [
        { type: 'reasoning', text: '\x1b[31mhot\x1b[0m ' },
        { type: 'reasoning', text: '\x1b]52;c;evil\x07clip' },
        { type: 'reasoning_end' },
        { type: 'text', text: 'answer' },
      ],
    ],
  });
  assert.strictEqual(result.stdout, 'answer\n');
  assert_includes(result.stderr, 'hot');
  assert_includes(result.stderr, 'clip');
  assert_not_includes(result.stderr, '\x1b[31m');
  assert_not_includes(result.stderr, '52;c;evil');
}

async function test_non_stream_strips_model_terminal_escapes() {
  const result = await run_tell(['d', 'hello'], '\x1b[31mRed\x1b[0m plain\x07 text');
  assert.strictEqual(result.stdout, 'Red plain text\n');
}

async function test_non_stream_think_reasoning_escapes_are_stripped() {
  const result = await run_tell(['d', '--think', 'hello'], '<think>\x1b[32mgreen thought\x1b[0m</think>\nanswer');
  assert.strictEqual(result.stdout, 'answer\n');
  assert_includes(result.stderr, 'green thought');
  assert_not_includes(result.stderr, '\x1b[32m');
}

async function test_stream_hides_inline_think_block() {
  const result = await run_tell(['d', '--stream', 'hello'], '<think>hidden thought</think>Visible answer');
  // STR-1: an in-band <think> block is hidden from the live stream, at
  // parity with the non-stream path (which strips it from the answer).
  assert.strictEqual(result.stdout, 'Visible answer\n');
  assert_not_includes(result.stdout, 'hidden thought');
  assert_not_includes(result.stdout, '<think>');
}

async function test_stream_hides_spaced_run_tags_and_still_executes() {
  const result = await run_tell(['d', '--stream', '-y', 'run'], '< RUN >echo hi</ RUN >Visible', {
    execStdout: 'hi\n',
  });
  // STR-3: the extractor accepts spaced tags, so the hider must hide them
  // while the command still runs.
  assert.deepStrictEqual(result.execCalls, ['echo hi']);
  assert.strictEqual(result.stdout, 'Visible\n');
  assert_not_includes(result.stdout, 'RUN');
  assert_not_includes(result.stdout, 'echo hi');
}

async function test_stream_hides_wide_spaced_tags_split_across_deltas() {
  const wide = ' '.repeat(80);
  // A spaced closer with far more whitespace than the old 63-char tail:
  // split into 4-char deltas, the block must stay hidden and still run.
  const closer_case = await run_tell(['d', '--stream', '-y', 'run'], `<RUN>echo hi</${wide}RUN>Visible`, {
    execStdout: 'hi\n',
  });
  assert.deepStrictEqual(closer_case.execCalls, ['echo hi']);
  assert.strictEqual(closer_case.stdout, 'Visible\n');
  // Same for a wide spaced opener.
  const opener_case = await run_tell(['d', '--stream', '-y', 'run'], `<${wide}RUN>echo hi</RUN>Visible`, {
    execStdout: 'hi\n',
  });
  assert.deepStrictEqual(opener_case.execCalls, ['echo hi']);
  assert.strictEqual(opener_case.stdout, 'Visible\n');
}

async function test_stream_chain_mid_text_before_last_block_stays_on_stdout() {
  const result = await run_tell(
    ['d', '--stream', '--chain', '-y', 'run it'],
    ['<RUN>echo a</RUN>Mid answer<RUN>echo b</RUN>', 'Final.'],
    { execStdout: 'OK\n' },
  );
  // STR-4: text between two blocks is same-round answer text, not
  // narration: it must reach stdout, not be diverted to stderr.
  assert_includes(result.stdout, 'Mid answer');
  assert_not_includes(result.stderr, 'Mid answer');
}

async function test_stream_extra_run_blocks_are_ignored_not_user_skipped() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-stream-'));
  try {
    const result = await run_tell(['d', '--stream', '-y', 'run it'], ['<RUN>echo a</RUN><RUN>echo b</RUN>', 'Done.'], {
      dir,
      execStdout: 'OK\n',
    });
    // STR-5: only the first block runs; extras are reported as ignored,
    // never as skipped by the user.
    assert.deepStrictEqual(result.execCalls, ['echo a']);
    assert_not_includes(result.stderr, 'Command skipped by user');
    assert_includes(result.stderr, 'Extra command ignored');
    const log_text = latest_log(result.home);
    assert_includes(log_text, 'Ignored command:\necho b');
    assert_not_includes(log_text, 'Skipped by user:\necho b');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------

describe('tell stream output', () => {
  it('prints text to stdout once', test_stream_prints_text_to_stdout_once);
  it('prints reasoning to stderr with think', test_stream_think_prints_reasoning_to_stderr);
  it('blocks reasoning from injecting run tags', test_stream_reasoning_cannot_inject_run_tags);
  it('appends a single newline', test_stream_appends_single_newline);
  it('keeps the full response in log and context', test_stream_keeps_full_response_in_log_and_context);
  it('streams each chain round', test_stream_chain_streams_each_round);
  it('detects and runs commands', test_stream_commands_still_detected_and_run);
  it('declines on a TTY, skips and resumes', test_chain_tty_decline_skips_and_resumes);
  it('accepts on a TTY and runs high with approval', test_chain_tty_accept_runs_high_with_approval);
  it('ends the attempt on denial without resume', test_chain_denial_ends_attempt_without_resume);
  it('shows raw markup with --tags', test_tags_flag_shows_raw_markup);
  it('handles split deltas in the tag hider', test_default_tag_hider_handles_split_deltas);
  it('shows command output with --output', test_output_flag_shows_command_output);
  it('routes chain narration to stderr and the answer to stdout', test_stream_chain_routes_narration_to_stderr);
  it('keeps a same-round answer on stdout', test_stream_chain_same_round_answer_keeps_stdout);
  it('keeps an unclosed mention on stdout in chain mode', test_stream_chain_keeps_unclosed_mention_on_stdout);
  it('repairs a native tool-call closer', test_stream_repairs_tool_call_closer);
  it('splits the streams on a terminal too', test_stream_chain_splits_on_a_terminal);
  it('prints one narration line per paragraph', test_stream_chain_prints_one_line_per_paragraph);
  it('preserves the partial answer when the model throws mid-chain', test_loop_model_error_preserves_partial_and_fails);
  it('resumes after a decline with only the new feedback', test_resume_after_decline_sends_only_the_new_feedback);
  it('prints the final answer once with --quiet --stream', test_quiet_stream_prints_the_final_answer_once);
  it('spends exactly one extra final-answer turn past the cap', test_final_answer_ask_is_one_documented_extra_turn);
  it('fails an empty answer with no commands', test_empty_answer_without_commands_fails);
  it(
    'asks for the final answer after an empty post-command reply',
    test_empty_answer_after_a_command_asks_for_the_final,
  );
  it('strips model terminal escapes from the stream', test_stream_strips_model_terminal_escapes);
  it('strips escapes from streamed reasoning', test_stream_reasoning_escapes_are_stripped);
  it('strips model terminal escapes without streaming', test_non_stream_strips_model_terminal_escapes);
  it('strips escapes from non-streamed reasoning', test_non_stream_think_reasoning_escapes_are_stripped);
  it('hides an inline think block from the stream', test_stream_hides_inline_think_block);
  it('hides spaced run tags and still executes', test_stream_hides_spaced_run_tags_and_still_executes);
  it('hides wide spaced tags split across deltas', test_stream_hides_wide_spaced_tags_split_across_deltas);
  it('keeps mid text before the last block on stdout', test_stream_chain_mid_text_before_last_block_stays_on_stdout);
  it(
    'reports extra run blocks as ignored, not user-skipped',
    test_stream_extra_run_blocks_are_ignored_not_user_skipped,
  );
});

describe('tell think without streaming', () => {
  it('matches the core extractor', test_think_extraction_matches_core);
  it('prints reasoning on stderr with think', test_think_without_stream_prints_reasoning_on_stderr);
  it('hides reasoning without think', test_without_think_reasoning_stays_hidden);
  it('prints the answer once without streaming', test_without_stream_prints_answer_once);
  it('hides tags from the live stream by default', test_default_hides_tags_from_live_stream);
});
