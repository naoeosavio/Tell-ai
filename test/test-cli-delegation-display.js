// CLI delegation display tests — offline, no provider, no terminal.
// Proves the message shape of `packages/cli/src/delegation-display.ts`: one
// live line while the child works, one summary line with the host facts, the
// optional `--delegation` tree and the `--output` command output.
// Run with: node --test test/test-cli-delegation-display.js
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const ts = require('typescript');

const DIM = '\x1b[2m';
const RESET = '\x1b[0m';
const CLEAR_LINE = '\r\x1b[K';

function compile_cli_source(relative) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'packages', 'cli', 'src', relative), 'utf8');
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
}

const display_module = { exports: {} };
new Function('require', 'module', 'exports', compile_cli_source('delegation-display.ts'))(
  require,
  display_module,
  display_module.exports,
);
const display = display_module.exports;

const FACTS = {
  rounds: 2,
  commands_requested: 1,
  commands_run: 1,
  denied: 0,
  hit_cap: false,
  empty_answer: false,
};

function make_display(options) {
  const chunks = [];
  const view = display.create_delegation_display({
    write: (text) => {
      chunks.push(text);
    },
    is_tty: false,
    is_verbose: false,
    is_show_output: false,
    ...options,
  });
  return { view, text: () => chunks.join('') };
}

describe('format_duration', () => {
  it('renders sub-second, fractional, whole-second and minute forms', () => {
    assert.strictEqual(display.format_duration(820), '820ms');
    assert.strictEqual(display.format_duration(4200), '4.2s');
    assert.strictEqual(display.format_duration(42000), '42s');
    assert.strictEqual(display.format_duration(125000), '2m 05s');
  });

  it('clamps a negative duration to zero', () => {
    assert.strictEqual(display.format_duration(-5), '0ms');
  });
});

describe('one_line', () => {
  it('collapses whitespace and caps with one ellipsis', () => {
    assert.strictEqual(display.one_line('  a\n\n b  ', 20), 'a b');
    assert.strictEqual(display.one_line('a'.repeat(30), 10), `${'a'.repeat(9)}…`);
  });
});

describe('format_delegation_line', () => {
  it('prints the running line without facts', () => {
    assert.strictEqual(display.format_delegation_line('research', 'list files'), '⋮ research — list files');
  });

  it('prints the done line with facts and time', () => {
    assert.strictEqual(
      display.format_delegation_line('research', 'list files', 'DONE', FACTS, 1200),
      '✓ research — list files · 2 rounds · 1 command · 1.2s',
    );
  });

  it('prints denied commands only when present', () => {
    const blocked = { ...FACTS, commands_run: 0, denied: 2 };
    assert.strictEqual(
      display.format_delegation_line('build', 'fix parser', 'BLOCKED', blocked, 900),
      '! subtask — fix parser · 2 rounds · 0 commands · 2 denied · 900ms',
    );
  });

  it('marks the round cap on an in-progress child', () => {
    const capped = { ...FACTS, rounds: 32, commands_run: 40, hit_cap: true };
    assert.strictEqual(
      display.format_delegation_line('research', 'deep audit', 'IN PROGRESS', capped, 61000),
      '… research — deep audit · 32 rounds (cap) · 40 commands · 1m 01s',
    );
  });

  it('prints the reuse instead of facts for a superseded record', () => {
    assert.strictEqual(
      display.format_delegation_line('research', 'list files', 'SUPERSEDED', FACTS, 5),
      '↻ research — list files · reused record',
    );
  });
});

describe('format_child_event_lines', () => {
  it('prints a command and its output under the tree prefix', () => {
    const lines = display.format_child_event_lines({
      type: 'command',
      script: 'ls -la',
      status: 'executed',
      output: 'a\nb\n',
      exit_code: 0,
    });
    assert.deepStrictEqual(lines, ['  │ $ ls -la', '  │ a', '  │ b']);
  });

  it('caps a long output with a hidden-lines marker', () => {
    const output = Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n');
    const lines = display.format_child_event_lines({
      type: 'command',
      script: 'cat long',
      status: 'executed',
      output,
      exit_code: 0,
    });
    assert.strictEqual(lines.length, 14);
    assert.strictEqual(lines[13], '  │ … +8 lines');
  });

  it('prints skipped and error events with their cause', () => {
    assert.deepStrictEqual(
      display.format_child_event_lines({ type: 'skipped', script: 'rm -rf .', status: 'denied', reason: 'broad' }),
      ['  │ denied (broad): rm -rf .'],
    );
    assert.deepStrictEqual(display.format_child_event_lines({ type: 'error', script: 'ls', error: 'boom' }), [
      '  │ error: ls: boom',
    ]);
  });

  it('drops approval life-cycle events', () => {
    assert.deepStrictEqual(display.format_child_event_lines({ type: 'approval_request', script: 'ls' }), []);
    assert.deepStrictEqual(
      display.format_child_event_lines({ type: 'approval_resolved', script: 'ls', verdict: 'approved' }),
      [],
    );
  });
});

