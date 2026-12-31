import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob, resolve } from 'node:path';
import { test } from 'node:test';
import { compileFunction, runInNewContext } from 'node:vm';
import { parse } from 'yaml';

type Files = Record<string, string>;
type Inputs = Record<string, string>;
type Artifacts = Record<string, Files>;

const { on, jobs } = parse(
  readFileSync('.github/workflows/_coverage.yml', 'utf8')
);

function withDefaults(inputs: object): Inputs {
  const declared: Record<string, { default?: unknown }> =
    on.workflow_call.inputs;
  const defaults = Object.entries(declared).map(([name, input]) => [
    name,
    input.default
  ]);
  return { ...Object.fromEntries(defaults), ...inputs };
}

// The body compares strings with '' and joins with && and ||. JavaScript gives
// the same results as GitHub for these.
function evaluate(expression: unknown, context: object) {
  const source = String(expression)
    .replace(/^\$\{\{|\}\}$/gu, '')
    .replace(/inputs\.([\w-]+)/gu, "inputs['$1']");
  return runInNewContext(source, { ...context, cancelled: () => false });
}

function fill(values: object | undefined, context: object): Inputs {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([name, value]) => [
      name,
      String(value).replace(/\$\{\{.*?\}\}/gu, (expression) =>
        String(evaluate(expression, context) ?? '')
      )
    ])
  );
}

const runs = (step: { if?: string }, context: object) =>
  step.if === undefined || Boolean(evaluate(step.if, context));

function write(root: string, files: Files) {
  mkdirSync(root, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function snapshot(root: string): Files {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [path, readFileSync(path, 'utf8')])
  );
}

// As in actions/download-artifact v8.0.2: a name wins over a pattern and has to
// exist, a pattern may match nothing, and a single match gets no directory.
function download(workspace: string, options: Inputs, artifacts: Artifacts) {
  const { name, pattern = '', path = workspace, ...others } = options;
  const { 'skip-decompress': packed, ...unknown } = others;
  assert.deepEqual(unknown, {}, 'the stand-in does not know these inputs');
  assert.ok(name || pattern, 'this downloads every artifact of the run');
  const matches = Object.keys(artifacts).filter((artifact) =>
    name ? artifact === name : matchesGlob(artifact, pattern)
  );
  if (name && !matches.length) throw new Error(`Artifact not found: ${name}`);
  for (const artifact of matches)
    write(
      matches.length === 1 ? path : join(path, artifact),
      packed === 'true' ? { 'archive.zip': artifact } : artifacts[artifact]!
    );
}

function runScript({ script, ...others }: Inputs, env: Inputs): Inputs {
  assert.deepEqual(others, {}, 'the stand-in does not know these inputs');
  const outputs: Inputs = {};
  const core = {
    setOutput(name: string, value: string) {
      outputs[name] = value;
    }
  };
  const run = compileFunction(script!, ['require', 'core', 'process']);
  run(createRequire(import.meta.url), core, { env });
  return outputs;
}

const listed = (reports = '') =>
  reports
    .split(/[\n,]/u)
    .map((path) => path.trim())
    .filter(Boolean);

