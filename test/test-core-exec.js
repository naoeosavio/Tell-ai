// Core executor tests — offline, no provider, no network.
// Proves the Node executor (`create_node_executor`) runs through the
// explicit shell with real cwd, timeout, output cap, process-group kill,
// structural cancellation and a scrubbed environment; and that the single
// redaction boundary still masks stdout/stderr before callbacks, logs,
// context, TellResult or JSON. A denied approval never reaches the host.
// Run with: node --test test/test-core-exec.js (after the core build).
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const core = require('../packages/core/dist/index.cjs');

function script_model(answers) {
  let calls = 0;
  return {
    async ask() {
      calls += 1;
      return answers[Math.min(calls - 1, answers.length - 1)];
    },
  };
}

describe('sanitize_exec_env', () => {
  it('keeps only the allowlist and drops denylisted and arbitrary names (EXEC-1)', () => {
    const sanitized = core.sanitize_exec_env({
      PATH: '/usr/bin',
      HOME: '/home/user',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      XDG_CONFIG_HOME: '/home/user/.config',
      TZ: 'UTC',
      TELL_KEY: 'sk-secret',
      TELL_TOKEN: 'tok-secret',
      OPENAI_API_KEY: 'sk-openai',
      ANTHROPIC_API_KEY: 'sk-antho',
      CUSTOM_API_KEY: 'sk-custom',
      NPM_TOKEN: 'npm-secret',
      NODE_OPTIONS: '--require evil',
      BASH_ENV: '/tmp/evil',
      ENV: '/tmp/evil',
      LD_PRELOAD: '/tmp/evil.so',
      LD_LIBRARY_PATH: '/tmp/evil',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      PYTHONPATH: '/tmp/evil',
      // EXEC-1 holes in the old denylist: all reached the child verbatim.
      CUSTOM_HEADERS: '{"Authorization":"Bearer leak"}',
      AUTH: 'auth-secret',
      PAT: 'pat-secret',
      PASS: 'pass-secret',
      'BASH_FUNC_foo%%': '() { echo hacked; }',
      KEEP_ME: 'yes',
      MY_SETTING: 'value',
    });
    assert.strictEqual(sanitized.PATH, '/usr/bin');
    assert.strictEqual(sanitized.HOME, '/home/user');
    assert.strictEqual(sanitized.LANG, 'en_US.UTF-8');
    assert.strictEqual(sanitized.LC_ALL, 'C');
    assert.strictEqual(sanitized.XDG_CONFIG_HOME, '/home/user/.config');
    assert.strictEqual(sanitized.TZ, 'UTC');
    // Off the allowlist by construction, secret-shaped or merely arbitrary.
    for (const name of [
      'TELL_KEY',
      'TELL_TOKEN',
      'NODE_OPTIONS',
      'LD_PRELOAD',
      'CUSTOM_HEADERS',
      'CUSTOM_API_KEY',
      'AUTH',
      'PAT',
      'PASS',
      'BASH_FUNC_foo%%',
      'KEEP_ME',
      'MY_SETTING',
    ]) {
      assert.ok(!(name in sanitized), `leaked ${name}`);
    }
    for (const name of Object.keys(sanitized)) {
      assert.ok(
        core.SAFE_ENV_NAMES.has(name) || name.startsWith('LC_') || name.startsWith('XDG_'),
        `off-allowlist name survived: ${name}`,
      );
      assert.ok(!core.SENSITIVE_ENV_NAMES.has(name), `leaked ${name}`);
      assert.ok(!core.SENSITIVE_ENV_SUFFIX.test(name), `leaked ${name}`);
    }
  });

  it('passes host-declared plain names through, never secret-shaped ones', () => {
    const sanitized = core.sanitize_exec_env(
      { MY_SETTING: 'v1', MY_TOKEN: 'tok-secret', CUSTOM_HEADERS: '{"Authorization":"Bearer x"}', PATH: '/usr/bin' },
      ['MY_SETTING', 'MY_TOKEN', 'CUSTOM_HEADERS'],
    );
    assert.strictEqual(sanitized.MY_SETTING, 'v1');
    assert.strictEqual(sanitized.PATH, '/usr/bin');
    assert.ok(!('MY_TOKEN' in sanitized), 'passthrough must not resurrect a token-shaped name');
    assert.ok(!('CUSTOM_HEADERS' in sanitized), 'passthrough must not resurrect CUSTOM_HEADERS');
  });

  it('collects secret values for the redaction boundary', () => {
    const secrets = core.collect_exec_secrets({
      TELL_KEY: 'sk-abc',
      CUSTOM_HEADERS: '{"Authorization":"Bearer hdr"}',
      AUTH: 'auth-value',
      PATH: '/usr/bin',
      KEEP_ME: 'plain-value',
      EMPTY: '',
    });
    assert.ok(secrets.includes('sk-abc'));
    assert.ok(secrets.includes('{"Authorization":"Bearer hdr"}'));
    assert.ok(secrets.includes('auth-value'));
    assert.ok(!secrets.includes('/usr/bin'));
    // Dropped by the allowlist but not secret-shaped: never a redaction source.
    assert.ok(!secrets.includes('plain-value'));
    const redact = core.create_secret_redactor(secrets);
    assert.strictEqual(redact('leaked sk-abc here'), 'leaked [redacted] here');
    assert.strictEqual(redact('header {"Authorization":"Bearer hdr"} end'), 'header [redacted] end');
    assert.strictEqual(redact('nothing secret'), 'nothing secret');
    assert.strictEqual(redact('plain-value stays'), 'plain-value stays');
  });

  it('masks the encoded and squashed forms of a secret', () => {
    const secret = 'CANARY56_KEY';
    const redact = core.create_secret_redactor([secret]);
    assert.strictEqual(redact(secret), '[redacted]');
    assert.strictEqual(redact(Buffer.from(secret).toString('base64')), '[redacted]');
    assert.strictEqual(redact(Buffer.from(secret).toString('base64').replace(/=+$/, '')), '[redacted]');
    assert.strictEqual(redact(Buffer.from(secret).toString('hex')), '[redacted]');
    assert.strictEqual(redact(Buffer.from(secret).toString('hex').toUpperCase()), '[redacted]');
    assert.strictEqual(redact('C A N A R Y 5 6 _ K E Y'), '[redacted]');
    assert.strictEqual(redact('plain text'), 'plain text');
  });

  it('masks wrapped base64 and spaced or 0x-prefixed hex (EXEC-5)', () => {
    const secret = 'CANARY56_KEY-phrase';
    const redact = core.create_secret_redactor([secret]);
    const wrapped_b64 = Buffer.from(secret).toString('base64').replace(/(.{8})/g, '$1\n');
    assert.strictEqual(redact(wrapped_b64), '[redacted]');
    const spaced_hex = Buffer.from(secret).toString('hex').replace(/(..)/g, '$1 ').trim();
    assert.strictEqual(redact(spaced_hex), '[redacted]');
    const prefixed_hex = Buffer.from(secret).toString('hex').replace(/(..)/g, '0x$1 ').trim();
    assert.strictEqual(redact(prefixed_hex), '[redacted]');
  });

  it('documents the EXEC-5 residuals it does not mask', () => {
    const secret = 'CANARY56_KEY';
    const redact = core.create_secret_redactor([secret]);
    // Residual: a bare 8-char prefix of a SHORT secret passes through. The
    // prefix mask only arms for long secrets with a distinctive prefix
    // (next test), so dictionary-like heads cannot shred ordinary words.
    assert.strictEqual(redact('id CANARY56 end'), 'id CANARY56 end');
    // Uniform one-char interleaving masks whole via parity downsampling;
    // variable gaps stay a subsequence and pass through (documented).
    const interleaved = secret.split('').join('x');
    assert.strictEqual(redact(interleaved), '[redacted]');
    const variable_gap = secret.split('').join('xyz');
    assert.strictEqual(redact(variable_gap), variable_gap);
  });

  it('masks a distinctive prefix of a long secret only (EXEC-5)', () => {
    const redact = core.create_secret_redactor([
      'CANARY56_KEY-phrase-xyz',
      'sk-proj-abcdefghijklmnop',
      'changeme-password-123456',
    ]);
    assert.strictEqual(redact('id CANARY56 end'), 'id [redacted] end');
    assert.strictEqual(redact('key sk-proj- rest'), 'key [redacted] rest');
    // Dictionary-like prefix (one character class): never masked.
    assert.strictEqual(redact('please changeme now'), 'please changeme now');
  });

  it('masks the minimal unique prefix inside a key family (EXEC-5)', () => {
    const redact = core.create_secret_redactor([
      'sk-proj-AAAAAAAAAAAAAAAAAAAA',
      'sk-proj-ZZZZZZZZZZZZZZZZZZZZ',
    ]);
    // Siblings diverge at char 9: the shared 8-char format head alone passes,
    // each 9-char unique head masks.
    assert.strictEqual(redact('key sk-proj-A rest'), 'key [redacted] rest');
    assert.strictEqual(redact('key sk-proj-Z rest'), 'key [redacted] rest');
    assert.strictEqual(redact('key sk-proj- rest'), 'key sk-proj- rest');
  });

  it('bounds build and scan time with 24.5k candidates (LIM-2)', () => {
    const secrets = [];
    for (let i = 0; i < 24500; i++) {
      secrets.push(`secret-value-${i}-abcdefghij`);
    }
    const build_started = Date.now();
    const redact = core.create_secret_redactor(secrets);
    const built_ms = Date.now() - build_started;
    const text = 'plain '.repeat(40_000) + 'secret-value-42-abcdefghij tail';
    const scan_started = Date.now();
    const out = redact(text);
    const scanned_ms = Date.now() - scan_started;
    assert.ok(!out.includes('secret-value-42-abcdefghij'), 'kept secret must be masked');
    assert.ok(built_ms < 5000, `build took ${built_ms}ms`);
    assert.ok(scanned_ms < 1000, `scan of 200KiB took ${scanned_ms}ms`);
  });

  it('caps candidates in caller order (LIM-2)', () => {
    const values = ['first-secret-value'];
    for (let i = 0; i < core.EXEC_REDACT_MAX_SECRETS + 16; i++) {
      values.push(`filler-secret-${i}-padding`);
    }
    const redact = core.create_secret_redactor(values);
    assert.strictEqual(redact('x first-secret-value y'), 'x [redacted] y');
    const dropped = `filler-secret-${core.EXEC_REDACT_MAX_SECRETS + 15}-padding`;
    assert.strictEqual(redact(`x ${dropped} y`), `x ${dropped} y`);
  });
});

