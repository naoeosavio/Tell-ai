// test-tell-tellrc.js
//
// Coverage for `.tellrc` (packages/cli/src/tellrc.ts): INI-only schema,
// precedence, profiles, aliases, temperature and limits. No network, no
// secrets in config/log. The web forwarding layer is covered through
// `cli-args` parsing (pure) plus launch_web arg assertions.

const assert = require('node:assert');
const { describe, it } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');

const sdk = require('@tell-ai/sdk');

const COMMON_COMPILER_OPTIONS = {
  module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2020,
  esModuleInterop: true,
};

const CLI_SRC_DIR = path.join(__dirname, '..', 'packages', 'cli', 'src');
const cli_modules = new Map();

// Compiles a CLI module (and its `./sibling` dependencies) in isolation so
// the suite exercises the real sources without the tsup bundle.
function load_cli_module(name) {
  const cached = cli_modules.get(name);
  if (cached) return cached.exports;
  const source = ts.transpileModule(fs.readFileSync(path.join(CLI_SRC_DIR, `${name}.ts`), 'utf8'), {
    compilerOptions: COMMON_COMPILER_OPTIONS,
  }).outputText;
  const mod = { exports: {} };
  cli_modules.set(name, mod);
  const local_require = (id) => (id.startsWith('./') ? load_cli_module(id.slice(2)) : require(id));
  const fn = new Function('require', 'module', 'exports', '__dirname', '__filename', 'process', source);
  fn(local_require, mod, mod.exports, CLI_SRC_DIR, `${name}.ts`, process);
  return mod.exports;
}

function load_cli_args_module() {
  const source = ts.transpileModule(
    fs.readFileSync(path.join(__dirname, '..', 'packages', 'web', 'src', 'server', 'cli-args.ts'), 'utf8'),
    { compilerOptions: COMMON_COMPILER_OPTIONS },
  ).outputText;
  const module = { exports: {} };
  const fn = new Function('require', 'module', 'exports', source);
  fn(require, module, module.exports);
  return module.exports;
}

const tellrc = load_cli_module('tellrc');
// The limit contract lives in the core now (tellrc.ts imports it from
// `@tell-ai/core`, resolved through the real built package below).
const runtime_limits = require('@tell-ai/core');
const cli_args = load_cli_args_module();

function test_missing_file_is_silent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tellrc-'));
  const layers = tellrc.load_tellrc(path.join(dir, 'cwd'), path.join(dir, 'home'));
  assert.deepStrictEqual(layers, []);
  const resolved = tellrc.resolve_tellrc(layers, {}, {});
  assert.deepStrictEqual(resolved.aliases, {});
  assert.deepStrictEqual(resolved.deny_commands, []);
  assert.strictEqual(resolved.model, undefined);
}

function test_comments_duplicates_unknown_section() {
  const parsed = tellrc.parse_tellrc(
    '# full line comment\n; another comment\nmodel = g\nmodel = s\n[aliases]\nmyalias = openai:gpt-6.1-sol:high\n[unknown]\nfoo = bar\n',
    'test',
  );
  assert.strictEqual(parsed.model, 's');
  assert.strictEqual(parsed.aliases['myalias'], 'openai:gpt-6.1-sol:high');
  assert.ok(parsed.warnings.some((w) => w.includes('unknown section')));
  assert.ok(!parsed.warnings.some((w) => w.includes('openai')));
}

function test_hash_semicolon_preserved_in_values() {
  const parsed = tellrc.parse_tellrc('system = hello # not a comment ; still value\n', 'test');
  assert.strictEqual(parsed.system, 'hello # not a comment ; still value');
}

function test_tilde_expands_only_in_paths() {
  assert.strictEqual(tellrc.expand_tilde_path('~/docs', '/home/u'), path.join('/home/u', 'docs'));
  assert.strictEqual(tellrc.expand_tilde_path('~', '/home/u'), '/home/u');
  const parsed = tellrc.parse_tellrc('system = ~/not-a-path-value\n', 'test');
  assert.strictEqual(parsed.system, '~/not-a-path-value');
}

function test_nul_rejected() {
  const parsed = tellrc.parse_tellrc('model = g\0\n', 'test');
  assert.ok(parsed.warnings.length > 0);
}

function test_size_cap_ignored() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tellrc-'));
  const file = path.join(dir, '.tellrc');
  fs.writeFileSync(file, 'x'.repeat(tellrc.TELLRC_MAX_BYTES + 1));
  const parsed = tellrc.load_tellrc_file(file);
  assert.ok(parsed && parsed.warnings.some((w) => w.includes('256 KB')));
  assert.strictEqual(parsed.model, undefined);
}

function test_directory_rejected_for_system_file() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tellrc-'));
  const text = tellrc.load_system_file_text(dir, dir, os.homedir(), true);
  assert.strictEqual(text, undefined);
}