// Runs the steps of the report job and returns the reports that
// coverage-report reads.
function runJob(root: string, inputs: Inputs, artifacts: Artifacts) {
  const workspace = join(root, 'workspace');
  const steps: Record<string, { outputs: Inputs }> = {};
  const context = { inputs: withDefaults(inputs), steps };
  for (const step of jobs.report.steps) {
    if (step.id) steps[step.id] = { outputs: {} };
    if (!runs(step, context)) continue;
    assert.ok(step.uses, 'not every runner has the shell of a run step');
    const options = fill(step.with, context);
    const action = step.uses.split('@')[0];
    if (action === 'actions/checkout') {
      rmSync(workspace, { recursive: true });
      const paths = listed(inputs.reports);
      write(workspace, Object.fromEntries(paths.map((p) => [p, 'committed'])));
    } else if (action === 'actions/download-artifact') {
      download(workspace, options, artifacts);
    } else if (action === 'actions/github-script') {
      assert.doesNotMatch(step.with.script, /\$\{\{/u, 'an input is code here');
      const env = { RUNNER_TEMP: root, ...fill(step.env, context) };
      steps[step.id] = { outputs: runScript(options, env) };
    } else {
      assert.equal(action, 'kirchDev/coverage-report');
      return listed(options.reports).map((path) =>
        readFileSync(resolve(workspace, path), 'utf8')
      );
    }
  }
  throw new Error('the job never reads a report');
}

// The runner is reused. An old report lies under every listed path, and the
// job before had the same inputs and found all of its artifacts.
function read(inputs: Inputs, artifacts: Artifacts, before?: Artifacts) {
  const root = mkdtempSync(join(tmpdir(), 'coverage-'));
  const workspace = join(root, 'workspace');
  const paths = listed(inputs.reports).filter((path) => /^\w/u.test(path));
  const old = Object.fromEntries(paths.map((path) => [path, 'old']));
  try {
    for (const place of ['workspace', '.', 'coverage', 'reports'])
      write(join(root, place), old);
    if (before) runJob(root, inputs, before);
    if (!inputs['artifact-pattern']) return runJob(root, inputs, artifacts);

    const [everywhere, inWorkspace] = [snapshot(root), snapshot(workspace)];
    try {
      return runJob(root, inputs, artifacts);
    } finally {
      const after = snapshot(root);
      assert.deepEqual({ ...after, ...everywhere }, after, 'lost a file');
      assert.deepEqual(snapshot(workspace), inWorkspace);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a single artifact is read next to the checkout, as before', () => {
  const inputs = { reports: 'lcov.info' };
  const context = { inputs: withDefaults(inputs), steps: {} };
  assert.deepEqual(
    jobs.report.steps
      .filter((step: object) => runs(step, context))
      .map((step: { uses: string; with: object }) => [
        step.uses.split('@')[0],
        fill(step.with, { ...context, steps: { reports: { outputs: {} } } })
      ]),
    [
      ['actions/checkout', { 'fetch-depth': '1' }],
      ['actions/download-artifact', { name: 'coverage' }],
      ['kirchDev/coverage-report', { reports: 'lcov.info', 'min-patch': '' }]
    ]
  );

  const artifacts = {
    coverage: { 'lcov.info': 'default' },
    'coverage-2': { 'lcov.info': 'named' }
  };
  assert.deepEqual(read(inputs, artifacts), ['default']);
  const named = { artifact: 'coverage-2', reports: 'lcov.info\nother.info' };
  assert.deepEqual(read(named, artifacts), ['named', 'committed']);
  assert.throws(() => read({ ...named, artifact: 'coverage-3' }, artifacts), {
    message: 'Artifact not found: coverage-3'
  });
});

const part = (content: string) => ({ 'lcov.info': content });
const split = (unit: number | '', slow: number | '', pattern?: string) => ({
  'artifact-pattern': pattern ?? `coverage-{unit-${unit},slow-${slow}}`,
  reports: `coverage-unit-${unit}/lcov.info\ncoverage-slow-${slow}/lcov.info\n`
});

test('a split suite reads each report from the artifact its path names', () => {
  const artifacts = {
    'coverage-unit-1': part('unit 1'),
    'coverage-slow-1': part('slow 1')
  };
  const rerun = { ...artifacts, 'coverage-slow-2': part('slow 2') };
  const foreign = { 'coverage-html': { 'coverage-unit-1/lcov.info': 'html' } };
  for (const pattern of [undefined, 'coverage-*']) {
    assert.deepEqual(read(split(1, 1, pattern), artifacts), [
      'unit 1',
      'slow 1'
    ]);
    // Only the failed part ran again, and its first report is still there.
    assert.deepEqual(read(split(1, 2, pattern), { ...rerun, ...foreign }), [
      'unit 1',
      'slow 2'
    ]);
  }
  const { reports } = split(1, 1);
  assert.deepEqual(
    read(
      { ...split(1, 1), reports: reports.replaceAll('\n', ' , ') },
      artifacts
    ),
    ['unit 1', 'slow 1']
  );
});

const unit = { 'coverage-unit-1': part('unit 1') };
const slow = { 'coverage-slow-2': part('slow 2') };
const tooFew = { message: /at least two artifacts/u };
const missing = { code: 'ENOENT' };

test('an old report never stands in for a missing part', () => {
  const both = { ...unit, ...slow };
  const tooDeep = { 'coverage/lcov.info': 'slow 2' };
  const incomplete: [Artifacts, object, object][] = [
    // artifacts, error with the exact pattern, error with coverage-*
    [{}, tooFew, tooFew],
    [unit, tooFew, tooFew],
    [slow, tooFew, tooFew],
    [{ ...unit, 'coverage-slow-1': part('slow 1') }, tooFew, missing],
    [{ ...unit, 'coverage-html': part('html') }, tooFew, missing],
    [{ ...unit, 'coverage-slow-2': { 'maps.tar': '' } }, missing, missing],
    [{ ...unit, 'coverage-slow-2': tooDeep }, missing, missing]
  ];
  for (const [artifacts, exact, broad] of incomplete) {
    assert.throws(() => read(split(1, 2), artifacts, both), exact);
    const inputs = split(1, 2, 'coverage-*');
    assert.throws(() => read(inputs, artifacts, both), broad);
  }
  // A matrix output that never arrived leaves the attempt empty.
  for (const inputs of [split('', 2), split(1, '')])
    assert.throws(() => read(inputs, both), tooFew);
  for (const inputs of [split('', 2, 'coverage-*'), split(1, '', 'coverage-*')])
    assert.throws(() => read(inputs, both), missing);
  // coverage-report itself rejects the empty file, so it has to get there.
  assert.deepEqual(
    read(split(1, 2), { ...unit, 'coverage-slow-2': part('') }),
    ['unit 1', '']
  );
});

test('one artifact never passes for several parts', () => {
  const { reports } = split(1, 2);
  const everything = Object.fromEntries(
    listed(reports).map((path) => [path, 'forged'])
  );
  for (const forged of [everything, { ...everything, ...part('unit 1') }])
    for (const pattern of [undefined, 'coverage-*'])
      assert.throws(
        () => read(split(1, 2, pattern), { 'coverage-unit-1': forged }),
        tooFew
      );
  // With a second artifact the same content stays below the first one's name.
  assert.deepEqual(
    read(split(1, 2), {
      'coverage-unit-1': { ...everything, ...unit['coverage-unit-1'] },
      ...slow
    }),
    ['unit 1', 'slow 2']
  );
});

test('a listed path cannot leave the downloaded artifacts', () => {
  const artifacts = { ...unit, ...slow };
  const inputs = split(1, 2);
  for (const path of [
    '../archives',
    'coverage-unit-1/../../archives',
    '..',
    '.',
    import.meta.filename
  ])
    assert.throws(
      () => read({ ...inputs, reports: `${inputs.reports}${path}` }, artifacts),
      { message: /is not in a downloaded artifact/u },
      path
    );
});

test('only the caller can drop the gate, and nothing skips the report', () => {
  const { report, gate } = jobs;
  assert.equal(report.name, 'Coverage');
  assert.equal(gate.name, 'Gate');
  assert.deepEqual(report.permissions, {
    contents: 'read',
    'pull-requests': 'write',
    checks: 'write'
  });
  const context = (inputs: object) => ({ inputs: withDefaults(inputs) });
  assert.equal(evaluate(gate.if, context({})), true);
  assert.equal(evaluate(gate.if, context({ gate: false })), false);
  assert.equal(report.if, undefined);
  for (const job of [report, ...report.steps])
    assert.equal(job['continue-on-error'], undefined);
});
