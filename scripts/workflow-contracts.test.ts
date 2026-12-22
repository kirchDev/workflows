import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

function script(name: string, file = '_ci-rust.yml'): string {
  const step = readFileSync(`.github/workflows/${file}`, 'utf8')
    .split(`      - name: ${name}\n`)[1]
    ?.split('\n      - ')[0];
  const body = step?.split('        run: |\n')[1];
  assert.ok(body, `Missing script: ${name}`);
  return body
    .split('\n')
    .filter((line) => line.startsWith('          '))
    .map((line) => line.slice(10))
    .join('\n');
}

test('merge-group CI checks only the exact candidate and its declared base', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-merge-group-'));
  try {
    git(root, 'init', '-q');
    git(root, 'commit', '--allow-empty', '-qm', 'base');
    const base = git(root, 'rev-parse', 'HEAD');
    git(root, 'commit', '--allow-empty', '-qm', 'group');
    const head = git(root, 'rev-parse', 'HEAD');
    git(root, 'update-ref', 'refs/remotes/origin/dev', base);
    git(root, 'checkout', '-q', '--orphan', 'unrelated');
    git(root, 'commit', '--allow-empty', '-qm', 'unrelated');
    git(
      root,
      'update-ref',
      'refs/remotes/origin/unrelated',
      git(root, 'rev-parse', 'HEAD')
    );
    git(root, 'checkout', '-q', head);
    const eventPath = join(root, 'event.json');
    const ref = 'refs/heads/gh-readonly-queue/dev/pr-42';
    const group = {
      base_ref: 'refs/heads/dev',
      base_sha: base,
      head_ref: ref,
      head_sha: head
    };
    const verify = (payload: object, sha = head) => {
      writeFileSync(eventPath, JSON.stringify(payload));
      return spawnSync(
        'bash',
        ['-c', script('Verify merge-group checkout', '_ci-check.yml')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_REF: ref,
            GITHUB_SHA: sha
          }
        }
      );
    };
    assert.equal(
      verify({ action: 'checks_requested', merge_group: group }).status,
      0
    );
    for (const payload of [
      { action: 'checks_requested' },
      {
        action: 'checks_requested',
        merge_group: { ...group, base_sha: 'a'.repeat(40) }
      },
      {
        action: 'checks_requested',
        merge_group: { ...group, head_ref: ref + '-other' }
      },
      {
        action: 'checks_requested',
        merge_group: { ...group, base_ref: 'refs/heads/missing' }
      },
      {
        action: 'checks_requested',
        merge_group: { ...group, base_ref: 'refs/heads/unrelated' }
      },
      { action: 'destroyed', merge_group: group }
    ]) {
      const result = verify(payload);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, /::error::.*merge group/i);
    }
    const stale = verify(
      { action: 'checks_requested', merge_group: { ...group, head_sha: base } },
      base
    );
    assert.equal(stale.status, 1, stale.stdout + stale.stderr);
    assert.match(stale.stdout, /::error::.*merge group/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('merge-group diagnostics and checks use workflow-local run identities for concurrency', () => {
  for (const body of ['ci-check', 'codeql', 'release-owned-files']) {
    const yaml = readFileSync(`.github/workflows/_${body}.yml`, 'utf8');
    assert.ok(yaml.includes(`github.workflow }}-${body}-`));
    assert.match(
      yaml,
      /github\.event_name == 'merge_group' && format\('merge-group-\{0\}', github\.run_id\) \|\| github\.event\.pull_request\.number \|\| github\.ref/
    );
    assert.match(yaml, /cancel-in-progress: true/);
  }
});

test('fixture callers subscribe to merge-group checks with their stable gate names', () => {
  const skills = parse(
    readFileSync('fixtures/merge-groups/skills.yml', 'utf8')
  );
  const duxt = parse(readFileSync('fixtures/merge-groups/duxt.yml', 'utf8'));
  for (const caller of [skills, duxt]) {
    assert.deepEqual(caller.on.merge_group.types, ['checks_requested']);
    assert.ok(caller.on.pull_request.types.includes('ready_for_review'));
    assert.equal(caller.jobs.codeql.name, 'CodeQL');
    assert.equal(caller.jobs.codeql.uses, './.github/workflows/_codeql.yml');
    assert.equal(caller.jobs.codeql.permissions['security-events'], 'write');
  }
  assert.equal(duxt.jobs.ci.name, 'CI / Gate');
  assert.equal(duxt.jobs.ci.uses, undefined);
  assert.equal(skills.jobs.ci.name, 'CI');
  assert.equal(skills.jobs.ci.uses, './.github/workflows/_ci-check.yml');
  assert.deepEqual(JSON.parse(skills.jobs.ci.with['test-shards']), [1, 2]);
  assert.equal(skills.jobs.ci.with['gate-script'], 'verify');
  const skillsScripts = {
    check: 'pnpm lint && pnpm format',
    verify: 'pnpm check && pnpm skills:check && pnpm typecheck && pnpm test'
  };
  const resolved = resolveChecks(
    skillsScripts,
    skills.jobs.ci.with['gate-script']
  );
  assert.equal(resolved.status, 0, resolved.stdout + resolved.stderr);
  assert.match(resolved.output, /lint format skills:check typecheck test/);
  assert.doesNotMatch(
    resolveChecks(skillsScripts).output,
    /\btest\b/,
    'the default check script resolves no test task for Skills'
  );
  assert.equal(skills.jobs['release-owned-files'].name, 'Release-owned files');
  assert.equal(
    skills.jobs['release-owned-files'].uses,
    './.github/workflows/_release-owned-files.yml'
  );
});

test('merge-group CI requires evidence of every configured shard at the candidate SHA', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-merge-group-gate-'));
  const sha = 'a'.repeat(40);
  const run = (result = 'success') =>
    spawnSync('bash', ['-c', script('Check the result', '_ci-check.yml')], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: 'merge_group',
        GITHUB_SHA: sha,
        PROOF_DIR: root,
        RESULTS: result,
        TEST_SHARDS: '[1,2]'
      }
    });
  try {
    assert.equal(run().status, 1, 'no successful shard evidence');
    writeFileSync(join(root, 'shard-0.sha'), sha + '\n');
    writeFileSync(join(root, 'shard-1.sha'), 'b'.repeat(40) + '\n');
    assert.equal(run().status, 1, 'a successful shard from another revision');
    writeFileSync(join(root, 'shard-1.sha'), sha + '\n');
    assert.equal(run().status, 0, 'every shard at this revision');
    for (const result of ['failure', 'cancelled', 'skipped', ''])
      assert.equal(run(result).status, 1, result);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('merge-group CodeQL requires complete, matching evidence and rejects newly blocking findings', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-codeql-group-'));
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const policy = join(root, 'policy.json');
  const rule = {
    id: 'fixture/check',
    defaultConfiguration: { level: 'warning' },
    properties: { 'security-severity': '7.0' }
  };
  const finding = {
    ruleId: rule.id,
    ruleIndex: 0,
    message: { text: 'Fixture result' },
    locations: [
      { physicalLocation: { artifactLocation: { uri: 'index.js' } } }
    ],
    partialFingerprints: { primaryLocationLineHash: 'fixture:1' }
  };
  const writeScan = (
    revision: string,
    commit: string,
    results: object[],
    language = 'actions',
    run: object = {}
  ) => {
    const path = join(root, `merge-group-codeql-1-${revision}-${language}`);
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, 'proof.json'),
      JSON.stringify({ commit, language, version: '2.30.0' })
    );
    writeFileSync(
      join(path, 'results.sarif'),
      JSON.stringify({
        version: '2.1.0',
        runs: [
          {
            tool: {
              driver: {
                name: 'CodeQL',
                semanticVersion: '2.30.0'
              },
              extensions: [{ name: 'fixture-queries', rules: [rule] }]
            },
            automationDetails: { id: `/language:${language}/` },
            invocations: [{ executionSuccessful: true }],
            versionControlProvenance: [{ revisionId: commit }],
            results,
            ...run
          }
        ]
      })
    );
  };
  const verify = (languages = '["actions"]') => {
    const result = spawnSync(
      process.execPath,
      [
        'scripts/merge-group-codeql.mjs',
        root,
        policy,
        languages,
        base,
        head,
        '1'
      ],
      { encoding: 'utf8' }
    );
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/);
    return result;
  };
  try {
    const rules = [
      {
        type: 'code_scanning',
        parameters: {
          code_scanning_tools: [
            {
              tool: 'CodeQL',
              alerts_threshold: 'errors',
              security_alerts_threshold: 'high_or_higher'
            }
          ]
        }
      }
    ];
    writeFileSync(policy, JSON.stringify(rules));
    writeScan('base', base, [finding]);
    writeScan('head', head, [finding]);
    assert.equal(verify().status, 0, verify().stderr);
    assert.equal(
      verify('["actions","javascript-typescript"]').status,
      1,
      'a scan is missing'
    );
    writeScan('head', base, [finding]);
    assert.match(verify().stderr, /revision/i);
    writeScan('head', head, [finding], 'actions', {
      versionControlProvenance: [{ revisionId: base }]
    });
    assert.equal(verify().status, 1, 'SARIF names another revision');
    assert.match(verify().stderr, /another revision/i);
    for (const invocations of [
      [],
      undefined,
      [{ executionSuccessful: false }]
    ]) {
      writeScan('head', head, [finding], 'actions', { invocations });
      assert.equal(verify().status, 1, JSON.stringify(invocations));
      assert.match(verify().stderr, /incomplete/i);
    }
    writeScan('head', head, [finding, finding]);
    assert.match(verify().stderr, /new CodeQL finding/i);
    writeScan('head', head, [finding]);
    writeFileSync(policy, '[]');
    assert.match(verify().stderr, /policy/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the merge-group CodeQL gate reads its comparator by pinned SHA without a checkout', () => {
  const gate = parse(readFileSync('.github/workflows/_codeql.yml', 'utf8')).jobs
    .gate;
  const steps = gate.steps as { uses?: string; name?: string; run?: string }[];
  assert.ok(!steps.some((step) => step.uses?.startsWith('actions/checkout')));
  const fetch = steps.find((step) =>
    step.name?.startsWith('Fetch the comparator')
  );
  assert.ok(
    fetch?.run?.includes(
      'contents/scripts/merge-group-codeql.mjs?ref=$SOURCE_SHA'
    )
  );
  assert.ok(
    steps.some((step) =>
      step.run?.includes('node "$RUNNER_TEMP/merge-group-codeql.mjs"')
    )
  );
  assert.deepEqual(gate.permissions, { contents: 'read' });
});

