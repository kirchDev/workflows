import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
  const [, checkout, verify, action, caller] = job.steps;
  assert.deepEqual(checkout.with, {
    repository: job.steps[0].env.SOURCE_REPO,
    ref: job.steps[0].env.SOURCE_SHA,
    path: 'workflow-source',
    'persist-credentials': false,
    'sparse-checkout': '.github/actions/setup-node-pnpm'
  });
  assert.match(verify.run, /git -C workflow-source rev-parse HEAD.*SOURCE_SHA/);
  assert.equal(
    action.uses,
    './workflow-source/.github/actions/setup-node-pnpm'
  );
  assert.match(caller.run, /git rev-parse HEAD.*GITHUB_SHA/);
  assert.equal(setup.runs.steps[0].with['persist-credentials'], false);
  assert.equal(
    setup.runs.steps[2].with['cache-dependency-path'],
    '**/pnpm-lock.yaml'
  );
});