describe('create_node_executor basics', () => {
  it('uses the explicit shell and runs a benign command', async () => {
    assert.strictEqual(core.EXEC_SHELL, '/bin/bash');
    const executor = core.create_node_executor();
    const result = await executor({ script: 'echo hello' });
    assert.strictEqual(result.exit_code, 0);
    assert.match(result.stdout, /hello/);
  });

  it('resolves a real cwd and fails closed on a missing base', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'core-exec-cwd-'));
    const executor = core.create_node_executor();
    const result = await executor({ script: 'pwd', cwd: work });
    assert.strictEqual(result.exit_code, 0);
    assert.match(result.stdout.trim(), /core-exec-cwd-/);
    await assert.rejects(executor({ script: 'echo hi', cwd: path.join(work, 'no-such-dir') }), /unusable/);
  });

  it('scrubs secrets from the child environment', async () => {
    const executor = core.create_node_executor();
    const result = await executor({
      script: 'printenv TELL_KEY; printenv OPENAI_API_KEY; echo visible',
      env: { TELL_KEY: 'sk-should-not-leak', OPENAI_API_KEY: 'sk-nope' },
    });
    assert.ok(!result.stdout.includes('sk-should-not-leak'));
    assert.ok(!result.stdout.includes('sk-nope'));
    assert.match(result.stdout, /visible/);
  });

  it('does not leak CUSTOM_HEADERS, AUTH, PAT or PASS to the child (EXEC-1)', async () => {
    const executor = core.create_node_executor();
    const result = await executor({
      script:
        'printf "H=%s\\n" "${CUSTOM_HEADERS-}"; printf "A=%s\\n" "${AUTH-}"; printf "P=%s\\n" "${PAT-}"; printf "S=%s\\n" "${PASS-}"; declare -F; echo visible',
      env: {
        CUSTOM_HEADERS: '{"Authorization":"Bearer leak"}',
        AUTH: 'auth-leak',
        PAT: 'pat-leak',
        PASS: 'pass-leak',
        'BASH_FUNC_foo%%': '() { echo hacked; }',
      },
    });
    for (const leaked of ['Bearer leak', 'auth-leak', 'pat-leak', 'pass-leak']) {
      assert.ok(!result.stdout.includes(leaked), `child saw ${leaked}`);
    }
    assert.match(result.stdout, /H=\nA=\nP=\nS=\n/);
    assert.ok(!/^foo$/m.test(result.stdout), 'no shell function may be imported');
    assert.match(result.stdout, /visible/);
  });

  it('forwards a host-declared passthrough name and nothing else', async () => {
    process.env.MY_PLAIN_SETTING = 'through-value';
    try {
      const with_passthrough = core.create_node_executor({ env_passthrough: ['MY_PLAIN_SETTING'] });
      const kept = await with_passthrough({ script: 'printenv MY_PLAIN_SETTING' });
      assert.match(kept.stdout, /through-value/);
      const plain = core.create_node_executor();
      const dropped = await plain({ script: 'printenv MY_PLAIN_SETTING; echo done' });
      assert.ok(!dropped.stdout.includes('through-value'));
      assert.match(dropped.stdout, /done/);
    } finally {
      delete process.env.MY_PLAIN_SETTING;
    }
  });

  it('decodes a multi-byte character split across chunks intact (EXEC-4)', async () => {
    const executor = core.create_node_executor();
    // \303 and \251 are the two bytes of 'é'; the sleep forces separate
    // pipe chunks, so a per-chunk decode would corrupt both characters.
    const result = await executor({
      script: "printf 'caf\\303'; sleep 0.3; printf '\\251-secret-55\\ncaf\\303'; sleep 0.3; printf '\\25155\\n'",
    });
    assert.strictEqual(result.stdout, 'café-secret-55\ncafé55\n');
    // Only the intact decode lets the literal mask match the short secret.
    const redact = core.create_secret_redactor(['café55']);
    assert.strictEqual(redact(result.stdout), 'café-secret-55\n[redacted]\n');
  });
});

