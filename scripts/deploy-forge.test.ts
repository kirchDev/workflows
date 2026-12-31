import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

const body = parse(readFileSync('.github/workflows/_deploy-forge.yml', 'utf8'));
const validate = body.jobs['validate-secrets'];
const deploy = body.jobs.deploy;

test('Forge only enters the environment after selecting the revision and validating secrets', () => {
  assert.deepEqual(body.concurrency, {
    group: 'deploy-forge-${{ inputs.environment }}',
    queue: 'max',
    'cancel-in-progress': false
  });
  assert.equal(validate.environment, undefined);
  assert.match(validate.if, /github.event_name == 'push'/);
  assert.doesNotMatch(validate.if, /pull_request/);
  assert.equal(validate.steps[1].if, "steps.revision.outputs.deploy == 'true'");
  assert.equal(
    deploy.if,
    "needs.validate-secrets.outputs.deploy == 'true' && needs.validate-secrets.outputs.valid == 'true'"
  );
  assert.deepEqual(deploy.permissions, {});
  assert.equal(
    deploy.steps.some((step: { uses?: string }) =>
      step.uses?.startsWith('actions/checkout@')
    ),
    false
  );
});

test('superseded branch requests skip before deployment while releases and migrations stay queued', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'forge-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/bash
    set -eu
    [[ "$1" == api && "$2" == repos/org/repo/commits/refs%2Fheads%2Fdev%2Fpreview ]]
    [[ -n "$CURRENT" ]]
    echo "$CURRENT"
  `,
    { mode: 0o755 }
  );
  const sha = 'a'.repeat(40);
  function choose(current: string, extra: NodeJS.ProcessEnv = {}) {
    const output = join(root, 'output');
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-c', validate.steps[0].run], {
      env: {
        PATH: root + ':/usr/bin:/bin',
        RELEASE_TAG: '',
        EVERY_REVISION: 'false',
        GITHUB_SHA: sha,
        GITHUB_REPOSITORY: 'org/repo',
        GITHUB_REF: 'refs/heads/dev/preview',
        GITHUB_STEP_SUMMARY: join(root, 'summary'),
        GITHUB_OUTPUT: output,
        CURRENT: current,
        ...extra
      },
      encoding: 'utf8'
    });
    return [result.status, readFileSync(output, 'utf8').trim()];
  }
  assert.deepEqual(choose(sha), [0, 'deploy=true']);
  assert.deepEqual(choose('b'.repeat(40)), [0, 'deploy=false']);
  assert.deepEqual(choose(''), [1, '']);
  assert.deepEqual(choose('null'), [1, '']);
  assert.deepEqual(choose('', { EVERY_REVISION: 'true' }), [0, 'deploy=true']);
  assert.deepEqual(choose('', { RELEASE_TAG: 'v1.2.3' }), [0, 'deploy=true']);
  assert.deepEqual(choose('', { GITHUB_REF: 'refs/tags/v1.2.3' }), [
    0,
    'deploy=true'
  ]);
});

test('the Forge CLI must report success and a failed switch prevents deployment', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'forge-deployment-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = join(root, 'calls');
  assert.doesNotMatch(deploy.steps[1].run, /GITHUB_PATH/);
  const bin = join(root, 'forge-cli/vendor/bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'forge'),
    `#!/bin/bash
    echo "$*" >> "$CALLS"
    if [[ "$1" == "$FAIL" ]]; then exit 17; fi
  `,
    { mode: 0o755 }
  );
  const run = (fail: string) => {
    writeFileSync(calls, '');
    const result = spawnSync('bash', ['-c', deploy.steps[2].run], {
      env: {
        PATH: '/usr/bin:/bin',
        RUNNER_TEMP: root,
        CALLS: calls,
        FAIL: fail,
        DEPLOY_ORGANIZATION: 'test org',
        DEPLOY_SERVER: 'test server',
        DEPLOY_SITE: 'example.invalid',
        RELEASE_TAG: '',
        ENVIRONMENT_LABEL: 'test'
      },
      encoding: 'utf8'
    });
    assert.doesNotMatch(result.stdout, /test org|test server|example.invalid/);
    return [result.status, readFileSync(calls, 'utf8').trim().split('\n')];
  };
  const expected = [
    'organization:switch test org',
    'server:switch test server',
    'deploy example.invalid --interval=2 --timeout=900'
  ];
  assert.deepEqual(run('organization:switch'), [17, expected.slice(0, 1)]);
  assert.deepEqual(run('server:switch'), [17, expected.slice(0, 2)]);
  assert.deepEqual(run('deploy'), [17, expected]);
  assert.deepEqual(run(''), [0, expected]);
});
