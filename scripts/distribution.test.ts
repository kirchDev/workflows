import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

const workflow = (name: string) =>
  parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8'));
const install = workflow('_test-cli-distribution').jobs.install;
const probe = install.steps
  .at(-1)
  .run.split('\nPY\n')[0]
  .split('\n')
  .slice(1)
  .join('\n');

test('distribution runs only after a complete build and matching package set', () => {
  const caller = workflow('ci').jobs;
  assert.equal(caller.package.needs, 'build');
  assert.deepEqual(caller.distribution.needs, ['build', 'package']);
  assert.deepEqual(
    install.strategy.matrix,
    workflow('_build-rust-cli').jobs.build.strategy.matrix
  );
  const root = mkdtempSync(join(tmpdir(), 'distribution-'));
  try {
    const target = 'x86_64-unknown-linux-musl';
    const revision = 'a'.repeat(40);
    const archive = `probe-${target}.tar.gz`;
    const run = () =>
      spawnSync('python3', ['-c', probe], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          BINARY: 'probe',
          TARGET: target,
          VERSION: '1.2.3',
          PREFIX: 'v',
          REVISION: revision
        }
      });
    const release = join(root, 'release');
    mkdirSync(release);
    const incomplete = spawnSync(
      'python3',
      ['fixtures/rust-cli/package.py', release, join(root, 'dist'), revision],
      { encoding: 'utf8' }
    );
    assert.match(incomplete.stderr, /complete probe build matrix/);
    mkdirSync(join(root, 'packages'));
    const report = join(release, `probe-${target}.json`);
    writeFileSync(report, JSON.stringify({ target, revision: 'other' }));
    assert.match(run().stderr, /Unexpected build revision/);
    writeFileSync(report, JSON.stringify({ target, revision }));
    writeFileSync(
      join(root, 'packages', 'SHA256SUMS'),
      createHash('sha256').update('expected').digest('hex') +
        '  ' +
        archive +
        '\n'
    );
    writeFileSync(join(release, archive), 'swapped');
    assert.match(run().stderr, /Archive checksum mismatch/);
    writeFileSync(join(release, archive), 'expected');
    assert.match(run().stderr, /Missing native npm package/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('macOS rejects an unexpected minisign archive before extraction', () => {
  const script = install.steps.at(-2).run;
  const root = mkdtempSync(join(tmpdir(), 'minisign-'));
  try {
    const path = join(root, 'path');
    writeFileSync(path, '');
    const result = spawnSync(
      'bash',
      [
        '-eo',
        'pipefail',
        '-c',
        `curl() { echo corrupt > minisign.zip; }
unzip() { echo extracted >> "$GITHUB_PATH"; }
${script}`
      ],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          RUNNER_OS: 'macOS',
          RUNNER_TEMP: root,
          GITHUB_PATH: path
        }
      }
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /minisign.zip: FAILED/);
    assert.equal(readFileSync(path, 'utf8'), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Linux uses the runner package index and retries once after a refresh', () => {
  const build = workflow('_build-rust-cli').jobs.build;
  const musl = build.steps.find(
    (step: { name?: string }) => step.name === 'Install musl'
  );
  for (const [name, step] of [
    ['musl-tools', musl],
    ['minisign', install.steps.at(-2)]
  ]) {
    const run = (mode: string) =>
      spawnSync(
        'bash',
        [
          '-eo',
          'pipefail',
          '-c',
          `
      installs=0
      sudo() {
        echo "$*"
        if [[ "$2" == update ]]; then
          [[ "$MODE" != broken-index ]]
          return
        fi
        installs=$((installs+1))
        [[ "$MODE" == warm || ( "$MODE" == stale && $installs == 2 ) ]]
      }
      ${step.run}
    `
        ],
        {
          env: { ...process.env, RUNNER_OS: 'Linux', MODE: mode },
          encoding: 'utf8'
        }
      );
    const command = 'apt-get install -y --no-install-recommends ' + name + '\n';
    const warm = run('warm');
    assert.equal(warm.status, 0, warm.stderr);
    assert.equal(warm.stdout, command);
    const stale = run('stale');
    assert.equal(stale.status, 0, stale.stderr);
    assert.equal(stale.stdout, command + 'apt-get update\n' + command);
    const unavailable = run('unavailable');
    assert.notEqual(unavailable.status, 0);
    assert.equal(unavailable.stdout, stale.stdout);
    const broken = run('broken-index');
    assert.notEqual(broken.status, 0);
    assert.equal(broken.stdout, command + 'apt-get update\n');
  }
});
