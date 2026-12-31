import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

function workflow(name: string) {
  return parse(readFileSync(`.github/workflows/_ci-${name}.yml`, 'utf8'));
}

const node = workflow('node');
const notDraft =
  "github.event_name != 'pull_request' || github.event.pull_request.draft == false";

type Gate = {
  needs: string[];
  steps: { run: string; env: Record<string, string> }[];
};
type Values = Record<string, string | boolean>;
type Results = Record<string, string>;

// Supply the expression values GitHub would put in each step's environment.
// Run the actual shell checks in order, stopping at the first failed step.
function checkGate(
  gate: Gate,
  values: Values,
  results: Results,
  error?: string
) {
  const context: Values = {
    ...values,
    "join(needs.*.result, ' ')": Object.values(results).join(' ')
  };
  for (const id of gate.needs) {
    // Missing result properties resolve to the empty string in expressions.
    context[`needs.${id}.result`] = results[id] ?? '';
  }
  for (const step of gate.steps) {
    const env = { ...process.env };
    for (const [key, expression] of Object.entries(step.env)) {
      const ref = expression.match(/^\$\{\{ (.+) \}\}$/)?.[1];
      assert.ok(ref && Object.hasOwn(context, ref), expression);
      env[key] = String(context[ref]);
    }
    const run = spawnSync('bash', ['-ec', step.run], { env, encoding: 'utf8' });
    if (run.status === 0) continue;
    assert.equal(run.status, 1, run.stderr);
    assert.ok(error, run.stdout + run.stderr);
    assert.match(run.stdout, /::error::/);
    assert.ok(run.stdout.includes(error), run.stdout);
    return;
  }
  assert.equal(error, undefined, `Gate accepted ${JSON.stringify(results)}`);
}

function verifyResults(gate: Gate, values: Values, expected: Results) {
  assert.deepEqual([...gate.needs].sort(), Object.keys(expected).sort());
  checkGate(gate, values, expected);
  for (const [id, status] of Object.entries(expected)) {
    const missing = { ...expected };
    delete missing[id];
    checkGate(gate, values, missing, id);
    for (const result of ['failure', 'cancelled', 'unknown']) {
      checkGate(gate, values, { ...expected, [id]: result }, result);
    }
    if (status === 'success') {
      checkGate(gate, values, { ...expected, [id]: 'skipped' }, id);
    } else {
      checkGate(gate, values, { ...expected, [id]: 'success' });
    }
  }
}

test('body gates wait for every job and let independent matrix entries finish', () => {
  for (const name of ['node', 'laravel', 'rust', 'lighthouse']) {
    const { gate, ...jobs } = workflow(name).jobs;
    assert.equal(gate.name, 'Gate');
    assert.deepEqual([...gate.needs].sort(), Object.keys(jobs).sort());
    assert.equal(
      gate.if,
      name === 'rust'
        ? '${{ !cancelled() && inputs.gate }}'
        : '${{ !cancelled() }}'
    );
    assert.equal(gate['runs-on'], '${{ inputs.runner }}');
    assert.deepEqual(gate.permissions, {});
    for (const step of gate.steps) {
      assert.equal(step.if, undefined);
      assert.equal(step['continue-on-error'], undefined);
    }
    for (const id of gate.needs) {
      const job = jobs[id];
      assert.equal(job['continue-on-error'], undefined);
      if (job.strategy?.matrix) assert.equal(job.strategy['fail-fast'], false);
    }
  }
});

function resolveScripts(manifest?: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-node-'));
  try {
    if (manifest !== undefined)
      writeFileSync(join(cwd, 'package.json'), manifest);
    const output = join(cwd, 'output');
    writeFileSync(output, '');
    const step = node.jobs.resolve.steps.find(
      (step: { id?: string }) => step.id === 'has'
    );
    const run = spawnSync('bash', ['-ec', step.run], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_OUTPUT: output }
    });
    return { ...run, output: readFileSync(output, 'utf8') };
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

test('Node cannot turn an unreadable or malformed package into three allowed skips', () => {
  for (const manifest of [
    undefined,
    '{',
    'null',
    '[]',
    '"package"',
    '{"scripts":null}',
    '{"scripts":[]}',
    '{"scripts":"test"}',
    '{"scripts":{"test":false}}',
    '{"scripts":{"typecheck":"tsc","build":" "}}'
  ]) {
    const run = resolveScripts(manifest);
    assert.notEqual(run.status, 0, String(manifest));
    assert.equal(run.output, '', String(manifest));
  }
});

