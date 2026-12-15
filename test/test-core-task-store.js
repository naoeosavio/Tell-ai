// test-core-task-store.js
//
// Coverage for the Node-only task store (`packages/core/src/task-store.ts`):
// the prompt-hash name (D6), the directory-only id listing (F6), the
// no-prompt rule for a new task (F5), the atomic claim (F4) and the
// full-wipe reset with child records (F3). All disk work runs in a temp
// tree; no network, no model.
// Run with: node --test test/test-core-task-store.js (after the core build).

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { describe, it } = require('node:test');

const core = require('../packages/core/dist/index.cjs');

function tmp_root() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tell-task-store-'));
}

/** Boot id of this machine ('' off Linux) — locks carry it with the pid. */
function own_boot_id() {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return '';
  }
}

/** Starttime (field 22) of this test process ('' off Linux). */
function own_starttime() {
  try {
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || '';
  } catch {
    return '';
  }
}

function write_child_record(dir, name, body) {
  fs.writeFileSync(path.join(dir, name), body === undefined ? 'child record content' : body, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

/** Normalized task name of a `%ref` (the helper the hosts call directly on ref-only claims). */
function task_name_for_ref(reference) {
  return require('@tell-ai/core').task_name_from_ref(reference);
}

describe('task_name_from_prompt (D6)', () => {
  it('returns the first 12 hex characters of sha256(cwd + nl + prompt)', () => {
    const cwd = '/work/somewhere';
    const wanted = crypto.createHash('sha256').update(`${cwd}\ntell the build`).digest('hex').slice(0, 12);
    assert.strictEqual(core.task_name_from_prompt(cwd, 'tell the build'), wanted);
    assert.match(core.task_name_from_prompt(cwd, 'tell the build'), /^[0-9a-f]{12}$/);
  });

  it('differs per cwd and per prompt (the two hosts see the same id)', () => {
    const first = core.task_name_from_prompt('/work/a', 'fix');
    const second = core.task_name_from_prompt('/work/b', 'fix');
    const third = core.task_name_from_prompt('/work/a', 'fix it');
    assert.notStrictEqual(first, second);
    assert.notStrictEqual(first, third);
  });

  it('matches the hash both hosts computed before the move', () => {
    // The CLI used `createHash('sha256').update(`${process.cwd()}\n${prompt}`)`;
    // the Web used `${CWD}\n${task_prompt}` — byte-identical inputs.
    const prompt = 'obj one / obj two';
    const cwd = process.cwd();
    const wanted = crypto.createHash('sha256').update(`${cwd}\n${prompt}`).digest('hex').slice(0, 12);
    assert.strictEqual(core.task_name_from_prompt(cwd, prompt), wanted);
  });
});

describe('list_task_ids (F6)', () => {
  it('returns directories only — a task-named file never acts as an id', () => {
    const root = tmp_root();
    try {
      fs.mkdirSync(path.join(root, 'task-001-real'), { recursive: true });
      fs.writeFileSync(path.join(root, 'task-002-fake.txt'), 'a file, not a task', 'utf8');
      assert.deepStrictEqual(core.list_task_ids(root), ['task-001-real']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores non-task names and unreadable roots', () => {
    const root = tmp_root();
    try {
      fs.mkdirSync(path.join(root, 'task-003-ok'), { recursive: true });
      fs.mkdirSync(path.join(root, 'plain-dir'), { recursive: true });
      fs.writeFileSync(path.join(root, 'abc123.txt'), 'context file', 'utf8');
      assert.deepStrictEqual(core.list_task_ids(root), ['task-003-ok']);
      assert.deepStrictEqual(core.list_task_ids(path.join(root, 'missing')), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('counts a claimed directory without main.txt (a claim in flight)', () => {
    const root = tmp_root();
    try {
      fs.mkdirSync(path.join(root, 'task-001-claimed'), { recursive: true });
      assert.deepStrictEqual(core.list_task_ids(root), ['task-001-claimed']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('resolve_task_value (F5)', () => {
  const cwd = '/work/store-tests';

  it('rejects a new task without any prompt text', () => {
    const root = tmp_root();
    try {
      assert.throws(
        () => core.resolve_task_value('', '', cwd, root),
        /a new task needs an objective/,
      );
      assert.throws(
        () => core.resolve_task_value('%brand-new', '', cwd, root),
        /a new task needs an objective/,
      );
      // The failed resolution never leaves a directory behind.
      assert.deepStrictEqual(core.list_task_ids(root), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a bare word that names a saved task when a prompt follows', () => {
    const root = tmp_root();
    try {
      fs.mkdirSync(path.join(root, 'task-001-repo'), { recursive: true });
      const ids = core.list_task_ids(root);
      // A saved task answers the word: the run stops instead of creating a
      // second task from `repo <prompt>` (task-001-repo would never be touched).
      assert.throws(
        () => core.assert_task_value('repo', true, ids),
        /naming a task requires %: use --task %repo/,
      );
      assert.throws(
        () => core.resolve_task_value('repo', 'entender o repo', cwd, root),
        /naming a task requires %: use --task %repo/,
      );
      // No prompt follows, or no saved task answers the word: prompt text.
      core.assert_task_value('repo', false, ids);
      core.assert_task_value('fix', true, ids);
      // A multi-word value is objective text even when a word matches a task.
      core.assert_task_value('repo review', true, ids);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('lets a resume continue without a prompt', () => {
    const root = tmp_root();
    try {
      // Claim by ref name (`%alpha`); a later bare `%alpha` resumes it.
      const pointer = core.reserve_task_dir(root, 'alpha', task_name_for_ref('alpha'));
      core.init_task_context(pointer);
      const value = core.resolve_task_value('%alpha', '', '/work/store-tests', root, core.list_task_ids(root));
      assert.strictEqual(value.resumed, true);
      assert.strictEqual(value.id, pointer.id);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('splits the raw value: ref word first, prompt text after', () => {
    const root = tmp_root();
    try {
      fs.mkdirSync(path.join(root, 'task-001-alpha'), { recursive: true });
      const value = core.resolve_task_value(
        '%alpha run the checks',
        'with these notes',
        '/work/store-tests',
        root,
        core.list_task_ids(root),
      );
      assert.strictEqual(value.resumed, true);
      assert.strictEqual(value.task_prompt, 'run the checks with these notes');
      assert.strictEqual(value.reference, 'alpha');
      // A prompt-text-only value (bare flag, empty raw) hashes all of it.
      const unnamed = core.resolve_task_value('', 'step one', '/work/store-tests', root, core.list_task_ids(root));
      assert.strictEqual(unnamed.reference, null);
      assert.strictEqual(unnamed.task_prompt, 'step one');
      assert.strictEqual(unnamed.name, core.task_name_from_prompt('/work/store-tests', 'step one'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a value whose name normalizes to empty', () => {
    const root = tmp_root();
    try {
      assert.throws(
        () => core.resolve_task_value('%---', 'go', cwd, root),
        /Invalid task name/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('task 080: %name recency, ambiguity and legacy hash', () => {
  const cwd = '/work/store-080';

  function plant_homonyms(root) {
    // Two saved tasks share the normalized name `same`. The newer one
    // (task-002) has the later main.txt mtime; readdir order is alphabetical,
    // so a first-match resolver would wrongly resume task-001 (TASK-3).
    for (const id of ['task-001-same', 'task-002-same']) {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'main.txt'), `User:\ncontext of ${id}\n`, 'utf8');
    }
    const older = new Date('2026-01-01T00:00:00Z');
    const newer = new Date('2026-06-01T00:00:00Z');
    fs.utimesSync(path.join(root, 'task-001-same', 'main.txt'), older, older);
    fs.utimesSync(path.join(root, 'task-002-same', 'main.txt'), newer, newer);
  }

  it('TASK-3: %name resumes the most recently used homonym', () => {
    const root = tmp_root();
    try {
      plant_homonyms(root);
      const value = core.resolve_task_value('%same', 'continue', cwd, root);
      assert.strictEqual(value.resumed, true);
      assert.strictEqual(value.id, 'task-002-same');
      // The claim path agrees with the probe.
      const claimed = core.reserve_task_dir(root, 'same', core.task_name_from_ref('same'));
      assert.strictEqual(claimed.id, 'task-002-same');
      assert.strictEqual(claimed.resumed, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('TASK-3: a recency tie is an actionable ambiguity error naming candidates', () => {
    const root = tmp_root();
    try {
      plant_homonyms(root);
      const same_instant = new Date('2026-03-01T00:00:00Z');
      for (const id of ['task-001-same', 'task-002-same']) {
        fs.utimesSync(path.join(root, id, 'main.txt'), same_instant, same_instant);
        fs.utimesSync(path.join(root, id), same_instant, same_instant);
      }
      assert.throws(
        () => core.resolve_task_value('%same', 'continue', cwd, root),
        (error) =>
          /task-001-same/.test(error.message) &&
          /task-002-same/.test(error.message) &&
          /%task-001-same|full id/i.test(error.message),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('TASK-6: the prompt hash name has 12 hex characters', () => {
    const name = core.task_name_from_prompt(cwd, 'fix the build');
    assert.match(name, /^[0-9a-f]{12}$/);
  });

  it('TASK-6: a legacy 8-hex hash task still resumes from the same prompt', () => {
    const root = tmp_root();
    try {
      const prompt = 'legacy objective';
      const legacy_name = crypto.createHash('sha256').update(`${cwd}\n${prompt}`).digest('hex').slice(0, 8);
      const dir = path.join(root, `task-001-${legacy_name}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'main.txt'), 'User:\nlegacy objective\n', 'utf8');
      const value = core.resolve_task_value('', prompt, cwd, root);
      assert.strictEqual(value.resumed, true, `expected resume of the legacy task, got ${value.id}`);
      assert.strictEqual(value.id, `task-001-${legacy_name}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('task 080: capped task-context read (TASK-4) and origin cwd (PATH-3)', () => {
  it('TASK-4: reading a huge main.txt with a cap keeps objective and newest tail', () => {
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, 'big', 'big');
      const objective = `User:\nOBJECTIVE-HEAD ${'o'.repeat(2000)}`;
      const body = Array.from({ length: 40 }, (_, i) => `Assistant:\nstep ${i} ${'x'.repeat(8000)}`).join('\n');
      const newest = `User:\nNEWEST-TAIL ${'n'.repeat(500)}`;
      fs.writeFileSync(pointer.file, `${objective}\n${body}\n${newest}\n`, 'utf8');
      const text = core.read_task_context(pointer, 4096);
      assert.ok(text.length <= 4096, `length ${text.length}`);
      assert.ok(text.includes('OBJECTIVE-HEAD'), 'objective survives the capped read');
      assert.ok(text.includes('NEWEST-TAIL'), 'newest turn survives the capped read');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('PATH-3: the origin cwd round-trips through the store sidecar', () => {
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, 'elsewhere', 'elsewhere');
      assert.strictEqual(core.read_task_origin_cwd(pointer), null);
      core.record_task_origin_cwd(pointer, '/work/origin-a');
      assert.strictEqual(core.read_task_origin_cwd(pointer), '/work/origin-a');
      // A second record wins (a reset run re-anchors the task).
      core.record_task_origin_cwd(pointer, '/work/origin-b');
      assert.strictEqual(core.read_task_origin_cwd(pointer), '/work/origin-b');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('task 080: context file lock (CONC-1)', () => {
  it('blocks a second acquire until release, then succeeds', () => {
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, 'locked', 'locked');
      core.init_task_context(pointer);
      const release = core.acquire_context_file_lock(pointer.file, 200);
      try {
        assert.throws(() => core.acquire_context_file_lock(pointer.file, 60), /timed out|lock/i);
      } finally {
        release();
      }
      // Released: the next acquire is immediate and its release is idempotent.
      const again = core.acquire_context_file_lock(pointer.file, 200);
      again();
      again();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates the parent directory when the locked file does not exist yet', () => {
    const root = tmp_root();
    try {
      // A first save of a default context locks before `write_context`
      // creates the directory; the lock must not fail with ENOENT.
      const file = path.join(root, 'nested', 'deep', 'main.txt');
      const release = core.acquire_context_file_lock(file, 200);
      release();
      assert.strictEqual(fs.existsSync(`${file}.lock`), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reclaims a lock whose holder is dead', () => {
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, 'stale', 'stale');
      core.init_task_context(pointer);
      const lock_file = `${pointer.file}.lock`;
      // Pid 2147483647 does not exist; the lock is stale on sight.
      fs.writeFileSync(lock_file, '2147483647\n', { encoding: 'utf8', mode: 0o600 });
      const release = core.acquire_context_file_lock(pointer.file, 200);
      release();
      assert.strictEqual(fs.existsSync(lock_file), false, 'release removes the lock file');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('reserve_task_dir (F4)', () => {
  it('claims a new directory; a second claim with the same name resumes it', () => {
    const root = tmp_root();
    try {
      const first = core.reserve_task_dir(root, null, 'alpha-name');
      assert.strictEqual(first.resumed, false);
      assert.match(first.id, /^task-001-alpha-name$/);
      assert.strictEqual(first.dir, path.join(root, first.id));
      assert.strictEqual(first.file, path.join(root, first.id, 'main.txt'));
      // The claim created the anchor directory but never main.txt — the run
      // owns that file (A4: the CLI host writes it through its context plan).
      assert.strictEqual(fs.existsSync(first.file), false);
      assert.ok(fs.statSync(first.dir).isDirectory());

      const second = core.reserve_task_dir(root, null, 'alpha-name');
      assert.strictEqual(second.resumed, true);
      assert.strictEqual(second.id, first.id);
      // Different names keep claiming fresh numbers.
      assert.strictEqual(core.reserve_task_dir(root, null, 'beta-name').id, 'task-002-beta-name');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('is atomic: a concurrent claim between listing and mkdir never shares an id', () => {
    const root = tmp_root();
    try {
      const real_mkdir = fs.mkdirSync;
      let hijacked = false;
      // Simulate the race of a concurrent process: when this run claims
      // `task-001-x`, the rival really claims it first and the mkdir dies
      // with EEXIST. The retry must re-resolve over the fresh listing and
      // land on the rival's directory (resumed), never a shared id.
      fs.mkdirSync = function patched(target, options) {
        if (hijacked === false && String(target).endsWith('task-001-x')) {
          hijacked = true;
          real_mkdir.call(fs, target, options);
          const deadlock = new Error('EEXIST: file already exists, mkdir');
          deadlock.code = 'EEXIST';
          deadlock.errno = -17;
          deadlock.syscall = 'mkdir';
          throw deadlock;
        }
        return real_mkdir.call(fs, target, options);
      };
      try {
        const pointer = core.reserve_task_dir(root, null, 'x');
        assert.strictEqual(pointer.resumed, true, 'the rival directory is resumed, never re-created');
        assert.strictEqual(pointer.id, 'task-001-x');
        const dirs = core.list_task_ids(root);
        assert.deepStrictEqual(dirs, ['task-001-x']);
      } finally {
        fs.mkdirSync = real_mkdir;
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('claims with plain mkdir (recursive stays reserved for the context root)', () => {
    // F4 regression guard, source-level: a recursive claim would silently
    // reuse a taken directory, so only the root mkdir may say recursive.
    const src = fs.readFileSync(path.join(__dirname, '..', 'packages', 'core', 'src', 'task-store.ts'), 'utf8');
    const claim = src.match(/fs\.mkdirSync\(resolved\.dir[^;]*\)/);
    assert.ok(claim, 'the task claim mkdir exists');
    assert.ok(!claim[0].includes('recursive'), 'the task claim never mkdirs recursive');
    assert.ok(
      /mkdirSync\(context_dir, \{ recursive: true/.test(src),
      'the context root mkdir stays recursive',
    );  });
});

describe('read_task_context', () => {
  it('reads the saved text trimmed, empty when absent, capped on demand', () => {
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, null, 'reader');
      assert.strictEqual(core.read_task_context(pointer), '');
      fs.writeFileSync(pointer.file, '  saved line 1\nsaved line 2\n  ', 'utf8');
      assert.strictEqual(core.read_task_context(pointer), 'saved line 1\nsaved line 2');
      // The cap reuses the core `truncate_context` owner: marker first, then
      // the newest text that fits.
      fs.writeFileSync(pointer.file, 'x'.repeat(90), 'utf8');
      const capped = core.read_task_context(pointer, 40);
      assert.ok(capped.length <= 40, 'the char cap holds');
      assert.ok(capped.startsWith(core.CONTEXT_TRUNCATE_MARKER));
      assert.strictEqual(core.read_task_context(pointer, 5), '[olde', 'a cap below the marker keeps its prefix');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('init_task_context / wipe_task_dir / discard_unused_task (F3)', () => {
  it('seeds an empty main.txt after a claim', () => {
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, null, 'seeder');
      core.init_task_context(pointer);
      assert.strictEqual(fs.readFileSync(pointer.file, 'utf8'), '');
      assert.strictEqual(core.read_task_context(pointer), '');
      // A claimed-but-never-seeded task is released: discard removes it.
      const other = core.reserve_task_dir(root, null, 'other');
      assert.strictEqual(other.resumed, false);
      core.discard_unused_task(other);
      core.discard_unused_task(pointer);
      assert.deepStrictEqual(core.list_task_ids(root), ['task-001-seeder']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('wipes main.txt and every child record, keeps the dir and other files', () => {
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, null, 'wiper');
      core.init_task_context(pointer);
      fs.writeFileSync(pointer.file, 'old context', 'utf8');
      write_child_record(pointer.dir, 'delegate-001.txt');
      write_child_record(pointer.dir, 'delegate-002.txt');
      write_child_record(pointer.dir, 'subtask-001.txt');
      fs.writeFileSync(path.join(pointer.dir, 'notes.txt'), 'keep me', 'utf8');
      core.wipe_task_dir(pointer);
      assert.strictEqual(core.read_task_context(pointer), '');
      assert.ok(fs.existsSync(path.join(pointer.dir, 'notes.txt')), 'unrelated files stay');
      assert.ok(fs.readdirSync(pointer.dir).every((name) => !/^(delegate|subtask)-\d+\.txt$/.test(name)));
      assert.strictEqual(fs.statSync(pointer.dir).isDirectory(), true, 'the NNN anchor stays');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('releases a claimed directory when the run never persisted main.txt', () => {
    const root = tmp_root();
    try {
      // A fresh claim without main.txt is released on discard.
      const released = core.reserve_task_dir(root, null, 'released');
      assert.strictEqual(released.resumed, false);
      core.discard_unused_task(released);
      assert.deepStrictEqual(core.list_task_ids(root), []);
      // A persisted task (main.txt written) survives a discard call.
      const persisted = core.reserve_task_dir(root, null, 'released');
      assert.strictEqual(persisted.id, 'task-001-released');
      core.init_task_context(persisted);
      core.discard_unused_task(persisted);
      assert.deepStrictEqual(core.list_task_ids(root), ['task-001-released']);
      // A resumed pointer is never released.
      core.discard_unused_task({ ...persisted, resumed: true });
      assert.deepStrictEqual(core.list_task_ids(root), ['task-001-released']);
      // Discarding undefined is a no-op.
      core.discard_unused_task(undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('live run lock (CONC-2 guard)', () => {
  it('acquire -> find -> assert refuses with the run id -> release clears', () => {
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, null, 'guarded');
      core.init_task_context(pointer);
      const run_id = core.new_task_run_id();
      assert.match(run_id, /^[0-9a-f]{12}$/);
      core.acquire_task_run(pointer, run_id);
      const lock_file = path.join(pointer.dir, `.run-${run_id}.lock`);
      // The lock carries the holder identity (pid first, then boot/starttime
      // where the platform exposes them) so a recycled pid cannot pose as
      // the holder (fact 3).
      const identity = fs.readFileSync(lock_file, 'utf8').trim().split(/\s+/);
      assert.strictEqual(identity[0], String(process.pid));
      if (own_boot_id() !== '') {
        assert.strictEqual(identity[1], own_boot_id(), 'the identity carries the boot id');
        assert.strictEqual(identity[2], own_starttime(), 'the identity carries the process starttime');
      }
      assert.deepStrictEqual(core.find_live_task_run(pointer), { run_id, pid: process.pid });
      assert.throws(() => core.assert_task_resettable(pointer), new RegExp(`in use by run ${run_id}.*reset refused`));
      // The holder itself may reset (its own lock is named in the exception).
      core.assert_task_resettable(pointer, run_id);
      core.release_task_run(pointer, run_id);
      assert.strictEqual(fs.existsSync(lock_file), false);
      assert.strictEqual(core.find_live_task_run(pointer), null);
      core.assert_task_resettable(pointer);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores a stale lock whose pid is not readable as a live pid', () => {
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, null, 'stale');
      fs.writeFileSync(path.join(pointer.dir, '.run-deadbeef0000.lock'), 'not-a-pid\n', 'utf8');
      assert.strictEqual(core.find_live_task_run(pointer), null);
      core.assert_task_resettable(pointer);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('wipe refuses under a live foreign run and proceeds for the holder', () => {
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, null, 'wipeme');
      core.init_task_context(pointer);
      fs.writeFileSync(pointer.file, 'old context', 'utf8');
      write_child_record(pointer.dir, 'delegate-001-abc123def456.txt');
      write_child_record(pointer.dir, 'delegate-002.txt');
      const other_run = core.new_task_run_id();
      core.acquire_task_run(pointer, other_run);
      assert.throws(() => core.wipe_task_dir(pointer), /reset refused/);
      assert.strictEqual(fs.readFileSync(pointer.file, 'utf8'), 'old context', 'a refused wipe touches nothing');
      core.wipe_task_dir(pointer, other_run);
      assert.strictEqual(core.read_task_context(pointer), '');
      assert.ok(
        fs.readdirSync(pointer.dir).every((name) => !/^(delegate|subtask)-\d+/.test(name)),
        'suffixed and plain child records both go',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('discard keeps a directory held by a live run and cleans stale locks', () => {
    const root = tmp_root();
    try {
      const held = core.reserve_task_dir(root, null, 'held');
      const run_id = core.new_task_run_id();
      core.acquire_task_run(held, run_id);
      core.discard_unused_task(held);
      assert.ok(fs.existsSync(held.dir), 'a live lock keeps the claimed directory');
      core.release_task_run(held, run_id);
      core.discard_unused_task(held);
      assert.ok(!fs.existsSync(held.dir), 'released and empty: discard removes it');

      const stale = core.reserve_task_dir(root, null, 'staleheld');
      fs.writeFileSync(path.join(stale.dir, '.run-deadbeef0000.lock'), 'not-a-pid\n', 'utf8');
      core.discard_unused_task(stale);
      assert.ok(!fs.existsSync(stale.dir), 'stale locks do not pin an empty directory forever');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores a lock whose pid was recycled (same pid, wrong starttime)', () => {
    // Fact 3: a crashed holder's pid can be handed to a new process. The
    // lock must not read as live for a process that merely reuses the pid.
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, null, 'recycled');
      core.init_task_context(pointer);
      fs.writeFileSync(
        path.join(pointer.dir, '.run-recycled001.lock'),
        `${process.pid} ${own_boot_id()} 1\n`,
        'utf8',
      );
      assert.strictEqual(core.find_live_task_run(pointer), null, 'a recycled pid is not the holder');
      core.assert_task_resettable(pointer);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores a lock written under another boot id', () => {
    const root = tmp_root();
    try {
      const pointer = core.reserve_task_dir(root, null, 'otherboot');
      fs.writeFileSync(
        path.join(pointer.dir, '.run-otherboot01.lock'),
        `${process.pid} 00000000-0000-0000-0000-000000000000 12345\n`,
        'utf8',
      );
      assert.strictEqual(core.find_live_task_run(pointer), null, 'a lock from a previous boot is stale');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('reserve_task_dir cross-name claim (TASK-5)', () => {
  it('never shares a number with a rival claim of a different name', () => {
    const root = tmp_root();
    try {
      const real_mkdir = fs.mkdirSync;
      let hijacked = false;
      // Rival interleave: while this run allocates number 001, a rival with
      // a DIFFERENT name completes its whole claim first. Every mkdir this
      // run aims at number 001 must lose or dodge — sharing 001 is the bug.
      fs.mkdirSync = function patched(target, options) {
        const name = String(target);
        if (hijacked === false && name.endsWith('.task-001.claim')) {
          hijacked = true;
          real_mkdir.call(fs, path.join(root, '.task-001.claim'), { mode: 0o700 });
          real_mkdir.call(fs, path.join(root, 'task-001-alpha'), { mode: 0o700 });
          fs.rmdirSync(path.join(root, '.task-001.claim'));
          const deadlock = new Error('EEXIST: file already exists, mkdir');
          deadlock.code = 'EEXIST';
          throw deadlock;
        }
        if (hijacked === false && name.endsWith('task-001-beta')) {
          // Pre-claim implementation: no shared contended entry exists, so
          // the rival simply appears and this mkdir succeeds — two tasks
          // then share number 001. Let it happen so the assert goes red.
          hijacked = true;
          real_mkdir.call(fs, path.join(root, 'task-001-alpha'), { mode: 0o700 });
          return real_mkdir.call(fs, target, options);
        }
        return real_mkdir.call(fs, target, options);
      };
      try {
        const pointer = core.reserve_task_dir(root, null, 'beta');
        assert.strictEqual(pointer.id, 'task-002-beta', 'the rival keeps 001, this run dodges to 002');
        assert.deepStrictEqual(core.list_task_ids(root).sort(), ['task-001-alpha', 'task-002-beta']);
      } finally {
        fs.mkdirSync = real_mkdir;
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('claim marker staleness (fact 4)', () => {
  function seed_marker(root, number, holder_text) {
    const marker = path.join(root, `.task-${String(number).padStart(3, '0')}.claim`);
    fs.mkdirSync(marker, { recursive: true });
    if (holder_text !== null) {
      fs.writeFileSync(path.join(marker, 'holder'), holder_text, 'utf8');
    }
    return marker;
  }

  it('reclaims the number of a marker whose holder is dead', () => {
    const root = tmp_root();
    try {
      // A rival crashed after its marker mkdir: dead pid, foreign boot.
      const marker = seed_marker(root, 1, '999999937 deadbeefboot 1\n');
      const pointer = core.reserve_task_dir(root, null, 'alpha');
      assert.strictEqual(pointer.id, 'task-001-alpha', 'a dead holder does not burn the number');
      assert.ok(!fs.existsSync(marker), 'the reclaimed marker is gone after the claim');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('dodges the number of a marker whose holder is alive', () => {
    const root = tmp_root();
    try {
      // This test process poses as the live rival holder (exact identity).
      const marker = seed_marker(root, 1, `${process.pid} ${own_boot_id()} ${own_starttime()}\n`);
      const pointer = core.reserve_task_dir(root, null, 'beta');
      assert.strictEqual(pointer.id, 'task-002-beta', 'a live holder keeps its number');
      assert.ok(fs.existsSync(marker), 'an honest live marker stays put');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reclaims an old empty marker and dodges a fresh empty one', () => {
    const stale_root = tmp_root();
    try {
      // Crash window between marker mkdir and holder write: an empty
      // marker goes stale by age, never instantly.
      const marker = seed_marker(stale_root, 1, null);
      const old = new Date(Date.now() - 3_600_000);
      fs.utimesSync(marker, old, old);
      assert.strictEqual(core.reserve_task_dir(stale_root, null, 'alpha').id, 'task-001-alpha');
    } finally {
      fs.rmSync(stale_root, { recursive: true, force: true });
    }
    const fresh_root = tmp_root();
    try {
      seed_marker(fresh_root, 1, null);
      assert.strictEqual(
        core.reserve_task_dir(fresh_root, null, 'beta').id,
        'task-002-beta',
        'a just-created empty marker still counts (claim in flight)',
      );
    } finally {
      fs.rmSync(fresh_root, { recursive: true, force: true });
    }
  });
});