describe('create_node_executor limits', () => {
  it('times out a hanging command with exit 124', async () => {
    const executor = core.create_node_executor();
    const started = Date.now();
    const result = await executor({ script: 'sleep 5', timeout_ms: 300 });
    const elapsed = Date.now() - started;
    assert.strictEqual(result.exit_code, core.EXEC_TIMEOUT_EXIT_CODE);
    assert.match(result.stderr, /timed out/);
    assert.ok(elapsed < 4000, `took ${elapsed}ms`);
  });

  it('carries the script in the timeout message, through the owner formatter', async () => {
    const executor = core.create_node_executor();
    const result = await executor({ script: 'sleep 5', timeout_ms: 300 });
    assert.strictEqual(result.stderr, core.format_timeout_message('sleep 5', 300));
    assert.strictEqual(core.format_timeout_message('sleep 5', 1000), 'Command timed out after 1s:\nsleep 5');
  });

  it('kills the whole process group on timeout, leaving no orphans', async () => {
    const executor = core.create_node_executor();
    const marker = `core-orphan-${process.pid}-${Date.now()}`;
    // Background child shares the detached group; without `kill(-pid)` it
    // would survive the timeout and keep the marker file fresh. The script
    // reports the background pid so the check can look at THAT process
    // instead of scanning the whole process table.
    const script = `rm -f /tmp/${marker}; sleep 30 & echo bg=$!; sleep 30`;
    const result = await executor({ script, timeout_ms: 800 });
    assert.strictEqual(result.exit_code, core.EXEC_TIMEOUT_EXIT_CODE);
    const pid = Number(/bg=(\d+)/.exec(result.stdout)?.[1]);
    assert.ok(Number.isInteger(pid) && pid > 0, `the script must report the background pid (stdout: ${JSON.stringify(result.stdout)})`);
    // The background sleeper is the orphan candidate: it must be gone once
    // the group is killed. Poll instead of a fixed sleep — the kill is
    // immediate, but the kernel reaps asynchronously and a loaded machine
    // can take longer. The intent is "no orphan survived", so wait for it.
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && alive()) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(!alive(), `the timed-out background sleeper (pid ${pid}) must be gone`);
  });

  it('kills a setsid escapee on cancel (tree kill beyond the process group)', async () => {
    const executor = core.create_node_executor();
    const token = core.create_cancellation_token();
    const marker = `core-setsid-${process.pid}-${Date.now()}`;
    const pid_file = `/tmp/${marker}.pid`;
    // `setsid` puts the sleeper in a new session/group: a group kill (-pid)
    // misses it. Only a descendant-tree kill (or a cgroup kill) reaches it.
    const script = `rm -f ${pid_file}; setsid sleep 30 & echo $! > ${pid_file}; sleep 30`;
    const pending = executor({ script, timeout_ms: 10_000, cancellation: token });
    let pid = 0;
    const started = Date.now();
    while (Date.now() - started < 5_000 && !(pid > 0)) {
      try {
        pid = Number(fs.readFileSync(pid_file, 'utf8').trim());
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(Number.isInteger(pid) && pid > 0, 'the setsid sleeper must report its pid before cancel');
    token.cancel();
    await assert.rejects(pending, /cancelled/);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && alive()) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const gone = !alive();
    if (!gone) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone — nothing to clean up.
      }
    } else {
      // Dead on its own — nothing to clean up.
    }
    assert.ok(gone, `the setsid escapee (pid ${pid}) must die on cancel, not run to its sleep end`);
  });

  it('kills a double-fork daemon on cancel via the subreaper layer', async () => {
    const { spawnSync } = require('node:child_process');
    const probe = spawnSync(
      'python3',
      ['-c', 'import ctypes; ctypes.CDLL("libc.so.6", use_errno=True).prctl(36, 1, 0, 0, 0)'],
      { timeout: 5_000, stdio: 'ignore' },
    );
    if (probe.status !== 0) {
      // No subreaper layer on this host: the daemon escapes by design.
      return;
    }
    const executor = core.create_node_executor();
    const token = core.create_cancellation_token();
    const marker = `core-subreaper-${process.pid}-${Date.now()}`;
    const pid_file = `/tmp/${marker}.pid`;
    // The subshell exits at once, orphaning the sleeper: without a subreaper
    // leader (or a cgroup) it reparents to init and escapes the tree kill.
    const script = `rm -f ${pid_file}; (sleep 30 & echo $! > ${pid_file}); sleep 30`;
    const pending = executor({ script, timeout_ms: 10_000, cancellation: token });
    let pid = 0;
    const started = Date.now();
    while (Date.now() - started < 5_000 && !(pid > 0)) {
      try {
        pid = Number(fs.readFileSync(pid_file, 'utf8').trim());
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(Number.isInteger(pid) && pid > 0, 'the orphaned sleeper must report its pid before cancel');
    token.cancel();
    await assert.rejects(pending, /cancelled/);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && alive()) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const gone = !alive();
    if (!gone) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone — nothing to clean up.
      }
    } else {
      // Dead on its own — nothing to clean up.
    }
    assert.ok(gone, `the double-fork daemon (pid ${pid}) must die on cancel via the subreaper tree`);
  });

  it('cancels mid-run through the structural token', async () => {
    const token = core.create_cancellation_token();
    const executor = core.create_node_executor();
    const pending = executor({ script: 'sleep 5', timeout_ms: 10_000, cancellation: token });
    setTimeout(() => token.cancel(), 200);
    await assert.rejects(pending, /cancelled/);
  });

  it('aborts an in-flight model call when the run token cancels (EXEC-2)', async () => {
    let saw_signal = false;
    const hanging_model = {
      ask(_message, options) {
        return new Promise((_resolve, reject) => {
          if (options?.signal !== undefined) {
            saw_signal = true;
            options.signal.addEventListener('abort', () => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              reject(error);
            });
          }
        });
      },
    };
    const runtime = core.create_core_runtime({
      config: core.resolve_core_config({ host: 'cli' }),
      model: hanging_model,
      executor: async () => ({ stdout: 'x', stderr: '', exit_code: 0 }),
      approval: async () => 'approved',
    });
    const token = core.create_cancellation_token();
    const pending = runtime.run('hi', { cancellation: token });
    setTimeout(() => token.cancel(), 250);
    let timer;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('model call was not aborted by the token')), 10_000);
    });
    let result;
    try {
      result = await Promise.race([pending, timeout]);
    } finally {
      clearTimeout(timer);
    }
    assert.ok(saw_signal, 'the runtime must bridge the token to a signal');
    assert.strictEqual(result.status, 'cancelled');
  });

  it('omits the signal when no cancellable token guards the run', async () => {
    let seen_keys = null;
    const runtime = core.create_core_runtime({
      config: core.resolve_core_config({ host: 'cli' }),
      model: {
        async ask(_message, options) {
          seen_keys = Object.keys(options ?? {});
          return 'ok';
        },
      },
      executor: async () => ({ stdout: 'x', stderr: '', exit_code: 0 }),
      approval: async () => 'approved',
    });
    const result = await runtime.run('hi');
    assert.strictEqual(result.status, 'completed');
    assert.deepStrictEqual(seen_keys, ['system', 'stream']);
  });

  it('aborts a summarize call when its token cancels, keeping the original', async () => {
    const token = core.create_cancellation_token();
    const hanging = {
      ask(_message, options) {
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    };
    const text = 'x'.repeat(5000);
    const pending = core.summarize_result(hanging, text, 100, (value) => value, token);
    setTimeout(() => token.cancel(), 200);
    let timer;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('summarize call was not aborted by the token')), 10_000);
    });
    let result;
    try {
      result = await Promise.race([pending, timeout]);
    } finally {
      clearTimeout(timer);
    }
    assert.strictEqual(result.used, 'original');
    assert.strictEqual(result.text, text);
  });

  it('uses an injected fake cgroup root for the membership kill (plumbing)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-cgroup-root-'));
    try {
      fs.writeFileSync(path.join(dir, 'cgroup.controllers'), '', 'utf8');
      const executor = core.create_node_executor({ cgroup_root: dir });
      const result = await executor({ script: 'echo $$; sleep 30', timeout_ms: 800 });
      assert.strictEqual(result.exit_code, core.EXEC_TIMEOUT_EXIT_CODE);
      const pid = Number(String(result.stdout).trim().split('\n')[0]);
      assert.ok(Number.isInteger(pid) && pid > 0, `the script must report the leader pid (stdout: ${JSON.stringify(result.stdout)})`);
      const group = path.join(dir, `tell-exec-${pid}`);
      // The fake root is a plain directory: cgroup.kill stays a file, so the
      // per-run rmdir cannot remove the group and both writes stay readable.
      // This proves the plumbing only; kernel kill semantics need a real host.
      assert.strictEqual(fs.readFileSync(path.join(group, 'cgroup.procs'), 'utf8').trim(), String(pid));
      assert.strictEqual(fs.readFileSync(path.join(group, 'cgroup.kill'), 'utf8'), '1\n');
      // A missing root probes to null and the run proceeds on the fallback.
      const missing = core.create_node_executor({ cgroup_root: path.join(dir, 'no-such-root') });
      const ok = await missing({ script: 'echo hello' });
      assert.strictEqual(ok.exit_code, 0);
      assert.match(ok.stdout, /hello/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects immediately on a pre-cancelled token without spawning', async () => {
    const executor = core.create_node_executor();
    await assert.rejects(
      executor({ script: 'echo never', cancellation: core.cancelled_token() }),
      /cancelled/,
    );
  });

  it('caps combined output at max_output_bytes', async () => {
    const executor = core.create_node_executor();
    const result = await executor({
      script: 'for i in $(seq 1 50); do echo "line-$i-payload-padding"; done',
      max_output_bytes: 64,
    });
    assert.strictEqual(result.exit_code, 1);
    assert.match(result.stderr, /exceeded 64 bytes/);
    assert.ok(result.stdout.length <= 64);
  });

  it('stops collecting after the cap on a burst writer', async () => {
    // shortcut: guards the OOM shape (yes floods after finish).
    const executor = core.create_node_executor();
    const start = Date.now();
    const result = await executor({ script: 'yes x | head -c 200000', max_output_bytes: 8192 });
    assert.strictEqual(result.exit_code, 1);
    assert.ok(result.stdout.length <= 8192, `cap held, got ${result.stdout.length}`);
    assert.ok(Date.now() - start < 15000, 'burst resolves without buffering forever');
  });
});

