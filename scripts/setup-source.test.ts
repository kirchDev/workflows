import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.match(
    verify.run,
    /repos\/kirchDev\/workflows\/contents\/\$file\?ref=\$SOURCE_SHA/
  );
  assert.match(verify.run, /git hash-object --no-filters/);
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
    [[ "$1" == api && "$2" == "repos/kirchDev/workflows/contents/.github/actions/setup-node-pnpm/action.yml?ref=$SOURCE_SHA" ]]
    echo "$RESPONSE"
  `,
    { mode: 0o755 }
  );
  const fetch = (fields: object) => {
    const cwd = mkdtempSync(join(root, 'run-'));
    const result = spawnSync('bash', ['-c', job.steps[1].run], {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: root + ':/usr/bin:/bin',
        SOURCE_SHA: 'f'.repeat(40),
        RESPONSE: JSON.stringify({
          type: 'file',
          encoding: 'base64',
          path: file,
          sha,
          content: content.toString('base64'),
          ...fields
        })
      }
    });
    if (result.status === 0)
      assert.deepEqual(
        readFileSync(join(cwd, 'workflow-source', file)),
        content
      );
    return result.status;
  };
  assert.equal(fetch({}), 0);
  for (const fields of [
    { type: 'symlink' },
    { sha: 'b'.repeat(40) },
    { path: 'other.yml' },
    { encoding: 'none' },
    { content: 'YQ==' },
    { content: null }
  ])
    assert.notEqual(fetch(fields), 0);
});