function test_system_file_cap_and_symlink_gate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tellrc-'));
  const big = path.join(dir, 'big.txt');
  fs.writeFileSync(big, 'x'.repeat(tellrc.SYSTEM_FILE_MAX_BYTES + 1));
  assert.strictEqual(tellrc.load_system_file_text(big, dir, os.homedir(), false), undefined);
  const outside = path.join(os.tmpdir(), `tellrc-outside-${Date.now()}.txt`);
  fs.writeFileSync(outside, 'secret-ish content');
  try {
    const link = path.join(dir, 'link.txt');
    try {
      fs.symlinkSync(outside, link);
    } catch {
      return;
    }
    assert.strictEqual(tellrc.load_system_file_text(link, dir, os.homedir(), true), undefined);
  } finally {
    fs.rmSync(outside, { force: true });
  }
}

function test_system_file_ok() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tellrc-'));
  const file = path.join(dir, 'sys.txt');
  fs.writeFileSync(file, 'Be concise.');
  assert.strictEqual(tellrc.load_system_file_text(file, dir, os.homedir(), true), 'Be concise.');
}

function test_precedence_matrix() {
  const user = { ...tellrc.empty_parsed_tellrc('user'), rank: 1, model: 'g' };
  const project = { ...tellrc.empty_parsed_tellrc('project'), rank: 2, model: 's' };
  let resolved = tellrc.resolve_tellrc([user, project], {}, {});
  assert.strictEqual(resolved.model, 's');
  assert.strictEqual(resolved.provenance['model'], 'project');
  resolved = tellrc.resolve_tellrc([user, project], {}, { TELL_MODEL: 'o' });
  assert.strictEqual(resolved.model, 'o');
  resolved = tellrc.resolve_tellrc([user, project], { model: 'f' }, { TELL_MODEL: 'o' });
  assert.strictEqual(resolved.model, 'f');
  assert.strictEqual(resolved.provenance['model'], 'flag');
}

function test_deny_union_monotonic() {
  const user = { ...tellrc.empty_parsed_tellrc('user'), rank: 1, deny_commands: ['rm -rf /'] };
  const project = { ...tellrc.empty_parsed_tellrc('project'), rank: 2, deny_commands: ['mkfs'] };
  const resolved = tellrc.resolve_tellrc([user, project], {}, {});
  assert.deepStrictEqual(resolved.deny_commands, ['rm -rf /', 'mkfs']);
  assert.strictEqual(resolved.provenance['deny_commands'], 'union');
}

function test_profiles_data() {
  const layer = tellrc.empty_parsed_tellrc('user');
  layer.profile = 'node';
  const resolved = tellrc.resolve_tellrc([{ ...layer, rank: 1 }], {}, {});
  assert.strictEqual(resolved.profile, 'node');
  assert.ok(resolved.profile_data && resolved.profile_data.prompt);
  const security = tellrc.resolve_tellrc([], { profile: 'security' }, {});
  assert.strictEqual(security.profile_data.name, 'security');
  const unknown = tellrc.resolve_tellrc([], { profile: 'nope' }, {});
  assert.strictEqual(unknown.profile_data, undefined);
  assert.ok(unknown.warnings.some((w) => w.includes('selected but not defined')));
  const invalid = tellrc.resolve_tellrc([], { profile: 'Bad Name!' }, {});
  assert.strictEqual(invalid.profile_data, undefined);
  assert.ok(invalid.warnings.some((w) => w.includes('invalid profile name')));
}

function test_custom_profile_name_accepted() {
  const parsed = tellrc.parse_tellrc(
    '[profiles.backend]\nprompt = Backend reviewer.\nstyle = thorough\nmodel = s\ntemperature = 0.3\ndeny = mkfs\nmax_chain_steps = 3\n',
    'test',
  );
  assert.ok(parsed.warnings.length === 0);
  assert.strictEqual(parsed.profiles['backend'].prompt, 'Backend reviewer.');
  const resolved = tellrc.resolve_tellrc([{ ...parsed, source: 'user', rank: 1 }], {}, {});
  assert.strictEqual(resolved.profile, undefined);
  const selected = tellrc.resolve_tellrc([{ ...parsed, source: 'user', rank: 1 }], { profile: 'backend' }, {});
  assert.strictEqual(selected.profile, 'backend');
  assert.strictEqual(selected.profile_data.prompt, 'Backend reviewer.');
  assert.strictEqual(selected.profile_data.style, 'thorough');
  assert.strictEqual(selected.model, 's');
  assert.strictEqual(selected.temperature, 0.3);
  assert.deepStrictEqual(selected.deny_commands, ['mkfs']);
  assert.strictEqual(selected.limits.max_chain_steps, 3);
}

