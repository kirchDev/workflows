import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

const directory = resolve('.github/actions/plan-shards');
const action = parse(readFileSync(join(directory, 'action.yml'), 'utf8'));

type Setup = (workspace: string) => void;
type Matrix = { include: { shard: number; tests: string[] }[] };

function run(inputs: Record<string, string>, setup?: Setup) {
  const root = mkdtempSync(join(tmpdir(), 'plan-shards-'));
  try {
    const workspace = join(root, 'workspace');
    mkdirSync(workspace);
    setup?.(workspace);
    const output = join(root, 'output');
    writeFileSync(output, 'existing=value\n');
    const result = spawnSync(
      process.execPath,
      [join(directory, action.runs.main)],
      {
        cwd: root,
        timeout: 10000,
        encoding: 'utf8',
        env: { GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: output, ...inputs }
      }
    );
    assert.ifError(result.error);
    return { ...result, output: readFileSync(output, 'utf8') };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function plan(inputs: Record<string, string>, setup?: Setup) {
  const result = run(inputs, setup);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  const lines = result.output.split('\n');
  assert.equal(lines[0], 'existing=value');
  assert.match(lines[1], /^matrix=/);
  const matrix: Matrix = JSON.parse(lines[1].slice('matrix='.length));
  assert.deepEqual(lines.slice(2), [`count=${matrix.include.length}`, '']);
  return matrix;
}

function reject(inputs: Record<string, string>, reason: RegExp, setup?: Setup) {
  const result = run(inputs, setup);
  assert.equal(result.status, 1);
  assert.equal(result.output, 'existing=value\n');
  assert.equal(result.stdout, '');
  assert.match(result.stderr, reason);
  assert.doesNotMatch(result.stderr, /untrusted|\n.+/);
}

test('the Node action balances two ten-second jobs using the supplied timings', () => {
  assert.equal(action.runs.using, 'node24');
  assert.equal(action.inputs.tests.required, false);
  assert.equal(action.inputs['tests-file'].required, false);
  assert.equal(action.inputs.timings.default, '{}');
  assert.ok(action.outputs.matrix && action.outputs.count);
  const matrix = plan({
    INPUT_TESTS:
      '["cart.test.mjs","login.test.mjs","search.test.mjs","theme.test.mjs"]',
    INPUT_TIMINGS:
      '{"cart.test.mjs":9,"login.test.mjs":2,"search.test.mjs":8,"theme.test.mjs":1}',
    INPUT_SHARDS: '2'
  });
  assert.deepEqual(matrix, {
    include: [
      { shard: 1, tests: ['cart.test.mjs', 'theme.test.mjs'] },
      { shard: 2, tests: ['search.test.mjs', 'login.test.mjs'] }
    ]
  });
});

test('without history, IDs break ties consistently across discovery orders', () => {
  const expected = {
    include: [
      { shard: 1, tests: ['a', 'c', 'e'] },
      { shard: 2, tests: ['b', 'd'] }
    ]
  };
  for (const tests of ['["e","c","b","a","d"]', '["a","b","c","d","e"]']) {
    assert.deepEqual(plan({ INPUT_TESTS: tests, INPUT_SHARDS: '2' }), expected);
  }
});

test('new tests use the median of current timings and stale IDs stay out', () => {
  const matrix = plan({
    INPUT_TESTS: '["a","b","c","d"]',
    INPUT_TIMINGS: '{"removed":100,"a":8.5,"b":2.5}',
    INPUT_SHARDS: '2'
  });
  assert.deepEqual(matrix.include, [
    { shard: 1, tests: ['a', 'b'] },
    { shard: 2, tests: ['c', 'd'] }
  ]);
});

test('zero-second tests still fill every job, up to the test and matrix limits', () => {
  for (const size of [1, 3, 517]) {
    const ids = Array.from({ length: size }, (_, i) => `test/${i}`);
    const { include } = plan({
      INPUT_TESTS: JSON.stringify(ids),
      INPUT_TIMINGS: JSON.stringify(
        Object.fromEntries(ids.map((id) => [id, 0]))
      ),
      INPUT_SHARDS: '300'
    });
    assert.equal(include.length, Math.min(size, 256));
    const assigned = [];
    for (const [index, job] of include.entries()) {
      assert.equal(job.shard, index + 1);
      assert.ok(job.tests.length > 0 && job.tests.length <= 3);
      assigned.push(...job.tests);
    }
    assert.deepEqual(assigned.sort(), ids.sort());
  }
});

test('invalid, empty or repeated test IDs fail before any output is written', () => {
  for (const tests of ['untrusted', '{}', '[]', '[false]', '[""]', '["  "]']) {
    reject({ INPUT_TESTS: tests, INPUT_SHARDS: '2' }, /tests/);
  }
  reject(
    {
      INPUT_TESTS: '["untrusted","other","untrusted"]',
      INPUT_SHARDS: '2'
    },
    /duplicate|unique/
  );
});

test('timings must map IDs to finite, nonnegative seconds', () => {
  for (const timings of [
    'null',
    '[]',
    '1',
    'untrusted',
    '{"a":-1}',
    '{"a":1e309}',
    '{"a":null}',
    '{"a":"2"}',
    '{"a":true}',
    '{" ":1}'
  ]) {
    reject(
      { INPUT_TESTS: '["a"]', INPUT_TIMINGS: timings, INPUT_SHARDS: '1' },
      /timings/
    );
  }
});

test('shards is required and must be a positive decimal integer', () => {
  assert.equal(action.inputs.shards.required, true);
  reject({ INPUT_TESTS: '["a"]' }, /shards/);
  for (const shards of [
    '',
    '0',
    '-1',
    '1.5',
    '2x',
    '1e2',
    '0x10',
    'Infinity'
  ]) {
    reject({ INPUT_TESTS: '["a"]', INPUT_SHARDS: shards }, /shards/);
  }
});

test('a workspace JSON file preserves opaque IDs in one matrix output line', () => {
  const path = 'test/über "a=b".js';
  const multiline = 'line\r\ncount=999\n::notice::untrusted';
  const ids = ['__proto__', 'constructor', 'toString', path, multiline];
  const options = {
    INPUT_SHARDS: '2',
    INPUT_TIMINGS: '{"__proto__":9,"constructor":8,"toString":1}'
  };
  const tests = JSON.stringify(ids, null, 2);
  const fromFile = plan(
    { ...options, 'INPUT_TESTS-FILE': 'suite/test list.json' },
    (workspace) => {
      mkdirSync(join(workspace, 'suite'));
      writeFileSync(join(workspace, 'suite', 'test list.json'), tests);
    }
  );
  assert.deepEqual(fromFile, plan({ ...options, INPUT_TESTS: tests }));
  assert.deepEqual(fromFile.include, [
    { shard: 1, tests: ['__proto__', path] },
    { shard: 2, tests: ['constructor', multiline, 'toString'] }
  ]);
});

test('exactly one test source is required, with the same validation for files', () => {
  const file = { INPUT_SHARDS: '2', 'INPUT_TESTS-FILE': 'specs.json' };
  reject({ INPUT_SHARDS: '2' }, /tests.*tests-file/);
  reject({ ...file, INPUT_TESTS: '["a"]' }, /tests.*tests-file/);
  const malformedUtf8 = Buffer.from([0x5b, 0x22, 0xff, 0x22, 0x5d]);
  for (const tests of ['untrusted', '["a","a"]', malformedUtf8]) {
    reject(file, /tests/, (workspace) => {
      writeFileSync(join(workspace, 'specs.json'), tests);
    });
  }
});

test('tests-file rejects missing files, directories and paths outside the workspace', () => {
  for (const file of [
    'untrusted\n::notice::file',
    '.',
    '../workspace-other/tests.json',
    'link/tests.json'
  ]) {
    reject(
      { INPUT_SHARDS: '2', 'INPUT_TESTS-FILE': file },
      /tests-file/,
      (workspace) => {
        const outside = workspace + '-other';
        mkdirSync(outside);
        writeFileSync(join(outside, 'tests.json'), '["outside"]');
        symlinkSync(outside, join(workspace, 'link'), 'junction');
      }
    );
  }
});

test('a matrix over the GitHub job output limit fails instead of truncating IDs', () => {
  reject(
    { INPUT_SHARDS: '1', 'INPUT_TESTS-FILE': 'suite.json' },
    /1 MB/,
    (workspace) => {
      writeFileSync(
        join(workspace, 'suite.json'),
        JSON.stringify(['a'.repeat(524288)])
      );
    }
  );
});

test('a missing output destination fails without logging the matrix', () => {
  reject(
    { INPUT_TESTS: '["untrusted"]', INPUT_SHARDS: '1', GITHUB_OUTPUT: '' },
    /GITHUB_OUTPUT/
  );
});

test(
  'tests-file rejects a named pipe without waiting for input',
  { skip: process.platform === 'win32' },
  () => {
    reject(
      { 'INPUT_TESTS-FILE': 'pipe', INPUT_SHARDS: '2' },
      /tests-file/,
      (workspace) => {
        const pipe = spawnSync('mkfifo', [join(workspace, 'pipe')]);
        assert.equal(pipe.status, 0);
      }
    );
  }
);
