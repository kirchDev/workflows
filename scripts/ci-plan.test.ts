import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
const inputs = ci.jobs.plan.steps.at(-1).with;
const profiles = {
  check: 'always',
  docs: 'docs',
  node: 'node',
  rust: 'rust',
  go: 'go',
  lint: 'code'
};
const all = Object.fromEntries(Object.keys(profiles).map((id) => [id, true]));

function fixture(
  before: string[],
  after: string[],
  options: NodeJS.ProcessEnv = {}
) {
  const cwd = mkdtempSync(join(tmpdir(), 'plan-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'CI',
        GIT_AUTHOR_EMAIL: 'ci@example.org',
        GIT_COMMITTER_NAME: 'CI',
        GIT_COMMITTER_EMAIL: 'ci@example.org'
      }
    }).trim();
  try {
    git('init', '-q');
    function commit(files: string[], ...parents: string[]) {
      for (const path of files) {
        const entry = join(cwd, path);
        mkdirSync(dirname(entry), { recursive: true });
        if (options.LINK === path) symlinkSync('elsewhere', entry);
        else writeFileSync(entry, 'fixture');
      }
      git('add', '-A');
      return git(
        'commit-tree',
        git('write-tree'),
        '-m',
        'fixture',
        ...parents.flatMap((id) => ['-p', id])
      );
    }
    const base = commit(before);
    for (const file of before) rmSync(join(cwd, file));
    const head = commit(after, base);
    const sha = commit(
      after.filter((f) => f !== options.LINK),
      base,
      head
    );
    git('update-ref', 'HEAD', sha);
    const event = join(cwd, 'event');
    const output = join(cwd, 'output');
    writeFileSync(
      event,
      JSON.stringify({
        pull_request: { base: { sha: base }, head: { sha: head } }
      })
    );
    const result = spawnSync(
      process.execPath,
      [resolve('.github/actions/ci-plan/index.mjs')],
      {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          INPUT_JOBS: JSON.stringify(profiles),
          INPUT_MODE: 'select',
          INPUT_INCLUDE: '{}',
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: event,
          GITHUB_SHA: sha,
          GITHUB_OUTPUT: output,
          ...options
        }
      }
    );
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((line) => {
          const [key, value] = line.split('=');
          return [key, JSON.parse(value)];
        })
    );
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

test('README, embedded docs and stack dependencies select only the affected jobs', () => {
  const readme = fixture([], ['README.md']).jobs;
  assert.deepEqual(readme, {
    check: true,
    docs: true,
    node: false,
    rust: false,
    go: false,
    lint: false
  });
  assert.deepEqual(
    fixture([], ['docs/guide with spaces.md'], {
      INPUT_INCLUDE: '{"rust":["docs/"]}'
    }).jobs,
    { ...readme, rust: true }
  );
  assert.deepEqual(
    fixture([], ['src/index.mts', 'lib/main.rs'], {
      INPUT_INCLUDE: '{"docs":["src/"]}'
    }).jobs,
    { ...all, go: false }
  );
  assert.deepEqual(fixture(['src/x.go'], ['docs/x.md']).jobs, {
    ...readme,
    go: true,
    lint: true
  });
  assert.deepEqual(fixture(['tests/test.rs'], []).jobs, {
    ...readme,
    docs: false,
    lint: true,
    rust: true
  });
});

test('unknowns, stale events, build inputs, file types and incomplete checkouts require all jobs', () => {
  for (const path of [
    'Cargo.lock',
    'src/build.rs',
    'packages/app/vite.config.ts',
    'docs/guide.mdx',
    '.github/workflows/_ci-rust.yml',
    'src/unknown.py',
    'docs/name\n.md'
  ]) {
    assert.deepEqual(fixture([], [path]).jobs, all, path);
  }
  for (const options of [
    { LINK: 'README.md' },
    { GITHUB_EVENT_NAME: 'push' },
    { GITHUB_SHA: '0'.repeat(40) },
    { GITHUB_EVENT_PATH: '/missing/fixture' }
  ]) {
    assert.deepEqual(fixture([], ['README.md'], options).jobs, all);
  }
  assert.deepEqual(fixture([], []).jobs, all);
  assert.deepEqual(
    fixture([], ['src/main.php'], {
      INPUT_JOBS: '{"check":"always","rust":"rust"}'
    }).jobs,
    { check: true, rust: true }
  );
});

test('shadow reports the proposal and runs the full graph', () => {
  const result = fixture([], ['README.md'], { INPUT_MODE: 'shadow' });
  assert.deepEqual(result.jobs, all);
  assert.equal(result.proposed.rust, false);
  assert.equal(result.proposed.docs, true);
});

test('only jobs applicable to the event can enter the full or selective plan', () => {
  const events = {
    INPUT_EVENTS: '{"docs":["pull_request"],"go":["push","merge_group"]}'
  };
  assert.deepEqual(fixture([], ['unknown'], events).jobs, {
    ...all,
    go: false
  });
  assert.deepEqual(fixture([], ['src/main.go'], events).jobs, {
    ...all,
    docs: false,
    node: false,
    rust: false,
    go: false
  });
  for (const event of ['push', 'merge_group', 'workflow_dispatch']) {
    const result = fixture([], ['README.md'], {
      ...events,
      GITHUB_EVENT_NAME: event
    });
    assert.deepEqual(result.jobs, {
      ...all,
      docs: false,
      go: event !== 'workflow_dispatch'
    });
  }
  const shadow = fixture([], ['README.md'], {
    ...events,
    INPUT_MODE: 'shadow'
  });
  assert.deepEqual(shadow.jobs, { ...all, go: false });
  assert.deepEqual(shadow.proposed, {
    ...all,
    node: false,
    rust: false,
    go: false,
    lint: false
  });
});

