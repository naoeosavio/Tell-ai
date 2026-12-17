// Core paths tests — offline, real filesystem fixtures under the OS tmpdir.
// Proves realpath fail-closed behavior: symlinks, missing bases, sibling
// prefixes and external paths never resolve; write paths allow only a
// missing final segment with a canonical parent.
// Run with: node --test test/test-core-paths.js (after the core build).
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const core = require('../packages/core/dist/index.cjs');

function make_base() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'core-paths-'));
  fs.writeFileSync(path.join(base, 'inside.txt'), 'hi');
  fs.mkdirSync(path.join(base, 'sub'));
  return base;
}

describe('canonical_path', () => {
  it('resolves files inside the base', () => {
    const base = make_base();
    assert.strictEqual(core.canonical_path(base, 'inside.txt'), fs.realpathSync(path.join(base, 'inside.txt')));
    assert.strictEqual(core.canonical_path(base, 'sub'), fs.realpathSync(path.join(base, 'sub')));
  });

  it('rejects traversal, absolute escapes and sibling prefixes', () => {
    const base = make_base();
    assert.strictEqual(core.canonical_path(base, '../outside.txt'), null);
    assert.strictEqual(core.canonical_path(base, '/etc/hostname'), null);
    assert.strictEqual(core.canonical_path(`${base}-sibling`, 'inside.txt'), null);
  });

  it('fails closed on symlinks, even when they point inside', () => {
    const base = make_base();
    fs.symlinkSync(path.join(base, 'inside.txt'), path.join(base, 'link-out.txt'));
    fs.symlinkSync(path.join(base, 'inside.txt'), path.join(base, 'sub', 'link-in.txt'));
    assert.strictEqual(core.canonical_path(base, 'link-out.txt'), null);
    assert.strictEqual(core.canonical_path(base, path.join('sub', 'link-in.txt')), null);
  });

  it('fails closed on missing bases and missing targets', () => {
    const base = make_base();
    assert.strictEqual(core.canonical_path(path.join(base, 'nope'), 'inside.txt'), null);
    assert.strictEqual(core.canonical_path(base, 'missing.txt'), null);
  });

  it('never resolves through a symlinked base', () => {
    // A symlinked anchor would move the whole base outside what the caller
    // validated, so the base itself must not be a link.
    const base = make_base();
    const outside = make_base();
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
    const linked = path.join(base, 'root-link');
    fs.symlinkSync(outside, linked, 'dir');
    assert.strictEqual(core.canonical_path(linked, 'secret.txt'), null);
    assert.strictEqual(core.canonical_write_path(linked, 'secret.txt'), null);
    assert.strictEqual(core.canonical_write_path(linked, 'new.txt'), null);
  });
});

describe('canonical_write_path', () => {
  it('allows a missing final segment with a canonical parent', () => {
    const base = make_base();
    assert.strictEqual(
      core.canonical_write_path(base, 'new.txt'),
      path.join(fs.realpathSync(base), 'new.txt'),
    );
  });

  it('rejects escapes, missing parents and symlink segments', () => {
    const base = make_base();
    assert.strictEqual(core.canonical_write_path(base, '../evil.txt'), null);
    assert.strictEqual(core.canonical_write_path(base, path.join('nope', 'new.txt')), null);
    assert.strictEqual(core.canonical_write_path(base, ''), null);
    fs.symlinkSync(path.join(base, 'sub'), path.join(base, 'linkdir'));
    assert.strictEqual(core.canonical_write_path(base, path.join('linkdir', 'new.txt')), null);
  });

  it('anchors the leaf to the first missing parent when create_parents is set', () => {
    const base = make_base();
    assert.strictEqual(
      core.canonical_write_path(base, path.join('.tell', 'history', 'a.json'), { create_parents: true }),
      path.join(fs.realpathSync(base), '.tell', 'history', 'a.json'),
    );
    // An existing symlink on the way still fails closed.
    fs.mkdirSync(path.join(base, 'real'));
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'linkdir'));
    assert.strictEqual(
      core.canonical_write_path(base, path.join('linkdir', 'child', 'new.txt'), { create_parents: true }),
      null,
    );
  });
});

describe('is_path_inside_base', () => {
  it('accepts the base itself and anything lexically inside it', () => {
    const base = make_base();
    assert.strictEqual(core.is_path_inside_base(base, ''), true);
    assert.strictEqual(core.is_path_inside_base(base, '.'), true);
    assert.strictEqual(core.is_path_inside_base(base, 'inside.txt'), true);
    assert.strictEqual(core.is_path_inside_base(base, 'sub/new.txt'), true);
    assert.strictEqual(core.is_path_inside_base(base, './sub/../inside.txt'), true);
  });

  it('rejects traversal, absolute escapes and sibling prefixes', () => {
    const base = make_base();
    const sibling = `${base}-evil`;
    fs.mkdirSync(sibling);
    assert.strictEqual(core.is_path_inside_base(base, '../outside.txt'), false);
    assert.strictEqual(core.is_path_inside_base(base, path.join('..', 'evil.txt')), false);
    assert.strictEqual(core.is_path_inside_base(base, sibling), false);
    assert.strictEqual(core.is_path_inside_base(base, path.join(sibling, 'x')), false);
    assert.strictEqual(core.is_path_inside_base(base, '/etc/passwd'), false);
    assert.strictEqual(core.is_path_inside_base(base, '..'), false);
  });

  it('never authorizes a read: containment is still canonical_path', () => {
    const base = make_base();
    fs.symlinkSync('/etc', path.join(base, 'linkdir'));
    assert.strictEqual(core.is_path_inside_base(base, 'linkdir/passwd'), true);
    assert.strictEqual(core.canonical_path(base, 'linkdir/passwd'), null);
  });
});

