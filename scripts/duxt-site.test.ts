import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync('.github/workflows/_build-duxt-site.yml', 'utf8')
);
const steps = workflow.jobs.build.steps;
const generate = steps.find(
  (step: { name?: string }) => step.name === 'Generate and check pages'
).run;

function build(event: string, env: Record<string, string> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'duxt-site-'));
  try {
    cpSync('fixtures/duxt/apps/www/generate.mjs', join(cwd, 'generate.mjs'));
    writeFileSync(
      join(cwd, 'pnpm'),
      '#!/bin/sh\ntest "$1" = generate && exec node generate.mjs\n',
      { mode: 0o755 }
    );
    return spawnSync('bash', ['-c', generate], {
      cwd,
      env: {
        ...process.env,
        PATH: `${cwd}:${process.env.PATH}`,
        GITHUB_EVENT_NAME: event,
        CHECK_PUBLISHED: 'true',
        ...env
      },
      encoding: 'utf8'
    });
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

test('PRs check checkout and published lines independently', () => {
  const pr = build('pull_request');
  assert.equal(pr.status, 0, pr.stderr);
  assert.equal(pr.stdout, 'Generated checkout\nGenerated releases\n');
  const playground = build('pull_request', { CHECK_PUBLISHED: 'false' });
  assert.equal(playground.status, 0, playground.stderr);
  assert.equal(playground.stdout, 'Generated checkout\n');
  const production = build('push');
  assert.equal(production.status, 0, production.stderr);
  assert.equal(production.stdout, 'Generated releases\n');
});

test('broken links or an empty second build fail before upload', () => {
  for (const source of ['checkout', 'releases']) {
    const broken = build('pull_request', { BROKEN_SOURCE: source });
    assert.notEqual(broken.status, 0);
    assert.match(broken.stderr, /\/missing/);
  }
  const empty = build('pull_request', { EMPTY_SOURCE: 'releases' });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stdout, /empty site index for releases/);
  const production = build('push', { BROKEN_SOURCE: 'releases' });
  assert.notEqual(production.status, 0);
  assert.match(production.stderr, /\/missing/);
});

test('only production exports the full site without any deployment credentials', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.on.workflow_call.secrets, undefined);
  assert.deepEqual(Object.keys(workflow.jobs), ['build']);
  assert.equal(steps[0].with['fetch-depth'], 0);
  assert.equal(steps[0].with['persist-credentials'], false);
  assert.equal(
    steps.at(-2).if,
    "github.event_name != 'pull_request' && github.ref == 'refs/heads/main'"
  );
  const upload = steps.at(-1);
  assert.equal(upload.if, "steps.site.outputs.artifact != ''");
  assert.equal(upload.with['include-hidden-files'], true);
  assert.equal(upload.with['if-no-files-found'], 'error');
});