function test_invalid_profile_section_name() {
  const parsed = tellrc.parse_tellrc('[profiles.Bad Name!]\nprompt = x\n[profiles.]\nprompt = y\n[profiles]\nprompt = z\n', 'test');
  assert.ok(parsed.warnings.some((w) => w.includes('unknown section [profiles.bad name!]')));
  assert.ok(parsed.warnings.some((w) => w.includes('unknown section [profiles.]')));
  assert.ok(parsed.warnings.some((w) => w.includes('unknown section [profiles]')));
  assert.deepStrictEqual(Object.keys(parsed.profiles), []);
}

function test_profile_system_fill_and_precedence() {
  const parsed = tellrc.parse_tellrc('[profiles.backend]\nsystem = Profile system.\n', 'test');
  const filled = tellrc.resolve_tellrc([{ ...parsed, source: 'user', rank: 1 }], { profile: 'backend' }, {});
  assert.strictEqual(filled.system, 'Profile system.');
  assert.strictEqual(filled.provenance['system'], 'profile:backend');
  const filled_text = tellrc.tellrc_custom_text({ ...filled, system_text: undefined });
  assert.strictEqual(filled_text.split('Profile system.').length - 1, 1);
  const explicit = tellrc.resolve_tellrc([{ ...parsed, source: 'user', rank: 1 }], { profile: 'backend', system: 'Flag system.' }, {});
  assert.strictEqual(explicit.system, 'Flag system.');
  assert.strictEqual(explicit.provenance['system'], 'flag');
  const custom = tellrc.tellrc_custom_text({ ...explicit, system_text: undefined });
  assert.ok(custom.includes('Flag system.'));
  assert.ok(!custom.includes('Profile system.'));
}

function test_profile_system_file_resolved() {
  const parsed = tellrc.parse_tellrc('[profiles.backend]\nsystem-file = ./docs/SYS.md\n', 'test');
  const resolved = tellrc.resolve_tellrc([{ ...parsed, source: '/home/u/.tellrc', rank: 1 }], { profile: 'backend' }, {});
  assert.strictEqual(resolved.system_file, './docs/SYS.md');
  assert.strictEqual(resolved.profile_data.system_file_from, '/home/u/.tellrc');
  const with_text = tellrc.tellrc_custom_text({
    ...resolved,
    profile_data: { ...resolved.profile_data, system_text: 'File payload.' },
  });
  assert.ok(with_text.startsWith('File payload.'));
}

function test_profile_aliases_subsection_and_order() {
  const before = JSON.parse(JSON.stringify(sdk.MODELS));
  const user = tellrc.parse_tellrc('[profiles.backend.aliases]\nrev = s+\n', 'user');
  assert.strictEqual(user.profiles['backend'].aliases['rev'], 's+');
  const project = tellrc.parse_tellrc('[aliases]\nrev = o\n[profiles.backend.aliases]\nship = g\n', 'project');
  const resolved = tellrc.resolve_tellrc(
    [{ ...user, source: 'user', rank: 1 }, { ...project, source: 'project', rank: 2 }],
    { profile: 'backend' },
    {},
  );
  // File-level aliases win over profile aliases (project > user > profile).
  assert.strictEqual(resolved.aliases['rev'], 'o');
  assert.strictEqual(resolved.aliases['ship'], 'g');
  assert.strictEqual(tellrc.resolve_model_input('ship', resolved.aliases, sdk.MODELS), 'g');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sdk.MODELS)), before);
}

function test_profile_alias_subsection_invalid_name() {
  const parsed = tellrc.parse_tellrc('[profiles.??.aliases]\nrev = s+\n', 'test');
  assert.ok(parsed.warnings.some((w) => w.includes('unknown section')));
  assert.deepStrictEqual(Object.keys(parsed.profiles), []);
}

function test_alias_resolution_no_mutation() {
  const before = JSON.parse(JSON.stringify(sdk.MODELS));
  const aliases = { work: 'openai:gpt-6.1-sol:high' };
  assert.strictEqual(tellrc.resolve_model_input('work', aliases, sdk.MODELS), 'openai:gpt-6.1-sol:high');
  assert.strictEqual(tellrc.resolve_model_input('g', aliases, sdk.MODELS), 'g');
  assert.strictEqual(tellrc.resolve_model_input('.g', aliases, sdk.MODELS), '.g');
  assert.strictEqual(
    tellrc.resolve_model_input('openai:gpt-6.1-sol:high', aliases, sdk.MODELS),
    'openai:gpt-6.1-sol:high',
  );
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sdk.MODELS)), before);
}

function test_temperature_validation() {
  assert.strictEqual(tellrc.validate_temperature(0.7), 0.7);
  assert.strictEqual(tellrc.validate_temperature('1.5'), 1.5);
  assert.strictEqual(tellrc.validate_temperature(99), undefined);
  assert.strictEqual(tellrc.validate_temperature('hot'), undefined);
  const resolved = tellrc.resolve_tellrc([], { temperature: 1 }, {});
  assert.strictEqual(resolved.temperature, 1);
}