describe('find_repo_root', () => {
  function make_repo(marker) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'core-root-'));
    if (marker === 'dir') {
      fs.mkdirSync(path.join(base, '.git'));
    } else {
      fs.writeFileSync(path.join(base, '.git'), 'gitdir: /elsewhere\n');
    }
    fs.mkdirSync(path.join(base, 'packages', 'cli'), { recursive: true });
    return base;
  }

  it('climbs to the directory that holds .git', () => {
    const base = make_repo('dir');
    const deep = path.join(base, 'packages', 'cli');
    assert.strictEqual(core.find_repo_root(deep), base);
    assert.strictEqual(core.find_repo_root(base), base);
  });

  it('accepts a .git file (worktree)', () => {
    const base = make_repo('file');
    assert.strictEqual(core.find_repo_root(path.join(base, 'packages', 'cli')), base);
  });

  it('stops at the nearest .git', () => {
    const base = make_repo('dir');
    const inner = path.join(base, 'inner');
    fs.mkdirSync(path.join(inner, '.git'), { recursive: true });
    fs.mkdirSync(path.join(inner, 'deep'));
    assert.strictEqual(core.find_repo_root(path.join(inner, 'deep')), inner);
  });

  // os.tmpdir() is not hermetic for the fallback case: find_repo_root
  // legitimately climbs to a stray ancestor .git (e.g. /tmp/.git on some
  // hosts), so the fixture needs a base with no .git at or above it.
  function make_norepo_base() {
    const candidates = [os.tmpdir(), '/dev/shm', os.homedir()];
    for (const candidate of candidates) {
      let root = '';
      try {
        if (fs.statSync(candidate).isDirectory()) {
          root = fs.realpathSync(candidate);
        } else {
          continue;
        }
      } catch {
        continue;
      }
      let current = root;
      let has_git_ancestor = false;
      for (;;) {
        if (fs.existsSync(path.join(current, '.git'))) {
          has_git_ancestor = true;
          break;
        } else {
          const parent = path.dirname(current);
          if (parent === current) {
            break;
          } else {
            current = parent;
          }
        }
      }
      if (has_git_ancestor) {
        continue;
      } else {
        return fs.mkdtempSync(path.join(root, 'core-norepo-'));
      }
    }
    return null;
  }

  it('falls back to the resolved workspace without .git', (t) => {
    const base = make_norepo_base();
    if (base === null) {
      t.skip('no .git-free ancestor directory available');
    } else {
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const deep = path.join(base, 'a', 'b');
      fs.mkdirSync(deep, { recursive: true });
      assert.strictEqual(core.find_repo_root(deep), path.resolve(deep));
    }
  });

  it('uses process.cwd() for an empty path', () => {
    assert.strictEqual(core.find_repo_root(''), core.find_repo_root(process.cwd()));
    assert.ok(path.isAbsolute(core.find_repo_root('')));
  });
});

describe('resolve_path_token', () => {
  it('resolves existing paths and missing finals through the real parent', () => {
    const base = make_base();
    assert.strictEqual(core.resolve_path_token(base, 'inside.txt'), fs.realpathSync(path.join(base, 'inside.txt')));
    assert.strictEqual(core.resolve_path_token(base, 'new.txt'), path.join(fs.realpathSync(base), 'new.txt'));
    assert.strictEqual(
      core.resolve_path_token(base, path.join('sub', 'deep', 'new.txt')),
      path.join(fs.realpathSync(base), 'sub', 'deep', 'new.txt'),
    );
  });

  it('follows symlinks instead of rejecting them', () => {
    const base = make_base();
    const outside = make_base();
    fs.symlinkSync(outside, path.join(base, 'x'), 'dir');
    fs.symlinkSync(path.join(base, 'sub'), path.join(base, 'yin'), 'dir');
    assert.strictEqual(
      core.resolve_path_token(base, path.join('x', 'victim')),
      path.join(fs.realpathSync(outside), 'victim'),
    );
    assert.strictEqual(
      core.resolve_path_token(base, path.join('yin', 'new.txt')),
      path.join(fs.realpathSync(base), 'sub', 'new.txt'),
    );
  });

  it('fails closed on broken links and loops', () => {
    const base = make_base();
    const outside = make_base();
    fs.symlinkSync(path.join(outside, 'nope'), path.join(base, 'broken'), 'dir');
    fs.symlinkSync(path.join(base, 'loop'), path.join(base, 'loop'));
    assert.strictEqual(core.resolve_path_token(base, 'broken'), null);
    assert.strictEqual(core.resolve_path_token(base, path.join('broken', 'victim')), null);
    assert.strictEqual(core.resolve_path_token(base, 'loop'), null);
    // A missing base anchors at the deepest existing ancestor: the result
    // is deterministic, and hosts always pass an existing cwd.
    assert.strictEqual(
      core.resolve_path_token(path.join(base, 'missing-base'), 'inside.txt'),
      path.join(fs.realpathSync(base), 'missing-base', 'inside.txt'),
    );
  });

  it('resolves through a symlinked base', () => {
    const base = make_base();
    const linked = path.join(path.dirname(base), `${path.basename(base)}-link`);
    fs.symlinkSync(base, linked, 'dir');
    assert.strictEqual(core.resolve_path_token(linked, 'new.txt'), path.join(fs.realpathSync(base), 'new.txt'));
    fs.rmSync(linked, { force: true });
  });
});
