import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync('.github/workflows/_publish-npm.yml', 'utf8')
);
const steps = workflow.jobs.publish.steps;
const step = (name: string) => {
  const found = steps.find((item: { name?: string }) => item.name === name);
  assert.ok(found, `Missing step: ${name}`);
  return found;
};
type Reply = { status: number; body?: unknown } | 'offline' | 'invalid JSON';
const ok = (body: unknown): Reply => ({ status: 200, body });
const absent: Reply = { status: 404, body: { error: 'Not found' } };
const packedIntegrity = (root: string) =>
  'sha512-' +
  createHash('sha512')
    .update(readFileSync(join(root, 'package.tgz')))
    .digest('base64');

test('one repository serializes npm writers across callers, branches and release tags', () => {
  assert.deepEqual(workflow.concurrency, {
    group: 'publish-npm-${{ github.repository }}',
    queue: 'max',
    'cancel-in-progress': false
  });
});

test('prereleases fall back to the branch version only when GitHub confirms no stable releases', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'npm prerelease-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"version":"0.0.0"}');
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/sh
    case "$2-$RELEASES" in
      view-stable) echo v1.2.3 ;;
      list-empty) echo 0 ;;
      *) echo private-error-detail >&2; exit 1 ;;
    esac
  `,
    { mode: 0o755 }
  );
  writeFileSync(join(root, 'npm'), '#!/bin/sh\necho "$4"\n', { mode: 0o755 });
  const compute = (releases: string, branch: string) =>
    spawnSync('bash', ['-c', step('Compute prerelease version').run], {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: root + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
        GITHUB_REPOSITORY: 'example/package',
        GITHUB_OUTPUT: join(root, 'output'),
        REF_NAME: branch,
        GITHUB_SHA: 'abcdef0123456789',
        RUN_NUMBER: '10',
        RELEASES: releases
      }
    });
  assert.equal(compute('stable', 'main').stdout, '1.2.4-dev-main.10-abcdef0\n');
  assert.equal(compute('empty', 'dev').stdout, '0.0.1-dev.10-abcdef0\n');
  const failed = compute('offline', 'dev');
  assert.equal(failed.status, 1);
  assert.doesNotMatch(
    failed.stdout + failed.stderr,
    /private-error-detail|0\.0\.1/
  );
});

function fixture(
  t: TestContext,
  name = '@example/package',
  version = '1.2.3',
  tag = 'latest',
  release = 'v' + version
) {
  const root = mkdtempSync(join(tmpdir(), 'npm verification-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'package'));
  writeFileSync(
    join(root, 'package/package.json'),
    JSON.stringify({ name, version })
  );
  execFileSync('tar', ['-czf', 'package.tgz', 'package'], { cwd: root });
  const integrity = packedIntegrity(root);
  const entry = { name, version, dist: { integrity } };
  const published = {
    name,
    versions: { [version]: entry },
    'dist-tags': { [tag]: version }
  };
  const previous = (current: string) =>
    ok({
      name,
      versions: { [current]: { name, version: current } },
      'dist-tags': { [tag]: current }
    });
  const output = join(root, 'output');
  const requests = join(root, 'requests');
  writeFileSync(
    join(root, 'registry.cjs'),
    `
    const replies = JSON.parse(process.env.REPLIES);
    globalThis.setTimeout = (callback) => setImmediate(callback);
    globalThis.fetch = async (url, options) => {
      const assert = require('node:assert/strict');
      require('node:fs').appendFileSync('requests', 'R');
      assert.equal(String(url), process.env.EXPECTED_URL);
      assert.equal(options.method ?? 'GET', 'GET');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(new Headers(options.headers).has('authorization'), false);
      const reply = replies.length > 1 ? replies.shift() : replies[0];
      if (reply === 'offline') throw new Error('private-error-detail');
      if (reply === 'invalid JSON') return new Response('private-error-detail');
      return Response.json(reply.body, { status: reply.status });
    };
  `
  );
  function check(phase: 'before' | 'after', ...replies: Reply[]) {
    writeFileSync(output, '');
    writeFileSync(requests, '');
    const verify = step(
      phase === 'before' ? 'Check npm publication' : 'Verify npm publication'
    );
    const run = spawnSync('bash', ['-eo', 'pipefail', '-c', verify.run], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
      env: {
        PATH: dirname(process.execPath) + ':/usr/bin:/bin',
        RUNNER_TEMP: root,
        GITHUB_OUTPUT: output,
        NODE_OPTIONS: '--require=./registry.cjs',
        EXPECTED_URL:
          'https://registry.npmjs.org/' + name.replaceAll('/', '%2f'),
        REPLIES: JSON.stringify(replies),
        PHASE: verify.env.PHASE,
        RELEASE_TAG: release,
        PACKED_INTEGRITY: phase === 'after' ? integrity : undefined,
        PUBLISH_TAG: tag
      }
    });
    return {
      ...run,
      output: readFileSync(output, 'utf8'),
      reads: readFileSync(requests, 'utf8').length
    };
  }
  const allowed = `publish=true\nintegrity=${integrity}\n`;
  return { check, published, previous, entry, root, allowed };
}

test('a stable publication requires the exact tagged version before reading npm', (t) => {
  const { check } = fixture(t, 'example', '1.2.3', 'latest', 'v1.2.2');
  for (const phase of ['before', 'after'] as const) {
    const result = check(phase, absent);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /stable Git tag/);
    assert.equal(result.reads, 0);
    assert.equal(result.output, '');
  }
});

test('a verified packed archive skips both installing and running the publisher', (t) => {
  const { check, published } = fixture(t);
  const result = check('before', ok(published));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.output, 'publish=false\n');
  for (const name of ['Install bumpthis', 'Publish'])
    assert.equal(step(name).if, "steps.registry.outputs.publish == 'true'");
});

test('only an absent, newer version can advance an existing tag', (t) => {
  const { check, previous, allowed } = fixture(t, 'example', '1.10.0');
  const newer = check('before', previous('1.9.9'));
  assert.equal(newer.status, 0, newer.stdout + newer.stderr);
  assert.equal(newer.output, allowed);
  for (const current of ['1.10.0', '1.11.0', '2.0.0', 'invalid']) {
    const blocked = check('before', previous(current));
    assert.equal(blocked.status, 1, current);
    assert.equal(blocked.output, '');
  }
});

for (const tag of ['dev', 'dev-main']) {
  test(`${tag} compares run numbers within a base and verifies its own tag`, (t) => {
    const { check, previous, published, allowed } = fixture(
      t,
      'example',
      `1.2.4-${tag}.10-1234567`,
      tag
    );
    const newer = check('before', previous(`1.2.4-${tag}.9-7654321`));
    assert.equal(newer.status, 0, newer.stdout + newer.stderr);
    assert.equal(newer.output, allowed);
    for (const current of [
      `1.2.4-${tag}.11-1234567`,
      `1.2.4-${tag}.10-abcdef0`,
      `1.2.5-${tag}.1-abcdef0`
    ]) {
      const stale = check('before', previous(current));
      assert.equal(stale.status, 1, current);
      assert.equal(stale.output, '');
    }
    assert.equal(check('after', ok(published)).status, 0);
    assert.equal(
      check(
        'after',
        ok({
          ...published,
          'dist-tags': { latest: published['dist-tags'][tag] }
        })
      ).status,
      1
    );
  });
}

test('a new channel may start on a package with only a different dist-tag', (t) => {
  const { check, allowed, entry } = fixture(
    t,
    'example',
    '1.2.4-dev.1-abcdef0',
    'dev'
  );
  const stable = ok({
    name: entry.name,
    versions: { '1.2.3': { name: entry.name, version: '1.2.3' } },
    'dist-tags': { latest: '1.2.3' }
  });
  const result = check('before', stable);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.output, allowed);
});

test('a first publish waits for the registry to show both the archive and tag', (t) => {
  const { check, published, allowed } = fixture(t, 'public-example');
  const first = check('before', absent);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.output, allowed);
  const visible = check(
    'after',
    absent,
    ok({ ...published, 'dist-tags': {} }),
    ok(published)
  );
  assert.equal(visible.status, 0, visible.stdout + visible.stderr);
  assert.equal(visible.reads, 3);
  assert.equal(visible.output, '');
});

test('registry errors retry reads only, stay bounded and never print the response', (t) => {
  const { check, published } = fixture(t);
  const outage = { status: 503, body: { error: 'private-error-detail' } };
  for (const phase of ['before', 'after'] as const) {
    const unavailable = check(phase, 'offline', 'invalid JSON', outage);
    assert.equal(unavailable.status, 1);
    assert.equal(unavailable.reads, 5);
    assert.equal(unavailable.output, '');
    assert.doesNotMatch(
      unavailable.stdout + unavailable.stderr,
      /private-error-detail|@example/
    );
    const recovered = check(phase, outage, 'offline', ok(published));
    assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
    assert.equal(recovered.reads, 3);
    assert.doesNotMatch(recovered.output, /publish=true/);
  }
});

test('unexpected responses cannot authorize a first publication', (t) => {
  const { check, published } = fixture(t);
  for (const reply of [
    { status: 404, body: { error: 'private-error-detail' } },
    { status: 403, body: { error: 'Not found' } },
    ok({ ...published, name: 'another' }),
    ok({ ...published, versions: [] }),
    ok({ ...published, versions: {}, 'dist-tags': { latest: '1.0.0' } }),
    ok({ ...published, 'dist-tags': undefined })
  ]) {
    const result = check('before', reply);
    assert.equal(result.status, 1, JSON.stringify(reply));
    assert.equal(result.output, '');
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /private-error-detail|@example/
    );
  }
});

test('a different name, version or archive is a conflict before and after the write', (t) => {
  const { check, published, entry } = fixture(t);
  for (const change of [
    { name: 'another' },
    { version: '1.2.4' },
    { dist: {} },
    { dist: { integrity: 'sha512-different' } }
  ]) {
    const conflict = ok({
      ...published,
      versions: { [entry.version]: { ...entry, ...change } }
    });
    for (const phase of ['before', 'after'] as const) {
      const result = check(phase, conflict, absent);
      assert.equal(result.status, 1, JSON.stringify(change));
      assert.match(result.stderr, /integrity/);
      assert.equal(result.output, '');
    }
  }
});

test('a partial publication can settle but can never become writable', (t) => {
  const { check, published } = fixture(t);
  for (const partial of [
    ok({ ...published, 'dist-tags': {} }),
    ok({ ...published, versions: {} })
  ]) {
    const resumed = check('before', partial, ok(published));
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
    assert.equal(resumed.output, 'publish=false\n');
    const lost = check('before', partial, absent);
    assert.equal(lost.status, 1);
    assert.equal(lost.output, '');
  }
  const missing = check('after', absent);
  assert.equal(missing.status, 1);
  assert.equal(missing.reads, 5);
  assert.equal(missing.output, '');
});

test('a publisher interrupted after upload stays failed and the next run skips the write', (t) => {
  const { check, root, published, allowed } = fixture(t);
  const before = step('Check npm publication');
  const upload = step('Publish');
  const after = step('Verify npm publication');
  assert.equal(before.id, 'registry');
  assert.equal(upload.id, 'upload');
  assert.equal(upload['continue-on-error'], undefined);
  assert.equal(
    after.env.PACKED_INTEGRITY,
    '${{ steps.registry.outputs.integrity }}'
  );
  assert.equal(
    after.if,
    "${{ !cancelled() && (steps.upload.outcome == 'success' || steps.upload.outcome == 'failure') }}"
  );
  assert.ok(steps.indexOf(after) > steps.indexOf(upload));
  for (const phase of [before, after]) {
    assert.equal(phase.env.PUBLISH_TAG, upload.env.PUBLISH_TAG);
    assert.equal(phase.env.NODE_AUTH_TOKEN, undefined);
  }
  writeFileSync(
    join(root, 'bumpthis'),
    '#!/bin/sh\necho accepted > upload\nexit 1\n',
    { mode: 0o755 }
  );
  assert.equal(check('before', absent).output, allowed);
  const failed = spawnSync('/bin/bash', ['-c', upload.run], {
    cwd: root,
    env: { PATH: root, RUNNER_TEMP: root, PUBLISH_TAG: 'latest' },
    encoding: 'utf8'
  });
  assert.equal(failed.status, 1);
  assert.equal(readFileSync(join(root, 'upload'), 'utf8'), 'accepted\n');
  assert.equal(check('after', 'offline', ok(published)).status, 0);
  const rerun = check('before', absent, ok(published));
  assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
  assert.equal(rerun.output, 'publish=false\n');
});

test('verification stays bound to the archive checked before the upload', (t) => {
  const { check, root, published, entry } = fixture(t);
  writeFileSync(join(root, 'package/extra'), 'different archive');
  execFileSync('tar', ['-czf', 'package.tgz', 'package'], { cwd: root });
  entry.dist.integrity = packedIntegrity(root);
  const replaced = check('after', ok(published));
  assert.equal(replaced.status, 1);
  assert.equal(replaced.reads, 0);
});

test('private packages and alternate registries are rejected before any public read', (t) => {
  const { root, check } = fixture(t);
  for (const extra of [
    { private: true },
    { publishConfig: { registry: 'https://private.invalid' } },
    { publishConfig: { access: 'restricted' } },
    { name: 'caller-data?secret' }
  ]) {
    writeFileSync(
      join(root, 'package/package.json'),
      JSON.stringify({
        name: 'private-name',
        version: '1.0.0',
        ...extra
      })
    );
    execFileSync('tar', ['-czf', 'package.tgz', 'package'], { cwd: root });
    const result = check('before', absent);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /public npm/);
    assert.equal(result.reads, 0);
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /private-name|caller-data|secret/
    );
  }
});