describe('indent_record', () => {
  it('adds a branch prefix and a hanging indent', () => {
    assert.strictEqual(
      display.indent_record('Research result (DONE):\nfound it\n(1 command, exit 0)'),
      '  └ Research result (DONE):\n     found it\n     (1 command, exit 0)\n',
    );
  });
});

describe('create_delegation_display', () => {
  it('prints one persistent start line and one summary on a pipe', () => {
    const { view, text } = make_display({});
    view.begin('research', 'list the files');
    view.event({ type: 'command', script: 'ls', status: 'executed', output: 'a\n', exit_code: 0 });
    view.finish({ status: 'DONE', kind: 'research', objective: 'list the files', elapsed_ms: 1200, facts: FACTS });
    assert.strictEqual(
      text(),
      `${DIM}⋮ research — list the files${RESET}\n✓ research — list the files · 2 rounds · 1 command · 1.2s\n`,
    );
  });

  it('rewrites the live line in place on a TTY and replaces it with the summary', () => {
    const { view, text } = make_display({ is_tty: true });
    view.begin('research', 'list the files');
    view.event({ type: 'command', script: 'ls -la', status: 'executed', output: 'a\n', exit_code: 0 });
    view.finish({ status: 'DONE', kind: 'research', objective: 'list the files', elapsed_ms: 1200, facts: FACTS });
    assert.strictEqual(
      text(),
      [
        `${DIM}⋮ research — list the files${RESET}`,
        `${CLEAR_LINE}${DIM}⋮ research — list the files · $ ls -la${RESET}`,
        `${CLEAR_LINE}✓ research — list the files · 2 rounds · 1 command · 1.2s\n`,
      ].join(''),
    );
  });

  it('does not rewrite the live line for a text event', () => {
    const { view, text } = make_display({ is_tty: true });
    view.begin('research', 'list the files');
    const before = text();
    view.event({ type: 'text', text: 'thinking\n' });
    assert.strictEqual(text(), before);
  });

  it('prints the child tree with --delegation', () => {
    const { view, text } = make_display({ is_verbose: true, is_tty: true });
    view.begin('build', 'fix the parser');
    view.event({
      type: 'command',
      script: 'bun test',
      status: 'executed',
      output: '1 pass\n',
      exit_code: 0,
    });
    view.finish({ status: 'DONE', kind: 'build', objective: 'fix the parser', elapsed_ms: 4200, facts: FACTS });
    assert.strictEqual(
      text(),
      [
        `${DIM}⋮ subtask — fix the parser${RESET}\n`,
        `${DIM}  │ $ bun test${RESET}\n`,
        `${DIM}  │ 1 pass${RESET}\n`,
        '✓ subtask — fix the parser · 2 rounds · 1 command · 4.2s\n',
      ].join(''),
    );
  });

  it('prints command output but not child text with --output', () => {
    const { view, text } = make_display({ is_show_output: true });
    view.begin('research', 'check the tree');
    view.event({ type: 'text', text: 'thinking\n' });
    view.event({ type: 'command', script: 'ls', status: 'executed', output: 'a\n', exit_code: 0 });
    view.finish({ status: 'DONE', kind: 'research', objective: 'check the tree', elapsed_ms: 900, facts: FACTS });
    assert.strictEqual(
      text(),
      [
        `${DIM}⋮ research — check the tree${RESET}\n`,
        `${DIM}  │ $ ls${RESET}\n`,
        `${DIM}  │ a${RESET}\n`,
        '✓ research — check the tree · 2 rounds · 1 command · 900ms\n',
      ].join(''),
    );
  });

  it('erases the live line when the run ends without a summary', () => {
    const { view, text } = make_display({ is_tty: true });
    view.begin('research', 'list the files');
    view.close();
    assert.strictEqual(text(), `${DIM}⋮ research — list the files${RESET}${CLEAR_LINE}`);
  });

  it('ignores events after the summary', () => {
    const { view, text } = make_display({ is_verbose: true });
    view.begin('research', 'list the files');
    view.finish({ status: 'DONE', kind: 'research', objective: 'list the files', elapsed_ms: 100, facts: FACTS });
    const before = text();
    view.event({ type: 'text', text: 'late\n' });
    assert.strictEqual(text(), before);
  });
});