test('Node requires the resolver and precisely the scripts it found', () => {
  const { jobs } = node;
  for (const [manifest, required] of [
    ['{}', []],
    ['{"scripts":{"test":"vitest"}}', ['test']],
    ['{"scripts":{"typecheck":"tsc","build":"vite"}}', ['typecheck', 'build']]
  ] as const) {
    const run = resolveScripts(manifest);
    assert.equal(run.status, 0, run.stderr);
    const outputs = Object.fromEntries(
      run.output
        .trim()
        .split('\n')
        .map((line) => line.split('='))
    );
    const values: Values = { [notDraft]: true };
    const expected: Results = { resolve: 'success' };
    const tasks = ['typecheck', 'test', 'build'];
    for (const task of tasks) {
      const present = required.some((name) => name === task);
      assert.equal(outputs[task], String(present));
      assert.equal(
        jobs.resolve.outputs[task],
        '${{ steps.has.outputs.' + task + ' }}'
      );
      const ref = `needs.resolve.outputs.${task}`;
      assert.equal(jobs[task].if, `${ref} == 'true'`);
      values[ref] = outputs[task];
      expected[task] = present ? 'success' : 'skipped';
    }
    verifyResults(jobs.gate, values, expected);
    for (const task of tasks) {
      for (const invalid of ['', 'maybe']) {
        const bad = { ...values, [`needs.resolve.outputs.${task}`]: invalid };
        checkGate(jobs.gate, bad, expected, task);
      }
    }
  }
});

test('only draft pull requests may skip the Node resolver and omit its outputs', () => {
  const { gate } = node.jobs;
  const values = {
    [notDraft]: false,
    'needs.resolve.outputs.typecheck': '',
    'needs.resolve.outputs.test': '',
    'needs.resolve.outputs.build': ''
  };
  const skipped = {
    resolve: 'skipped',
    typecheck: 'skipped',
    test: 'skipped',
    build: 'skipped'
  };
  assert.equal(node.jobs.resolve.if, notDraft);
  checkGate(gate, values, skipped);
  checkGate(gate, { ...values, [notDraft]: true }, skipped, 'resolve');
  checkGate(gate, values, { ...skipped, resolve: '' }, 'resolve');
  checkGate(gate, values, { ...skipped, build: '' }, 'build');
  checkGate(gate, values, { ...skipped, test: 'failure' }, 'failure');
});

test('Laravel requires Pest, PostgreSQL, PCOV and Pint plus each enabled check', () => {
  const { jobs } = workflow('laravel');
  const analysis = "inputs.static-analysis-script != ''";
  assert.equal(jobs['test-mysql'].if, 'inputs.mysql');
  assert.equal(jobs['test-mariadb'].if, 'inputs.mariadb');
  assert.equal(jobs['static-analysis'].if, analysis);
  for (const [mysql, mariadb, analyse] of [
    [false, false, true],
    [true, false, false],
    [false, true, false],
    [true, true, true]
  ]) {
    verifyResults(
      jobs.gate,
      {
        'inputs.mysql': mysql,
        'inputs.mariadb': mariadb,
        [analysis]: analyse
      },
      {
        test: 'success',
        'test-pgsql': 'success',
        'test-mysql': mysql ? 'success' : 'skipped',
        'test-mariadb': mariadb ? 'success' : 'skipped',
        coverage: 'success',
        'static-analysis': analyse ? 'success' : 'skipped',
        lint: 'success'
      }
    );
  }
});

test('Rust requires cargo deny independently of the draft-only build skip', () => {
  const { jobs } = workflow('rust');
  assert.equal(jobs.deny.if, 'inputs.cargo-deny');
  assert.equal(jobs.build.if, notDraft);
  for (const deny of [false, true]) {
    for (const build of [false, true]) {
      verifyResults(
        jobs.gate,
        {
          'inputs.cargo-deny': deny,
          [notDraft]: build
        },
        {
          deny: deny ? 'success' : 'skipped',
          build: build ? 'success' : 'skipped'
        }
      );
    }
  }
});

test('Lighthouse requires planning and audits, plus a summary when both report inputs are set', () => {
  const { jobs } = workflow('lighthouse');
  const summary = "inputs.merge-command != '' && inputs.report-path != ''";
  assert.equal(jobs.summary.if, `always() && ${summary}`);
  for (const enabled of [false, true]) {
    verifyResults(
      jobs.gate,
      { [summary]: enabled },
      {
        targets: 'success',
        audit: 'success',
        summary: enabled ? 'success' : 'skipped'
      }
    );
  }
});