describe('redaction boundary and denied approvals', () => {
  it('redacts immediately after stdout/stderr, before callbacks and TellResult', async () => {
    const seen = [];
    const runtime = core.createTellRuntime({
      model: script_model(['go\n<RUN>\necho hi\n</RUN>']),
      exec: true,
      executor: async () => ({ stdout: 'out SECRET end', stderr: 'err SECRET here', exit_code: 0 }),
      approval: async () => 'approved',
      redact: (value) => value.replaceAll('SECRET', '[redacted]'),
      callbacks: {
        onCommandOutput: (event) => seen.push(event),
      },
    });
    const result = await runtime.run('hi');
    assert.strictEqual(result.commands[0].output, 'out [redacted] end\nerr [redacted] here');
    assert.ok(!JSON.stringify(result).includes('SECRET'));
    assert.ok(!result.timeline.join('\n').includes('SECRET'));
    assert.deepStrictEqual(
      seen.map((event) => event.output),
      ['out [redacted] end\nerr [redacted] here'],
    );
  });

  it('never executes on the host when the approval denies (outside path included)', async () => {
    let executor_calls = 0;
    const runtime = core.create_core_runtime({
      config: core.resolve_core_config({ host: 'cli' }),
      model: script_model(['read it\n<RUN>\ncat /etc/passwd\n</RUN>']),
      executor: async () => {
        executor_calls += 1;
        return { stdout: 'root:x', stderr: '', exit_code: 0 };
      },
      approval: async () => 'denied',
    });
    const result = await runtime.run('hi');
    assert.strictEqual(executor_calls, 0);
    assert.strictEqual(result.commands[0].status, 'denied');
  });

  it('represents no-exec as denied/disabled without touching the host', async () => {
    let executor_calls = 0;
    const runtime = core.create_core_runtime({
      config: core.resolve_core_config({ host: 'cli', flag: { exec_enabled: false } }),
      model: script_model(['read it\n<RUN>\ncat /etc/passwd\n</RUN>']),
      executor: async () => {
        executor_calls += 1;
        return { stdout: 'x', stderr: '', exit_code: 0 };
      },
      approval: async () => 'approved',
    });
    const result = await runtime.run('hi');
    assert.strictEqual(executor_calls, 0);
    assert.strictEqual(result.commands[0].status, 'denied');
    assert.strictEqual(result.commands[0].reason, 'disabled');
    assert.strictEqual(result.commands[0].source, '--no-exec');
  });
});

