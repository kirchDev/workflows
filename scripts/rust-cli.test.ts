import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync('.github/workflows/_build-rust-cli.yml', 'utf8')
);
const build = workflow.jobs.build;
const verify = build.steps.find(
  (step: { name?: string }) => step.name === 'Verify and measure archive'
).run;
const target = 'x86_64-unknown-linux-musl';

test('the native matrix includes each supported target once', () => {
  assert.deepEqual(build.strategy.matrix.target, [
    target,
    'aarch64-unknown-linux-musl',
    'x86_64-apple-darwin',
    'aarch64-apple-darwin',
    'x86_64-pc-windows-msvc'
  ]);
  assert.equal(
    build.strategy.matrix.exclude[0].target,
    "${{ inputs.windows && 'none' || 'x86_64-pc-windows-msvc' }}"
  );
});

test(
  'smoke test runs the archived executable and rejects invalid builds',
  { skip: process.platform !== 'linux' },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'rust-archive-'));
    const dir = join(root, 'build', target, 'release');
    const revision = 'a'.repeat(40);
    const run = (tag: string) =>
      spawnSync('python3', ['-c', verify], {
        encoding: 'utf8',
        env: {
          ...process.env,
          RUNNER_TEMP: root,
          TARGET: target,
          TAG: tag,
          BINARY: 'probe',
          REVISION: revision,
          BUILD_RUNNER: 'linux'
        }
      });
    try {
      mkdirSync(dir, { recursive: true });
      assert.notEqual(run('v1.2.3').status, 0);
      for (const mode of ['-pie', '-static-pie', '-static']) {
        const cc = spawnSync(
          'gcc',
          [mode, '-x', 'c', '-', '-o', join(dir, 'probe')],
          {
            input:
              '#include <stdio.h>\n#include <string.h>\nint main(int argc, char **argv){if(argc!=2 || strcmp(argv[1],"--version"))return 1; puts("probe 1.2.3");}',
            encoding: 'utf8'
          }
        );
        assert.equal(cc.status, 0, cc.stderr);
        const smoke = run('probe/v1.2.3');
        if (mode === '-pie') {
          assert.match(smoke.stderr, /Expected static musl linkage/);
          continue;
        }
        assert.equal(smoke.status, 0, smoke.stderr);
        const report = JSON.parse(
          readFileSync(join(root, `probe-${target}.json`), 'utf8')
        );
        assert.equal(report.revision, revision);
        assert.equal(report.startup_ns.length, 5);
        assert.ok(report.executable_bytes > 0);
        assert.match(run('v1.2.4').stderr, /Expected 'probe 1.2.4'/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);