// The interval rule is a core constant now (D8): the tellrc layer and the
// Web flag parser call the same validator, so the two hosts can never
// accept a different temperature span.
function test_temperature_validation_uses_core() {
  const core = require('@tell-ai/core');
  const tell_src = fs.readFileSync(path.join(CLI_SRC_DIR, 'tellrc.ts'), 'utf8');
  const web_src = fs.readFileSync(
    path.join(__dirname, '..', 'packages', 'web', 'src', 'server', 'cli-args.ts'),
    'utf8',
  );
  // No host restates the numbers.
  assert.ok(!/TEMPERATURE_(MIN|MAX) = /.test(tell_src), 'tellrc.ts must not restate the temperature bounds');
  assert.ok(
    !/value >= 0 && value <= 2/.test(web_src),
    'web cli-args.ts must not restate the temperature interval',
  );
  assert.ok(tell_src.includes("from '@tell-ai/core'"), 'tellrc.ts imports the core validator');
  assert.ok(
    /validate_temperature\(/.test(web_src) && web_src.includes("from '@tell-ai/core'"),
    'web cli-args.ts imports the core validator',
  );
  // Both boundaries behave identically through the two import paths (the
  // `Number('') === 0` quirk is part of the shared rule, never a drift).
  const bounds = [core.TEMPERATURE_MIN, core.TEMPERATURE_MAX];
  assert.deepStrictEqual(bounds, [0, 2]);
  for (const raw of [0, 2, 0.5, '1.75', -0.1, 2.01, Number.NaN, Number.POSITIVE_INFINITY, null, '']) {
    assert.strictEqual(tellrc.validate_temperature(raw), core.validate_temperature(raw), `raw ${String(raw)}`);
    const web_value = cli_args.parseCliArgs(['--cwd', '/tmp', '--temperature', String(raw)], '/tmp').temperature;
    assert.strictEqual(web_value, core.validate_temperature(String(raw)), `web parity for raw ${String(raw)}`);
  }
}

// Model precedence is `-m` flag > positional alias > env/`.tellrc` > host
// default (D3): the tellrc layer reads `TELL_MODEL`, so `DEFAULT_MODEL`
// never reads the variable again, and the positional alias wins over env.
function test_model_precedence_flag_positional_env() {
  const tell_src = fs.readFileSync(path.join(CLI_SRC_DIR, 'Tell.ts'), 'utf8');
  assert.ok(tell_src.includes('const DEFAULT_MODEL = HOST_DEFAULT_MODEL.cli'), 'host default only in DEFAULT_MODEL');
  assert.ok(
    !tell_src.includes("process.env['TELL_MODEL'] || HOST_DEFAULT_MODEL"),
    'DEFAULT_MODEL reads TELL_MODEL a second time',
  );
  assert.ok(tell_src.includes('opt_model ?? DEFAULT_MODEL'), 'flag/tellrc model wins over the host default');
  // env layer: the tellrc resolver reads TELL_MODEL; without it the resolved
  // model is undefined and DEFAULT_MODEL applies.
  const saved = process.env.TELL_MODEL;
  try {
    delete process.env.TELL_MODEL;
    const empty = tellrc.resolve_tellrc([], {}, {});
    assert.strictEqual(empty.model, undefined);
    const env_layer = tellrc.resolve_tellrc([], {}, { TELL_MODEL: 'z' });
    assert.strictEqual(env_layer.model, 'z');
    assert.notStrictEqual(env_layer.model, tellrc.resolve_tellrc([], {}, {}).model);
  } finally {
    if (saved !== undefined) process.env.TELL_MODEL = saved;
    else delete process.env.TELL_MODEL;
  }
}

function test_limits_validated() {
  const parsed = tellrc.parse_tellrc('[limits]\nmax_chain_steps = 3\ncontext_chars = 999999999\n', 'test');
  assert.strictEqual(parsed.limits.max_chain_steps, 3);
  assert.strictEqual(parsed.limits.context_chars, undefined);
  assert.ok(parsed.warnings.some((w) => w.includes('invalid limit context_chars')));
}

// The tellrc schema owns no range table: every `[limits]` value is validated
// by the runtime-limits owner, so the two layers cannot drift apart.
function test_limits_delegate_to_runtime_limits() {
  assert.deepStrictEqual(runtime_limits.TELLRC_LIMIT_KEYS.slice().sort(), [
    'context_chars',
    'delegation_max_rounds',
    'delegation_repost_chars',
    'exec_timeout_ms',
    'max_buffer_bytes',
    'max_chain_steps',
    'max_delegations',
    'output_max_bytes',
    'stdin_max_bytes',
    'stdin_timeout_ms',
  ]);
  // Valid probe per key = the CLI baseline default (never a restated range).
  const valid_by_key = {
    context_chars: runtime_limits.DEFAULT_CONTEXT_MAX_CHARS,
    stdin_timeout_ms: runtime_limits.DEFAULT_STDIN_TIMEOUT_MS,
    stdin_max_bytes: runtime_limits.DEFAULT_STDIN_MAX_BYTES,
    exec_timeout_ms: runtime_limits.DEFAULT_EXEC_TIMEOUT_MS,
    max_chain_steps: runtime_limits.DEFAULT_MAX_CHAIN_STEPS,
    max_buffer_bytes: runtime_limits.DEFAULT_MAX_BUFFER_BYTES,
    output_max_bytes: runtime_limits.DEFAULT_OUTPUT_MAX_BYTES,
    max_delegations: runtime_limits.DELEGATION_MAX_DELEGATIONS,
    delegation_repost_chars: runtime_limits.DELEGATION_SUMMARY_MAX_CHARS,
    delegation_max_rounds: runtime_limits.DELEGATION_MAX_ROUNDS,
  };
  for (const key of runtime_limits.TELLRC_LIMIT_KEYS) {
    assert.strictEqual(runtime_limits.validate_tellrc_limit_value(key, valid_by_key[key]), valid_by_key[key]);
    assert.strictEqual(runtime_limits.validate_tellrc_limit_value(key, 'x'), undefined);
    assert.strictEqual(runtime_limits.validate_tellrc_limit_value(key, -1), undefined);
    assert.strictEqual(runtime_limits.validate_tellrc_limit_value(key, 2 ** 40), undefined);
    assert.strictEqual(runtime_limits.validate_tellrc_limit_value('not_a_limit', 1), undefined);
  }
}

function test_limits_accept_zero_stdin_deadline_and_full_chain_range() {
  // `max_chain_steps = 99` used to be rejected by the tellrc table (1..8);
  // the runtime owner accepts 1..128 and a disabled stdin deadline is 0.
  const parsed = tellrc.parse_tellrc(
    '[limits]\nmax_chain_steps = 99\nstdin_timeout_ms = 0\nstdin_max_bytes = 2048\nexec_timeout_ms = 1000\noutput_max_bytes = 4096\n',
    'test',
  );
  assert.deepStrictEqual(parsed.warnings, []);
  assert.strictEqual(parsed.limits.max_chain_steps, 99);
  assert.strictEqual(parsed.limits.stdin_timeout_ms, 0);
  assert.strictEqual(parsed.limits.stdin_max_bytes, 2048);
  assert.strictEqual(parsed.limits.exec_timeout_ms, 1000);
  assert.strictEqual(parsed.limits.output_max_bytes, 4096);
  const resolved = runtime_limits.parse_runtime_limits({ project: { source: 'proj', limits: parsed.limits } });
  assert.strictEqual(resolved.max_chain_steps, 99);
  assert.strictEqual(resolved.stdin_timeout_ms, 0);
  assert.strictEqual(resolved.output_max_bytes, 4096);
}

function test_profile_limits_use_the_same_table() {
  const parsed = tellrc.parse_tellrc('[profiles.backend]\nmax_chain_steps = 20\nexec_timeout_ms = 5000\n', 'test');
  assert.deepStrictEqual(parsed.warnings, []);
  assert.strictEqual(parsed.profiles['backend'].limits.max_chain_steps, 20);
  assert.strictEqual(parsed.profiles['backend'].limits.exec_timeout_ms, 5000);
  const rejected = tellrc.parse_tellrc('[profiles.backend]\nmax_chain_steps = 0\n', 'test');
  assert.strictEqual(rejected.profiles['backend'].limits.max_chain_steps, undefined);
  assert.ok(rejected.warnings.some((w) => w.includes('invalid profile limit max_chain_steps')));
  const unknown = tellrc.parse_tellrc('[limits]\nnope = 1\n', 'test');
  assert.ok(unknown.warnings.some((w) => w.includes('unknown limit nope')));
}

function test_permissions_parse_and_union() {
  const parsed = tellrc.parse_tellrc('[permissions]\nnpm ls * = allow\ngit status * = ALLOW\n', 'test');
  assert.deepStrictEqual(parsed.warnings, []);
  assert.strictEqual(parsed.permissions['npm ls *'], 'allow');
  assert.strictEqual(parsed.permissions['git status *'], 'allow');
  const bad = tellrc.parse_tellrc('[permissions]\nnpm = allow\nnpm ls = deny\nnpm ls * = yes\n', 'test');
  assert.deepStrictEqual(Object.keys(bad.permissions), []);
  assert.ok(bad.warnings.some((w) => w.includes('invalid permission')));
  const user = { ...tellrc.empty_parsed_tellrc('user'), rank: 1, permissions: { 'npm ls *': 'allow' } };
  const project = { ...tellrc.empty_parsed_tellrc('project'), rank: 2, permissions: { 'git status *': 'allow' } };
  const resolved = tellrc.resolve_tellrc([user, project], {}, {});
  assert.strictEqual(resolved.permissions['npm ls *'], 'allow');
  assert.strictEqual(resolved.permissions['git status *'], 'allow');
  assert.strictEqual(resolved.provenance['permissions'], 'union');
}

function test_permissions_append_roundtrip() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tellrc-perm-'));
  try {
    assert.strictEqual(tellrc.append_always_pattern(dir, 'npm ls *'), true);
    const first = fs.readFileSync(path.join(dir, '.tellrc'), 'utf8');
    assert.ok(first.includes('[permissions]'));
    assert.ok(first.includes('npm ls * = allow'));
    assert.strictEqual(tellrc.append_always_pattern(dir, 'npm ls *'), true);
    const second = fs.readFileSync(path.join(dir, '.tellrc'), 'utf8');
    assert.strictEqual(second.split('npm ls *').length - 1, 1);
    assert.strictEqual(tellrc.append_always_pattern(dir, 'npm'), false);
    assert.strictEqual(tellrc.append_always_pattern(dir, 'npm ls'), false);
    assert.strictEqual(tellrc.is_valid_always_pattern('npm ls *'), true);
    assert.strictEqual(tellrc.is_valid_always_pattern('npm'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function test_project_permissions_require_trust() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tellrc-trust-'));
  const home = path.join(base, 'home');
  const project = path.join(base, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  try {
    fs.writeFileSync(path.join(home, '.tellrc'), '[permissions]\nnpm ls * = allow\n');
    fs.writeFileSync(path.join(project, '.tellrc'), '[permissions]\nnpm run build * = allow\n');
    const layers = tellrc.load_tellrc(project, home);
    const project_layer = layers.find((layer) => layer.rank === 2);
    const user_layer = layers.find((layer) => layer.rank === 1);
    assert.deepStrictEqual(Object.keys(project_layer.permissions), [], 'untrusted project grants are inert');
    assert.ok(
      project_layer.warnings.some((w) => w.includes('not trusted')),
      'a visible warning names the missing trust',
    );
    assert.strictEqual(user_layer.permissions['npm ls *'], 'allow', 'user grants stay effective');
    assert.strictEqual(tellrc.is_project_trusted(project, home), false);
    assert.strictEqual(tellrc.trust_project(project, home), true);
    assert.strictEqual(tellrc.is_project_trusted(project, home), true);
    const trusted = tellrc.load_tellrc(project, home).find((layer) => layer.rank === 2);
    assert.strictEqual(trusted.permissions['npm run build *'], 'allow', 'trusted project grants apply again');
    const trust_file = path.join(home, '.tell', 'trust.json');
    assert.ok(fs.existsSync(trust_file), 'trust record lives in the user home, never in the repo');
    assert.ok(!fs.existsSync(path.join(project, '.tell')), 'trust writes nothing inside the project');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function test_append_always_writes_user_file_only() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tellrc-grant-'));
  const home = path.join(base, 'home');
  const project = path.join(base, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  try {
    assert.strictEqual(tellrc.append_always_pattern(home, 'npm run build *'), true);
    assert.ok(fs.existsSync(path.join(home, '.tellrc')), 'the grant lands in the user file');
    assert.ok(!fs.existsSync(path.join(project, '.tellrc')), 'no grant is written inside the project');
    const tell = fs.readFileSync(path.join(CLI_SRC_DIR, 'Tell.ts'), 'utf8');
    assert.ok(tell.includes('append_always_pattern(os.homedir()'), 'the CLI stores grants in the user file');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function test_compose_system_safety_last() {
  const safety = 'safety <RUN> approval injection deny';
  const composed = tellrc.compose_system_prompt(safety, 'Be concise.');
  assert.ok(composed.startsWith('Custom instructions:'));
  assert.ok(composed.endsWith(safety));
  assert.strictEqual(tellrc.compose_system_prompt(safety, ''), safety);
  const custom = tellrc.tellrc_custom_text({
    aliases: {},
    deny_commands: [],
    permissions: {},
    limits: {},
    provenance: {},
    warnings: [],
  });
  assert.strictEqual(custom, '');
}

async function test_sdk_temperature_propagates() {
  const ai = await sdk.create_ask_ai('g', { keys: {}, urls: {} });
  let threw = false;
  try {
    await ai.ask('hi', { system: 'sys', stream: false, temperature: 99 });
  } catch (error) {
    threw = error instanceof RangeError;
  }
  assert.ok(threw);
}

function test_web_cli_args_forwarding() {
  const parsed = cli_args.parseCliArgs(
    [
      '--cwd',
      '/tmp',
      '--profile',
      'node',
      '--system-file',
      '/tmp/sys.txt',
      '--temperature',
      '0.3',
      '--max-chain-steps',
      '4',
    ],
    '/tmp',
  );
  assert.strictEqual(parsed.profile, 'node');
  assert.strictEqual(parsed.systemFile, '/tmp/sys.txt');
  assert.strictEqual(parsed.temperature, 0.3);
  assert.strictEqual(parsed.maxChainSteps, 4);
  const plain = cli_args.parseCliArgs(['--cwd', '/tmp', '--prompt', 'hi', '--port', '3000'], '/tmp');
  assert.strictEqual(plain.profile, undefined);
  assert.strictEqual(plain.temperature, undefined);
  assert.strictEqual(plain.model, '');
  // Out-of-range or non-numeric temperatures are dropped, never clamped.
  for (const raw of ['hot', '2.5', '-1', '']) {
    const dropped = cli_args.parseCliArgs(['--cwd', '/tmp', '--temperature', raw || '--cwd'], '/tmp');
    assert.strictEqual(dropped.temperature, undefined);
  }
}

// `launch_web` forwards the resolved tellrc (not the raw flags), so a
// profile/env/file temperature and an `exec_timeout_ms` from `[limits]` both
// cross to `tell-web` instead of silently dropping.
function test_web_forwarding_uses_resolved_tellrc() {
  const src = fs.readFileSync(path.join(CLI_SRC_DIR, 'Tell.ts'), 'utf8');
  assert.ok(src.includes("child_args.push('--temperature', String(opts.temperature))"));
  assert.ok(src.includes('temperature: early_tellrc.temperature'));
  assert.ok(src.includes(': early_tellrc.limits.exec_timeout_ms'));
  // Secrets never reach the child args.
  assert.ok(!src.includes("child_args.push('--key'"));
  assert.ok(!src.includes('TELL_TOKEN'));
}

// ---------------------------------------------------------------------------
// F1: the Web branch must forward the FULL tellrc custom text (profile
// system/prompt/style/system-file included), composed by the same helper the
// direct run composes — one resolver, both hosts.
// F2: the Web branch must not forward a raw `system_file` path; the project
// gate loads (or rejects) the file inside the helper.
// F10: an explicit relative `--system-file` resolves against the CLI cwd
// (`process.cwd()`), never the sandbox `--cwd`.
// ---------------------------------------------------------------------------

function test_resolve_tellrc_system_text_helper() {
  assert.strictEqual(typeof tellrc.resolve_tellrc_system_text, 'function', 'the shared system resolver exists');
}

function test_web_forwarding_includes_profile_system() {
  const resolved = tellrc.resolve_tellrc([], {}, {});
  resolved.profile_data = {
    name: 'node',
    prompt: 'Be terse.',
    style: 'short answers',
    system: 'profile system text',
    aliases: {},
    deny_commands: [],
    limits: {},
  };
  const text = tellrc.resolve_tellrc_system_text(resolved, process.cwd());
  // Same wording as `tellrc_custom_text`: profile system (fill-if-empty),
  // then prompt, then style.
  assert.strictEqual(text, 'profile system text\n\nBe terse.\n\nStyle: short answers');
  // Without profile data, an empty resolved tellrc gives no text.
  assert.strictEqual(tellrc.resolve_tellrc_system_text(tellrc.resolve_tellrc([], {}, {}), process.cwd()), undefined);
}

function test_web_forwarding_rejects_project_system_file_escape() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-tellrc-sys-'));
  try {
    const outside = path.join(dir, 'outside-sys.md');
    fs.writeFileSync(outside, 'leaked text', 'utf8');
    // Project-layer origin: the file must stay inside cwd.
    const escaping = tellrc.resolve_tellrc([], {}, {});
    escaping.system_file = path.join(path.basename(dir), 'outside-sys.md');
    escaping.provenance['system_file'] = path.join(dir, '.tellrc');
    assert.strictEqual(tellrc.resolve_tellrc_system_text(escaping, dir), undefined);
    // Same path, user-layer origin (explicit choice, not a project file):
    // the file loads and composes even though it sits outside cwd.
    const user_layer = tellrc.resolve_tellrc([], {}, {});
    user_layer.system_file = outside;
    user_layer.provenance['system_file'] = path.join(os.homedir(), '.tellrc');
    const loaded = tellrc.resolve_tellrc_system_text(user_layer, dir);
    assert.strictEqual(loaded, 'leaked text');
    // A project file inside cwd still loads.
    const inside = path.join(dir, 'inside-sys.md');
    fs.writeFileSync(inside, 'good text', 'utf8');
    const project_inside = tellrc.resolve_tellrc([], {}, {});
    project_inside.system_file = 'inside-sys.md';
    project_inside.provenance['system_file'] = path.join(dir, '.tellrc');
    assert.strictEqual(tellrc.resolve_tellrc_system_text(project_inside, dir), 'good text');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function test_web_system_file_uses_cli_cwd_not_sandbox_cwd() {
  const src = fs.readFileSync(path.join(CLI_SRC_DIR, 'Tell.ts'), 'utf8');
  // The Web branch calls the shared resolver with the CLI cwd.
  assert.ok(src.includes('resolve_tellrc_system_text(early_tellrc, process.cwd())'), 'the web helper gets the CLI cwd');
  assert.ok(!/resolve_tellrc_system_text\([^)]*opts\.cwd/.test(src), 'the sandbox --cwd never enters the helper');
  // No raw path is forwarded: the temp-file channel carries resolved text only.
  assert.ok(!src.includes("child_args.push('--system-file', opts.systemFile)"), 'no raw flag path forwarding (F2/F10)');
  assert.ok(!src.includes('systemFile: web_system_file'), 'no web branch pass-through of a raw path (F2)');
  const tellrc_src = fs.readFileSync(path.join(CLI_SRC_DIR, 'tellrc.ts'), 'utf8');
  assert.ok(tellrc_src.includes('path.resolve(cwd || process.cwd(), expanded)'), 'the helper owns cwd resolution');
}

// D9: the 64 KB cap is one core constant; the tellrc file layer and the Web
// forwarded-text loader both read it, never a second literal.
function test_system_file_cap_is_core() {
  const core = require('@tell-ai/core');
  assert.strictEqual(core.SYSTEM_FILE_MAX_BYTES, 64 * 1024);
  const tellrc_src = fs.readFileSync(path.join(CLI_SRC_DIR, 'tellrc.ts'), 'utf8');
  assert.ok(!/SYSTEM_FILE_MAX_BYTES\s*=\s*64/.test(tellrc_src), 'tellrc reuses the core cap');
  const web_src = fs.readFileSync(
    path.join(__dirname, '..', 'packages', 'web', 'src', 'server', 'server.ts'),
    'utf8',
  );
  assert.ok(!web_src.includes('64 * 1024'), 'the web loader reuses the core cap');
  assert.ok(web_src.includes('SYSTEM_FILE_MAX_BYTES'), 'the web loader names the core constant');
}

describe('tell tellrc parsing', () => {
  it('missing file is silent', test_missing_file_is_silent);
  it('comments duplicates unknown section', test_comments_duplicates_unknown_section);
  it('hash semicolon preserved in values', test_hash_semicolon_preserved_in_values);
  it('tilde expands only in paths', test_tilde_expands_only_in_paths);
  it('nul rejected', test_nul_rejected);
  it('size cap ignored', test_size_cap_ignored);
});
describe('tell tellrc system file', () => {
  it('directory rejected for system file', test_directory_rejected_for_system_file);
  it('system file cap and symlink gate', test_system_file_cap_and_symlink_gate);
  it('system file ok', test_system_file_ok);
});
describe('tell tellrc precedence and profiles', () => {
  it('precedence matrix', test_precedence_matrix);
  it('deny union monotonic', test_deny_union_monotonic);
  it('profiles data', test_profiles_data);
  it('custom profile name accepted', test_custom_profile_name_accepted);
  it('invalid profile section name', test_invalid_profile_section_name);
  it('profile system fill and precedence', test_profile_system_fill_and_precedence);
  it('profile system file resolved', test_profile_system_file_resolved);
  it('profile aliases subsection and order', test_profile_aliases_subsection_and_order);
  it('profile alias subsection invalid name', test_profile_alias_subsection_invalid_name);
  it('alias resolution no mutation', test_alias_resolution_no_mutation);
});
describe('tell tellrc temperature model limits', () => {
  it('temperature validation', test_temperature_validation);
  it('temperature validation uses core', test_temperature_validation_uses_core);
  it('model precedence flag positional env', test_model_precedence_flag_positional_env);
  it('limits validated', test_limits_validated);
  it('limits delegate to runtime limits', test_limits_delegate_to_runtime_limits);
  it('limits accept zero stdin deadline and full chain range', test_limits_accept_zero_stdin_deadline_and_full_chain_range);
  it('profile limits use the same table', test_profile_limits_use_the_same_table);
  it('compose system safety last', test_compose_system_safety_last);
  it('sdk temperature propagates', test_sdk_temperature_propagates);
});
describe('tell tellrc web forwarding', () => {
  it('permissions parse and union', test_permissions_parse_and_union);
  it('permissions append roundtrip', test_permissions_append_roundtrip);
  it('project permissions require trust (task_077 PERM-4)', test_project_permissions_require_trust);
  it('append always writes the user file only (task_077)', test_append_always_writes_user_file_only);
  it('web cli args forwarding', test_web_cli_args_forwarding);
  it('web forwarding uses resolved tellrc', test_web_forwarding_uses_resolved_tellrc);
  it('resolve tellrc system text helper', test_resolve_tellrc_system_text_helper);
  it('web forwarding includes profile system', test_web_forwarding_includes_profile_system);
  it('web forwarding rejects project system file escape', test_web_forwarding_rejects_project_system_file_escape);
  it('web system file uses cli cwd not sandbox cwd', test_web_system_file_uses_cli_cwd_not_sandbox_cwd);
  it('system file cap is core', test_system_file_cap_is_core);
});
