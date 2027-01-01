import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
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
const action = parse(
  readFileSync('.github/actions/ci-plan/action.yml', 'utf8')
);
// The runner passes every declared input to the script. An omitted one arrives
// with its default, or empty without one.
const omitted = Object.fromEntries(
  Object.entries<{ default?: string }>(action.inputs).map(([name, input]) => [
    `INPUT_${name.toUpperCase()}`,
    input.default ?? ''
  ])
);
const profiles = {
  check: 'always',
  docs: 'docs',
  node: 'node',
  rust: 'rust',
  go: 'go',
  lint: 'code'
};
const all = Object.fromEntries(Object.keys(profiles).map((id) => [id, true]));

function runPlan(cwd: string, options: NodeJS.ProcessEnv) {
  return spawnSync(
    process.execPath,
    [resolve('.github/actions/ci-plan/index.mjs')],
    {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...omitted,
        INPUT_JOBS: JSON.stringify(profiles),
        GITHUB_WORKFLOW_REF:
          'kirchDev/workflows/.github/workflows/ci.yml@refs/pull/1/merge',
        ...options
      }
    }
  );
}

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
        GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
        GIT_COMMITTER_NAME: 'CI',
        GIT_COMMITTER_EMAIL: 'ci@example.org',
        GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z'
      }
    }).trim();
  try {
    git('init', '-q');
    function commit(files: string[], ...parents: string[]) {
      for (const path of files) {
        const entry = join(cwd, path);
        mkdirSync(dirname(entry), { recursive: true });
        if (options.LINK === path) symlinkSync('elsewhere', entry);
        else writeFileSync(entry, parents.length ? 'after' : 'before');
      }
      git('add', '-A');
      if (options.MODE && parents.length) {
        for (const path of files) {
          const id = git('hash-object', '-w', path);
          git('update-index', '--cacheinfo', `${options.MODE},${id},${path}`);
        }
      }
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
    if (options.SHALLOW) writeFileSync(join(cwd, '.git/shallow'), sha + '\n');
    if (options.SUBDIR) git('config', 'diff.relative', 'true');
    const event = join(cwd, 'event');
    const output = join(cwd, 'output');
    const ref = options.BASE ?? 'dev';
    writeFileSync(
      event,
      JSON.stringify({
        pull_request: {
          base: { sha: options.BASE_SHA ?? base, ref: ref || undefined },
          head: { sha: options.HEAD_SHA ?? head, ref: 'feature' },
          merge_commit_sha: options.MERGE_SHA ?? sha
        }
      })
    );
    const result = runPlan(join(cwd, options.SUBDIR ?? ''), {
      INPUT_MODE: 'select',
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: event,
      GITHUB_BASE_REF: ref,
      GITHUB_SHA: sha,
      GITHUB_OUTPUT: output,
      ...options
    });
    assert.equal(result.status, 0, result.stderr);
    const outputs = Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((line) => {
          const [key, value] = line.split('=');
          return [key, JSON.parse(value)];
        })
    );
    return Object.assign(outputs, { log: result.stdout });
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

const exclude = {
  INPUT_EXCLUDE: JSON.stringify({
    rust: ['apps/', 'docs/', '.github/workflows/site.yml'],
    go: ['apps/', 'docs/', '.github/workflows/site.yml', 'tests/', 'AGENTS.md']
  })
};
const named = { ...exclude, 'INPUT_EXCLUDE-BASES': '["dev","next/2.x"]' };
const report = (...ids: string[]) =>
  `CI plan exclude (shadow): ${JSON.stringify(ids)}\n`;

test('without exclude-bases, exclusions only shrink the proposal in either mode', () => {
  const files = ['apps/logo.svg', 'docs/a.svg', '.github/workflows/site.yml'];
  for (const INPUT_MODE of ['select', 'shadow']) {
    const plain = fixture(files, files, { INPUT_MODE });
    assert.deepEqual(plain, {
      jobs: all,
      proposed: all,
      log: `CI plan (${INPUT_MODE}): ${JSON.stringify(all)}\n`
    });
    assert.deepEqual(fixture(files, files, { ...exclude, INPUT_MODE }), {
      jobs: all,
      proposed: { ...all, rust: false, go: false },
      log: plain.log + report('rust', 'go')
    });
  }
});

test('select applies exclusions on each named base', () => {
  const narrowed = { ...all, rust: false, go: false };
  for (const BASE of ['dev', 'next/2.x']) {
    assert.deepEqual(fixture([], ['docs/a.svg'], { ...named, BASE }), {
      jobs: narrowed,
      proposed: narrowed,
      log: `CI plan (select): ${JSON.stringify(all)}\nCI plan exclude (applied): ["rust","go"]\n`
    });
  }
});

test('retargeting the same head requires an exact match in the event and runner', () => {
  const files = ['docs/a.svg'];
  const reported = fixture([], files, exclude);
  for (const options of [
    { BASE: 'main' },
    { BASE: 'feature/below' },
    { BASE: 'Dev' },
    { BASE: 'dev-old' },
    { BASE: 'next/2ax' },
    { BASE: 'refs/heads/dev' },
    { BASE: '', GITHUB_BASE_REF: 'dev' },
    { BASE: 'main', GITHUB_BASE_REF: 'dev' },
    { BASE: 'dev', GITHUB_BASE_REF: 'main' },
    { BASE: 'dev', GITHUB_BASE_REF: 'next/2.x' },
    { GITHUB_BASE_REF: '' },
    { GITHUB_BASE_REF: undefined }
  ]) {
    assert.deepEqual(
      fixture([], files, { ...named, ...options }),
      reported,
      JSON.stringify(options)
    );
  }
  assert.deepEqual(
    fixture([], files, { ...named, INPUT_MODE: 'shadow' }),
    fixture([], files, { ...exclude, INPUT_MODE: 'shadow' })
  );
});

test('exclusions only remove jobs that the plan would start, and never the last one', () => {
  // The profile selects Go for this deletion. Its list overrules the profile.
  const deleted = fixture(['tests/main.go'], [], exclude);
  assert.deepEqual(deleted.jobs, {
    ...all,
    docs: false,
    node: false,
    rust: false
  });
  assert.deepEqual(deleted.proposed, { ...deleted.jobs, go: false });
  assert.deepEqual(
    fixture(['tests/main.go'], [], named).jobs,
    deleted.proposed
  );
  assert.deepEqual(
    fixture(['tests/main.go'], [], { ...named, BASE: 'main' }),
    deleted
  );
  const page = fixture([], ['docs/a.md'], exclude);
  assert.deepEqual(page.proposed, page.jobs);
  assert.ok(page.log.endsWith(report()));
  const scoped = fixture([], ['docs/a.svg'], {
    ...exclude,
    INPUT_EVENTS: '{"go":["push"]}'
  });
  assert.deepEqual(scoped.jobs, { ...all, go: false });
  assert.deepEqual(scoped.proposed, { ...all, go: false, rust: false });
  assert.ok(scoped.log.endsWith(report('rust')));
  const last = fixture([], ['docs/a.svg'], {
    INPUT_JOBS: '{"rust":"rust"}',
    INPUT_EXCLUDE: '{"rust":["docs/"]}'
  });
  assert.deepEqual(last.proposed, { rust: true });
  assert.ok(last.log.endsWith(report()));
  const eligible = fixture([], ['docs/a.svg'], {
    ...named,
    INPUT_JOBS: '{"check":"always","rust":"rust","go":"go"}',
    INPUT_EVENTS: '{"check":["push"]}'
  });
  assert.deepEqual(eligible.jobs, { check: false, rust: true, go: true });
  assert.deepEqual(eligible.proposed, eligible.jobs);
});

test('mixed changes and moves between lists keep every job', () => {
  const cases: [string[], string[]][] = [
    // Plain edits. Go excludes both files, Rust only one of them.
    [
      ['docs/a.svg', 'AGENTS.md'],
      ['docs/a.svg', 'AGENTS.md']
    ],
    [[], ['docs/a.svg', 'unlisted']],
    [[], ['docs/a.svg', 'docs/line\nbreak.svg']],
    [[], ['docs/a.svg', '.github/workflows/ci.yml']],
    [[], ['docs/a.svg', '.github/actions/ci-plan/action.yml']],
    [[], ['docs.svg']],
    [[], ['AGENTS.md.orig']],
    [['docs/a.svg'], ['tests/a.svg']],
    [['tests/a.svg'], ['docs/a.svg']]
  ];
  for (const [before, after] of cases) {
    const { log, ...plans } = fixture(before, after, exclude);
    assert.deepEqual(plans, { jobs: all, proposed: all }, after.join());
    assert.ok(log.endsWith(report()));
    assert.deepEqual(fixture(before, after, named).jobs, all, after.join());
  }
  assert.deepEqual(fixture(['docs/a.svg'], ['apps/b.svg'], exclude).proposed, {
    ...all,
    rust: false,
    go: false
  });
});

test('file types, missing history and other events keep every job', () => {
  for (const options of [
    { MODE: '100755' },
    { MODE: '120000' },
    { MODE: '160000' },
    { SHALLOW: 'true' },
    { GITHUB_SHA: '0'.repeat(40) },
    { BASE_SHA: '1'.repeat(40) },
    { HEAD_SHA: '2'.repeat(40) },
    { GITHUB_EVENT_PATH: '/missing/fixture' },
    { GITHUB_EVENT_NAME: 'push' },
    { GITHUB_EVENT_NAME: 'merge_group' },
    { GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { GITHUB_EVENT_NAME: 'pull_request_target' },
    // Any workflow could hold the rules.
    { GITHUB_WORKFLOW_REF: '' }
  ]) {
    const { log, ...plans } = fixture([], ['docs/a.svg'], {
      ...exclude,
      ...options
    });
    const message = JSON.stringify(options);
    assert.deepEqual(plans, { jobs: all, proposed: all }, message);
    assert.ok(log.endsWith(report()), message);
    assert.deepEqual(
      fixture([], ['docs/a.svg'], { ...named, ...options }),
      { log, ...plans },
      message
    );
  }
});

test('conflicting merge or incomplete workflow identity cannot grant a skip', () => {
  for (const options of [
    { MERGE_SHA: '1'.repeat(40) },
    { GITHUB_WORKFLOW_REF: 'kirchDev/workflows/.github/workflows/ci.yml@' }
  ]) {
    const result = fixture([], ['docs/a.svg'], { ...named, ...options });
    assert.deepEqual(result.jobs, all, JSON.stringify(options));
    assert.match(result.log, /exclude \(shadow\)/);
  }
});

test('a relative diff must not hide changes outside the current directory', () => {
  const result = fixture([], ['sub/docs/a.svg', 'src/main.rs'], {
    ...named,
    SUBDIR: 'sub'
  });
  assert.deepEqual(result.jobs, all);
  assert.deepEqual(result.proposed, all);
});

test('broken, contradicting and self-serving exclusions fail at planning time', () => {
  const literal = /Excluded inputs of rust must be literal/;
  const overlap = /rust cannot exclude "[^"]+", which overlaps/;
  const cases: [string, RegExp, NodeJS.ProcessEnv?][] = [
    ['{', /SyntaxError/],
    ['[]', /Expected a JSON object/],
    ['{"typo":["docs/"]}', /Declare every job/],
    ['{"rust":"docs/"}', literal],
    ['{"rust":[1]}', literal],
    ['{"rust":[""]}', literal],
    ['{"rust":["/docs/"]}', literal],
    ['{"rust":["docs/../src/"]}', literal],
    ['{"rust":["tests/*.py"]}', literal],
    ['{"check":["docs/"]}', /check always runs/],
    ['{"rust":[".github/"]}', overlap],
    ['{"rust":[".github/workflows/ci.yml"]}', overlap],
    ['{"rust":[".github/actions/ci-plan/"]}', overlap],
    ...['docs/', 'docs/a.md'].flatMap((a) =>
      ['docs/', 'docs/a.md'].map((b): [string, RegExp, NodeJS.ProcessEnv] => [
        JSON.stringify({ rust: ['apps/', a] }),
        overlap,
        { INPUT_INCLUDE: JSON.stringify({ rust: [b] }) }
      ])
    )
  ];
  for (const [INPUT_EXCLUDE, message, options] of cases) {
    assert.throws(
      () => fixture([], ['README.md'], { ...options, INPUT_EXCLUDE }),
      message,
      INPUT_EXCLUDE
    );
  }
});

test('invalid exclude-bases fail before writing any plan, even on a push in shadow mode', (t) => {
  // Configuration errors must fail independently of the checkout.
  const cwd = mkdtempSync(join(tmpdir(), 'plan-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const output = join(cwd, 'output');
  function reject(
    input: string,
    message: RegExp,
    paths = exclude.INPUT_EXCLUDE
  ) {
    const result = runPlan(cwd, {
      INPUT_EXCLUDE: paths,
      'INPUT_EXCLUDE-BASES': input,
      GITHUB_EVENT_NAME: 'push',
      GITHUB_OUTPUT: output
    });
    assert.equal(result.status, 1, input);
    assert.match(result.stderr, message, input);
    assert.ok(!existsSync(output), input);
  }
  reject('[', /SyntaxError/);
  const invalid = [
    'dev',
    {},
    [],
    [1],
    [null],
    [['dev']],
    [''],
    ['dev', 'release/*'],
    ['dev|main'],
    ['^dev$'],
    ['next/[12]'],
    ['dev main'],
    ['refs/heads/dev'],
    ['a'.repeat(40)],
    ['HEAD'],
    ['-dev'],
    ['/dev'],
    ['dev/'],
    ['dev//next'],
    ['dev..old'],
    ['dev.'],
    ['dev/.hidden'],
    ['dev.lock/next']
  ];
  for (const value of invalid) {
    reject(JSON.stringify(value), /branch name|git check-ref-format/);
  }
  for (const INPUT_EXCLUDE of ['', '{}', '{"rust":[]}']) {
    reject('["dev"]', /exclude-bases requires/, INPUT_EXCLUDE);
  }
});

test('every declared input reaches the script', () => {
  // The runner would log a default for callers that never set the input.
  assert.equal(omitted.INPUT_EXCLUDE, '');
  assert.equal(omitted['INPUT_EXCLUDE-BASES'], '');
  assert.ok(!Object.hasOwn(action.inputs['exclude-bases'], 'default'));
  for (const name of Object.keys(omitted)) {
    assert.throws(() => fixture([], [], { [name]: '[]' }), /Error:/, name);
  }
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
    { plan: { ...plan, result: 'failure' }, check: success, build: skipped },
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
