// Core/runtime contract conformance — offline, core package owns the
// contract now (moved from `@tell-ai/sdk`). Proves the factory, ports and
// single-turn wiring behave identically through the core root, and that the
// CLI binary entrypoint is untouched.
// Run with: node test/test-core-runtime.js (after the core build).
const assert = require('node:assert');
const fs = require('node:fs');
const { describe, it } = require('node:test');

const core = require('../packages/core/dist/index.cjs');

function mock_model(answer) {
  return {
    async ask() {
      return answer;
    },
  };
}

describe('core contract conformance', () => {
  it('exposes one factory on the core root with idempotent wiring', async () => {
    assert.strictEqual(typeof core.createTellRuntime, 'function');
    const options = { model: mock_model('same answer') };
    const [a, b] = await Promise.all([
      core.createTellRuntime(options).run('hi'),
      core.createTellRuntime(options).run('hi'),
    ]);
    assert.deepStrictEqual(a, b);
  });

  it('runs Node-shaped injected ports through one model call and one executor round', async () => {
    let model_calls = 0;
    let executor_calls = 0;
    const runtime = core.createTellRuntime({
      model: {
        async ask() {
          model_calls += 1;
          return 'first:\n<RUN>\necho one\n</RUN>\nsecond:\n<RUN>\necho two\n</RUN>';
        },
      },
      exec: true,
      executor: async () => {
        executor_calls += 1;
        return { stdout: 'one', stderr: '', exit_code: 0 };
      },
      approval: async () => 'approved',
    });
    const result = await runtime.run('hi');
    // Single-turn wiring: first script only, no chain loop in the SDK.
    assert.strictEqual(model_calls, 1);
    assert.strictEqual(executor_calls, 1);
    assert.strictEqual(result.commands.length, 1);
    assert.strictEqual(result.commands[0].script, 'echo one');
    assert.strictEqual(result.commands[0].status, 'executed');
    // A fresh preset mock proves the same ports fit any host (Node/Web).
    const plain = await core.createTellRuntime({ model: mock_model('plain answer') }).run('hi');
    assert.strictEqual(plain.status, 'completed');
  });

  it('keeps the moved runtime sources free of node imports and env reads', async () => {
    for (const file of ['packages/core/src/runtime-api.ts', 'packages/core/src/browser-runtime.ts']) {
      const source = fs.readFileSync(file, 'utf8');
      assert.ok(!source.includes('node:'), `${file} must not import node builtins`);
      assert.ok(!source.includes('process.env'), `${file} must not read process.env`);
    }
    for (const file of ['packages/sdk/src/index.ts', 'packages/sdk/src/browser.ts']) {
      const source = fs.readFileSync(file, 'utf8');
      assert.ok(!source.includes('runtime-api'), `${file} must not reference the moved runtime`);
    }
    assert.ok(!fs.existsSync('packages/sdk/src/runtime.ts'), 'SDK runtime barrel must be gone');
    assert.ok(!fs.existsSync('packages/sdk/src/runtime-api.ts'), 'SDK runtime-api must be gone');
    assert.ok(!fs.existsSync('packages/sdk/src/browser-runtime.ts'), 'SDK browser-runtime must be gone');
    const tell = fs.readFileSync('packages/cli/src/Tell.ts', 'utf8');
    assert.ok(tell.includes('main().catch'), 'Tell.ts stays the binary entrypoint');
  });
});

function script_model(answers) {
  let calls = 0;
  const prompts = [];
  return {
    calls: () => calls,
    prompts: () => prompts,
    async ask(message) {
      calls += 1;
      prompts.push(message);
      const answer = answers[Math.min(calls - 1, answers.length - 1)];
      if (answer instanceof Error) {
        throw answer;
      } else {
        return answer;
      }
    },
  };
}

function sequence_executor(results) {
  let calls = 0;
  const seen = [];
  return {
    calls: () => calls,
    seen: () => seen,
    async run(options) {
      calls += 1;
      seen.push(options);
      return results[Math.min(calls - 1, results.length - 1)];
    },
  };
}

function core_config(overrides = {}) {
  return core.resolve_core_config({ host: 'cli', ...overrides });
}

