import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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

function load(file: string) {
  return parse(readFileSync(file, 'utf8'));
}

test('every release queue keeps waiting runs and never cancels active publication', () => {
  const { paths } = load('.github/actionlint.yaml');
  for (const name of [
    '_release-please',
    '_publish-rust-binaries',
    '_publish-crates',
    '_publish-npm',
    '_publish-goreleaser',
    '_deploy-forge'
  ]) {
    assert.ok(Object.hasOwn(paths, '.github/workflows/' + name + '.yml'));
  }
  for (const [path, rules] of Object.entries(paths) as [
    string,
    { ignore: string[] }
  ][]) {
    const workflow = load(path);
    assert.deepEqual(rules.ignore, [
      '^unexpected key "queue" for "concurrency" section\\. expected one of "cancel-in-progress", "group"$'
    ]);
    const queues = [workflow, ...Object.values(workflow.jobs)]
      .map((job) => job.concurrency)
      .filter(Boolean);
    assert.ok(queues.length, path);
    for (const queue of queues) {
      assert.equal(queue.queue, 'max', path);
      assert.equal(queue['cancel-in-progress'], false, path);
      assert.ok(queue.group, path);
    }
  }
});

const publish = load('.github/workflows/_publish-crates.yml').jobs.publish;
const verification = publish.steps.find(
  (s: { name: string }) => s.name === 'Verify published workspace versions'
);

test('crates.io reads back every opted-in version, including completed targets after a retry', () => {
  assert.equal(verification.if, undefined);
  assert.equal(publish.steps.at(-1), verification);
  assert.equal(verification.env, undefined);
  assert.equal(publish.steps[0].with['fetch-depth'], 0);
  assert.equal(publish.steps[0].with['persist-credentials'], false);
  const root = mkdtempSync(join(tmpdir(), 'publish-verify-'));
  const name = 'example-0.1.0';
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'CI',
        GIT_AUTHOR_EMAIL: 'ci@example.org',
        GIT_COMMITTER_NAME: 'CI',
        GIT_COMMITTER_EMAIL: 'ci@example.org'
      },
      encoding: 'utf8'
    }).trim();
  try {
    git('init', '-q');
    git('commit', '--allow-empty', '-qm', 'first');
    const previous = git('rev-parse', 'HEAD');
    git('commit', '--allow-empty', '-qm', 'second');
    const head = git('rev-parse', 'HEAD');
    mkdirSync(join(root, name));
    const candidate = 'example\t0.1.0\n';
    writeFileSync(join(root, 'candidates'), candidate);
    const script = `
      sleep() { :; }
      curl() {
        local file="" url=""
        while (( $# )); do
          if [[ "$1" == --output ]]; then file="$2"; fi
          url=$1
          shift
        done
        case "$url" in
          https://crates.io/api/v1/crates/example/0.1.0)
            echo request >> calls
            if [[ "$MODE" == delayed && $(wc -l < calls) -le 2 ]]; then echo 404; return; fi
            if [[ "$MODE" == absent ]]; then echo 404; return; fi
            if [[ "$MODE" == down ]]; then echo 503; return; fi
            checksum=$(sha256sum source.crate | cut -d' ' -f1)
            jq -n --arg hash "$checksum" --arg mode "$MODE" '{version:{crate:"example",num:"0.1.0",yanked:($mode=="yanked"),checksum:$hash}}' > "$file"
            echo 200
            ;;
          https://static.crates.io/crates/example/example-0.1.0.crate)
            cp source.crate "$file"
            if [[ "$MODE" == corrupt ]]; then echo extra >> "$file"; fi
            ;;
          *) exit 11 ;;
        esac
      }
      ${verification.run}
    `;
    function run(mode: string, sha = head, pending = true) {
      writeFileSync(join(root, 'pending'), pending ? candidate : '');
      writeFileSync(join(root, 'calls'), '');
      writeFileSync(
        join(root, name, '.cargo_vcs_info.json'),
        JSON.stringify({ git: { sha1: sha, dirty: mode === 'dirty' } })
      );
      execFileSync('tar', ['-czf', 'source.crate', name], { cwd: root });
      const result = spawnSync('bash', ['-c', script], {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_SHA: head,
          GITHUB_REPOSITORY: 'o/r',
          RUNNER_TEMP: root,
          MODE: mode
        },
        encoding: 'utf8'
      });
      return {
        ...result,
        count: readFileSync(join(root, 'calls'), 'utf8').trim().split('\n')
          .length
      };
    }
    const ok = run('normal');
    assert.equal(ok.status, 0, ok.stderr);
    const delayed = run('delayed');
    assert.equal(delayed.status, 0, delayed.stderr);
    assert.equal(delayed.count, 3);
    const stale = run('absent');
    assert.equal(stale.count, 5);
    assert.notEqual(stale.status, 0);
    for (const mode of ['down', 'yanked', 'corrupt', 'dirty'])
      assert.notEqual(run(mode).status, 0, mode);
    assert.notEqual(run('normal', previous).status, 0);
    assert.equal(run('normal', previous, false).status, 0);
    assert.notEqual(run('normal', 'a'.repeat(40), false).status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