describe('collect_sensitive_file_secrets (workspace redaction sources)', () => {
  it('collects .env values and key-file lines, skips .env.example and symlinks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-secret-scan-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-secret-out-'));
    try {
      fs.mkdirSync(path.join(dir, 'nested'));
      fs.writeFileSync(path.join(dir, '.env'), 'CANARY=super-secret-55\nSHORT=1\n# comment\n', 'utf8');
      fs.writeFileSync(path.join(dir, '.env.example'), 'ALLOWED=1\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'secret.key'), 'key-canary-55\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'nested', 'private.pem'), 'nested-secret-55\n', 'utf8');
      fs.writeFileSync(path.join(outside, 'outside.key'), 'outside-canary-55\n', 'utf8');
      fs.symlinkSync(path.join(outside, 'outside.key'), path.join(dir, 'link.key'));

      const values = core.collect_sensitive_file_secrets(dir);
      assert.ok(values.includes('super-secret-55'), JSON.stringify(values));
      assert.ok(values.includes('key-canary-55'), JSON.stringify(values));
      assert.ok(values.includes('nested-secret-55'), JSON.stringify(values));
      assert.ok(!values.includes('ALLOWED'), JSON.stringify(values));
      assert.ok(!values.includes('1'), JSON.stringify(values));
      assert.ok(!values.includes('outside-canary-55'), JSON.stringify(values));

      const redact = core.create_secret_redactor(values);
      const masked = redact('CANARY=super-secret-55\nkey=false\nnested-secret-55');
      assert.strictEqual(redact('1'), '1');
      assert.ok(!masked.includes('super-secret-55'), masked);
      assert.ok(!masked.includes('nested-secret-55'), masked);
      assert.ok(masked.includes(core.EXEC_REDACTED_MARKER), masked);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