test('invalid plans and misspelled job dependencies fail at planning time', () => {
  for (const options of [
    { INPUT_MODE: 'skip' },
    { INPUT_JOBS: '{}' },
    { INPUT_JOBS: '{"check":"unrecognised"}' },
    { INPUT_EVENTS: '{"typo":["push"]}' },
    { INPUT_EVENTS: '{"check":"pull_request"}' },
    { INPUT_EVENTS: '{"check":["pull_request_target"]}' },
    { INPUT_EVENTS: '{"check":[]}' },
    { INPUT_JOBS: '{"check":"always"}', INPUT_EVENTS: '{"check":["push"]}' },
    { INPUT_INCLUDE: '{"rust":["**"]}' },
    { INPUT_INCLUDE: '{"typo":["docs/"]}' }
  ]) {
    assert.throws(() => fixture([], ['README.md'], options), /Error:/);
  }
});

test('the repository plan covers every CI dependency and selects complete smoke chains', () => {
  const jobs = Object.keys(ci.jobs).filter(
    (id) => id !== 'gate' && id !== 'plan'
  );
  assert.deepEqual(Object.keys(JSON.parse(inputs.jobs)).sort(), jobs.sort());
  assert.deepEqual([...ci.jobs.gate.needs].sort(), ['plan', ...jobs].sort());
  assert.match(ci.jobs.gate.if, /!cancelled\(\)/);
  assert.equal(ci.on.pull_request.paths, undefined);
  assert.equal(ci.on.pull_request['paths-ignore'], undefined);
  assert.ok(ci.on.pull_request.types.includes('ready_for_review'));
  function selected(file: string) {
    const { proposed } = fixture([], [file], {
      INPUT_JOBS: inputs.jobs,
      INPUT_INCLUDE: inputs.include
    });
    return Object.keys(proposed)
      .filter((k) => proposed[k])
      .sort();
  }
  for (const file of ['_build-rust-cli', '_test-cli-distribution']) {
    assert.deepEqual(selected('.github/workflows/' + file + '.yml'), [
      'build',
      'check',
      'distribution',
      'package',
      'workspace'
    ]);
  }
  assert.deepEqual(selected('.github/workflows/_ci-gradle.yml'), [
    'check',
    'gradle'
  ]);
  assert.deepEqual(selected('.github/workflows/_build-duxt-site.yml'), [
    'check',
    'site',
    'verify'
  ]);
  assert.deepEqual(selected('.github/workflows/_ci-laravel.yml'), ['check']);
  assert.deepEqual(selected('README.md'), ['check']);
  assert.deepEqual(selected('.github/workflows/ci.yml'), jobs);
  assert.deepEqual(selected('fixtures/rust-cli/Cargo.toml'), jobs);
});

test('the gate rejects a missing, cancelled or skipped required job and every unplanned result', () => {
  const plan = {
    result: 'success',
    outputs: { jobs: JSON.stringify({ check: true, build: false }) }
  };
  const success = { result: 'success' };
  const skipped = { result: 'skipped' };
  function gate(needs: object) {
    return spawnSync(process.execPath, ['.github/actions/ci-gate/index.mjs'], {
      env: { ...process.env, INPUT_NEEDS: JSON.stringify(needs) }
    }).status;
  }
  assert.equal(gate({ plan, check: success, build: skipped }), 0);
  assert.equal(gate({ plan, check: success, build: success }), 0);
  for (const broken of [
    {},
    { plan, check: success },
    { plan, build: skipped },
    { plan: skipped, check: success, build: skipped },
    { plan, check: skipped, build: skipped },
    { plan, check: success, build: skipped, extra: success },
    { plan: { ...plan, outputs: { jobs: '{"check":false}' } }, check: skipped },
    {
      plan: { ...plan, outputs: { jobs: '{"check":true,"build":"false"}' } },
      check: success,
      build: skipped
    }
  ])
    assert.equal(gate(broken), 1);
  for (const result of ['failure', 'cancelled', 'unknown']) {
    assert.equal(gate({ plan, check: { result }, build: skipped }), 1);
    assert.equal(gate({ plan, check: success, build: { result } }), 1);
  }
});

test('all self-checks can resume when a bot-created promotion leaves draft', () => {
  for (const name of ['ci', 'codeql', 'release-owned-files']) {
    const trigger = parse(
      readFileSync('.github/workflows/' + name + '.yml', 'utf8')
    ).on.pull_request;
    assert.ok(trigger.types.includes('ready_for_review'), name);
    assert.ok(trigger.branches.includes('main'), name);
  }
});

test('the protected status reports the aggregate even when an unrelated smoke is skipped', () => {
  assert.equal(ci.jobs.gate.name, 'CI / Gate');
  assert.equal(ci.jobs.check.with.gate, false);
  assert.notEqual(ci.jobs.check.name, 'CI');
  assert.equal(inputs.mode, 'select');
  const { jobs } = fixture([], ['README.md'], {
    INPUT_JOBS: inputs.jobs,
    INPUT_INCLUDE: inputs.include,
    INPUT_MODE: inputs.mode
  });
  const dependencies = Object.fromEntries(
    Object.entries(jobs).map(([id, run]) => [
      id,
      { result: run ? 'success' : 'skipped' }
    ])
  );
  const plan = { result: 'success', outputs: { jobs: JSON.stringify(jobs) } };
  const gate = () =>
    spawnSync(process.execPath, ['.github/actions/ci-gate/index.mjs'], {
      env: {
        ...process.env,
        INPUT_NEEDS: JSON.stringify({ plan, ...dependencies })
      }
    }).status;
  assert.equal(gate(), 0);
  dependencies.check.result = 'skipped';
  assert.equal(gate(), 1);
});
