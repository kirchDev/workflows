import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';

type Files = Record<string, string>;
type Inputs = Record<string, string>;
type Artifacts = Record<string, Files>;

const { on, jobs } = parse(
  readFileSync('.github/workflows/_coverage.yml', 'utf8')
);

function withDefaults(inputs: object) {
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
function evaluate(expression: unknown, inputs: object) {
  const source = String(expression)
    .replace(/^\$\{\{|\}\}$/gu, '')
    .replace(/inputs\.([\w-]+)/gu, "inputs['$1']");
  return runInNewContext(source, { inputs, cancelled: () => false });
}

function write(root: string, files: Files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function runStep(script: string, cwd: string, workspace: string) {
  const env = { PATH: process.env.PATH, GITHUB_WORKSPACE: workspace };
  const run = spawnSync('bash', ['-ec', script], { cwd, env });
  assert.equal(run.status, 0, String(run.stderr));
}

// As in actions/download-artifact v8.0.2: a name wins over a pattern and has to
// exist, a pattern may match nothing, and a single match gets no directory.
function download(root: string, options: Inputs, artifacts: Artifacts) {
  const { name, pattern = '', ...others } = options;
  assert.deepEqual(others, {}, 'the stand-in does not know these inputs');
  const matches = Object.keys(artifacts).filter((artifact) =>
    name ? artifact === name : matchesGlob(artifact, pattern)
  );
  if (name && !matches.length) throw new Error(`Artifact not found: ${name}`);
  for (const artifact of matches)
    write(join(root, matches.length > 1 ? artifact : ''), artifacts[artifact]!);
}

// Runs the steps of the report job and returns the reports that
// coverage-report reads. A reused runner has left an old report under every
// expected path, and the repository has committed one there as well.
function read(inputs: Inputs, artifacts: Artifacts): string[] {
  const values = withDefaults(inputs);
  const listed = (reports: string) =>
    reports
      .split(/[\n,]/u)
      .map((path) => path.trim())
      .filter(Boolean);
  const old = (content: string) =>
    Object.fromEntries(listed(values.reports).map((path) => [path, content]));
  const root = mkdtempSync(join(tmpdir(), 'coverage-'));
  try {
    write(root, old('left behind'));
    for (const step of jobs.report.steps) {
      if (step.if !== undefined && !evaluate(step.if, values)) continue;
      if (step.run) {
        runStep(step.run, root, root);
        continue;
      }
      const options = Object.fromEntries(
        Object.entries(step.with).map(([name, value]) => [
          name,
          evaluate(value, values)
        ])
      );
      const action = step.uses.split('@')[0];
      if (action === 'actions/checkout') {
        for (const entry of readdirSync(root))
          rmSync(join(root, entry), { recursive: true });
        write(root, old('committed'));
      } else if (action === 'actions/download-artifact') {
        download(root, options, artifacts);
      } else {
        assert.equal(action, 'kirchDev/coverage-report');
        return listed(options.reports).map((path) =>
          readFileSync(join(root, path), 'utf8')
        );
      }
    }
    throw new Error('the job never reads a report');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a single artifact is read next to the checkout, as before', () => {
  const artifacts = {
    coverage: { 'lcov.info': 'default' },
    'coverage-2': { 'lcov.info': 'named' }
  };
  assert.deepEqual(read({ reports: 'lcov.info' }, artifacts), ['default']);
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

test('an old report never stands in for a missing part', () => {
  const unit = { 'coverage-unit-1': part('unit 1') };
  const slow = { 'coverage-slow-2': part('slow 2') };
  const incomplete: Record<string, Artifacts> = {
    'no part': {},
    'only the first part': unit,
    'only the second part': slow,
    'an older attempt': { ...unit, 'coverage-slow-1': part('slow 1') },
    'another artifact': { ...unit, 'coverage-html': part('html') },
    'no report inside': { ...unit, 'coverage-slow-2': { 'maps.tar': '' } },
    'one directory too deep': {
      ...unit,
      'coverage-slow-2': { 'coverage/lcov.info': 'slow 2' }
    }
  };
  for (const pattern of [undefined, 'coverage-*']) {
    for (const [name, artifacts] of Object.entries(incomplete))
      assert.throws(
        () => read(split(1, 2, pattern), artifacts),
        { code: 'ENOENT' },
        `${name} with ${pattern}`
      );
    // A matrix output that never arrived leaves the attempt empty.
    for (const inputs of [split('', 2, pattern), split(1, '', pattern)])
      assert.throws(() => read(inputs, { ...unit, ...slow }), {
        code: 'ENOENT'
      });
    // coverage-report itself rejects the empty file, so it has to get there.
    assert.deepEqual(
      read(split(1, 2, pattern), { ...unit, 'coverage-slow-2': part('') }),
      ['unit 1', '']
    );
  }
});

test('the job empties only its workspace and stops without one', () => {
  const { run } = jobs.report.steps.find((step: { run?: string }) => step.run);
  const root = mkdtempSync(join(tmpdir(), 'coverage-'));
  try {
    write(root, { 'other/file': '', 'work/.git/config': '', 'work/a/b': '' });
    const cwd = join(root, 'other');
    runStep(run, cwd, join(root, 'work'));
    assert.deepEqual(readdirSync(root, { recursive: true }).sort(), [
      'other',
      'other/file',
      'work'
    ]);
    // Without a PATH no command can run, so a missing guard deletes nothing.
    for (const env of [{ PATH: '' }, { PATH: '', GITHUB_WORKSPACE: '' }]) {
      const stopped = spawnSync('/bin/bash', ['-ec', run], { cwd, env });
      assert.notEqual(stopped.status, 0);
      assert.match(String(stopped.stderr), /GITHUB_WORKSPACE/u);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
  assert.equal(evaluate(gate.if, withDefaults({})), true);
  assert.equal(evaluate(gate.if, withDefaults({ gate: false })), false);
  assert.equal(report.if, undefined);
  for (const job of [report, ...report.steps])
    assert.equal(job['continue-on-error'], undefined);
});