describe('core primitive loop', () => {
  it('completes a two-round run into one aggregated TellResult', async () => {
    const model = script_model(['run it\n<RUN>\necho one\n</RUN>', 'done.']);
    const executor = sequence_executor([{ stdout: 'one', stderr: '', exit_code: 0 }]);
    const runtime = core.create_core_runtime({
      config: core_config({ flag: { exec_timeout_ms: 5000 } }),
      model,
      executor: (options) => executor.run(options),
      approval: async () => 'approved',
    });
    const result = await runtime.run('hi');
    assert.strictEqual(result.status, 'completed');
    assert.strictEqual(result.text, 'done.');
    assert.strictEqual(result.commands.length, 1);
    assert.strictEqual(result.commands[0].status, 'executed');
    assert.strictEqual(result.commands[0].output, 'one');
    assert.strictEqual(model.calls(), 2);
    assert.strictEqual(executor.calls(), 1);
    assert.strictEqual(executor.seen()[0].timeout_ms, 5000);
    assert.strictEqual(executor.seen()[0].max_output_bytes, 32 * 1024 * 1024);
    assert.ok(result.timeline.some((line) => line.includes(core.EXECUTED_HEADER)));
  });

  it('task 076 CTX-1: delivered output is capped at the runtime boundary, buffer still reaches the executor', async () => {
    const model = script_model(['<RUN>\nbig\n</RUN>', 'done']);
    const executor = sequence_executor([{ stdout: 'x'.repeat(50_000), stderr: '', exit_code: 0 }]);
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
      executor: (options) => executor.run(options),
      approval: async () => 'approved',
      max_output_bytes: 1024,
      max_buffer_bytes: 7777,
    });
    const result = await runtime.run('hi');
    assert.strictEqual(result.commands.length, 1);
    assert.ok(
      Buffer.byteLength(result.commands[0].output, 'utf8') <= 1024,
      `delivered output ${result.commands[0].output.length} bytes exceeds the cap`,
    );
    assert.ok(result.commands[0].output.includes(core.OUTPUT_TRUNCATE_MARKER_PREFIX), 'truncation is traced');
    assert.ok(
      result.timeline.some((line) => line.includes(core.OUTPUT_TRUNCATE_MARKER_PREFIX)),
      'timeline traces it',
    );
    // The executor port still receives the internal buffer cap, not the delivered cap.
    assert.strictEqual(executor.seen()[0].max_output_bytes, 7777);
    // The next prompt (feedback round) carries only the capped output.
    assert.ok(model.prompts()[1].length < 4096, `feedback prompt grew to ${model.prompts()[1].length}`);
    assert.ok(!model.prompts()[1].includes('x'.repeat(4096)), 'prompt must not carry the uncapped command output');
  });

  it('task 076 CTX-1: the delivered cap defaults to the core owner value', async () => {
    const model = script_model(['<RUN>\nbig\n</RUN>', 'done']);
    const executor = sequence_executor([
      { stdout: 'y'.repeat(core.DEFAULT_OUTPUT_MAX_BYTES + 5000), stderr: '', exit_code: 0 },
    ]);
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
      executor: (options) => executor.run(options),
      approval: async () => 'approved',
    });
    const result = await runtime.run('hi');
    assert.ok(Buffer.byteLength(result.commands[0].output, 'utf8') <= core.DEFAULT_OUTPUT_MAX_BYTES);
    assert.ok(result.commands[0].output.includes(core.OUTPUT_TRUNCATE_MARKER_PREFIX));
    assert.strictEqual(executor.seen()[0].max_output_bytes, core.DEFAULT_MAX_BUFFER_BYTES);
  });

  it('task 076 CTX-1: repeated big outputs keep every later prompt inside the context and output caps', async () => {
    const answers = ['<RUN>\nbig\n</RUN>', '<RUN>\nbig\n</RUN>', '<RUN>\nbig\n</RUN>', 'done'];
    const model = script_model(answers);
    const executor = sequence_executor([{ stdout: 'x'.repeat(50_000), stderr: '', exit_code: 0 }]);
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
      storage: new core.MemoryStorageAdapter(),
      executor: (options) => executor.run(options),
      approval: async () => 'approved',
      max_output_bytes: 1024,
      context_max_chars: 2048,
    });
    const result = await runtime.run('go');
    assert.strictEqual(result.status, 'completed');
    for (const prompt of model.prompts()) {
      assert.ok(!prompt.includes('x'.repeat(4096)), 'no prompt carries the uncapped output');
    }
    const last = model.prompts()[model.prompts().length - 1];
    // Previous context (<= 2048 after truncate_context) + one capped feedback (<= ~1536).
    assert.ok(last.length < 2048 + 2048, `last prompt grew to ${last.length}`);
    assert.ok(last.includes(core.CONTEXT_TRUNCATE_MARKER), 'stored-context truncation is traced in the prompt');
    for (const command of result.commands) {
      assert.ok(Buffer.byteLength(command.output, 'utf8') <= 1024);
    }
  });

  it('task 076 compat: a legacy caller with only max_output_bytes keeps its collection cap', async () => {
    const model = script_model(['<RUN>\nbig\n</RUN>', 'done']);
    const executor = sequence_executor([{ stdout: 'x'.repeat(5000), stderr: '', exit_code: 0 }]);
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
      executor: (options) => executor.run(options),
      approval: async () => 'approved',
      // Pre-task_076 single-field contract: this value meant the buffer cap.
      max_output_bytes: 777,
    });
    const result = await runtime.run('hi');
    assert.strictEqual(executor.seen()[0].max_output_bytes, 777, 'legacy collection cap preserved');
    assert.ok(Buffer.byteLength(result.commands[0].output, 'utf8') <= 777, 'delivered output capped too');
    assert.ok(result.commands[0].output.includes(core.OUTPUT_TRUNCATE_MARKER_PREFIX));

    const seen = [];
    const direct = core.createTellRuntime({
      model: script_model(['<RUN>\nbig\n</RUN>', 'done']),
      exec: true,
      executor: async (options) => {
        seen.push(options);
        return { stdout: 'y'.repeat(5000), stderr: '', exit_code: 0 };
      },
      approval: async () => 'approved',
      max_output_bytes: 555,
    });
    const direct_result = await direct.run('hi');
    assert.strictEqual(seen[0].max_output_bytes, 555, 'direct runtime keeps the legacy collection cap');
    assert.ok(Buffer.byteLength(direct_result.commands[0].output, 'utf8') <= 555);
  });

  it('task 076 CTX-1: an executor error is delivered capped like returned output', async () => {
    const events = [];
    const runtime = core.create_core_runtime({
      config: core_config(),
      model: script_model(['<RUN>\nboom\n</RUN>', 'done']),
      executor: async () => {
        throw new Error('E'.repeat(50_000));
      },
      approval: async () => 'approved',
      max_output_bytes: 1024,
      callbacks: {
        onExecutorError: async (event) => events.push(event),
      },
    });
    const result = await runtime.run('hi');
    assert.strictEqual(result.commands[0].status, 'failed');
    assert.ok(Buffer.byteLength(result.commands[0].output, 'utf8') <= 1024);
    assert.ok(result.commands[0].output.includes(core.OUTPUT_TRUNCATE_MARKER_PREFIX));
    assert.ok(Buffer.byteLength(events[0].error, 'utf8') <= 1024, 'callback sees the capped error');
    assert.ok(!result.timeline.join('\n').includes('E'.repeat(4096)), 'timeline keeps no uncapped error');
  });

  it('stops on pending approval without executing', async () => {
    const model = script_model(['run it\n<RUN>\necho one\n</RUN>']);
    const executor = sequence_executor([{ stdout: 'one', stderr: '', exit_code: 0 }]);
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
      executor: (options) => executor.run(options),
    });
    const result = await runtime.run('hi');
    assert.strictEqual(result.status, 'awaiting_approval');
    assert.strictEqual(result.commands[0].status, 'awaiting_approval');
    assert.strictEqual(executor.calls(), 0);
    assert.strictEqual(model.calls(), 1);
  });

  it('represents no-exec as denied with disabled/--no-exec', async () => {
    const model = script_model(['run it\n<RUN>\necho one\n</RUN>']);
    const executor = sequence_executor([{ stdout: 'one', stderr: '', exit_code: 0 }]);
    const runtime = core.create_core_runtime({ config: core_config({ flag: { exec_enabled: false } }), model });
    const result = await runtime.run('hi');
    assert.strictEqual(result.status, 'completed');
    assert.strictEqual(result.commands[0].status, 'denied');
    assert.strictEqual(result.commands[0].reason, 'disabled');
    assert.strictEqual(result.commands[0].source, '--no-exec');
    assert.strictEqual(executor.calls(), 0);
    assert.strictEqual(model.calls(), 1);
  });

  it('records a declined approval as skipped without executing', async () => {
    const model = script_model(['run it\n<RUN>\necho one\n</RUN>']);
    const executor = sequence_executor([{ stdout: 'one', stderr: '', exit_code: 0 }]);
    let skipped = null;
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
      executor: (options) => executor.run(options),
      approval: async () => 'skipped',
      callbacks: {
        onCommandSkip: async (event) => {
          skipped = event;
        },
      },
    });
    const result = await runtime.run('hi');
    assert.strictEqual(result.status, 'completed');
    assert.strictEqual(result.commands.length, 1);
    assert.strictEqual(result.commands[0].status, 'skipped');
    assert.strictEqual(result.commands[0].script, 'echo one');
    assert.strictEqual(executor.calls(), 0);
    assert.strictEqual(model.calls(), 1);
    assert.deepStrictEqual(skipped, { script: 'echo one', status: 'skipped' });
  });

  it('cancels before the first round and during the loop', async () => {
    const before = core.create_core_runtime({
      config: core_config(),
      model: script_model(['run it\n<RUN>\necho one\n</RUN>']),
      cancellation: core.cancelled_token(),
    });
    const cancelled = await before.run('hi');
    assert.strictEqual(cancelled.status, 'cancelled');
    assert.strictEqual(cancelled.commands.length, 0);

    let live = false;
    const token = {
      get cancelled() {
        return live;
      },
      on_cancel: () => () => {},
    };
    const model = script_model(['run it\n<RUN>\necho one\n</RUN>', 'again\n<RUN>\necho two\n</RUN>']);
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
      executor: async () => {
        live = true;
        return { stdout: 'one', stderr: '', exit_code: 0 };
      },
      approval: async () => 'approved',
      cancellation: token,
    });
    const mid = await runtime.run('hi');
    assert.strictEqual(mid.status, 'cancelled');
    assert.strictEqual(model.calls(), 1);
    assert.strictEqual(mid.commands.length, 1);
  });

  it('honors a per-call cancellation override before the command runs', async () => {
    // The token fires while the model is still answering: the loop forwards
    // it to the single turn, so the executor is never reached (fail-closed).
    let live = false;
    const token = {
      get cancelled() {
        return live;
      },
      on_cancel: () => () => {},
    };
    let executor_calls = 0;
    const model = {
      calls: () => 1,
      async ask() {
        live = true;
        return 'run it\n<RUN>\necho one\n</RUN>';
      },
    };
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
      executor: async () => {
        executor_calls += 1;
        return { stdout: 'one', stderr: '', exit_code: 0 };
      },
      approval: async () => 'approved',
    });
    const result = await runtime.run('hi', { cancellation: token });
    assert.strictEqual(result.status, 'cancelled');
    assert.strictEqual(result.commands.length, 0);
    assert.strictEqual(executor_calls, 0);
  });

  it('self-heals on non-zero exit with FAILED feedback', async () => {
    const model = script_model(['try\n<RUN>\nrun-first\n</RUN>', 'fix\n<RUN>\nrun-second\n</RUN>', 'all good.']);
    const executor = sequence_executor([
      { stdout: '', stderr: 'boom', exit_code: 1 },
      { stdout: 'fixed', stderr: '', exit_code: 0 },
    ]);
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
      executor: (options) => executor.run(options),
      approval: async () => 'approved',
    });
    const result = await runtime.run('hi');
    assert.strictEqual(result.status, 'completed');
    assert.strictEqual(result.text, 'all good.');
    assert.strictEqual(result.commands.length, 2);
    assert.strictEqual(result.commands[0].status, 'failed');
    assert.strictEqual(result.commands[1].status, 'executed');
    assert.ok(model.prompts()[1].includes('FAILED'));
    assert.ok(model.prompts()[1].includes('exit code 1'));
    assert.ok(model.prompts()[1].includes('boom'));
  });

  it('caps at eight rounds with the limit notice', async () => {
    const model = script_model(['more\n<RUN>\necho again\n</RUN>']);
    const executor = sequence_executor([{ stdout: 'again', stderr: '', exit_code: 0 }]);
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
      executor: (options) => executor.run(options),
      approval: async () => 'approved',
    });
    const result = await runtime.run('hi');
    assert.strictEqual(model.calls(), core.LOOP_MAX_ROUNDS);
    assert.strictEqual(result.commands.length, core.LOOP_MAX_ROUNDS);
    assert.ok(result.timeline.some((line) => line.includes('Chain limit reached (8)')));
  });

  it('counts the final answer turn without a limit notice', async () => {
    // Command + closing answer fill a 2-turn budget: the final answer spends
    // its own turn but completes normally instead of recording a limit.
    const capped_model = script_model(['run it\n<RUN>\necho one\n</RUN>', 'done.']);
    const capped_executor = sequence_executor([{ stdout: 'one', stderr: '', exit_code: 0 }]);
    const capped = core.create_core_runtime({
      config: core_config(),
      model: capped_model,
      executor: (options) => capped_executor.run(options),
      approval: async () => 'approved',
      max_rounds: 2,
    });
    const capped_result = await capped.run('hi');
    assert.strictEqual(capped_model.calls(), 2, 'command turn + final-answer turn');
    assert.strictEqual(capped_result.commands.length, 1);
    assert.strictEqual(capped_result.status, 'completed');
    assert.ok(!capped_result.timeline.some((line) => line.includes('Chain limit reached')));
    // A pure answer with a 1-turn budget is one turn, still no notice.
    const single_model = script_model(['plain answer']);
    const single = core.create_core_runtime({
      config: core_config(),
      model: single_model,
      max_rounds: 1,
    });
    const single_result = await single.run('hi');
    assert.strictEqual(single_model.calls(), 1);
    assert.ok(!single_result.timeline.some((line) => line.includes('Chain limit reached')));
  });

  it('preserves the accumulated answer when the model throws on a later round (LOOP-4)', async () => {
    const model = script_model(['Checking now.\n<RUN>\necho hi\n</RUN>', new Error('provider down')]);
    const executor = sequence_executor([{ stdout: 'hi', stderr: '', exit_code: 0 }]);
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
      executor: (options) => executor.run(options),
      approval: async () => 'approved',
    });
    const result = await runtime.run('hi');
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(result.error, 'provider down');
    assert.strictEqual(result.text, 'Checking now.');
    assert.strictEqual(result.commands.length, 1);
    assert.strictEqual(result.commands[0].status, 'executed');
    assert.ok(
      result.timeline.some((line) => line.includes('Model error') && line.includes('provider down')),
      'the failure is recorded in the timeline',
    );
  });

  it('fails a run whose only answer is empty instead of completing silently (STR-6)', async () => {
    const model = script_model(['']);
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
    });
    const result = await runtime.run('hi');
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(result.text, '');
    assert.strictEqual(result.error, 'empty response (no visible answer).');
    assert.ok(result.timeline.some((line) => line.includes('empty response')));
    // One charged plain-text retry before failing (elegant follow-up).
    assert.strictEqual(model.calls(), 2, 'first empty reply plus one final-answer retry');
    assert.ok(model.prompts()[1].includes('final visible answer'));
  });

  it('recovers from an empty first reply on the plain-text retry (STR-6)', async () => {
    const model = script_model(['', 'recovered']);
    const runtime = core.create_core_runtime({
      config: core_config(),
      model,
    });
    const result = await runtime.run('hi');
    assert.strictEqual(result.status, 'completed');
    assert.strictEqual(result.text, 'recovered');
    assert.strictEqual(model.calls(), 2);
  });

  it('emits request/start/output callbacks in order per round', async () => {
    const events = [];
    const runtime = core.create_core_runtime({
      config: core_config(),
      model: script_model(['go\n<RUN>\necho one\n</RUN>', 'done.']),
      executor: async () => ({ stdout: 'one', stderr: '', exit_code: 0 }),
      approval: async () => 'approved',
      callbacks: {
        onCommandRequest: () => {
          events.push('request');
        },
        onCommandStart: () => {
          events.push('start');
        },
        onCommandOutput: () => {
          events.push('output');
        },
        onText: () => {
          events.push('text');
        },
      },
    });
    await runtime.run('hi');
    assert.deepStrictEqual(events, ['text', 'request', 'start', 'output', 'text']);
  });

  it('produces identical results with streaming-capable models', async () => {
    const raw = 'go\n<RUN>\necho one\n</RUN>';
    const answers = [raw, 'done.'];
    const streaming = script_model(answers);
    streaming.ask_stream = async function* stream() {
      yield { type: 'reasoning', text: 'why' };
      yield { type: 'reasoning_end' };
      const full = answers[Math.min(streaming.calls() - 1, answers.length - 1)];
      yield { type: 'text', text: full.replace(/<think>[\s\S]*?<\/think>/g, '') };
    };
    const base = {
      config: core_config(),
      executor: async () => ({ stdout: 'one', stderr: '', exit_code: 0 }),
      approval: async () => 'approved',
    };
    const [plain, streamed] = await Promise.all([
      core.create_core_runtime({ ...base, model: script_model(answers) }).run('hi'),
      core.create_core_runtime({ ...base, model: streaming }).run('hi'),
    ]);
    assert.deepStrictEqual(streamed, plain);
  });
});
