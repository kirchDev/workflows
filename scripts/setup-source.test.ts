import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { parse } from 'yaml';

const probe = parse(
  readFileSync('.github/workflows/_test-setup-source.yml', 'utf8')
);
const setup = parse(
  readFileSync('.github/actions/setup-node-pnpm/action.yml', 'utf8')
);
const job = probe.jobs.setup;

test('only an external caller with a resolved source revision can start the probe', () => {
  const valid = {
    SOURCE_REPO: 'kirchDev/workflows',
    SOURCE_SHA: 'b'.repeat(40),
    GITHUB_REPOSITORY: 'kirchDev/forgemap'
  };
  const guard = (overrides: NodeJS.ProcessEnv) =>
    spawnSync('bash', ['-c', job.steps[0].run], {
      env: { ...valid, ...overrides }
    }).status;
  assert.equal(guard({}), 0);
  for (const values of [
    { SOURCE_REPO: 'other/workflows' },
    { GITHUB_REPOSITORY: 'kirchdev/workflows' },
    { SOURCE_SHA: 'dev' },
    { SOURCE_SHA: '' },
    { SOURCE_SHA: 'a'.repeat(41) }
  ])
    assert.notEqual(guard(values), 0);
});

test('the setup probe resolves the workflow action independently of the caller checkout', () => {
  assert.deepEqual(probe.permissions, { contents: 'read' });
  assert.equal(job['runs-on'], '${{ inputs.runner }}');
  assert.match(
    job.steps[0].env.SOURCE_REPO,
    /fromJSON\(toJSON\(job\)\)\.workflow_repository/
  );
  assert.match(
    job.steps[0].env.SOURCE_SHA,
    /fromJSON\(toJSON\(job\)\)\.workflow_sha/
  );
  const [, verify, action, caller] = job.steps;
  assert.equal(verify.env.SOURCE_SHA, job.steps[0].env.SOURCE_SHA);
  assert.ok(
    verify.run.includes(
      'repos/kirchDev/workflows/git/trees/$SOURCE_SHA?recursive=1'
    )
  );
  assert.equal(action.uses, '$/.github/actions/setup-node-pnpm');
  assert.equal(action.env.EXPECTED_BLOB, '${{ steps.source.outputs.blob }}');
  assert.equal(verify.id, 'source');
  assert.equal(action.env.GH_TOKEN, undefined);
  const rules = parse(readFileSync('.github/actionlint.yaml', 'utf8')).paths[
    '.github/workflows/_test-setup-source.yml'
  ].ignore;
  assert.equal(rules.length, 1);
  const pattern = new RegExp(rules[0]);
  assert.match(
    'specifying action "$/.github/actions/setup-node-pnpm" in invalid format because ref is missing.',
    pattern
  );
  assert.doesNotMatch(
    'specifying action "other/actions/setup-node-pnpm" in invalid format because ref is missing.',
    pattern
  );
  assert.match(caller.run, /git rev-parse HEAD.*GITHUB_SHA/);
  assert.equal(setup.runs.steps[0].with['persist-credentials'], false);
  assert.equal(
    setup.runs.steps[2].with['cache-dependency-path'],
    '**/pnpm-lock.yaml'
  );
});

test('a body takes only composite actions from its own revision and pins everything else', () => {
  type Step = { uses?: string };
  const read = (path: string) => parse(readFileSync(path, 'utf8'));
  const composites = new Map<string, Step[]>();
  for (const name of readdirSync('.github/actions')) {
    const path = `.github/actions/${name}`;
    const { runs } = read(`${path}/action.yml`);
    if (runs.using === 'composite') composites.set(`$/${path}`, runs.steps);
  }
  // `./` reads the caller's checkout. A SHA of this repository would be a
  // second revision to audit next to the caller's pin (ADR-0016).
  const allowed = (uses: string) =>
    composites.has(uses) ||
    (/^[\w-]+\/[\w./-]+@[0-9a-f]{40}$/.test(uses) &&
      !/^kirchDev\/workflows[/@]/i.test(uses));
  const check = (source: string, steps: Step[]) => {
    for (const { uses } of steps)
      assert.ok(uses === undefined || allowed(uses), `${source}: ${uses}`);
  };

  for (const [action, steps] of composites) check(action, steps);
  for (const file of readdirSync('.github/workflows')) {
    if (!file.startsWith('_')) continue;
    const jobs: Record<string, Step & { steps: Step[] }> = read(
      `.github/workflows/${file}`
    ).jobs;
    for (const [id, { uses, steps }] of Object.entries(jobs)) {
      // The caller composes the jobs, so a body cannot nest another one.
      assert.equal(uses, undefined, `${file}: ${id}`);
      check(`${file}: ${id}`, steps);
    }
  }

  const sha = 'a'.repeat(40);
  for (const uses of [
    './.github/actions/setup-node-pnpm',
    '$/.github/actions/missing',
    '$/.github/actions/ci-gate', // JavaScript, not composite
    `$/.github/actions/setup-node-pnpm@${sha}`,
    '$/.github/workflows/_ci-check.yml',
    `kirchDev/workflows/.github/actions/setup-node-pnpm@${sha}`,
    'actions/checkout@v7',
    `actions/checkout@${sha.slice(1)}`
  ])
    assert.ok(!allowed(uses), uses);
});

test('only the single matching blob at the pinned workflow revision may execute', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'setup-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = '.github/actions/setup-node-pnpm/action.yml';
  const content = readFileSync(file);
  const sha = spawnSync('git', ['hash-object', '--stdin'], {
    input: content,
    encoding: 'utf8'
  }).stdout.trim();
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/bash
    set -eu
    [[ "$1" == api && "$2" == "repos/kirchDev/workflows/git/trees/$SOURCE_SHA?recursive=1" ]]
    echo "$RESPONSE"
  `,
    { mode: 0o755 }
  );
  const output = join(root, 'output');
  const env = {
    PATH: root + ':/usr/bin:/bin',
    SOURCE_SHA: 'f'.repeat(40),
    GITHUB_OUTPUT: output
  };
  const lookup = (response: string) =>
    spawnSync('bash', ['-c', job.steps[1].run], {
      cwd: root,
      env: { ...env, RESPONSE: response }
    }).status;
  assert.equal(lookup(sha), 0);
  assert.equal(readFileSync(output, 'utf8').trim(), 'blob=' + sha);
  for (const invalid of ['', 'dev', sha + '\n' + sha, 'a'.repeat(41)])
    assert.notEqual(lookup(invalid), 0);
  writeFileSync(join(root, 'action.yml'), content);
  writeFileSync(
    join(root, 'pnpm'),
    '#!/bin/bash\n[[ "$*" == "install --frozen-lockfile --ignore-scripts" ]]\n',
    { mode: 0o755 }
  );
  const verify = (expected: string) =>
    spawnSync('bash', ['-c', job.steps[2].with.install], {
      cwd: root,
      env: { ...env, EXPECTED_BLOB: expected, GITHUB_ACTION_PATH: root }
    }).status;
  assert.equal(verify(sha), 0);
  assert.notEqual(verify('a'.repeat(40)), 0);
  writeFileSync(join(root, 'action.yml'), 'changed');
  assert.notEqual(verify(sha), 0);
});