test('repository toolchain is found in the crate or an ancestor without escaping the checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-toolchain-'));
  const repo = join(root, 'repo');
  const crate = join(repo, 'tools', 'crate');
  mkdirSync(crate, { recursive: true });
  writeFileSync(
    join(root, 'rust-toolchain.toml'),
    '[toolchain]\nchannel="nightly"\n'
  );
  try {
    for (const location of [undefined, repo, crate]) {
      const output = join(root, 'output');
      writeFileSync(output, '');
      if (location)
        writeFileSync(
          join(location, 'rust-toolchain.toml'),
          '[toolchain]\nchannel="1.90.0"\n'
        );
      const run = spawnSync(
        'bash',
        ['-c', script('Detect the repository toolchain')],
        {
          cwd: crate,
          env: {
            ...process.env,
            GITHUB_WORKSPACE: repo,
            GITHUB_OUTPUT: output,
            TOOLCHAIN: ''
          },
          encoding: 'utf8'
        }
      );
      assert.equal(run.status, 0, run.stderr);
      assert.equal(
        readFileSync(output, 'utf8').trim(),
        location ? 'source=file\ntoolchain=1.90.0' : 'source=\ntoolchain='
      );
      if (location) rmSync(join(location, 'rust-toolchain.toml'));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('toolchain input wins, legacy and path pins resolve, and names stay single output lines', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-toolchain-input-'));
  const output = join(root, 'output');
  const cases: [string, string | undefined, string | undefined][] = [
    [
      'nightly-2026-10-07',
      '[toolchain]\nchannel = "1.90.0"\n',
      'source=input\ntoolchain=nightly-2026-10-07'
    ],
    ['', 'nightly-2026-10-07\n', 'source=file\ntoolchain=nightly-2026-10-07'],
    [
      '',
      '[toolchain]\nchannel = \'1.91.1\'\ncomponents = ["clippy"]\n',
      'source=file\ntoolchain=1.91.1'
    ],
    ['', '[toolchain]\npath = "/opt/rust"\n', 'source=file\ntoolchain='],
    ['stable\nEVIL=true', undefined, undefined]
  ];
  try {
    for (const [input, pin, expected] of cases) {
      writeFileSync(output, '');
      rmSync(join(root, 'rust-toolchain'), { force: true });
      if (pin) writeFileSync(join(root, 'rust-toolchain'), pin);
      const run = spawnSync(
        'bash',
        ['-c', script('Detect the repository toolchain')],
        {
          cwd: root,
          env: {
            ...process.env,
            GITHUB_WORKSPACE: root,
            GITHUB_OUTPUT: output,
            TOOLCHAIN: input
          },
          encoding: 'utf8'
        }
      );
      assert.equal(run.status, expected ? 0 : 1, run.stderr);
      assert.equal(readFileSync(output, 'utf8').trim(), expected ?? '');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('toolchain install names the toolchain unless rustup 1.28+ reads the pin file', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-rustup-'));
  const log = join(root, 'calls');
  writeFileSync(
    join(root, 'rustup'),
    [
      '#!/bin/sh',
      'if [ "$1" = --version ]; then echo "rustup $RUSTUP_VERSION (fake)"; exit 0; fi',
      'echo "$*" >> "$CALLS"',
      'if [ "$1 $2" = "toolchain list" ]; then echo "$INSTALLED"; fi',
      'if [ "$1 $2 $3" = "toolchain install --no-self-update" ] && [ "$RUSTUP_VERSION" = 1.26.0 ]; then exit 1; fi',
      ''
    ].join('\n'),
    { mode: 0o755 }
  );
  const install = (env: Record<string, string>) => {
    writeFileSync(log, '');
    const run = spawnSync(
      'bash',
      ['-c', script('Install the repository toolchain')],
      {
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          CALLS: log,
          COMPONENTS: 'rustfmt, clippy',
          INSTALLED: 'stable-x86_64-unknown-linux-gnu (default)',
          ...env
        },
        encoding: 'utf8'
      }
    );
    return {
      status: run.status,
      stderr: run.stderr,
      calls: readFileSync(log, 'utf8').trim().split('\n')
    };
  };
  try {
    const tc = 'nightly-2026-10-07';
    for (const version of ['1.26.0', '1.28.2']) {
      const run = install({
        RUSTUP_VERSION: version,
        SOURCE: 'input',
        TOOLCHAIN: tc,
        INSTALLED: ''
      });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(run.calls, [
        `toolchain install ${tc} --profile minimal --no-self-update`,
        `component add --toolchain ${tc} rustfmt clippy`,
        `override set ${tc}`,
        'toolchain list',
        `default ${tc}`
      ]);
    }
    const legacy = install({
      RUSTUP_VERSION: '1.26.0',
      SOURCE: 'file',
      TOOLCHAIN: tc
    });
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.deepEqual(legacy.calls, [
      `toolchain install ${tc} --profile minimal --no-self-update`,
      `component add --toolchain ${tc} rustfmt clippy`,
      'toolchain list'
    ]);
    const modern = install({
      RUSTUP_VERSION: '1.28.2',
      SOURCE: 'file',
      TOOLCHAIN: ''
    });
    assert.equal(modern.status, 0, modern.stderr);
    assert.deepEqual(modern.calls, [
      'toolchain install --no-self-update',
      'component add rustfmt clippy',
      'toolchain list'
    ]);
    const unnamed = install({
      RUSTUP_VERSION: '1.26.0',
      SOURCE: 'file',
      TOOLCHAIN: ''
    });
    assert.equal(unnamed.status, 1);
    const missing = spawnSync(
      '/bin/bash',
      ['-c', script('Install the repository toolchain')],
      {
        env: {
          PATH: '/nonexistent',
          SOURCE: 'input',
          TOOLCHAIN: tc,
          COMPONENTS: ''
        },
        encoding: 'utf8'
      }
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /::error::rustup is missing/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Cargo options preserve existing defaults and pass feature text as one argument', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-cargo-'));
  const output = join(root, 'arguments');
  writeFileSync(
    join(root, 'cargo'),
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGS_FILE"\n',
    { mode: 0o755 }
  );
  try {
    for (const name of ['Clippy', 'Tests']) {
      for (const locked of [false, true]) {
        const features = locked ? 'feature-a,feature-b;echo injected' : '';
        const run = spawnSync('bash', ['-c', script(name)], {
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH}`,
            ARGS_FILE: output,
            LOCKED: String(locked),
            ALL_FEATURES: String(!locked),
            FEATURES: features
          },
          encoding: 'utf8'
        });
        assert.equal(run.status, 0, run.stderr);
        const expected = [name === 'Clippy' ? 'clippy' : 'test'];
        if (name === 'Clippy') expected.push('--all-targets');
        expected.push(locked ? '--locked' : '--all-features');
        if (features) expected.push('--features', features);
        if (name === 'Clippy') expected.push('--', '-D', 'warnings');
        assert.deepEqual(
          readFileSync(output, 'utf8').trim().split('\n'),
          expected
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Gradle task arguments remain data and an empty task list fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-gradle-'));
  const output = join(root, 'arguments');
  const body = readFileSync('.github/workflows/_ci-gradle.yml', 'utf8')
    .split('      - name: Run Gradle\n')[1]!
    .split('      - name: Preserve')[0]!;
  const command = body
    .split('        run: |\n')[1]!
    .split('\n')
    .filter((line) => line.startsWith('          '))
    .map((line) => line.slice(10))
    .join('\n');
  writeFileSync(
    join(root, 'gradlew'),
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGS_FILE"\n',
    { mode: 0o755 }
  );
  try {
    for (const tasks of ['check --build-cache', 'check;echo injected', '']) {
      const run = spawnSync('bash', ['-c', command], {
        cwd: root,
        env: { ...process.env, TASKS: tasks, ARGS_FILE: output },
        encoding: 'utf8'
      });
      assert.equal(run.status, tasks ? 0 : 1, run.stderr);
      if (tasks)
        assert.deepEqual(
          readFileSync(output, 'utf8').trim().split('\n'),
          tasks.split(' ')
        );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CI debug overrides reject injected environment lines and configure both Cargo profiles', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-debug-'));
  const output = join(root, 'environment');
  try {
    for (const value of [
      'line-tables-only',
      '0',
      'full',
      'invalid',
      '0\nEVIL=true'
    ]) {
      writeFileSync(output, '');
      const run = spawnSync(
        'bash',
        ['-c', script('Configure CI debug information')],
        {
          env: { ...process.env, PROFILE_DEBUG: value, GITHUB_ENV: output },
          encoding: 'utf8'
        }
      );
      const valid = ['line-tables-only', '0', 'full'].includes(value);
      assert.equal(run.status, valid ? 0 : 1, run.stderr);
      assert.equal(
        readFileSync(output, 'utf8'),
        valid
          ? `CARGO_PROFILE_DEV_DEBUG=${value === 'full' ? '2' : value}\nCARGO_PROFILE_TEST_DEBUG=${value === 'full' ? '2' : value}\n`
          : ''
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('optional aggregate gates remain on by default and reject failed or cancelled dependencies', () => {
  for (const name of ['check', 'rust', 'gradle']) {
    const source = readFileSync(`.github/workflows/_ci-${name}.yml`, 'utf8');
    assert.match(
      source,
      /      gate:\n[\s\S]*?        type: boolean\n        default: true/u
    );
    const gate = source.split('\n  gate:\n')[1]!;
    assert.ok(gate.includes('if: ${{ !cancelled() && inputs.gate'));
    const command = gate
      .split('        run: |\n')[1]!
      .split('\n')
      .filter((line) => line.startsWith('          '))
      .map((line) => line.slice(10))
      .join('\n');
    for (const result of ['success', 'skipped', 'failure', 'cancelled']) {
      const run = spawnSync('bash', ['-c', command], {
        env: {
          ...process.env,
          RESULT: result,
          RESULTS: `success ${result}`,
          TEST_SHARDS: ''
        },
        encoding: 'utf8'
      });
      assert.equal(
        run.status,
        ['success', 'skipped'].includes(result) ? 0 : 1,
        run.stderr
      );
    }
  }
});

test('the sharded Gate accepts only a successful matrix result', () => {
  const command = script('Check the result', '_ci-check.yml');
  for (const result of ['success', 'skipped', 'failure', 'cancelled', '']) {
    const run = spawnSync('bash', ['-c', command], {
      env: { ...process.env, RESULTS: result, TEST_SHARDS: '[1,2]' },
      encoding: 'utf8'
    });
    assert.equal(run.status, result === 'success' ? 0 : 1, run.stdout);
  }
});

test('the gate runs every task and fails once, naming each failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-gate-'));
  try {
    // A stand-in `pnpm` that fails the tasks named in FAIL and logs every call.
    writeFileSync(
      join(root, 'pnpm'),
      '#!/usr/bin/env bash\necho "$1" >> "$CALLS"\ncase " $FAIL " in *" $1 "*) exit 1 ;; esac\n',
      { mode: 0o755 }
    );
    const command = script('Run the checks', '_ci-check.yml');
    for (const [fail, status] of [
      ['', 0],
      ['format', 1],
      ['format test', 1]
    ] as const) {
      const calls = join(root, 'calls');
      writeFileSync(calls, '');
      const run = spawnSync('bash', ['-c', command], {
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          TASKS: 'lint format typecheck test',
          FAIL: fail,
          CALLS: calls
        },
        encoding: 'utf8'
      });
      assert.equal(run.status, status, run.stderr);
      assert.equal(
        readFileSync(calls, 'utf8'),
        'lint\nformat\ntypecheck\ntest\n'
      );
      for (const task of fail.split(' ').filter(Boolean))
        assert.ok(run.stdout.includes(`::error::${task} failed.`), run.stdout);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('shards run the resolved test task, and only the first runs the other checks', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-shards-'));
  try {
    writeFileSync(
      join(root, 'pnpm'),
      '#!/usr/bin/env bash\necho "$1:${CI_TEST_SHARD:-}"\n[[ "$1" != "$FAIL" ]]\n',
      { mode: 0o755 }
    );
    const run = (index: number, tasks: string, fail = '') =>
      spawnSync('bash', ['-c', script('Run the checks', '_ci-check.yml')], {
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          TASKS: tasks,
          TEST_SHARDS: '[1,2,3]',
          SHARD_INDEX: String(index),
          SHARD_TOTAL: '3',
          FAIL: fail
        },
        encoding: 'utf8'
      });
    const first = run(0, 'lint format test');
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(first.stdout.match(/^\w+:.*$/gm), [
      'lint:',
      'format:',
      'test:1/3'
    ]);
    const last = run(2, 'lint format test', 'test');
    assert.equal(last.status, 1, last.stdout);
    assert.deepEqual(last.stdout.match(/^\w+:.*$/gm), ['test:3/3']);
    assert.match(last.stdout, /::error::test failed\./);
    assert.equal(run(1, 'lint format').status, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function resolveChecks(scripts: Record<string, string>, gate = 'check') {
  const root = mkdtempSync(join(tmpdir(), 'workflow-resolve-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }));
    const output = join(root, 'output');
    writeFileSync(output, '');
    const run = spawnSync(
      'bash',
      ['-c', script('Resolve the checks', '_ci-check.yml')],
      {
        cwd: root,
        env: {
          ...process.env,
          GATE_SCRIPT: gate,
          FALLBACK: '["lint","test"]',
          GITHUB_OUTPUT: output
        },
        encoding: 'utf8'
      }
    );
    return { ...run, output: readFileSync(output, 'utf8') };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a nested aggregate splits only when every part is a bare pnpm call', () => {
  // A part with arguments keeps its whole script as one task.
  const mixed = resolveChecks({
    lint: 'oxlint .',
    test: 'node --test',
    build: 'tsdown',
    'examples:build': 'pnpm build && pnpm -r --filter "./examples/*" build',
    check: 'pnpm lint && pnpm test && pnpm examples:build'
  });
  assert.equal(mixed.status, 0, mixed.stdout + mixed.stderr);
  assert.equal(mixed.output, 'tasks=lint test examples:build\n');

  // Fully bare aggregates still expand, at any depth.
  const bare = resolveChecks({
    lint: 'oxlint .',
    format: 'oxfmt --check .',
    test: 'node --test',
    static: 'pnpm lint && pnpm run format',
    verify: 'pnpm static && pnpm test',
    check: 'pnpm verify'
  });
  assert.equal(bare.status, 0, bare.stdout + bare.stderr);
  assert.equal(bare.output, 'tasks=lint format test\n');
});

test('a gate script that cannot be split completely fails, naming every part', () => {
  const partial = resolveChecks({
    lint: 'oxlint .',
    test: 'node --test',
    check:
      'pnpm lint && pnpm -r --filter "./examples/*" build && pnpm test && tsc --noEmit'
  });
  assert.equal(partial.status, 1, partial.stdout + partial.stderr);
  assert.equal(partial.output, '');
  const errors = partial.stdout
    .split('\n')
    .filter((line) => line.startsWith('::error::'));
  for (const part of ['pnpm -r --filter "./examples/*" build', 'tsc --noEmit'])
    assert.ok(
      errors.some((line) => line.includes(part)),
      partial.stdout
    );
  assert.equal(errors.length, 2, partial.stdout);

  // No splittable part at all fails too, and still names every part.
  const none = resolveChecks({ check: 'oxlint . && tsc --noEmit' });
  assert.equal(none.status, 1, none.stdout + none.stderr);
  assert.equal(none.output, '');
  const unsplit = none.stdout
    .split('\n')
    .filter((line) => line.startsWith('::error::'));
  for (const part of ['oxlint .', 'tsc --noEmit'])
    assert.ok(
      unsplit.some((line) => line.includes(part)),
      none.stdout
    );
  assert.equal(unsplit.length, 2, none.stdout);
});

test('a multiline gate part arrives whole in a single annotation', () => {
  // A workflow command ends at the first line break, so an unencoded newline
  // would cut the command the caller has to move out of the annotation.
  const multiline = resolveChecks({
    check: 'pnpm lint && # type checking\ntsc --noEmit'
  });
  assert.equal(multiline.status, 1, multiline.stdout + multiline.stderr);
  assert.equal(multiline.output, '');
  const lines = multiline.stdout.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, multiline.stdout);
  assert.ok(lines[0]!.startsWith('::error::'), multiline.stdout);
  assert.ok(
    lines[0]!.includes(
      "'# type checking%0Atsc --noEmit'. Move it into a named script."
    ),
    multiline.stdout
  );
});

test('only an absent gate script falls back; an empty one fails', () => {
  // Absent: the fallback tasks that exist run.
  const absent = resolveChecks({ lint: 'oxlint .' });
  assert.equal(absent.status, 0, absent.stdout + absent.stderr);
  assert.equal(absent.output, 'tasks=lint\n');

  // Present but empty, with the same fallback available: an error, not lint.
  for (const check of ['', '   ']) {
    const empty = resolveChecks({ lint: 'oxlint .', check });
    assert.equal(empty.status, 1, empty.stdout + empty.stderr);
    assert.equal(empty.output, '');
    assert.ok(
      empty.stdout
        .split('\n')
        .some(
          (line) => line.startsWith('::error::') && line.includes("'check'")
        ),
      empty.stdout
    );
  }
});

test('draft pull requests skip CodeQL and leave both gates skipped, not green', () => {
  const codeql = readFileSync('.github/workflows/_codeql.yml', 'utf8');
  const condition = (job: string) => {
    const expression = codeql
      .split(`\n  ${job}:\n`)[1]
      ?.match(/^    if: (.+)$/mu)?.[1];
    assert.ok(expression, job);
    return expression;
  };
  for (const [event, draft, analysis, group, gate] of [
    ['pull_request', true, false, false, false],
    ['pull_request', false, true, false, true],
    ['push', undefined, true, false, true],
    ['merge_group', undefined, false, true, true]
  ] as const) {
    const context = {
      github: {
        event_name: event,
        event: { pull_request: { draft }, repository: { visibility: 'public' } }
      },
      needs: { analyze: { result: analysis ? 'success' : 'skipped' } },
      'cancelled()': false
    };
    assert.equal(evaluate(condition('analyze'), context), analysis, event);
    assert.equal(evaluate(condition('analyze-group'), context), group, event);
    assert.equal(evaluate(condition('gate'), context), gate, event);
    assert.equal(
      evaluate(condition('gate'), { ...context, 'cancelled()': true }),
      false,
      event
    );
  }
  assert.equal(
    evaluate(condition('analyze-group'), {
      github: { event_name: 'merge_group', event: { repository: {} } }
    }),
    false
  );
  const stub = readFileSync('.github/workflows/codeql.yml', 'utf8');
  assert.match(stub, /types: \[[^\]]*ready_for_review[^\]]*\]/u);
});

// Evaluates the subset of the Actions expression language a job `if:` here
// uses — `||`, `&&`, `!`, parentheses, `==`/`!=`, string and boolean literals,
// context paths and `cancelled()` — with its documented loose equality: values
// of different types compare as numbers (null and false are 0, true is 1), and
// strings compare case-insensitively.
function evaluate(
  expression: string,
  context: Record<string, unknown>
): boolean {
  const source = expression.replace(/^\$\{\{\s*|\s*\}\}$/gu, '');
  const tokens =
    source.match(/\|\||&&|[!=]=|!|\(|\)|'(?:[^']|'')*'|[\w.-]+(?:\(\))?/gu) ??
    [];
  assert.equal(tokens.join(''), source.replace(/\s+/gu, ''), source);
  let at = 0;
  const truthy = (value: unknown) =>
    !(value === null || value === false || value === 0 || value === '') &&
    !Number.isNaN(value);
  const equal = (left: unknown, right: unknown) =>
    typeof left === 'string' && typeof right === 'string'
      ? left.toLowerCase() === right.toLowerCase()
      : typeof left === typeof right
        ? left === right
        : Number(left) === Number(right);
  const primary = (): unknown => {
    const token = tokens[at++]!;
    if (token === '(') {
      const value = or();
      assert.equal(tokens[at++], ')', source);
      return value;
    }
    if (token === '!') return !truthy(primary());
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (token === 'true' || token === 'false') return token === 'true';
    if (token in context) return context[token];
    return token
      .split('.')
      .reduce<unknown>(
        (value, key) =>
          (value as Record<string, unknown> | null)?.[key] ?? null,
        context
      );
  };
  const equality = (): unknown => {
    let left = primary();
    while (tokens[at] === '==' || tokens[at] === '!=') {
      const negate = tokens[at++] === '!=';
      left = equal(left, primary()) !== negate;
    }
    return left;
  };
  const and = (): unknown => {
    let left = equality();
    while (tokens[at] === '&&') {
      at++;
      const right = equality();
      left = truthy(left) && truthy(right);
    }
    return left;
  };
  const or = (): unknown => {
    let left = and();
    while (tokens[at] === '||') {
      at++;
      const right = and();
      left = truthy(left) || truthy(right);
    }
    return left;
  };
  const result = or();
  assert.equal(at, tokens.length, source);
  return truthy(result);
}

test('push, ready pull requests and merge groups run CI while draft pull requests skip both jobs', () => {
  const body = readFileSync('.github/workflows/_ci-check.yml', 'utf8');
  const condition = (job: string) => {
    const match = body
      .split(`\n  ${job}:\n`)[1]
      ?.match(/^    if: (.+)$/mu)?.[1];
    assert.ok(match, `Missing if: on ${job}`);
    return match;
  };
  const check = condition('check');
  const gate = condition('gate');
  // Pinned verbatim as well: under the documented coercion the bare
  // `draft == false` also holds on a push, so only the wording proves the
  // event is named rather than left to `null == false`.
  assert.equal(
    check,
    "github.event_name != 'pull_request' || github.event.pull_request.draft == false"
  );

  for (const [event, pullRequest, runs] of [
    ['push', undefined, true],
    ['workflow_dispatch', undefined, true],
    ['merge_group', undefined, true],
    ['pull_request', { draft: false }, true],
    ['pull_request', { draft: true }, false]
  ] as const) {
    const github = {
      event_name: event,
      event: pullRequest ? { pull_request: pullRequest } : {}
    };
    assert.equal(
      evaluate(check, { github }),
      runs,
      `check on ${event} (${JSON.stringify(pullRequest)})`
    );
    // The gate judges whatever the check did: a failing check still reaches
    // it — and its script fails on `failure` — while a skipped one skips it.
    const checkResults = runs ? ['success', 'failure'] : ['skipped'];
    if (event === 'merge_group') checkResults.push('skipped');
    for (const checkResult of checkResults) {
      assert.equal(
        evaluate(gate, {
          github,
          inputs: { gate: true, 'test-shards': '' },
          needs: { check: { result: checkResult } },
          'cancelled()': false
        }),
        runs,
        `gate on ${event} after ${checkResult}`
      );
    }
  }
});

const AREA_FILTERS = [
  'tools:',
  '  - tools/**',
  "  - '*'",
  'core:',
  '  - services/core/**/*.json # comment',
  '  - "packages/**/Capacity.java"',
  'negated:',
  '  - tools/**',
  "  - '!tools/docs/**'",
  'braced:',
  "  - 'src/**/*.{ts,js}'",
  ''
].join('\n');

function git(cwd: string, ...args: string[]): string {
  const run = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_CONFIG_GLOBAL: '/dev/null'
    }
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

function fingerprints(root: string, sha: string): Record<string, string> {
  const output = join(root, 'output');
  writeFileSync(output, '');
  const run = spawnSync(
    'bash',
    ['-c', script('Compute the area fingerprints', '_detect-changes.yml')],
    {
      env: {
        ...process.env,
        RUNNER_TEMP: root,
        GITHUB_OUTPUT: output,
        FILTERS: AREA_FILTERS,
        TOKEN: '',
        SERVER_URL: `file://${root}`,
        REPOSITORY: 'source',
        SHA: sha
      },
      encoding: 'utf8'
    }
  );
  assert.equal(run.status, 0, run.stderr);
  const lines = readFileSync(output, 'utf8').trim().split('\n');
  assert.equal(
    lines[0],
    'names=["tools","core","negated","braced"]',
    'every filter is named, fingerprinted or not'
  );
  const line = lines.find((entry) => entry.startsWith('fingerprints='));
  assert.ok(line, run.stdout);
  return JSON.parse(line.slice('fingerprints='.length));
}

test('area fingerprints follow the matched content and skip filters git cannot reproduce', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-fingerprint-'));
  const source = join(root, 'source');
  const write = (path: string, content: string) => {
    mkdirSync(join(source, path, '..'), { recursive: true });
    writeFileSync(join(source, path), content);
  };
  try {
    mkdirSync(source);
    git(source, 'init', '-q');
    git(source, 'config', 'uploadpack.allowFilter', 'true');
    git(source, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    write('package.json', '{}');
    write('tools/cli/run.ts', 'one');
    write('services/core/app/config.json', '{}');
    write('services/core/app/Model.php', '<?php');
    write('packages/minecraft/a/Capacity.java', 'class A {}');
    const commit = (message: string) => {
      git(source, 'add', '-A');
      git(
        source,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '-qm',
        message
      );
      return git(source, 'rev-parse', 'HEAD');
    };

    const first = fingerprints(root, commit('first'));
    assert.deepEqual(Object.keys(first), ['tools', 'core']);
    for (const value of Object.values(first))
      assert.match(value, /^[0-9a-f]{64}$/);

    write('services/core/app/Model.php', '<?php // outside every pattern');
    const outside = fingerprints(root, commit('outside'));
    assert.deepEqual(
      outside,
      first,
      'a file no pattern matches changes nothing'
    );

    write('packages/minecraft/a/Capacity.java', 'class B {}');
    const core = fingerprints(root, commit('core'));
    assert.equal(core.tools, first.tools);
    assert.notEqual(core.core, first.core, 'a /**/ match moves the area');

    write('README.md', 'root file');
    const rooted = fingerprints(root, commit('root'));
    assert.notEqual(rooted.tools, core.tools, "'*' matches a new root file");
    assert.equal(rooted.core, core.core);

    git(source, 'revert', '--no-edit', 'HEAD', 'HEAD~1');
    const reverted = fingerprints(root, git(source, 'rev-parse', 'HEAD'));
    assert.deepEqual(
      reverted,
      outside,
      'a revert lands on a fingerprint that already passed'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unreachable tree fails open with no fingerprint at all', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-fingerprint-open-'));
  try {
    assert.deepEqual(fingerprints(root, '0'.repeat(40)), {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an area runs unless forced off its exact green fingerprint', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-fingerprint-decide-'));
  const output = join(root, 'output');
  const fp = (char: string) => char.repeat(64);
  const decide = (env: Record<string, string>) => {
    writeFileSync(output, '');
    const run = spawnSync(
      'bash',
      ['-c', script('Decide which areas run', '_detect-changes.yml')],
      {
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: join(root, 'summary'),
          NAMES: '["tools","core","bots","raw"]',
          FINGERPRINTS: JSON.stringify({
            tools: fp('a'),
            core: fp('b'),
            bots: fp('c')
          }),
          GREEN: JSON.stringify([
            { context: 'ci-area/tools', description: fp('a') },
            { context: 'ci-area/core', description: fp('f') },
            { context: 'ci-area/elsewhere', description: fp('c') }
          ]),
          FORCE: 'false',
          ...env
        },
        encoding: 'utf8'
      }
    );
    assert.equal(run.status, 0, run.stderr);
    return readFileSync(output, 'utf8').trim();
  };
  try {
    assert.equal(
      decide({}),
      'changes=["core","bots","raw"]\nverified=["tools"]',
      'only the exact context and fingerprint count'
    );
    assert.equal(
      decide({ FORCE: 'true' }),
      'changes=["tools","core","bots","raw"]\nverified=[]'
    );
    assert.equal(
      decide({ GREEN: '', FINGERPRINTS: '' }),
      'changes=["tools","core","bots","raw"]\nverified=[]',
      'a failed lookup runs everything'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('recording writes one status per named area and refuses malformed input', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-fingerprint-record-'));
  const calls = join(root, 'calls');
  writeFileSync(
    join(root, 'curl'),
    ['#!/bin/sh', 'echo "$* $(cat)" >> "$CALLS"', ''].join('\n'),
    { mode: 0o755 }
  );
  const fp = 'd'.repeat(64);
  const record = (env: Record<string, string>) => {
    writeFileSync(calls, '');
    const run = spawnSync(
      'bash',
      [
        '-c',
        script(
          'Mark the green areas on this commit',
          '_record-area-fingerprints.yml'
        )
      ],
      {
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          CALLS: calls,
          TOKEN: 't',
          API_URL: 'https://api.example',
          REPOSITORY: 'o/r',
          HEAD_REPOSITORY: 'o/r',
          SHA: 'abc',
          RUN_URL: 'https://run',
          FINGERPRINTS: JSON.stringify({ tools: fp, core: fp }),
          AREAS: '*',
          ...env
        },
        encoding: 'utf8'
      }
    );
    return {
      status: run.status,
      calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean)
    };
  };
  try {
    const all = record({});
    assert.equal(all.status, 0);
    assert.equal(all.calls.length, 2);
    assert.match(all.calls[0], /\/repos\/o\/r\/statuses\/abc /);
    assert.match(all.calls[0], /"context":"ci-area\/tools"/);
    assert.match(all.calls[0], new RegExp(`"description":"${fp}"`));

    const named = record({ AREAS: '["core","unknown"]' });
    assert.equal(named.status, 0);
    assert.equal(named.calls.length, 1);
    assert.match(named.calls[0], /ci-area\/core/);

    assert.deepEqual(record({ HEAD_REPOSITORY: 'fork/r' }), {
      status: 0,
      calls: []
    });
    assert.deepEqual(record({ FINGERPRINTS: '' }), { status: 0, calls: [] });
    assert.equal(record({ AREAS: 'tools' }).status, 1);
    assert.equal(
      record({ FINGERPRINTS: JSON.stringify({ tools: 'nope' }) }).status,
      1
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A stand-in for `gh` that answers from fixture files the way the real one
// does: `--paginate` reads every page (`<name>.json`, `<name>.2.json`), a page
// read without it stops at the first, `--jq` runs per page, and `<name>.fail`
// turns the call into an error with no JSON on stdout.
const FAKE_GH = [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  'echo "$*" >> "$FAKE/calls"',
  'jqexpr=',
  'paginate=false',
  'args=()',
  'while [ $# -gt 0 ]; do',
  '  case "$1" in',
  '  --jq) jqexpr=$2; shift 2 ;;',
  '  --paginate) paginate=true; shift ;;',
  '  *) args+=("$1"); shift ;;',
  '  esac',
  'done',
  'respond() {',
  '  if [ -e "$FAKE/$1.fail" ]; then echo "HTTP 502: Bad Gateway" >&2; exit 1; fi',
  '  pages=("$FAKE/$1.json")',
  '  if [ "$paginate" = true ] && [ -e "$FAKE/$1.2.json" ]; then pages+=("$FAKE/$1.2.json"); fi',
  '  for page in "${pages[@]}"; do',
  '    if [ -n "$jqexpr" ]; then jq -r "$jqexpr" "$page"; else cat "$page"; fi',
  '  done',
  '  exit "$(cat "$FAKE/$1.exit" 2>/dev/null || echo 0)"',
  '}',
  'case "${args[*]}" in',
  '"api repos/o/r/pulls?"*) respond pulls ;;',
  '"api repos/o/r/pulls/"*"/reviews") respond reviews ;;',
  '"api repos/o/r/rules/branches/"*) respond rules ;;',
  '"api repos/o/r/branches/"*) respond branch ;;',
  '"api repos/o/r/git/ref/heads/"*) respond tip ;;',
  '"api repos/o/r/collaborators/"*) respond permission ;;',
  '"pr view "*) respond view ;;',
  '"pr checks "*) respond checks ;;',
  '*) echo "unexpected gh call: $*" >&2; exit 2 ;;',
  'esac',
  ''
].join('\n');

function queueStep(
  file: string,
  name: string,
  fixtures: Record<string, unknown>,
  env: Record<string, string> = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-queue-'));
  const output = join(root, 'output');
  writeFileSync(output, '');
  writeFileSync(join(root, 'calls'), '');
  writeFileSync(join(root, 'gh'), FAKE_GH, { mode: 0o755 });
  for (const [key, value] of Object.entries(fixtures)) {
    if (value === undefined) continue;
    if (key.endsWith('.fail')) writeFileSync(join(root, key), '');
    else if (key.endsWith('.exit'))
      writeFileSync(join(root, key), String(value));
    else writeFileSync(join(root, `${key}.json`), JSON.stringify(value));
  }
  try {
    const run = spawnSync('bash', ['-c', script(name, file)], {
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        FAKE: root,
        GH_REPO: 'o/r',
        QUEUE_BRANCH_PREFIX: 'ai/queue-',
        INTEGRATION_BRANCH: 'dev',
        GITHUB_OUTPUT: output,
        ...env
      },
      encoding: 'utf8'
    });
    return {
      status: run.status,
      log: run.stdout + run.stderr,
      output: readFileSync(output, 'utf8').trim(),
      calls: readFileSync(join(root, 'calls'), 'utf8')
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const pull = (number: number, ref: string, repo: string | null = 'o/r') => ({
  number,
  head: { ref, repo: repo === null ? null : { full_name: repo } }
});

test('the queue branch is found on any page, only in this repository, and two stop the cut', () => {
  const tip = 'abcdef0123456789abcdef0123456789abcdef01';
  const step = (fixtures: Record<string, unknown>) =>
    queueStep(
      '_queue-branch.yml',
      'Is a queue branch already open?',
      { tip: { object: { sha: tip } }, ...fixtures },
      { PR: '5' }
    );

  const none = step({ pulls: [pull(4, 'ai/queue/inf-1-worker')] });
  assert.equal(none.status, 0, none.log);
  assert.equal(none.output, `branch=ai/queue-abcdef0\nsha=${tip}\ncreate=true`);

  const one = step({ pulls: [pull(3, 'ai/queue-1111111')] });
  assert.equal(one.status, 0, one.log);
  assert.equal(one.output, 'branch=ai/queue-1111111\ncreate=false');

  const two = step({
    pulls: [pull(3, 'ai/queue-1111111'), pull(8, 'ai/queue-2222222')]
  });
  assert.equal(two.status, 1);
  assert.equal(two.output, '');
  assert.match(two.log, /::error::2 queue PRs are open into dev/);

  const fork = step({
    pulls: [
      pull(3, 'ai/queue-2222222', 'fork/r'),
      pull(6, 'ai/queue-3333333', null)
    ]
  });
  assert.equal(fork.status, 0, fork.log);
  assert.match(fork.output, /create=true$/);

  const pageTwo = step({
    pulls: [pull(1, 'feat/a')],
    'pulls.2': [pull(150, 'ai/queue-4444444')]
  });
  assert.equal(pageTwo.status, 0, pageTwo.log);
  assert.equal(pageTwo.output, 'branch=ai/queue-4444444\ncreate=false');

  const failed = step({ 'pulls.fail': true });
  assert.equal(failed.status, 1);
  assert.equal(failed.output, '');
  assert.match(failed.log, /::error::Could not list/);
});

test("the queue PR is opened unless this repository's branch already has one", () => {
  const step = (fixtures: Record<string, unknown>) =>
    queueStep(
      '_fast-forward-queue.yml',
      'Is a queue PR already open?',
      fixtures,
      { BRANCH: 'ai/queue-1111111' }
    );

  const own = step({ pulls: [pull(3, 'ai/queue-1111111')] });
  assert.equal(own.status, 0, own.log);
  assert.equal(own.output, 'create=false');
  assert.match(own.calls, /head=o:ai\/queue-1111111/);

  const fork = step({ pulls: [pull(3, 'ai/queue-1111111', 'fork/r')] });
  assert.equal(fork.status, 0, fork.log);
  assert.equal(fork.output, 'create=true');

  const failed = step({ 'pulls.fail': true });
  assert.equal(failed.status, 1);
  assert.equal(failed.output, '');
});

const HEAD = 'c'.repeat(40);
const row = (name: string, bucket: string, event = 'pull_request') => ({
  name,
  bucket,
  event,
  workflow: event ? name.split(' / ')[0] : ''
});
const required = (...contexts: string[]) => ({
  type: 'required_status_checks',
  parameters: {
    required_status_checks: contexts.map((context) => ({ context }))
  }
});
const landable = {
  pulls: [pull(7, 'ai/queue-abc1234')],
  view: {
    number: 7,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'dev',
    headRefName: 'ai/queue-abc1234',
    headRefOid: HEAD,
    isCrossRepository: false,
    statusCheckRollup: [{}]
  },
  rules: [{ type: 'deletion' }, required('CI / Gate')],
  branch: { protection: { required_status_checks: { contexts: [] } } },
  checks: [row('CI / Gate', 'pass')],
  reviews: [
    { user: { login: 'maintainer' }, state: 'APPROVED', commit_id: HEAD }
  ],
  permission: { permission: 'admin' }
};
const pick = (
  fixtures: Record<string, unknown> = {},
  env: Record<string, string> = {}
) =>
  queueStep(
    '_fast-forward-queue.yml',
    'Pick the queue PR',
    { ...landable, ...fixtures },
    { INPUT_PR: '', ...env }
  );

test('the landing considers exactly one queue PR of this repository, on any page', () => {
  const one = pick();
  assert.equal(one.status, 0, one.log);
  assert.equal(one.output, `pr=7\nsha=${HEAD}`);

  const none = pick({ pulls: [pull(4, 'ai/queue/inf-1-worker')] });
  assert.equal(none.status, 0, none.log);
  assert.equal(none.output, '');
  assert.match(none.log, /nothing to do/);

  const two = pick({
    pulls: [pull(7, 'ai/queue-abc1234'), pull(9, 'ai/queue-def5678')]
  });
  assert.equal(two.status, 1);
  assert.equal(two.output, '');
  assert.match(
    two.log,
    /::error::2 queue PRs are open into dev \(#7 ai\/queue-abc1234,#9 ai\/queue-def5678\)/
  );

  const fork = pick({
    pulls: [pull(5, 'ai/queue-abc1234', 'fork/r'), pull(7, 'ai/queue-abc1234')]
  });
  assert.equal(fork.output, `pr=7\nsha=${HEAD}`, fork.log);
  assert.equal(
    pick({ pulls: [pull(5, 'ai/queue-abc1234', 'fork/r')] }).output,
    ''
  );

  const pageTwo = pick({
    pulls: [pull(1, 'feat/a'), pull(2, 'ai/queue/inf-2-worker')],
    'pulls.2': [pull(150, 'ai/queue-abc1234')]
  });
  assert.equal(pageTwo.status, 0, pageTwo.log);
  assert.equal(pageTwo.output, `pr=150\nsha=${HEAD}`);

  const failed = pick({ 'pulls.fail': true });
  assert.equal(failed.status, 1);
  assert.equal(failed.output, '');
  assert.match(failed.log, /::error::Could not list/);

  // A dispatch names the PR, so two open queue PRs are no longer ambiguous —
  // and nothing is listed at all.
  const dispatched = pick(
    { pulls: [pull(7, 'ai/queue-abc1234'), pull(9, 'ai/queue-def5678')] },
    { INPUT_PR: '7' }
  );
  assert.equal(dispatched.output, `pr=7\nsha=${HEAD}`, dispatched.log);
  assert.doesNotMatch(dispatched.calls, /pulls\?/);

  const injected = pick({}, { INPUT_PR: '7\n::error::x' });
  assert.equal(injected.status, 1);
  assert.equal(injected.output, '');
});

test('the landing waits for every expected check from the PR itself and never lands on red', () => {
  const lands = (fixtures: Record<string, unknown>) => {
    const run = pick(fixtures);
    assert.equal(run.status, 0, run.log);
    assert.equal(run.output, `pr=7\nsha=${HEAD}`, run.log);
  };
  const waits = (fixtures: Record<string, unknown>, reason: RegExp) => {
    const run = pick(fixtures);
    assert.equal(run.status, 0, run.log);
    assert.equal(run.output, '', run.log);
    assert.match(run.log, reason);
  };
  const fails = (fixtures: Record<string, unknown>, reason: RegExp) => {
    const run = pick(fixtures);
    assert.equal(run.status, 1, run.log);
    assert.equal(run.output, '');
    assert.match(run.log, reason);
  };

  // A green, B not registered yet.
  waits(
    { rules: [required('CI / Gate', 'PHP / Gate')] },
    /expected but not passed in this PR: PHP \/ Gate/
  );
  // A run that registers red later stops the landing, expected or not.
  waits(
    { checks: [row('CI / Gate', 'pass'), row('Lighthouse / summary', 'fail')] },
    /red: Lighthouse \/ summary/
  );
  waits({ checks: [row('CI / Gate', 'cancel')] }, /red: CI \/ Gate/);
  // Red CI without a draft gate is red, not "no checks".
  waits({ checks: [row('CI / Gate', 'fail')] }, /red: CI \/ Gate/);
  // The rows of a draft queue PR: its own Gate skipped, a push run green.
  waits(
    {
      checks: [
        row('CI / Gate', 'skipping'),
        row('CI / Gate', 'pass', 'push'),
        row('CI / Lint & Format', 'skipping')
      ]
    },
    /expected but not passed in this PR: CI \/ Gate/
  );
  // A green push run alone is another context.
  waits(
    { checks: [row('CI / Gate', 'pass', 'push')] },
    /expected but not passed in this PR: CI \/ Gate/
  );
  // `gh pr checks` signals pending with an exit code, not with missing JSON.
  waits(
    {
      checks: [row('CI / Gate', 'pass'), row('CodeQL / Gate', 'pending')],
      'checks.exit': 8
    },
    /pending: CodeQL \/ Gate/
  );
  // Nothing registered yet: gh errors, the rollup says empty.
  waits(
    { 'checks.fail': true, view: { ...landable.view, statusCheckRollup: [] } },
    /expected but not passed in this PR: CI \/ Gate/
  );

  // A failed read is not "not green yet".
  fails({ 'checks.fail': true }, /::error::Could not read the checks of PR #7/);
  fails({ 'rules.fail': true }, /::error::Could not read the rules on dev/);
  fails({ 'branch.fail': true }, /::error::Could not read the protection/);
  // Without an expected check an unregistered one cannot be detected.
  fails({ rules: [] }, /::error::No required status check applies to dev/);

  // A commit status or another App's check has no event and counts as it reports.
  lands({
    rules: [required('CI / Gate', 'OpenTofu Plan')],
    checks: [row('CI / Gate', 'pass'), row('OpenTofu Plan', 'pass', '')]
  });
  // A skipped check nobody requires is still fine, as is a push run beside the PR's.
  lands({
    checks: [
      row('CI / Gate', 'pass'),
      row('CI / Gate', 'pass', 'push'),
      row('Queue Branch / Cut the queue branch', 'skipping')
    ]
  });
  // Classic protection and duplicate rulesets name expected checks too.
  lands({
    rules: [],
    branch: {
      protection: { required_status_checks: { contexts: ['CI / Gate'] } }
    }
  });
  lands({ rules: [required('CI / Gate'), required('CI / Gate')] });

  // The earlier gates still hold.
  waits({ reviews: [] }, /no approval on the current head/);
  waits(
    { view: { ...landable.view, isDraft: true } },
    /not a ready PR into dev/
  );
});

test("a release deletes only the released PR's own branch, never by prefix", () => {
  const fake = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'call="$*"',
    'echo "$call" >> "$FAKE/calls"',
    'case "$call" in',
    '"api -X DELETE repos/o/r/git/refs/heads/"*)',
    '  [ ! -e "$FAKE/delete.fail" ] || exit 1',
    '  echo "${call##*/heads/}" >> "$FAKE/deleted" ;;',
    '"api repos/o/r/pulls/"*)',
    '  file="$FAKE/pull-${call##*/pulls/}.json"',
    '  [ -e "$file" ] || { echo "HTTP 404: Not Found" >&2; exit 1; }',
    '  cat "$file" ;;',
    '*) echo "unexpected gh call: $*" >&2; exit 2 ;;',
    'esac',
    ''
  ].join('\n');
  const released = (
    ref: string,
    { merged = true, repo = 'o/r' }: { merged?: boolean; repo?: string } = {}
  ) => ({
    merged_at: merged ? '2026-12-01T00:00:00Z' : null,
    head: { ref, repo: { full_name: repo } }
  });
  const step = (
    outputs: Record<string, string>,
    pulls: Record<string, unknown> = {},
    failDelete = false
  ) => {
    const root = mkdtempSync(join(tmpdir(), 'workflow-release-'));
    writeFileSync(join(root, 'gh'), fake, { mode: 0o755 });
    writeFileSync(join(root, 'calls'), '');
    writeFileSync(join(root, 'deleted'), '');
    if (failDelete) writeFileSync(join(root, 'delete.fail'), '');
    for (const [number, body] of Object.entries(pulls))
      writeFileSync(join(root, `pull-${number}.json`), JSON.stringify(body));
    try {
      const run = spawnSync(
        'bash',
        [
          '-c',
          script("Delete the released PR's branch", '_release-please.yml')
        ],
        {
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH}`,
            FAKE: root,
            GH_REPO: 'o/r',
            OUTPUTS: JSON.stringify(outputs)
          },
          encoding: 'utf8'
        }
      );
      return {
        status: run.status,
        log: run.stdout + run.stderr,
        deleted: readFileSync(join(root, 'deleted'), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean),
        calls: readFileSync(join(root, 'calls'), 'utf8')
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  // A second open release line keeps its branch: only the released PR is read.
  const root = step(
    { releases_created: 'true', release_created: 'true', prNumber: '12' },
    {
      12: released('release-please--branches--main'),
      13: released('release-please--branches--1.x', { merged: false })
    }
  );
  assert.equal(root.status, 0, root.log);
  assert.deepEqual(root.deleted, ['release-please--branches--main']);
  assert.doesNotMatch(root.calls, /repos\/o\/r\/branches|pulls\/13/);

  // Components name their PR under their path; one shared PR is read once.
  const components = step(
    {
      releases_created: 'true',
      'packages/a--prNumber': '20',
      'packages/b--prNumber': '20',
      'packages/c--prNumber': '21'
    },
    {
      20: released('release-please--branches--main--components--a'),
      21: released('release-please--branches--main--components--c')
    }
  );
  assert.equal(components.status, 0, components.log);
  assert.deepEqual(components.deleted, [
    'release-please--branches--main--components--a',
    'release-please--branches--main--components--c'
  ]);
  assert.equal(components.calls.match(/pulls\/20/g)?.length, 1);

  // No released PR, or one that is not provably ours, deletes nothing.
  for (const [outputs, pulls] of [
    [{ releases_created: 'true' }, {}],
    [{ releases_created: 'true', prNumber: '7; rm -rf' }, {}],
    [{ releases_created: 'true', prNumber: '30' }, {}],
    [
      { releases_created: 'true', prNumber: '31' },
      { 31: released('release-please--branches--main', { merged: false }) }
    ],
    [
      { releases_created: 'true', prNumber: '32' },
      { 32: released('release-please--branches--main', { repo: 'fork/r' }) }
    ],
    [{ releases_created: 'true', prNumber: '33' }, { 33: released('dev') }]
  ] as [Record<string, string>, Record<string, unknown>][]) {
    const none = step(outputs, pulls);
    assert.equal(none.status, 0, none.log);
    assert.deepEqual(none.deleted, []);
    assert.doesNotMatch(none.calls, /DELETE/);
    assert.match(none.log, /::warning::/);
  }

  // A failed delete warns and leaves the shipped release green.
  const failed = step(
    { releases_created: 'true', prNumber: '40' },
    { 40: released('release-please--branches--main') },
    true
  );
  assert.equal(failed.status, 0, failed.log);
  assert.match(failed.log, /::warning::Could not delete/);
});

// A base commit and a head commit on top of it, the shape `_release-owned-files.yml`
// sees once the pull request's merge commit is checked out: HEAD^1 is the base
// branch, HEAD the change. `null` in `head` deletes the file.
type Tree = Record<string, string | null>;
function ownedFiles(
  base: Tree,
  head: Tree,
  labels: string[] = [],
  options: { middle?: Tree; event?: string } = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-owned-'));
  const write = (files: Tree) => {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) rmSync(join(root, path));
      else {
        mkdirSync(join(root, path, '..'), { recursive: true });
        writeFileSync(join(root, path), content);
      }
    }
    git(root, 'add', '-A');
    git(
      root,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'commit'
    );
  };
  try {
    git(root, 'init', '-q');
    write(base);
    const policy = git(root, 'rev-parse', 'HEAD').trim();
    if (options.middle) write(options.middle);
    const immediate = git(root, 'rev-parse', 'HEAD').trim();
    write(head);
    const group = options.event === 'merge_group';
    const output = join(root, 'output');
    const run = spawnSync(
      'bash',
      [
        '-c',
        script(
          'Refuse edits to release-owned files',
          '_release-owned-files.yml'
        )
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          CONFIG_FILE: 'release-please-config.json',
          MANIFEST_FILE: '.release-please-manifest.json',
          PARSER_ROOT: process.cwd(),
          LABELS: JSON.stringify(labels),
          GITHUB_EVENT_NAME: options.event ?? '',
          GITHUB_OUTPUT: output,
          DIFF_BASE: options.event ? (group ? policy : immediate) : '',
          POLICY_BASE: options.event ? policy : ''
        },
        encoding: 'utf8'
      }
    );
    return { status: run.status, log: run.stdout + run.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const RELEASE_CONFIG = JSON.stringify({
  'release-type': 'node',
  packages: {
    '.': {},
    'crates/x': { 'release-type': 'rust', 'changelog-path': 'HISTORY.md' },
    'tools/y': { 'release-type': 'simple' },
    'go/z': { 'release-type': 'go', 'skip-changelog': true },
    'lib/p': { 'release-type': 'php' },
    'tools/e': {
      'release-type': 'go',
      'extra-files': [
        'src/version.ts',
        'chart.json',
        { type: 'json', path: '/meta.json', jsonpath: '$.release.version' },
        { type: 'toml', path: 'x.toml', jsonpath: '$.version' }
      ]
    }
  }
});

test('release ownership holds over the full merge group while a stack layer uses its immediate base', () => {
  const base = {
    'release-please-config.json': RELEASE_CONFIG,
    'CHANGELOG.md': 'Released\n',
    'package.json': '{"version":"1.0.0"}'
  };
  const middle = { 'CHANGELOG.md': 'Earlier member changed this\n' };
  const middleWithoutPolicy = { ...middle, 'release-please-config.json': null };
  const layer = { 'package.json': '{"version":"2.0.0"}' };
  assert.equal(
    ownedFiles(base, { 'index.js': '' }, [], { middle, event: 'pull_request' })
      .status,
    0
  );
  const stack = ownedFiles(base, layer, [], {
    middle: middleWithoutPolicy,
    event: 'pull_request'
  });
  assert.equal(stack.status, 1, stack.log);
  assert.match(stack.log, /package\.json/);
  assert.doesNotMatch(stack.log, /CHANGELOG\.md/);
  const group = ownedFiles(base, layer, ['release-please: override'], {
    middle,
    event: 'merge_group'
  });
  assert.equal(group.status, 1, group.log);
  assert.match(group.log, /CHANGELOG\.md/);
  assert.match(group.log, /package\.json/);
  assert.match(group.log, /serial/i);
});

test('the release ownership workflow verifies the stack trunk and its immediate PR base independently', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-native-stack-'));
  const commit = () => git(root, 'commit', '--allow-empty', '-qm', 'fixture');
  try {
    git(root, 'init', '-qb', 'trunk');
    commit();
    const trunk = git(root, 'rev-parse', 'HEAD');
    git(root, 'update-ref', 'refs/remotes/origin/dev', trunk);
    commit();
    const immediate = git(root, 'rev-parse', 'HEAD');
    git(root, 'checkout', '-qb', 'member');
    commit();
    const member = git(root, 'rev-parse', 'HEAD');
    const tree = git(root, 'rev-parse', 'HEAD^{tree}');
    const candidate = git(
      root,
      'commit-tree',
      tree,
      '-p',
      immediate,
      '-p',
      member,
      '-m',
      'candidate'
    );
    git(root, 'checkout', '--detach', '-q', candidate);
    const eventPath = join(root, 'event.json');
    const output = join(root, 'output');
    const event = {
      pull_request: {
        base: { ref: 'lower-layer', sha: immediate },
        head: { sha: member },
        stack: { base: { ref: 'dev', sha: trunk }, position: 2, size: 2 }
      }
    };
    const resolve = () => {
      writeFileSync(eventPath, JSON.stringify(event));
      writeFileSync(output, '');
      return spawnSync(
        'bash',
        [
          '-c',
          script(
            'Resolve release ownership revisions',
            '_release-owned-files.yml'
          )
        ],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_EVENT_NAME: 'pull_request',
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_OUTPUT: output,
            GITHUB_SHA: candidate
          }
        }
      );
    };
    const run = resolve();
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(
      readFileSync(output, 'utf8'),
      `applicable=true\nbase=${immediate}\npolicy=${trunk}\n`
    );
    event.pull_request.base.sha = trunk;
    assert.equal(
      resolve().status,
      1,
      'a stale immediate base cannot satisfy the guard'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const RELEASE_BASE: Tree = {
  'release-please-config.json': RELEASE_CONFIG,
  '.release-please-manifest.json': '{".": "1.0.0"}\n',
  'CHANGELOG.md': '# Changelog\n',
  'package.json': '{"name": "a", "version": "1.0.0", "dependencies": {}}\n',
  'crates/x/HISTORY.md': '# History\n',
  'crates/x/CHANGELOG.md': '# Not the configured changelog\n',
  'crates/x/Cargo.toml':
    '[package]\nname = "x"\nversion = "1.0.0"\n\n[dependencies]\nserde = "1.0.0"\n',
  'tools/y/version.txt': '1.0.0\n',
  'tools/y/CHANGELOG.md': '# Changelog\n',
  'go/z/CHANGELOG.md': '# Not written: skip-changelog\n',
  'lib/p/composer.json': '{"name": "p/p", "version": "1.0.0"}\n',
  'tools/e/src/version.ts':
    'export const version = "1.0.0"; // x-release-please-version\nexport const name = "e";\n',
  'tools/e/chart.json': '{"version": "1.0.0", "name": "e"}\n',
  'meta.json': '{"release": {"version": "1.0.0"}, "title": "e"}\n',
  'tools/e/x.toml': 'version = "1.0.0"\ntitle = "e"\n'
};

test('a repo without a release-please config passes whatever it changes', () => {
  const run = ownedFiles(
    { 'CHANGELOG.md': '# Changelog\n', 'package.json': '{"version": "1.0.0"}' },
    { 'CHANGELOG.md': '# Edited\n', 'package.json': '{"version": "2.0.0"}' }
  );
  assert.equal(run.status, 0, run.log);
  assert.doesNotMatch(run.log, /::error/);
});

test('bumpthis protects the default changelog from the base configuration', () => {
  const run = ownedFiles(
    { 'bumpthis.json': '{}', 'CHANGELOG.md': '# Changelog\n' },
    { 'bumpthis.json': null, 'CHANGELOG.md': '# Edited\n' }
  );
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, /::error file=CHANGELOG\.md::/);
});

test('bumpthis derives custom and component-default changelogs in every format', () => {
  const configs = {
    'bumpthis.toml':
      '[components.web]\npath = "apps/web"\n[components.cli]\n[changelog-files]\nweb = "docs/WEB.md"\n',
    'bumpthis.yaml':
      'components:\n  web: {path: apps/web}\n  cli: {}\nchangelog-files:\n  web: docs/WEB.md\n',
    'bumpthis.json':
      '{"components":{"web":{"path":"apps/web"},"cli":{}},"changelog-files":{"web":"docs/WEB.md"}}'
  };
  for (const [file, config] of Object.entries(configs)) {
    const run = ownedFiles(
      {
        [file]: config,
        'apps/web/CHANGELOG.md': '# Unused\n',
        'cli/CHANGELOG.md': '# Changelog\n',
        'docs/WEB.md': '# Web\n'
      },
      {
        'apps/web/CHANGELOG.md': '# Edited\n',
        'cli/CHANGELOG.md': '# Edited\n',
        'docs/WEB.md': '# Edited\n'
      }
    );
    assert.equal(run.status, 1, run.log);
    assert.match(run.log, /::error file=cli\/CHANGELOG\.md::/);
    assert.match(run.log, /::error file=docs\/WEB\.md::/);
    assert.doesNotMatch(run.log, /::error file=apps\/web\/CHANGELOG\.md::/);
  }
});

test('bumpthis protects the selected version field and allows dependency edits', () => {
  const base = {
    'bumpthis.json':
      '{"version-files":[{"path":"package.json","updater":"json","key":"$.version"}]}',
    'package.json': '{"version":"1.0.0","dependencies":{"lib":"^1"}}',
    'package-lock.json': '{"version":"1.0.0"}'
  };
  const version = ownedFiles(base, {
    'package.json': '{"version":"2.0.0","dependencies":{"lib":"^1"}}'
  });
  assert.equal(version.status, 1, version.log);
  assert.match(version.log, /::error file=package\.json::/);

  const dependency = ownedFiles(base, {
    'package.json': '{"version":"1.0.0","dependencies":{"lib":"^2"}}',
    'package-lock.json': '{"version":"2.0.0"}'
  });
  assert.equal(dependency.status, 0, dependency.log);
});

test('bumpthis protects the manifests it discovers without a config entry', () => {
  const lock = (own: string, lib: string) =>
    `version = 4\n\n[[package]]\nname = "crate"\nversion = "${own}"\n\n[[package]]\nname = "lib"\nversion = "${lib}"\n`;
  const crate = (version: string, lib: string) =>
    `[package]\nname = "crate"\nversion = "${version}"\n\n[dependencies]\nlib = "${lib}"\n`;
  for (const [config, root] of [
    ['draft = false\n', ''],
    ['[components.crate]\npath = "crates/crate"\n', 'crates/crate/']
  ] as const) {
    const base = {
      'bumpthis.toml': config,
      'Cargo.lock': lock('1.0.0', '1.0.0'),
      [`${root}Cargo.toml`]: crate('1.0.0', '1'),
      [`${root}package.json`]: '{"version":"1.0.0","dependencies":{"a":"^1"}}'
    };
    for (const [file, text] of [
      ['Cargo.lock', lock('2.0.0', '1.0.0')],
      [`${root}Cargo.toml`, crate('2.0.0', '1')],
      [`${root}package.json`, '{"version":"2.0.0","dependencies":{"a":"^1"}}']
    ] as const) {
      const rejected = ownedFiles(base, { [file]: text });
      assert.equal(rejected.status, 1, rejected.log);
      assert.ok(rejected.log.includes(`::error file=${file}::`), rejected.log);
    }
    const dependencies = ownedFiles(base, {
      'Cargo.lock': lock('1.0.0', '1.1.0'),
      [`${root}Cargo.toml`]: crate('1.0.0', '1.1'),
      [`${root}package.json`]: '{"version":"1.0.0","dependencies":{"a":"^2"}}'
    });
    assert.equal(dependencies.status, 0, dependencies.log);
  }
});

test('bumpthis guards declared version markers with the existing override label', () => {
  const base = {
    'bumpthis.toml':
      '[version-markers]\n"example.js" = ["// release version"]\n',
    'example.js':
      'const version = "1.0.0"; // release version\nlet name = "a";\n'
  };
  const change = {
    'example.js':
      'const version = "2.0.0"; // release version\nlet name = "a";\n'
  };
  const rejected = ownedFiles(base, change);
  assert.equal(rejected.status, 1, rejected.log);
  assert.match(rejected.log, /::error file=example\.js::/);

  const allowed = ownedFiles(base, change, ['release-please: override']);
  assert.equal(allowed.status, 0, allowed.log);
  assert.match(allowed.log, /::warning file=example\.js::/);

  const unrelated = ownedFiles(base, {
    'example.js':
      'const version = "1.0.0"; // release version\nlet name = "b";\n'
  });
  assert.equal(unrelated.status, 0, unrelated.log);
});

test('bumpthis follows a filter to one array entry and allows the others to change', () => {
  const lock = (own: string, lib: string) =>
    `version = 4\n\n[[package]]\nname = "app"\nversion = "${own}"\n\n[[package]]\nname = "lib"\nversion = "${lib}"\n`;
  for (const key of [
    "$.package[?@.name == 'app'].version",
    '$.package[?@.name=="app"].version'
  ]) {
    const base = {
      'bumpthis.json': JSON.stringify({
        'version-files': [{ path: 'src/Cargo.lock', updater: 'toml', key }]
      }),
      'src/Cargo.lock': lock('1.0.0', '1.0.0')
    };
    const version = ownedFiles(base, {
      'src/Cargo.lock': lock('2.0.0', '1.0.0')
    });
    assert.equal(version.status, 1, version.log);
    assert.match(version.log, /::error file=src\/Cargo\.lock::/);

    const dependency = ownedFiles(base, {
      'src/Cargo.lock': lock('1.0.0', '1.1.0')
    });
    assert.equal(dependency.status, 0, dependency.log);

    // A second entry of that name leaves nothing to select, so the file counts whole.
    const ambiguous = ownedFiles(
      {
        ...base,
        'src/Cargo.lock': `${lock('1.0.0', '1.0.0')}\n[[package]]\nname = "app"\nversion = "0.1.0"\n`
      },
      { 'src/Cargo.lock': lock('1.0.0', '1.1.0') }
    );
    assert.equal(ambiguous.status, 1, ambiguous.log);
  }
});

test('bumpthis protects the whole file when the version selector cannot be followed', () => {
  for (const key of ['$.missing', '$.packages[?@.name == "app"].version']) {
    const config = JSON.stringify({
      'version-files': [{ path: 'package.json', updater: 'json', key }]
    });
    const run = ownedFiles(
      { 'bumpthis.json': config, 'package.json': '{"name":"app"}' },
      { 'package.json': '{"name":"renamed"}' }
    );
    assert.equal(run.status, 1, run.log);
    assert.match(run.log, /::error file=package\.json::/);
  }
});

test('bumpthis rejects malformed or multiple native configs even with the override', () => {
  for (const [file, invalid] of [
    ['bumpthis.toml', 'draft = invalid'],
    ['bumpthis.yaml', 'version-files: ['],
    ['bumpthis.json', '{"version-files":{}}']
  ]) {
    const run = ownedFiles({ [file]: invalid }, { [file]: null }, [
      'release-please: override'
    ]);
    assert.equal(run.status, 1, run.log);
    assert.ok(run.log.includes(`::error file=${file}::`), run.log);
  }
  const multiple = ownedFiles(
    { 'bumpthis.toml': 'draft = true', 'bumpthis.yaml': '{}' },
    { 'bumpthis.toml': null }
  );
  assert.equal(multiple.status, 1, multiple.log);
  assert.match(multiple.log, /::error.*bumpthis\.toml.*bumpthis\.yaml/);
});

test('the base bumpthis config takes precedence over release-please during migration', () => {
  const run = ownedFiles(
    {
      ...RELEASE_BASE,
      'bumpthis.json': '{"changelog-files":{".":"NEWS.md"}}',
      'NEWS.md': '# News\n'
    },
    {
      'bumpthis.json': null,
      'NEWS.md': '# Edited\n',
      'CHANGELOG.md': '# Edited\n',
      '.release-please-manifest.json': '{".":"2.0.0"}'
    }
  );
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, /::error file=NEWS\.md::/);
  assert.doesNotMatch(
    run.log,
    /::error file=(CHANGELOG\.md|\.release-please-manifest\.json)::/
  );
});

test('the owned files are derived from the release-please config and manifest', () => {
  for (const [change, owned] of [
    [{ '.release-please-manifest.json': '{".": "1.1.0"}\n' }, true],
    [{ 'CHANGELOG.md': '# Changelog\n\n## 1.1.0\n' }, true],
    [{ 'crates/x/HISTORY.md': '# History\n\n## 1.1.0\n' }, true],
    [{ 'crates/x/CHANGELOG.md': '# Edited\n' }, false],
    [{ 'tools/y/CHANGELOG.md': '# Edited\n' }, true],
    [{ 'go/z/CHANGELOG.md': '# Edited\n' }, false],
    [
      {
        'package.json':
          '{"name": "a", "version": "1.1.0", "dependencies": {}}\n'
      },
      true
    ],
    [
      {
        'package.json':
          '{"name": "a", "version": "1.0.0", "dependencies": {"b": "1"}}\n'
      },
      false
    ],
    [
      {
        'crates/x/Cargo.toml':
          '[package]\nname = "x"\nversion = "1.1.0"\n\n[dependencies]\nserde = "1.0.0"\n'
      },
      true
    ],
    [
      {
        'crates/x/Cargo.toml':
          '[package]\nname = "x"\nversion = "1.0.0"\n\n[dependencies]\nserde = "1.1.0"\n'
      },
      false
    ],
    [{ 'tools/y/version.txt': '1.1.0\n' }, true],
    [{ 'lib/p/composer.json': '{"name": "p/p", "version": "1.1.0"}\n' }, true],
    [
      { 'lib/p/composer.json': '{"name": "p/renamed", "version": "1.0.0"}\n' },
      false
    ],
    [
      {
        'tools/e/src/version.ts':
          'export const version = "1.1.0"; // x-release-please-version\nexport const name = "e";\n'
      },
      true
    ],
    [
      {
        'tools/e/src/version.ts':
          'export const version = "1.0.0"; // x-release-please-version\nexport const name = "f";\n'
      },
      false
    ],
    [{ 'tools/e/chart.json': '{"version": "1.1.0", "name": "e"}\n' }, true],
    [{ 'tools/e/chart.json': '{"version": "1.0.0", "name": "f"}\n' }, false],
    [
      { 'meta.json': '{"release": {"version": "1.1.0"}, "title": "e"}\n' },
      true
    ],
    [
      { 'meta.json': '{"release": {"version": "1.0.0"}, "title": "f"}\n' },
      false
    ],
    [{ 'tools/e/x.toml': 'version = "1.0.0"\ntitle = "f"\n' }, true]
  ] as [Tree, boolean][]) {
    const [path] = Object.keys(change);
    const run = ownedFiles(RELEASE_BASE, change);
    assert.equal(run.status, owned ? 1 : 0, `${path}: ${run.log}`);
    if (owned)
      assert.ok(
        run.log.includes(`::error file=${path}::`),
        `${path}: ${run.log}`
      );
    else assert.doesNotMatch(run.log, /::error/, `${path}: ${run.log}`);
  }
});

// One package per strategy whose version files go beyond a manifest field.
// Every file carries a dependency beside the version, so a fixture can bump
// either one: release-please writes only the version.
const STRATEGY_CONFIG = JSON.stringify({
  packages: {
    'go/g': { 'release-type': 'go', 'version-file': 'version.go' },
    'node/n': { 'release-type': 'node' },
    'py/p': { 'release-type': 'python' },
    'rust/w': { 'release-type': 'rust' },
    'rust/s': { 'release-type': 'rust' },
    'rust/r': { 'release-type': 'rust' }
  }
});

const CARGO_LOCK = (own: Record<string, string>, serde: string) =>
  [
    'version = 3',
    ...Object.entries(own).map(
      ([name, version]) =>
        `[[package]]\nname = "${name}"\nversion = "${version}"\ndependencies = [\n "serde",\n]`
    ),
    `[[package]]\nname = "serde"\nversion = "${serde}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "0123"`
  ].join('\n\n') + '\n';

const NODE_LOCK = (own: string, dep: string) =>
  JSON.stringify({
    name: 'n',
    version: own,
    lockfileVersion: 3,
    packages: {
      '': { name: 'n', version: own },
      'node_modules/left-pad': { version: dep }
    }
  }) + '\n';

const RUST_REGISTRY_A = (registry: string, table: string, byPath: string) =>
  `[package]\nname = "a"\nversion = "1.0.0"\n\n[dependencies]\nb = "${registry}"\n\n` +
  `[dev-dependencies]\nb = { version = "${table}" }\n\n` +
  `[target.'cfg(unix)'.dependencies]\nb = { path = "../b", version = "${byPath}" }\n`;

const STRATEGY_BASE: Tree = {
  'release-please-config.json': STRATEGY_CONFIG,
  '.release-please-manifest.json': '{}\n',
  'go/g/version.go':
    'package g\n\nconst Version = "1.0.0"\n\nconst Dependency = "1.0.0"\n',
  'node/n/package.json': '{"name": "n", "version": "1.0.0"}\n',
  'node/n/npm-shrinkwrap.json': NODE_LOCK('1.0.0', '1.0.0'),
  'node/n/samples/package.json':
    '{"dependencies": {"n": "^1.0.0", "left-pad": "1.0.0"}}\n',
  'py/p/pyproject.toml':
    '[project]\nname = "my-pkg"\nversion = "1.0.0"\ndependencies = [\n  "requests>=2.0",\n]\n',
  'py/p/setup.cfg':
    '[metadata]\nname = my-pkg\nversion = 1.0.0\n\n[options]\ninstall_requires = requests>=2.0\n',
  'py/p/setup.py':
    'setup(name="my-pkg", version="1.0.0", install_requires=["requests>=2.0"])\n',
  'py/p/src/my_pkg/__init__.py': '__version__ = "1.0.0"\nrequires = "2.0"\n',
  'py/p/lib/version.py': "__version__ = '1.0.0'\nrequires = '2.0'\n",
  'rust/w/Cargo.toml':
    '[workspace]\nmembers = ["a", "b"]\n\n[workspace.dependencies]\nserde = "1.0.0"\n',
  'rust/w/a/Cargo.toml':
    '[package]\nname = "a"\nversion = "1.0.0"\n\n[dependencies]\nb = { path = "../b", version = "1.0.0" }\nserde = "1.0.0"\n',
  'rust/w/b/Cargo.toml':
    '[package]\nname = "b"\nversion = "1.0.0"\n\n[target.\'cfg(unix)\'.dependencies]\nlibc = "0.2.0"\n',
  'rust/w/Cargo.lock': CARGO_LOCK({ a: '1.0.0', b: '1.0.0' }, '1.0.0'),
  'rust/s/Cargo.toml':
    '[package]\nname = "s"\n"version" = "1.0.0"\n\n[dependencies]\nserde = "1.0.0"\n',
  'rust/s/Cargo.lock': CARGO_LOCK({ s: '1.0.0' }, '1.0.0'),
  // a workspace whose crate `a` depends on `b` from the registry and, for one
  // target only, by path: the Cargo updater rewrites only the path dependency
  'rust/r/Cargo.toml': '[workspace]\nmembers = ["a", "b"]\n',
  'rust/r/a/Cargo.toml': RUST_REGISTRY_A('1.0.0', '1.0.0', '1.0.0'),
  'rust/r/b/Cargo.toml': '[package]\nname = "b"\nversion = "1.0.0"\n'
};

test('the version files each strategy writes are owned, and only their version', () => {
  for (const [change, owned] of [
    // go: the configured version-file's `const Version`
    [
      {
        'go/g/version.go':
          'package g\n\nconst Version = "1.1.0"\n\nconst Dependency = "1.0.0"\n'
      },
      true
    ],
    [
      {
        'go/g/version.go':
          'package g\n\nconst Version = "1.0.0"\n\nconst Dependency = "1.1.0"\n'
      },
      false
    ],
    // node: npm-shrinkwrap.json beside package-lock.json, and the samples
    [{ 'node/n/npm-shrinkwrap.json': NODE_LOCK('1.1.0', '1.0.0') }, true],
    [{ 'node/n/npm-shrinkwrap.json': NODE_LOCK('1.0.0', '1.1.0') }, false],
    [
      {
        'node/n/samples/package.json':
          '{"dependencies": {"n": "^1.1.0", "left-pad": "1.0.0"}}\n'
      },
      true
    ],
    [
      {
        'node/n/samples/package.json':
          '{"dependencies": {"n": "^1.0.0", "left-pad": "1.1.0"}}\n'
      },
      false
    ],
    // python: pyproject, setup.cfg, setup.py, the package's __init__ and any version.py
    [
      {
        'py/p/pyproject.toml':
          '[project]\nname = "my-pkg"\nversion = "1.1.0"\ndependencies = [\n  "requests>=2.0",\n]\n'
      },
      true
    ],
    [
      {
        'py/p/pyproject.toml':
          '[project]\nname = "my-pkg"\nversion = "1.0.0"\ndependencies = [\n  "requests>=2.1",\n]\n'
      },
      false
    ],
    [
      {
        'py/p/setup.cfg':
          '[metadata]\nname = my-pkg\nversion = 1.1.0\n\n[options]\ninstall_requires = requests>=2.0\n'
      },
      true
    ],
    [
      {
        'py/p/setup.cfg':
          '[metadata]\nname = my-pkg\nversion = 1.0.0\n\n[options]\ninstall_requires = requests>=2.1\n'
      },
      false
    ],
    [
      {
        'py/p/setup.py':
          'setup(name="my-pkg", version="1.1.0", install_requires=["requests>=2.0"])\n'
      },
      true
    ],
    [
      {
        'py/p/setup.py':
          'setup(name="my-pkg", version="1.0.0", install_requires=["requests>=2.1"])\n'
      },
      false
    ],
    [
      {
        'py/p/src/my_pkg/__init__.py':
          '__version__ = "1.1.0"\nrequires = "2.0"\n'
      },
      true
    ],
    [
      {
        'py/p/src/my_pkg/__init__.py':
          '__version__ = "1.0.0"\nrequires = "2.1"\n'
      },
      false
    ],
    [
      { 'py/p/lib/version.py': "__version__ = '1.1.0'\nrequires = '2.0'\n" },
      true
    ],
    [
      { 'py/p/lib/version.py': "__version__ = '1.0.0'\nrequires = '2.1'\n" },
      false
    ],
    // rust workspace: every member manifest, the path dependency on a member,
    // and the members' own entries in Cargo.lock
    [
      {
        'rust/w/a/Cargo.toml':
          '[package]\nname = "a"\nversion = "1.1.0"\n\n[dependencies]\nb = { path = "../b", version = "1.0.0" }\nserde = "1.0.0"\n'
      },
      true
    ],
    [
      {
        'rust/w/a/Cargo.toml':
          '[package]\nname = "a"\nversion = "1.0.0"\n\n[dependencies]\nb = { path = "../b", version = "1.1.0" }\nserde = "1.0.0"\n'
      },
      true
    ],
    [
      {
        'rust/w/a/Cargo.toml':
          '[package]\nname = "a"\nversion = "1.0.0"\n\n[dependencies]\nb = { path = "../b", version = "1.0.0" }\nserde = "1.1.0"\n'
      },
      false
    ],
    [
      {
        'rust/w/b/Cargo.toml':
          '[package]\nname = "b"\nversion = "1.1.0"\n\n[target.\'cfg(unix)\'.dependencies]\nlibc = "0.2.0"\n'
      },
      true
    ],
    [
      {
        'rust/w/b/Cargo.toml':
          '[package]\nname = "b"\nversion = "1.0.0"\n\n[target.\'cfg(unix)\'.dependencies]\nlibc = "0.2.1"\n'
      },
      false
    ],
    [
      {
        'rust/w/Cargo.toml':
          '[workspace]\nmembers = ["a", "b"]\n\n[workspace.dependencies]\nserde = "1.1.0"\n'
      },
      false
    ],
    [
      { 'rust/w/Cargo.lock': CARGO_LOCK({ a: '1.1.0', b: '1.0.0' }, '1.0.0') },
      true
    ],
    [
      { 'rust/w/Cargo.lock': CARGO_LOCK({ a: '1.0.0', b: '1.0.0' }, '1.1.0') },
      false
    ],
    // rust single crate: its own Cargo.lock entry
    [{ 'rust/s/Cargo.lock': CARGO_LOCK({ s: '1.1.0' }, '1.0.0') }, true],
    [{ 'rust/s/Cargo.lock': CARGO_LOCK({ s: '1.0.0' }, '1.1.0') }, false],
    // rust: a dependency on a workspace crate is release-please's only with a
    // `path`; from the registry it is an ordinary dependency update
    [
      { 'rust/r/a/Cargo.toml': RUST_REGISTRY_A('1.1.0', '1.0.0', '1.0.0') },
      false
    ],
    [
      { 'rust/r/a/Cargo.toml': RUST_REGISTRY_A('1.0.0', '1.1.0', '1.0.0') },
      false
    ],
    [
      { 'rust/r/a/Cargo.toml': RUST_REGISTRY_A('1.0.0', '1.0.0', '1.1.0') },
      true
    ]
  ] as [Tree, boolean][]) {
    const [path] = Object.keys(change);
    const run = ownedFiles(STRATEGY_BASE, change);
    assert.equal(run.status, owned ? 1 : 0, `${path}: ${run.log}`);
    if (owned)
      assert.ok(
        run.log.includes(`::error file=${path}::`),
        `${path}: ${run.log}`
      );
    else assert.doesNotMatch(run.log, /::error/, `${path}: ${run.log}`);
  }
});

test('the Cargo version compares as the parsed TOML value, not as the line', () => {
  const spaced = ownedFiles(RELEASE_BASE, {
    'crates/x/Cargo.toml':
      '[package]\nname = "x"\nversion   =   "1.0.0" # spacing only\n\n[dependencies]\nserde = "1.0.0"\n'
  });
  assert.equal(spaced.status, 0, spaced.log);
  assert.doesNotMatch(spaced.log, /::error/);

  const quoted = ownedFiles(STRATEGY_BASE, {
    'rust/s/Cargo.toml':
      '[package]\nname = "s"\n"version" = "1.1.0"\n\n[dependencies]\nserde = "1.0.0"\n'
  });
  assert.equal(quoted.status, 1, quoted.log);
  assert.ok(
    quoted.log.includes('::error file=rust/s/Cargo.toml::'),
    quoted.log
  );

  const dependency = ownedFiles(STRATEGY_BASE, {
    'rust/s/Cargo.toml':
      '[package]\nname = "s"\n"version" = "1.0.0"\n\n[dependencies]\nserde = "1.1.0"\n'
  });
  assert.equal(dependency.status, 0, dependency.log);
});

// One package for each remaining strategy of release-please 17.6.0. As above,
// every file carries something beside the version, so a fixture can change
// either: release-please writes only the version.
const OTHER_CONFIG = JSON.stringify({
  packages: {
    'helm/c': { 'release-type': 'helm' },
    'ruby/d': {
      'release-type': 'ruby',
      component: 'demo',
      'version-file': 'lib/demo/version.rb'
    },
    'ruby/y': { 'release-type': 'ruby-yoshi', component: 'google-cloud-y' },
    'dart/d': { 'release-type': 'dart' },
    'elixir/e': { 'release-type': 'elixir' },
    'bazel/b': { 'release-type': 'bazel' },
    'r/r': { 'release-type': 'r' },
    'sfdx/s': { 'release-type': 'sfdx' },
    'expo/x': { 'release-type': 'expo' },
    'go/y': { 'release-type': 'go-yoshi' },
    'ocaml/o': { 'release-type': 'ocaml' },
    'tf/m': { 'release-type': 'terraform-module' },
    'krm/k': { 'release-type': 'krm-blueprint' },
    'java/m': { 'release-type': 'maven' },
    'java/y': { 'release-type': 'java-yoshi' },
    'java/j': { 'release-type': 'java', 'extra-files': ['src/V.java'] },
    'dotnet/z': { 'release-type': 'dotnet-yoshi' },
    'php/y': { 'release-type': 'php-yoshi' }
  }
});

const HELM_CHART = (version: string, description: string, redis: string) =>
  `apiVersion: v2\nname: c\ndescription: ${description}\nversion: ${version}\nappVersion: "1.0.0"\ndependencies:\n  - name: redis\n    version: ${redis}\n`;
const GEMFILE_LOCK = (demo: string, rake: string) =>
  `PATH\n  remote: .\n  specs:\n    demo (${demo})\n      rake (>= 13.0)\n\nGEM\n  remote: https://rubygems.org/\n  specs:\n    rake (${rake})\n`;
const MAVEN_POM = (parent: string, own: string, dependency: string) =>
  `<?xml version="1.0"?>\n<project>\n  <!-- <version>0.0.0</version> -->\n  <parent>\n    <groupId>p</groupId>\n    <version>${parent}</version>\n  </parent>\n  <artifactId>m</artifactId>\n  <version>${own}</version>\n  <dependencies>\n    <dependency>\n      <artifactId>d</artifactId>\n      <version>${dependency}</version>\n    </dependency>\n  </dependencies>\n</project>\n`;
const MAVEN_MODULE = (parent: string, dependency: string) =>
  `<project>\n  <parent>\n    <artifactId>m</artifactId>\n    <version>${parent}</version>\n  </parent>\n  <artifactId>sub</artifactId>\n  <dependencies>\n    <dependency>\n      <artifactId>d</artifactId>\n      <version>${dependency}</version>\n    </dependency>\n  </dependencies>\n</project>\n`;
const YOSHI_POM = (own: string, dependency: string) =>
  `<project>\n  <version>${own}</version><!-- {x-version-update:y:current} -->\n  <dependencies>\n    <dependency>\n      <version>${dependency}</version>\n    </dependency>\n  </dependencies>\n</project>\n`;

const OTHER_BASE: Tree = {
  'release-please-config.json': OTHER_CONFIG,
  '.release-please-manifest.json': '{}\n',
  'helm/c/Chart.yaml': HELM_CHART('1.0.0', 'A chart', '1.0.0'),
  'ruby/d/lib/demo/version.rb':
    'module Demo\n  VERSION = "1.0.0"\n  NAME = "demo"\nend\n',
  'ruby/d/Gemfile.lock': GEMFILE_LOCK('1.0.0', '13.0.0'),
  'ruby/y/lib/google/cloud/y/version.rb':
    'module Y\n  VERSION = "1.0.0"\nend\n',
  'dart/d/pubspec.yaml':
    'name: d\nversion: 1.0.0+1\ndependencies:\n  http: ^1.0.0\n',
  'elixir/e/mix.exs':
    'defmodule E.MixProject do\n  def project do\n    [app: :e, version: "1.0.0", deps: [{:jason, "~> 1.0"}]]\n  end\nend\n',
  'bazel/b/MODULE.bazel':
    'module(\n    name = "b",\n    version = "1.0.0",\n)\n\nbazel_dep(name = "rules_go", version = "0.40.0")\n',
  'r/r/DESCRIPTION': 'Package: r\nVersion: 1.0.0\nImports: dplyr (>= 1.0.0)\n',
  'r/r/NEWS.md': '# r 1.0.0\n',
  'r/r/CHANGELOG.md': '# Not the configured changelog\n',
  'sfdx/s/sfdx-project.json':
    '{"packageDirectories": [{"path": "force-app", "default": true, "versionNumber": "1.0.0.NEXT"}], "sourceApiVersion": "58.0"}\n',
  'expo/x/package.json': '{"name": "x", "version": "1.0.0"}\n',
  'expo/x/app.json':
    '{"expo": {"slug": "x", "version": "1.0.0", "ios": {"buildNumber": "1.0.0"}, "android": {"versionCode": 10010000}}}\n',
  'go/y/internal/version.go':
    'package internal\n\nconst Version = "1.0.0"\n\nconst Dependency = "1.0.0"\n',
  'go/y/CHANGES.md': '# Changes\n',
  'ocaml/o/o.opam':
    'opam-version: "2.0"\nversion: "1.0.0"\ndepends: [ "dune" {>= "3.0"} ]\n',
  'ocaml/o/dune-project': '(lang dune 3.0)\n(version 1.0.0)\n(name o)\n',
  'ocaml/o/esy.json':
    '{"name": "o", "version": "1.0.0", "dependencies": {"x": "1.0.0"}}\n',
  'tf/m/README.md':
    'module "m" {\n  source  = "x/m/google"\n  version = "~> 1.0"\n}\n',
  'tf/m/modules/sub/versions.tf':
    'terraform {\n  required_version = ">= 1.3"\n  provider_meta "google" {\n    module_name = "blueprints/terraform/m/v1.0.0"\n  }\n}\n',
  'tf/m/metadata.yaml': 'spec:\n  info:\n    title: m\n    version: 1.0.0\n',
  'krm/k/k.yaml':
    'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: k\n  annotations:\n    cnrm.cloud.google.com/blueprint: cnrm/landing-zone/v1.0.0\n',
  'java/m/pom.xml': MAVEN_POM('3.0.0', '1.0.0', '2.0.0'),
  'java/m/sub/pom.xml': MAVEN_MODULE('1.0.0', '2.0.0'),
  'java/y/versions.txt': '# Format:\ny:1.0.0:1.0.0\n',
  'java/y/pom.xml': YOSHI_POM('1.0.0', '2.0.0'),
  'java/j/src/V.java':
    'String V = "1.0.0"; // x-release-please-released-version\nString N = "j";\n',
  'apis/apis.json':
    '{"apis": [{"id": "z", "version": "1.0.0"}, {"id": "other", "version": "2.0.0"}]}\n',
  'dotnet/z/docs/history.md': '# History\n',
  'php/y/VERSION': '1.0.0\n',
  'php/y/composer.json':
    '{"name": "y", "version": "1.0.0", "replace": {"y/a": "1.0.0"}, "require": {"php": ">=8.0"}}\n',
  'php/y/A/VERSION': '1.0.0\n'
};

test("every other strategy's version files are owned, and only their version", () => {
  for (const [change, owned] of [
    // helm: Chart.yaml's top-level version, not its description or a dependency's
    [{ 'helm/c/Chart.yaml': HELM_CHART('1.1.0', 'A chart', '1.0.0') }, true],
    [{ 'helm/c/Chart.yaml': HELM_CHART('1.0.0', 'The chart', '1.0.0') }, false],
    [{ 'helm/c/Chart.yaml': HELM_CHART('1.0.0', 'A chart', '1.1.0') }, false],
    // ruby: the configured version-file, and the gem's own Gemfile.lock entry
    [
      {
        'ruby/d/lib/demo/version.rb':
          'module Demo\n  VERSION = "1.1.0"\n  NAME = "demo"\nend\n'
      },
      true
    ],
    [
      {
        'ruby/d/lib/demo/version.rb':
          'module Demo\n  VERSION = "1.0.0"\n  NAME = "renamed"\nend\n'
      },
      false
    ],
    [{ 'ruby/d/Gemfile.lock': GEMFILE_LOCK('1.1.0', '13.0.0') }, true],
    [{ 'ruby/d/Gemfile.lock': GEMFILE_LOCK('1.0.0', '13.1.0') }, false],
    // ruby-yoshi: the version file derived from the component
    [
      {
        'ruby/y/lib/google/cloud/y/version.rb':
          'module Y\n  VERSION = "1.1.0"\nend\n'
      },
      true
    ],
    // dart: pubspec.yaml's version
    [
      {
        'dart/d/pubspec.yaml':
          'name: d\nversion: 1.1.0+1\ndependencies:\n  http: ^1.0.0\n'
      },
      true
    ],
    [
      {
        'dart/d/pubspec.yaml':
          'name: d\nversion: 1.0.0+1\ndependencies:\n  http: ^1.1.0\n'
      },
      false
    ],
    // elixir: mix.exs's version
    [
      {
        'elixir/e/mix.exs':
          'defmodule E.MixProject do\n  def project do\n    [app: :e, version: "1.1.0", deps: [{:jason, "~> 1.0"}]]\n  end\nend\n'
      },
      true
    ],
    [
      {
        'elixir/e/mix.exs':
          'defmodule E.MixProject do\n  def project do\n    [app: :e, version: "1.0.0", deps: [{:jason, "~> 1.1"}]]\n  end\nend\n'
      },
      false
    ],
    // bazel: the module's version in MODULE.bazel
    [
      {
        'bazel/b/MODULE.bazel':
          'module(\n    name = "b",\n    version = "1.1.0",\n)\n\nbazel_dep(name = "rules_go", version = "0.40.0")\n'
      },
      true
    ],
    [
      {
        'bazel/b/MODULE.bazel':
          'module(\n    name = "b",\n    version = "1.0.0",\n)\n\nbazel_dep(name = "rules_go", version = "0.41.0")\n'
      },
      false
    ],
    // r: DESCRIPTION's Version, and NEWS.md as its changelog
    [
      {
        'r/r/DESCRIPTION':
          'Package: r\nVersion: 1.1.0\nImports: dplyr (>= 1.0.0)\n'
      },
      true
    ],
    [
      {
        'r/r/DESCRIPTION':
          'Package: r\nVersion: 1.0.0\nImports: dplyr (>= 1.1.0)\n'
      },
      false
    ],
    [{ 'r/r/NEWS.md': '# r 1.1.0\n' }, true],
    [{ 'r/r/CHANGELOG.md': '# Edited\n' }, false],
    // sfdx: the default package directory's versionNumber
    [
      {
        'sfdx/s/sfdx-project.json':
          '{"packageDirectories": [{"path": "force-app", "default": true, "versionNumber": "1.1.0.NEXT"}], "sourceApiVersion": "58.0"}\n'
      },
      true
    ],
    [
      {
        'sfdx/s/sfdx-project.json':
          '{"packageDirectories": [{"path": "force-app", "default": true, "versionNumber": "1.0.0.NEXT"}], "sourceApiVersion": "59.0"}\n'
      },
      false
    ],
    // expo: the node files, plus app.json's versions
    [{ 'expo/x/package.json': '{"name": "x", "version": "1.1.0"}\n' }, true],
    [
      {
        'expo/x/app.json':
          '{"expo": {"slug": "x", "version": "1.0.0", "ios": {"buildNumber": "1.0.0"}, "android": {"versionCode": 10010100}}}\n'
      },
      true
    ],
    [
      {
        'expo/x/app.json':
          '{"expo": {"slug": "y", "version": "1.0.0", "ios": {"buildNumber": "1.0.0"}, "android": {"versionCode": 10010000}}}\n'
      },
      false
    ],
    // go-yoshi: internal/version.go, and CHANGES.md as its changelog
    [
      {
        'go/y/internal/version.go':
          'package internal\n\nconst Version = "1.1.0"\n\nconst Dependency = "1.0.0"\n'
      },
      true
    ],
    [
      {
        'go/y/internal/version.go':
          'package internal\n\nconst Version = "1.0.0"\n\nconst Dependency = "1.1.0"\n'
      },
      false
    ],
    [{ 'go/y/CHANGES.md': '# Edited\n' }, true],
    // ocaml: every opam file, dune-project and every JSON file's version
    [
      {
        'ocaml/o/o.opam':
          'opam-version: "2.0"\nversion: "1.1.0"\ndepends: [ "dune" {>= "3.0"} ]\n'
      },
      true
    ],
    [
      {
        'ocaml/o/o.opam':
          'opam-version: "2.0"\nversion: "1.0.0"\ndepends: [ "dune" {>= "3.1"} ]\n'
      },
      false
    ],
    [
      {
        'ocaml/o/dune-project': '(lang dune 3.0)\n(version 1.1.0)\n(name o)\n'
      },
      true
    ],
    [
      {
        'ocaml/o/dune-project': '(lang dune 3.1)\n(version 1.0.0)\n(name o)\n'
      },
      false
    ],
    [
      {
        'ocaml/o/esy.json':
          '{"name": "o", "version": "1.1.0", "dependencies": {"x": "1.0.0"}}\n'
      },
      true
    ],
    [
      {
        'ocaml/o/esy.json':
          '{"name": "o", "version": "1.0.0", "dependencies": {"x": "1.1.0"}}\n'
      },
      false
    ],
    // terraform-module: README, every versions.tf and metadata.yaml
    [
      {
        'tf/m/README.md':
          'module "m" {\n  source  = "x/m/google"\n  version = "~> 1.1"\n}\n'
      },
      true
    ],
    [
      {
        'tf/m/README.md':
          'module "m" {\n  source  = "x/m/google-renamed"\n  version = "~> 1.0"\n}\n'
      },
      false
    ],
    [
      {
        'tf/m/modules/sub/versions.tf':
          'terraform {\n  required_version = ">= 1.3"\n  provider_meta "google" {\n    module_name = "blueprints/terraform/m/v1.1.0"\n  }\n}\n'
      },
      true
    ],
    [
      {
        'tf/m/modules/sub/versions.tf':
          'terraform {\n  required_version = ">= 1.4"\n  provider_meta "google" {\n    module_name = "blueprints/terraform/m/v1.0.0"\n  }\n}\n'
      },
      false
    ],
    [
      {
        'tf/m/metadata.yaml':
          'spec:\n  info:\n    title: m\n    version: 1.1.0\n'
      },
      true
    ],
    [
      {
        'tf/m/metadata.yaml':
          'spec:\n  info:\n    title: n\n    version: 1.0.0\n'
      },
      false
    ],
    // krm-blueprint: the blueprint annotation in every attributed yaml file
    [
      {
        'krm/k/k.yaml':
          'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: k\n  annotations:\n    cnrm.cloud.google.com/blueprint: cnrm/landing-zone/v1.1.0\n'
      },
      true
    ],
    [
      {
        'krm/k/k.yaml':
          'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: renamed\n  annotations:\n    cnrm.cloud.google.com/blueprint: cnrm/landing-zone/v1.0.0\n'
      },
      false
    ],
    // maven: each pom.xml's own version, or its parent's where it has none
    [{ 'java/m/pom.xml': MAVEN_POM('3.0.0', '1.1.0', '2.0.0') }, true],
    [{ 'java/m/pom.xml': MAVEN_POM('3.1.0', '1.0.0', '2.0.0') }, false],
    [{ 'java/m/pom.xml': MAVEN_POM('3.0.0', '1.0.0', '2.1.0') }, false],
    [{ 'java/m/sub/pom.xml': MAVEN_MODULE('1.1.0', '2.0.0') }, true],
    [{ 'java/m/sub/pom.xml': MAVEN_MODULE('1.0.0', '2.1.0') }, false],
    // java-yoshi: versions.txt and the x-version-update lines
    [{ 'java/y/versions.txt': '# Format:\ny:1.1.0:1.1.0\n' }, true],
    [{ 'java/y/pom.xml': YOSHI_POM('1.1.0', '2.0.0') }, true],
    [{ 'java/y/pom.xml': YOSHI_POM('1.0.0', '2.1.0') }, false],
    // java: the x-release-please-released lines of an extra file
    [
      {
        'java/j/src/V.java':
          'String V = "1.1.0"; // x-release-please-released-version\nString N = "j";\n'
      },
      true
    ],
    [
      {
        'java/j/src/V.java':
          'String V = "1.0.0"; // x-release-please-released-version\nString N = "k";\n'
      },
      false
    ],
    // dotnet-yoshi: its own entry in the root apis/apis.json, and docs/history.md
    [
      {
        'apis/apis.json':
          '{"apis": [{"id": "z", "version": "1.1.0"}, {"id": "other", "version": "2.0.0"}]}\n'
      },
      true
    ],
    [
      {
        'apis/apis.json':
          '{"apis": [{"id": "z", "version": "1.0.0"}, {"id": "other", "version": "2.1.0"}]}\n'
      },
      false
    ],
    [{ 'dotnet/z/docs/history.md': '# Edited\n' }, true],
    // php-yoshi: every VERSION file and composer.json's version and replace
    [{ 'php/y/VERSION': '1.1.0\n' }, true],
    [{ 'php/y/A/VERSION': '1.1.0\n' }, true],
    [
      {
        'php/y/composer.json':
          '{"name": "y", "version": "1.0.0", "replace": {"y/a": "1.1.0"}, "require": {"php": ">=8.0"}}\n'
      },
      true
    ],
    [
      {
        'php/y/composer.json':
          '{"name": "y", "version": "1.0.0", "replace": {"y/a": "1.0.0"}, "require": {"php": ">=8.1"}}\n'
      },
      false
    ]
  ] as [Tree, boolean][]) {
    const [path] = Object.keys(change);
    const run = ownedFiles(OTHER_BASE, change);
    assert.equal(run.status, owned ? 1 : 0, `${path}: ${run.log}`);
    if (owned)
      assert.ok(
        run.log.includes(`::error file=${path}::`),
        `${path}: ${run.log}`
      );
    else assert.doesNotMatch(run.log, /::error/, `${path}: ${run.log}`);
  }
});

test('adding a missing owned file passes, deleting an existing one fails', () => {
  const { 'CHANGELOG.md': _, ...withoutChangelog } = RELEASE_BASE;
  const added = ownedFiles(withoutChangelog, {
    'CHANGELOG.md': '# Changelog\n'
  });
  assert.equal(added.status, 0, added.log);

  const onboarded = ownedFiles(
    { 'package.json': '{"version": "0.0.0"}\n' },
    {
      'release-please-config.json': RELEASE_CONFIG,
      '.release-please-manifest.json': '{".": "0.0.0"}\n',
      'CHANGELOG.md': '# Changelog\n'
    }
  );
  assert.equal(onboarded.status, 0, onboarded.log);

  for (const path of [
    '.release-please-manifest.json',
    'CHANGELOG.md',
    'tools/y/version.txt'
  ]) {
    const deleted = ownedFiles(RELEASE_BASE, { [path]: null });
    assert.equal(deleted.status, 1, `${path}: ${deleted.log}`);
    assert.ok(deleted.log.includes(`::error file=${path}::`), deleted.log);
    assert.match(deleted.log, /deleted/u);
  }
});

test("the base branch's config decides, so a pull request cannot drop its own check", () => {
  const run = ownedFiles(RELEASE_BASE, {
    'release-please-config.json': null,
    'CHANGELOG.md': '# Edited\n'
  });
  assert.equal(run.status, 1, run.log);
  assert.ok(run.log.includes('::error file=CHANGELOG.md::'), run.log);
});

test('the failure names the file and why release-please owns it; the label overrides it visibly', () => {
  const change = {
    'CHANGELOG.md': '# Edited\n',
    'package.json': '{"name": "a", "version": "9.9.9", "dependencies": {}}\n'
  };
  const refused = ownedFiles(RELEASE_BASE, change);
  assert.equal(refused.status, 1, refused.log);
  const lines = refused.log.split('\n');
  const changelog = lines.find((line) =>
    line.startsWith('::error file=CHANGELOG.md::')
  );
  const version = lines.find((line) =>
    line.startsWith('::error file=package.json::')
  );
  assert.ok(changelog && version, refused.log);
  assert.match(changelog, /changelog/iu);
  assert.match(version, /"version"/u);
  for (const line of [changelog, version]) {
    assert.match(line, /release-please/u);
    assert.match(line, /release-please: override/u);
    // The body only reads labels, so the caller creates it — say how.
    assert.ok(
      line.includes("gh label create 'release-please: override'"),
      line
    );
  }

  const overridden = ownedFiles(RELEASE_BASE, change, [
    'feature',
    'release-please: override'
  ]);
  assert.equal(overridden.status, 0, overridden.log);
  assert.doesNotMatch(overridden.log, /::error/);
  assert.ok(
    overridden.log.includes('::warning file=CHANGELOG.md::'),
    overridden.log
  );
  assert.ok(
    overridden.log.includes('::warning file=package.json::'),
    overridden.log
  );

  const unrelated = ownedFiles(RELEASE_BASE, change, ['override']);
  assert.equal(unrelated.status, 1, unrelated.log);
});

test('owned files are checked only on pull requests into the integration branch, behind a Gate', () => {
  const body = readFileSync(
    '.github/workflows/_release-owned-files.yml',
    'utf8'
  );
  assert.match(body, /^on:\n  workflow_call:\n/mu);
  const condition = (job: string) => {
    const match = body
      .split(`\n  ${job}:\n`)[1]
      ?.match(/^    if: (.+)$/mu)?.[1];
    assert.ok(match, `Missing if: on ${job}`);
    return match;
  };
  const check = condition('check');
  for (const [event, base, trunk, runs] of [
    ['pull_request', 'dev', undefined, true],
    ['pull_request', 'main', undefined, false],
    ['pull_request', 'stage', undefined, false],
    ['pull_request', 'inner', 'dev', true],
    ['merge_group', undefined, undefined, true],
    ['push', undefined, undefined, false]
  ] as const) {
    const github = {
      event_name: event,
      event: base
        ? {
            pull_request: {
              base: { ref: base },
              stack: trunk ? { base: { ref: trunk } } : null
            }
          }
        : {}
    };
    assert.equal(evaluate(check, { github }), runs, `${event} into ${base}`);
  }

  const gate = body.split('\n  gate:\n')[1]!;
  assert.match(gate, /^    name: Gate$/mu);
  assert.ok(gate.includes('needs: [check]'));
  // `!cancelled()`, as in every CI body: the gate answers a failed or skipped
  // `check`, but is cancelled with a run concurrency supersedes, so that run
  // leaves no red required check behind.
  for (const cancelled of [false, true])
    assert.equal(
      evaluate(condition('gate'), {
        'always()': true,
        'cancelled()': cancelled
      }),
      !cancelled,
      `gate with cancelled() ${cancelled}`
    );
  const command = gate
    .split('        run: |\n')[1]!
    .split('\n')
    .filter((line) => line.startsWith('          '))
    .map((line) => line.slice(10))
    .join('\n');
  for (const result of ['success', 'skipped', 'failure', 'cancelled']) {
    const run = spawnSync('bash', ['-c', command], {
      env: { ...process.env, RESULTS: result },
      encoding: 'utf8'
    });
    assert.equal(run.status, ['success', 'skipped'].includes(result) ? 0 : 1);
  }

  // The label is read off the event, so adding or removing it must start a
  // fresh run — a re-run replays the old payload.
  const stub = readFileSync(
    '.github/workflows/release-owned-files.yml',
    'utf8'
  );
  assert.match(stub, /types: \[[^\]]*\blabeled\b[^\]]*\bunlabeled\b[^\]]*\]/u);
  assert.ok(
    stub.includes('uses: ./.github/workflows/_release-owned-files.yml')
  );
});

test('MySQL and MariaDB runs are separate opt-ins, checked over TCP and judged by the Gate', () => {
  const body = readFileSync('.github/workflows/_ci-laravel.yml', 'utf8');
  const job = (name: string) => {
    const source = body
      .split(`\n  ${name}:\n`)[1]
      ?.split(/\n  (?=[\w-]+:\n)/u)[0];
    assert.ok(source, `Missing job: ${name}`);
    return source;
  };
  const needs = job('gate')
    .match(/^    needs:\s*\[([^\]]+)\]/mu)![1]!
    .split(',')
    .map((name) => name.trim());

  for (const database of ['mysql', 'mariadb']) {
    assert.match(
      body,
      new RegExp(
        `^      ${database}:\\n(?:        .+\\n)*?        type: boolean\\n        default: false$`,
        'mu'
      )
    );
    const run = job(`test-${database}`);
    const condition = run.match(/^    if: (.+)$/mu)?.[1];
    assert.ok(condition, `Missing if: on test-${database}`);
    for (const mysql of [false, true])
      for (const mariadb of [false, true]) {
        const inputs = { mysql, mariadb };
        assert.equal(
          evaluate(condition, { inputs }),
          inputs[database as keyof typeof inputs],
          `test-${database} with ${JSON.stringify(inputs)}`
        );
      }
    assert.ok(run.includes(`      DB_CONNECTION: ${database}\n`));
    // The image's temporary init server answers on the socket only.
    assert.match(run, /--health-cmd "[^"]* -h 127\.0\.0\.1 [^"]*"/u);
    assert.ok(needs.includes(`test-${database}`));
  }

  for (const result of ['success', 'skipped', 'failure', 'cancelled']) {
    const run = spawnSync(
      'bash',
      [
        '-c',
        script(
          'Every job must have succeeded or been skipped',
          '_ci-laravel.yml'
        )
      ],
      {
        env: { ...process.env, RESULTS: `success ${result}` },
        encoding: 'utf8'
      }
    );
    assert.equal(
      run.status,
      ['success', 'skipped'].includes(result) ? 0 : 1,
      run.stderr
    );
  }
});

const PUBLISH_RUST = '_publish-rust-binaries.yml';

function publishRustRun(
  name: string,
  cwd: string,
  env: Record<string, string>
): { status: number | null; stdout: string; stderr: string } {
  return spawnSync('bash', ['-c', script(name, PUBLISH_RUST)], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8'
  });
}

function cargoMetadata(root: string, bins: string[]): string {
  return JSON.stringify({
    target_directory: join(root, 'target'),
    packages: [
      {
        name: 'other',
        manifest_path: join(root, 'other', 'Cargo.toml'),
        targets: [{ name: 'other', kind: ['bin'] }]
      },
      {
        name: 'tool',
        manifest_path: join(root, 'Cargo.toml'),
        targets: [
          { name: 'tool', kind: ['lib'] },
          ...bins.map((name) => ({ name, kind: ['bin'] }))
        ]
      }
    ]
  });
}

test('the published binary is derived from the package, and only Linux musl targets pass', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-publish-rust-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'cargo'), '#!/bin/sh\ncat "$FAKE_METADATA"\n', {
    mode: 0o755
  });
  const metadata = join(root, 'metadata.json');
  const output = join(root, 'output');
  const resolve = (bins: string[], binary: string, targets: string) => {
    writeFileSync(metadata, cargoMetadata(root, bins));
    writeFileSync(output, '');
    const run = publishRustRun('Resolve the binary and targets', root, {
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_METADATA: metadata,
      GITHUB_OUTPUT: output,
      BINARY: binary,
      TARGETS: targets
    });
    return { run, output: readFileSync(output, 'utf8').trim() };
  };
  const both = '["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"]';
  try {
    let result = resolve(['bumpthis'], '', both);
    assert.equal(result.run.status, 0, result.run.stdout + result.run.stderr);
    assert.equal(
      result.output,
      [
        'binary=bumpthis',
        'targets=x86_64-unknown-linux-musl aarch64-unknown-linux-musl',
        `target-directory=${join(root, 'target')}`
      ].join('\n')
    );

    result = resolve(['a', 'b'], 'b', both);
    assert.equal(result.run.status, 0, result.run.stdout);
    assert.match(result.output, /^binary=b$/m);

    for (const [bins, binary, targets, message] of [
      [['a', 'b'], '', both, /defines 2 bin targets \(a, b\)/],
      [[], '', both, /defines 0 bin targets/],
      [['a'], 'other', both, /has no bin target other/],
      [['a'], '', '["x86_64-unknown-linux-gnu"]', /not a Linux musl target/],
      [['a'], '', '["x86_64-unknown-linux-musl\\nEVIL=1"]', /not a Linux musl/],
      [['a'], '', '[]', /non-empty JSON array/],
      [['a'], '', '"x86_64-unknown-linux-musl"', /non-empty JSON array/],
      [['a'], '', 'x86_64', /not JSON/],
      [
        ['a'],
        '',
        '["x86_64-unknown-linux-musl", "x86_64-unknown-linux-musl"]',
        /twice/
      ]
    ] as [string[], string, string, RegExp][]) {
      result = resolve(bins, binary, targets);
      assert.equal(result.run.status, 1, `${bins} ${binary} ${targets}`);
      assert.match(result.run.stdout, message);
      assert.equal(result.output, '');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a pinned toolchain is installed from its file, and none is installed without one', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-publish-rust-pin-'));
  const bin = join(root, 'bin');
  const crate = join(root, 'repo', 'crate');
  mkdirSync(bin);
  mkdirSync(crate, { recursive: true });
  writeFileSync(join(bin, 'rustup'), '#!/bin/sh\necho "$*" >> "$CALLS"\n', {
    mode: 0o755
  });
  const calls = join(root, 'calls');
  try {
    for (const pinned of [false, true]) {
      writeFileSync(calls, '');
      if (pinned)
        writeFileSync(
          join(root, 'repo', 'rust-toolchain.toml'),
          '[toolchain]\nchannel = "1.91.0"\n'
        );
      const run = publishRustRun('Install the pinned toolchain', crate, {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_WORKSPACE: join(root, 'repo'),
        CALLS: calls
      });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(
        readFileSync(calls, 'utf8').trim(),
        pinned ? 'toolchain install --no-self-update' : ''
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('each target is one archive of the executable, and SHA256SUMS covers every archive', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-publish-rust-pack-'));
  const targets = ['x86_64-unknown-linux-musl', 'aarch64-unknown-linux-musl'];
  const dist = join(root, 'dist');
  const pack = () =>
    publishRustRun('Package the archives and checksums', root, {
      BINARY: 'bumpthis',
      TARGETS: targets.join(' '),
      TARGET_DIRECTORY: join(root, 'target'),
      DIST: dist,
      SOURCE_DATE_EPOCH: '1767225600'
    });
  try {
    for (const target of targets) {
      mkdirSync(join(root, 'target', target, 'release'), { recursive: true });
      writeFileSync(
        join(root, 'target', target, 'release', 'bumpthis'),
        `binary for ${target}\n`,
        { mode: 0o700 }
      );
    }
    let run = pack();
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const sums = readFileSync(join(dist, 'SHA256SUMS'), 'utf8');
    assert.deepEqual(
      sums
        .trim()
        .split('\n')
        .map((line) => line.split('  ')[1])
        .toSorted(),
      targets.map((target) => `bumpthis-${target}.tar.gz`).toSorted()
    );
    const check = spawnSync('sha256sum', ['-c', 'SHA256SUMS'], {
      cwd: dist,
      encoding: 'utf8'
    });
    assert.equal(check.status, 0, check.stdout + check.stderr);
    for (const target of targets) {
      const listing = spawnSync(
        'tar',
        ['-tvzf', join(dist, `bumpthis-${target}.tar.gz`)],
        { encoding: 'utf8' }
      );
      assert.equal(listing.status, 0, listing.stderr);
      const lines = listing.stdout.trim().split('\n');
      assert.equal(lines.length, 1);
      assert.match(lines[0], /^-rwxr-xr-x 0\/0 .* bumpthis$/);
      const content = spawnSync(
        'tar',
        ['-xOzf', join(dist, `bumpthis-${target}.tar.gz`), 'bumpthis'],
        { encoding: 'utf8' }
      );
      assert.equal(content.stdout, `binary for ${target}\n`);
    }

    // The same build packs to the same bytes.
    run = pack();
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(join(dist, 'SHA256SUMS'), 'utf8'), sums);

    rmSync(join(root, 'target', targets[1], 'release', 'bumpthis'));
    run = pack();
    assert.equal(run.status, 1);
    assert.match(
      run.stdout,
      /aarch64-unknown-linux-musl\/release\/bumpthis was not built/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the checksum file is uploaded last, and a release that has it is never replaced', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-publish-rust-upload-'));
  const bin = join(root, 'bin');
  const dist = join(root, 'dist');
  mkdirSync(bin);
  mkdirSync(dist);
  for (const file of ['t-a.tar.gz', 't-b.tar.gz', 'SHA256SUMS'])
    writeFileSync(join(dist, file), file);
  writeFileSync(
    join(bin, 'gh'),
    [
      '#!/usr/bin/env bash',
      'echo "$*" >> "$FAKE/calls"',
      'case "$1 $2" in',
      '"release view") printf "%s\\n" $(cat "$FAKE/assets") ;;',
      '"release upload") ;;',
      '*) echo "unexpected gh call: $*" >&2; exit 2 ;;',
      'esac',
      ''
    ].join('\n'),
    { mode: 0o755 }
  );
  const upload = (assets: string) => {
    writeFileSync(join(root, 'assets'), assets);
    writeFileSync(join(root, 'calls'), '');
    const run = publishRustRun('Upload to the release', root, {
      PATH: `${bin}:${process.env.PATH}`,
      FAKE: root,
      TAG_NAME: 'v1.2.3',
      DIST: dist,
      GITHUB_REPOSITORY: 'o/r'
    });
    return { run, calls: readFileSync(join(root, 'calls'), 'utf8').trim() };
  };
  try {
    for (const partial of ['', 't-a.tar.gz']) {
      const { run, calls } = upload(partial);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.deepEqual(calls.split('\n'), [
        'release view v1.2.3 --repo o/r --json assets --jq .assets[].name',
        `release upload v1.2.3 --repo o/r --clobber ${dist}/t-a.tar.gz ${dist}/t-b.tar.gz`,
        `release upload v1.2.3 --repo o/r ${dist}/SHA256SUMS`
      ]);
    }
    const { run, calls } = upload('t-a.tar.gz SHA256SUMS');
    assert.equal(run.status, 1);
    assert.match(run.stdout, /already carries SHA256SUMS/);
    assert.equal(calls.split('\n').length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a job that reads the App or GPG key runs in the environment a caller names, and in none by default', () => {
  for (const [file, job] of [
    ['_release-please.yml', 'release-please'],
    ['_open-regenerated-pr.yml', 'regenerate'],
    ['_skills-update.yml', 'update'],
    ['_publish-goreleaser.yml', 'goreleaser']
  ]) {
    const body = parse(readFileSync(`.github/workflows/${file}`, 'utf8'));
    const { inputs, secrets } = body.on.workflow_call;
    assert.equal(inputs.environment.required, false, file);
    assert.equal(inputs.environment.default, '', file);
    // An empty name creates no environment, checked on GitHub; a literal would.
    assert.deepEqual(
      body.jobs[job].environment,
      { name: '${{ inputs.environment }}', deployment: false },
      file
    );
    // A required secret would refuse the caller that leaves it to the environment.
    for (const [name, secret] of Object.entries<{ required: boolean }>(secrets))
      assert.equal(secret.required, false, `${file}: ${name}`);
  }
});

test('a missing or half-set GPG key stops the build', () => {
  const check = (key: boolean, passphrase: boolean) =>
    spawnSync(
      'bash',
      ['-c', script('Check the GPG key', '_publish-goreleaser.yml')],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HAS_KEY: String(key),
          HAS_PASSPHRASE: String(passphrase)
        }
      }
    );
  assert.equal(check(true, true).status, 0);
  for (const [key, passphrase] of [
    [true, false],
    [false, true],
    [false, false]
  ]) {
    const run = check(key, passphrase);
    assert.equal(run.status, 1);
    assert.match(run.stdout, /::error::GPG_PRIVATE_KEY or GPG_PASSPHRASE/);
  }
});

test('the queue bodies serve sirargonNet and kirch-ostendorf only, and name a missing key', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-queue-app-'));
  const step = 'Resolve the Queue App for this owner';
  const resolve = (file: string, owner: string, key: boolean) => {
    const output = join(root, 'output');
    writeFileSync(output, '');
    const run = spawnSync('bash', ['-c', script(step, file)], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        OWNER: owner,
        HAS_KEY: String(key)
      }
    });
    return `${run.stdout}${readFileSync(output, 'utf8')}`;
  };
  try {
    for (const file of ['_queue-branch.yml', '_fast-forward-queue.yml']) {
      for (const owner of ['sirargonNet', 'kirch-ostendorf']) {
        const ok = resolve(file, owner, true);
        assert.match(ok, /client-id=Iv23lioZSnh6q5mPAE6O/);
        assert.doesNotMatch(ok, /cannot be read|has no Queue App/);
        assert.match(
          resolve(file, owner, false),
          /QUEUE_APP_PRIVATE_KEY is not set/
        );
      }
      assert.match(
        resolve(file, 'kirchDev', true),
        /kirchDev has no Queue App/
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('no body reads Bitwarden', () => {
  for (const file of readdirSync('.github/workflows'))
    assert.doesNotMatch(
      readFileSync(`.github/workflows/${file}`, 'utf8'),
      /BWS_|bitwarden/i,
      file
    );
});
