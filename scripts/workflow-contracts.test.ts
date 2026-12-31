import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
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

test('excluding the image compiler requires opt-in and one active root pin', () => {
  const { on, jobs } = parse(
    readFileSync('.github/workflows/_ci-rust.yml', 'utf8')
  );
  const option = on.workflow_call.inputs['cache-pinned-toolchain-only'];
  assert.equal(option.type, 'boolean');
  assert.equal(option.default, false);
  const install = jobs.build.steps.find(
    (s: { id?: string }) => s.id === 'install'
  );
  for (const [os, directory, enabled, expected] of [
    ['Linux', '.', false, false],
    ['Linux', '.', true, true],
    ['macOS', '.', true, true],
    ['Windows', '.', true, false],
    ['Linux', 'crate', true, false],
    ['Linux', '.\ncrate', true, false]
  ] as const) {
    assert.equal(
      evaluate(install.env.CACHE_PIN_ONLY, {
        runner: { os },
        inputs: {
          'working-directory': directory,
          'cache-pinned-toolchain-only': enabled
        }
      }),
      expected
    );
  }

  const root = mkdtempSync(join(tmpdir(), 'workflow-cache-pin-'));
  const output = join(root, 'output');
  const host = 'x86_64-unknown-linux-gnu';
  const pin = join(root, 'rust-toolchain.toml');
  const run = (channel: string, env: NodeJS.ProcessEnv = {}) => {
    writeFileSync(output, '');
    const name = `${channel}-${host}`;
    const result = spawnSync('bash', ['-c', install.run], {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: `${root}:${process.env.PATH}`,
        GITHUB_WORKSPACE: root,
        GITHUB_OUTPUT: output,
        COMPONENTS: '',
        SOURCE: 'file',
        TOOLCHAIN: channel,
        CACHE_PIN_ONLY: 'true',
        ACTIVE: `${name} (overridden by '${pin}')`,
        INSTALLED: `stable-${host} (default)\n${name} (active)`,
        ...env
      }
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(output, 'utf8').trim();
  };
  try {
    git(root, 'init', '-q');
    writeFileSync(
      join(root, 'rustup'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  --version) echo "rustup ${RUSTUP_VERSION:-1.29.4}" ;;',
        '  "toolchain list") echo "$INSTALLED" ;;',
        '  "show active-toolchain") echo "$ACTIVE" ;;',
        'esac'
      ].join('\n'),
      { mode: 0o755 }
    );
    const version = '1.100.1';
    const name = `${version}-${host}`;
    assert.equal(run(version), '');
    for (const channel of ['1.101.0', version]) {
      writeFileSync(pin, `[toolchain]\nchannel = "${channel}"\n`);
      git(root, 'add', 'rust-toolchain.toml');
      assert.equal(run(channel), `cache-toolchain=${channel}-${host}`);
    }
    for (const env of [
      { CACHE_PIN_ONLY: 'false' },
      { SOURCE: 'input' },
      { RUSTUP_VERSION: '1.26.0' },
      { RUSTC: 'custom' },
      { CARGO_BUILD_RUSTC: 'custom' },
      { RUSTUP_TOOLCHAIN: name },
      { GITHUB_WORKSPACE: join(root, '..') },
      { ACTIVE: `${name} (default)` },
      { ACTIVE: `1.101.0-${host} (overridden by '${pin}')` },
      { INSTALLED: `${name} (active, default)` },
      { INSTALLED: `stable-${host} (default)\n${name} (active)\ncustom` },
      { INSTALLED: `nightly-${host} (default)\n${name} (active)` }
    ])
      assert.equal(run(version, env), '', JSON.stringify(env));
    for (const channel of [
      '',
      'stable',
      'nightly-2026-10-07',
      '1.100',
      'custom'
    ])
      assert.equal(run(channel), '', channel);
    mkdirSync(join(root, 'crate'));
    writeFileSync(join(root, 'crate', 'rust-toolchain'), 'nightly');
    assert.equal(run(version), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rust-cache filters only the exact list query and preserves argv and exit status', () => {
  const { steps } = parse(
    readFileSync('.github/workflows/_ci-rust.yml', 'utf8')
  ).jobs.build;
  const cache = steps.find(
    (s: { name?: string }) => s.name === 'Cache the Rust build'
  );
  assert.equal(
    cache.env.CI_CACHE_TOOLCHAIN,
    '${{ steps.install.outputs.cache-toolchain }}'
  );
  assert.equal(cache.with.workspaces, '${{ inputs.working-directory }}');
  assert.equal(cache.with['shared-key'], '${{ inputs.cache-shared-key }}');
  assert.equal(cache.with['add-rust-environment-hash-key'], undefined);
  // @actions/exec splits on spaces outside double quotes and unescapes \" inside them.
  const command = cache.with['cmd-format'].match(
    /^\$\{\{ steps\.install\.outputs\.cache-toolchain && 'bash -c "((?:[^"\\]|\\")+)" -- \{0\}' \|\| '\{0\}' \}\}$/u
  );
  assert.ok(command);
  const root = mkdtempSync(join(tmpdir(), 'workflow-cache-cmd-'));
  const name = '1.100.1-x86_64-unknown-linux-gnu';
  const body = command[1].replaceAll('\\"', '"');
  const run = (args: string[]) =>
    spawnSync('/bin/bash', ['-c', body, '--', ...args], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: root, CI_CACHE_TOOLCHAIN: name }
    });
  try {
    for (const cmd of ['rustup', 'rustc', 'cargo']) {
      writeFileSync(
        join(root, cmd),
        '#!/bin/sh\nprintf "%s\\0" "${0##*/}" "$@"\nexit 23\n',
        { mode: 0o755 }
      );
    }
    const list = ['rustup', 'toolchain', 'list', '--quiet'];
    const only = run(list);
    assert.equal(only.status, 0, only.stderr);
    assert.equal(only.stdout, name + '\n');
    for (const args of [
      ['rustc', '-vV'],
      ['rustup', 'run', name, 'rustc', '-vV'],
      'cargo metadata --all-features --format-version 1 --no-deps'.split(' '),
      ['cargo', 'metadata', 'a b', '*', '$HOME', '', '$(exit 1)'],
      ['cargo', 'toolchain', 'list', '--quiet'],
      ['rustup', 'component', 'list', '--quiet'],
      ['rustup', 'toolchain', 'install', '--quiet'],
      ['rustup', 'toolchain', 'list', '--verbose'],
      list.slice(0, -1),
      [...list, '--verbose'],
      ['rustup', 'show', 'active-toolchain']
    ]) {
      const result = run(args);
      assert.equal(result.status, 23, result.stderr);
      assert.deepEqual(result.stdout.split('\0'), [...args, '']);
    }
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

test('a Rust test split passes complementary filters to two required jobs and accepts only a name', () => {
  const { on, jobs } = parse(
    readFileSync('.github/workflows/_ci-rust.yml', 'utf8')
  );
  const input = on.workflow_call.inputs['test-split'];
  assert.equal(input.required, false);
  assert.equal(input.default, '');
  assert.equal(
    jobs.build.strategy.matrix.part,
    `\${{ fromJSON(inputs.test-split == '' && '[""]' || '["split","rest"]') }}`
  );
  const step = (name: string) =>
    jobs.build.steps.find((s: { name?: string }) => s.name === name);
  // `split` leaves out fmt, Clippy and the cache write. Its cache would lack
  // Clippy's output, and the first writer of a key wins.
  for (const [part, full] of [
    ['', true],
    ['rest', true],
    ['split', false]
  ] as const) {
    for (const condition of [
      step('Format check').if,
      step('Clippy').if,
      step('Cache the Rust build').with['save-if']
    ])
      assert.equal(evaluate(condition, { matrix: { part } }), full, part);
  }
  const tests = step('Tests');
  assert.equal(tests.if, undefined);
  assert.equal(tests.env.TEST_SPLIT, '${{ inputs.test-split }}');
  assert.equal(tests.env.TEST_PART, '${{ matrix.part }}');

  const root = mkdtempSync(join(tmpdir(), 'workflow-split-'));
  const output = join(root, 'arguments');
  writeFileSync(
    join(root, 'cargo'),
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGS_FILE"\nexit "$CARGO_STATUS"\n',
    { mode: 0o755 }
  );
  const run = (split: string, part: string, cargo = 0) => {
    writeFileSync(output, '');
    const { status, stdout } = spawnSync('bash', ['-c', tests.run], {
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        ARGS_FILE: output,
        CARGO_STATUS: String(cargo),
        LOCKED: 'true',
        ALL_FEATURES: 'true',
        FEATURES: 'feature-a feature-b',
        TEST_SPLIT: split,
        TEST_PART: part
      },
      encoding: 'utf8'
    });
    const args = readFileSync(output, 'utf8').split('\n').slice(0, -1);
    return { status, stdout, args };
  };
  try {
    const all = [
      'test',
      '--locked',
      '--all-features',
      '--features',
      'feature-a feature-b'
    ];
    for (const [name, part, filter] of [
      ['', '', []],
      ['a::b_1', 'split', ['--', 'a::b_1']],
      ['a::b_1', 'rest', ['--', '--skip', 'a::b_1']]
    ] as const) {
      for (const cargo of [0, 101]) {
        const { status, args } = run(name, part, cargo);
        assert.equal(status, cargo, part);
        assert.deepEqual(args, [...all, ...filter]);
      }
    }
    for (const [name, part] of [
      [' ', 'rest'],
      ['two names', 'rest'],
      ['--ignored', 'split'],
      ['a;echo', 'split'],
      ['$(id)', 'split'],
      ['a\nb', 'rest'],
      ['a\n', 'rest'],
      ['a::b_1', ''],
      ['a::b_1', 'other']
    ] as const) {
      const { status, stdout, args } = run(name, part);
      assert.equal(status, 1, name);
      assert.match(stdout, /::error::/);
      assert.deepEqual(args, [], name);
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
  for (const name of ['_ci-check', '_ci-rust', '_ci-gradle', '_coverage']) {
    const source = readFileSync(`.github/workflows/${name}.yml`, 'utf8');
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
          RESULTS: name === '_ci-rust' ? `success ${result}` : result,
          TEST_SHARDS: ''
        },
        encoding: 'utf8'
      });
      assert.equal(
        run.status,
        result === 'success' || (name === '_ci-rust' && result === 'skipped')
          ? 0
          : 1,
        run.stderr
      );
    }
  }
});

test('a single required job must succeed even if GitHub reports a skip or no result', () => {
  for (const [file, dependency, draft] of [
    ['_ci-go', 'go', true],
    ['_ci-gradle', 'check', true],
    ['_ci-tofu', 'tofu', false],
    ['_ci-e2e', 'e2e', false],
    ['_coverage', 'report', false],
    ['_codeql', 'analyze', true],
    ['_ci-check', 'check', true]
  ] as const) {
    const { gate } = parse(
      readFileSync('.github/workflows/' + file + '.yml', 'utf8')
    ).jobs;
    const step = gate.steps.find(
      (s: { env?: Record<string, string> }) => s.env?.RESULTS || s.env?.RESULT
    );
    assert.ok(step, file);
    assert.ok(
      Object.values(step.env).includes(
        '${{ needs.' + dependency + '.result }}'
      ),
      file
    );
    for (const result of [
      'success',
      'failure',
      'cancelled',
      'skipped',
      '',
      'unknown'
    ]) {
      const context = {
        github: {
          event_name: 'pull_request',
          event: { pull_request: { draft: false } }
        },
        inputs: { gate: true },
        needs: { [dependency]: { result } },
        'cancelled()': false
      };
      assert.equal(evaluate(gate.if, context), true, file + ' ' + result);
      assert.equal(
        evaluate(gate.if, { ...context, 'cancelled()': true }),
        false,
        file
      );
      context.github.event.pull_request.draft = true;
      assert.equal(evaluate(gate.if, context), !draft, file);
      const run = spawnSync('bash', ['-c', step.run], {
        env: {
          RESULTS: result,
          RESULT: result,
          GITHUB_EVENT_NAME: 'pull_request'
        }
      });
      assert.equal(
        run.status,
        result === 'success' ? 0 : 1,
        file + ' ' + result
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
    // A non-draft gate must inspect even a skipped dependency.
    const checkResults = runs
      ? ['success', 'failure', 'skipped', 'cancelled']
      : ['skipped'];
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
async function ownedFiles(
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
    const run = spawn(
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
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    const [[status], stdout, stderr] = await Promise.all([
      once(run, 'close'),
      run.stdout.toArray(),
      run.stderr.toArray()
    ]);
    return { status, log: Buffer.concat([...stdout, ...stderr]).toString() };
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

// Each fixture owns a temporary repository. Let the independent guard processes
// overlap while still reporting failures against the precise file and case.
function checkOwnershipCases(
  name: string,
  base: Tree,
  cases: [Tree, boolean][]
) {
  test(
    name,
    { concurrency: Math.min(availableParallelism(), 6) },
    async (t) => {
      await Promise.all(
        cases.map(([change, owned], i) => {
          const [path] = Object.keys(change);
          return t.test(
            `${i + 1} ${path} (${owned ? 'protected' : 'editable'})`,
            async () => {
              const run = await ownedFiles(base, change);
              assert.equal(run.status, owned ? 1 : 0, `${path}: ${run.log}`);
              if (owned)
                assert.ok(
                  run.log.includes(`::error file=${path}::`),
                  `${path}: ${run.log}`
                );
              else
                assert.doesNotMatch(run.log, /::error/, `${path}: ${run.log}`);
            }
          );
        })
      );
    }
  );
}

test('release ownership holds over the full merge group while a stack layer uses its immediate base', async () => {
  const base = {
    'release-please-config.json': RELEASE_CONFIG,
    'CHANGELOG.md': 'Released\n',
    'package.json': '{"version":"1.0.0"}'
  };
  const middle = { 'CHANGELOG.md': 'Earlier member changed this\n' };
  const middleWithoutPolicy = { ...middle, 'release-please-config.json': null };
  const layer = { 'package.json': '{"version":"2.0.0"}' };
  assert.equal(
    (
      await ownedFiles(base, { 'index.js': '' }, [], {
        middle,
        event: 'pull_request'
      })
    ).status,
    0
  );
  const stack = await ownedFiles(base, layer, [], {
    middle: middleWithoutPolicy,
    event: 'pull_request'
  });
  assert.equal(stack.status, 1, stack.log);
  assert.match(stack.log, /package\.json/);
  assert.doesNotMatch(stack.log, /CHANGELOG\.md/);
  const group = await ownedFiles(base, layer, ['release-please: override'], {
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

test('a repo without a release-please config passes whatever it changes', async () => {
  const run = await ownedFiles(
    { 'CHANGELOG.md': '# Changelog\n', 'package.json': '{"version": "1.0.0"}' },
    { 'CHANGELOG.md': '# Edited\n', 'package.json': '{"version": "2.0.0"}' }
  );
  assert.equal(run.status, 0, run.log);
  assert.doesNotMatch(run.log, /::error/);
});

test('bumpthis protects the default changelog from the base configuration', async () => {
  const run = await ownedFiles(
    { 'bumpthis.json': '{}', 'CHANGELOG.md': '# Changelog\n' },
    { 'bumpthis.json': null, 'CHANGELOG.md': '# Edited\n' }
  );
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, /::error file=CHANGELOG\.md::/);
});

test('bumpthis derives custom and component-default changelogs in every format', async () => {
  const configs = {
    'bumpthis.toml':
      '[components.web]\npath = "apps/web"\n[components.cli]\n[changelog-files]\nweb = "docs/WEB.md"\n',
    'bumpthis.yaml':
      'components:\n  web: {path: apps/web}\n  cli: {}\nchangelog-files:\n  web: docs/WEB.md\n',
    'bumpthis.json':
      '{"components":{"web":{"path":"apps/web"},"cli":{}},"changelog-files":{"web":"docs/WEB.md"}}'
  };
  for (const [file, config] of Object.entries(configs)) {
    const run = await ownedFiles(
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

test('bumpthis protects the selected version field and allows dependency edits', async () => {
  const base = {
    'bumpthis.json':
      '{"version-files":[{"path":"package.json","updater":"json","key":"$.version"}]}',
    'package.json': '{"version":"1.0.0","dependencies":{"lib":"^1"}}',
    'package-lock.json': '{"version":"1.0.0"}'
  };
  const version = await ownedFiles(base, {
    'package.json': '{"version":"2.0.0","dependencies":{"lib":"^1"}}'
  });
  assert.equal(version.status, 1, version.log);
  assert.match(version.log, /::error file=package\.json::/);

  const dependency = await ownedFiles(base, {
    'package.json': '{"version":"1.0.0","dependencies":{"lib":"^2"}}',
    'package-lock.json': '{"version":"2.0.0"}'
  });
  assert.equal(dependency.status, 0, dependency.log);
});

test('bumpthis protects the manifests it discovers without a config entry', async () => {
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
      const rejected = await ownedFiles(base, { [file]: text });
      assert.equal(rejected.status, 1, rejected.log);
      assert.ok(rejected.log.includes(`::error file=${file}::`), rejected.log);
    }
    const dependencies = await ownedFiles(base, {
      'Cargo.lock': lock('1.0.0', '1.1.0'),
      [`${root}Cargo.toml`]: crate('1.0.0', '1.1'),
      [`${root}package.json`]: '{"version":"1.0.0","dependencies":{"a":"^2"}}'
    });
    assert.equal(dependencies.status, 0, dependencies.log);
  }
});

test('bumpthis guards declared version markers with the existing override label', async () => {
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
  const rejected = await ownedFiles(base, change);
  assert.equal(rejected.status, 1, rejected.log);
  assert.match(rejected.log, /::error file=example\.js::/);

  const allowed = await ownedFiles(base, change, ['release-please: override']);
  assert.equal(allowed.status, 0, allowed.log);
  assert.match(allowed.log, /::warning file=example\.js::/);

  const unrelated = await ownedFiles(base, {
    'example.js':
      'const version = "1.0.0"; // release version\nlet name = "b";\n'
  });
  assert.equal(unrelated.status, 0, unrelated.log);
});

test('bumpthis follows a filter to one array entry and allows the others to change', async () => {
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
    const version = await ownedFiles(base, {
      'src/Cargo.lock': lock('2.0.0', '1.0.0')
    });
    assert.equal(version.status, 1, version.log);
    assert.match(version.log, /::error file=src\/Cargo\.lock::/);

    const dependency = await ownedFiles(base, {
      'src/Cargo.lock': lock('1.0.0', '1.1.0')
    });
    assert.equal(dependency.status, 0, dependency.log);

    // A second entry of that name leaves nothing to select, so the file counts whole.
    const ambiguous = await ownedFiles(
      {
        ...base,
        'src/Cargo.lock': `${lock('1.0.0', '1.0.0')}\n[[package]]\nname = "app"\nversion = "0.1.0"\n`
      },
      { 'src/Cargo.lock': lock('1.0.0', '1.1.0') }
    );
    assert.equal(ambiguous.status, 1, ambiguous.log);
  }
});

test('bumpthis protects the whole file when the version selector cannot be followed', async () => {
  for (const key of ['$.missing', '$.packages[?@.name == "app"].version']) {
    const config = JSON.stringify({
      'version-files': [{ path: 'package.json', updater: 'json', key }]
    });
    const run = await ownedFiles(
      { 'bumpthis.json': config, 'package.json': '{"name":"app"}' },
      { 'package.json': '{"name":"renamed"}' }
    );
    assert.equal(run.status, 1, run.log);
    assert.match(run.log, /::error file=package\.json::/);
  }
});

test('bumpthis rejects malformed or multiple native configs even with the override', async () => {
  for (const [file, invalid] of [
    ['bumpthis.toml', 'draft = invalid'],
    ['bumpthis.yaml', 'version-files: ['],
    ['bumpthis.json', '{"version-files":{}}']
  ]) {
    const run = await ownedFiles({ [file]: invalid }, { [file]: null }, [
      'release-please: override'
    ]);
    assert.equal(run.status, 1, run.log);
    assert.ok(run.log.includes(`::error file=${file}::`), run.log);
  }
  const multiple = await ownedFiles(
    { 'bumpthis.toml': 'draft = true', 'bumpthis.yaml': '{}' },
    { 'bumpthis.toml': null }
  );
  assert.equal(multiple.status, 1, multiple.log);
  assert.match(multiple.log, /::error.*bumpthis\.toml.*bumpthis\.yaml/);
});

test('the base bumpthis config takes precedence over release-please during migration', async () => {
  const run = await ownedFiles(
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

checkOwnershipCases(
  'the owned files are derived from the release-please config and manifest',
  RELEASE_BASE,
  [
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
      {
        'lib/p/composer.json': '{"name": "p/renamed", "version": "1.0.0"}\n'
      },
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
  ]
);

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

checkOwnershipCases(
  'the version files each strategy writes are owned, and only their version',
  STRATEGY_BASE,
  [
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
      {
        'rust/w/Cargo.lock': CARGO_LOCK({ a: '1.1.0', b: '1.0.0' }, '1.0.0')
      },
      true
    ],
    [
      {
        'rust/w/Cargo.lock': CARGO_LOCK({ a: '1.0.0', b: '1.0.0' }, '1.1.0')
      },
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
  ]
);

test('the Cargo version compares as the parsed TOML value, not as the line', async () => {
  const spaced = await ownedFiles(RELEASE_BASE, {
    'crates/x/Cargo.toml':
      '[package]\nname = "x"\nversion   =   "1.0.0" # spacing only\n\n[dependencies]\nserde = "1.0.0"\n'
  });
  assert.equal(spaced.status, 0, spaced.log);
  assert.doesNotMatch(spaced.log, /::error/);

  const quoted = await ownedFiles(STRATEGY_BASE, {
    'rust/s/Cargo.toml':
      '[package]\nname = "s"\n"version" = "1.1.0"\n\n[dependencies]\nserde = "1.0.0"\n'
  });
  assert.equal(quoted.status, 1, quoted.log);
  assert.ok(
    quoted.log.includes('::error file=rust/s/Cargo.toml::'),
    quoted.log
  );

  const dependency = await ownedFiles(STRATEGY_BASE, {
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

checkOwnershipCases(
  "every other strategy's version files are owned, and only their version",
  OTHER_BASE,
  [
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
  ]
);

test('adding a missing owned file passes, deleting an existing one fails', async () => {
  const { 'CHANGELOG.md': _, ...withoutChangelog } = RELEASE_BASE;
  const added = await ownedFiles(withoutChangelog, {
    'CHANGELOG.md': '# Changelog\n'
  });
  assert.equal(added.status, 0, added.log);

  const onboarded = await ownedFiles(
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
    const deleted = await ownedFiles(RELEASE_BASE, { [path]: null });
    assert.equal(deleted.status, 1, `${path}: ${deleted.log}`);
    assert.ok(deleted.log.includes(`::error file=${path}::`), deleted.log);
    assert.match(deleted.log, /deleted/u);
  }
});

test("the base branch's config decides, so a pull request cannot drop its own check", async () => {
  const run = await ownedFiles(RELEASE_BASE, {
    'release-please-config.json': null,
    'CHANGELOG.md': '# Edited\n'
  });
  assert.equal(run.status, 1, run.log);
  assert.ok(run.log.includes('::error file=CHANGELOG.md::'), run.log);
});

test('the failure names the file and why release-please owns it; the label overrides it visibly', async () => {
  const change = {
    'CHANGELOG.md': '# Edited\n',
    'package.json': '{"name": "a", "version": "9.9.9", "dependencies": {}}\n'
  };
  const refused = await ownedFiles(RELEASE_BASE, change);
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

  const overridden = await ownedFiles(RELEASE_BASE, change, [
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

  const unrelated = await ownedFiles(RELEASE_BASE, change, ['override']);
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

test('release builds are independent and only the verified publisher has write access', () => {
  const { jobs, concurrency } = parse(
    readFileSync('.github/workflows/' + PUBLISH_RUST, 'utf8')
  );
  assert.equal(concurrency['cancel-in-progress'], false);
  assert.match(concurrency.group, /tag-name/);
  assert.equal(jobs.build.needs, 'source');
  assert.equal(jobs.build.strategy['fail-fast'], false);
  assert.equal(
    jobs.build.strategy.matrix.target,
    '${{ fromJSON(inputs.targets) }}'
  );
  assert.equal(jobs.source.permissions.contents, 'read');
  assert.equal(jobs.build.permissions.contents, 'read');
  assert.equal(jobs.binaries.permissions.contents, 'write');
  assert.equal(jobs.binaries.name, 'Build and upload release binaries');
  assert.deepEqual(jobs.binaries.needs, ['source', 'build']);
  assert.equal(
    jobs.build.steps[0].with.ref,
    '${{ needs.source.outputs.revision }}'
  );
  assert.equal(jobs.build.steps[0].with['persist-credentials'], false);
  assert.match(jobs.build.steps.at(-1).with.name, /github.run_attempt/);
  assert.equal(jobs.binaries.steps[0].with['merge-multiple'], false);
  assert.equal(
    jobs.binaries.steps.some((step: { uses?: string }) =>
      step.uses?.startsWith('actions/checkout@')
    ),
    false
  );
  assert.doesNotMatch(
    script('Upload to the release', PUBLISH_RUST),
    /--clobber/
  );
});

test('release assembly requires one complete matching archive per platform in this attempt', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-matrix-'));
  const targets = ['aarch64-unknown-linux-musl', 'x86_64-unknown-linux-musl'];
  const prefix = 'rust-release-123-2-' + 'a'.repeat(40) + '-';
  const dist = join(root, 'dist');
  const assemble = (requested = targets) =>
    publishRustRun('Verify the full release matrix', root, {
      BINARY: 'tool',
      TARGETS: requested.join(' '),
      PREFIX: prefix,
      RUNNER_TEMP: root,
      DIST: dist
    });
  const put = (target: string, attempt = prefix) => {
    const dir = join(root, 'archives', attempt + target);
    mkdirSync(dir, { recursive: true });
    const file = 'tool-' + target + '.tar.gz';
    writeFileSync(join(dir, file), target);
    const sum = spawnSync('sha256sum', [file], { cwd: dir, encoding: 'utf8' });
    assert.equal(sum.status, 0);
    writeFileSync(join(dir, 'SHA256SUMS'), sum.stdout);
    return join(dir, file);
  };
  try {
    put(targets[0]);
    put(targets[1], prefix.replace('-2-', '-1-'));
    assert.notEqual(assemble().status, 0);
    rmSync(dist, { recursive: true });
    put(targets[0]);
    writeFileSync(put(targets[1]), 'different');
    assert.notEqual(assemble().status, 0);
    rmSync(dist, { recursive: true });
    for (const target of targets) put(target);
    const result = assemble();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(dist).sort(), [
      'SHA256SUMS',
      ...targets.map((t) => 'tool-' + t + '.tar.gz')
    ]);
    assert.equal(
      spawnSync('sha256sum', ['--check', 'SHA256SUMS'], { cwd: dist }).status,
      0
    );
    rmSync(dist, { recursive: true });
    rmSync(join(root, 'archives'), { recursive: true });
    put(targets[0]);
    const dir = join(root, 'archives', prefix + targets[0]);
    for (const file of readdirSync(dir)) {
      writeFileSync(
        join(root, 'archives', file),
        readFileSync(join(dir, file))
      );
    }
    rmSync(dir, { recursive: true });
    const single = assemble([targets[0]]);
    assert.equal(single.status, 0, single.stderr);
    assert.deepEqual(readdirSync(dist).sort(), [
      'SHA256SUMS',
      'tool-' + targets[0] + '.tar.gz'
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the publisher resumes a partial release, verifies every byte and writes checksums last', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-publish-rust-upload-'));
  const bin = join(root, 'bin');
  const dist = join(root, 'dist');
  const remote = join(root, 'remote');
  const files = ['t-a.tar.gz', 't-b.tar.gz', 'SHA256SUMS'];
  mkdirSync(bin);
  mkdirSync(dist);
  for (const file of files) writeFileSync(join(dist, file), file);
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env bash
set -eu
if [[ "$1" == api ]]; then
  [[ "$2" == repos/o/r/commits/refs%2Ftags%2Fv1.2.3 ]]
  echo "$TAG_SHA"
  exit
fi
[[ "$1" == release && "$3" == v1.2.3 && "$4" == --repo && "$5" == o/r ]]
operation="$2"
shift 5
case "$operation" in
  view) ls -1 "$REMOTE" ;;
  download)
    [[ "$1" == --pattern && "$3" == --dir ]]
    cp "$REMOTE/$2" "$4/"
    ;;
  upload)
    for path in "$@"; do
      file=$(basename "$path")
      [[ ! -e "$REMOTE/$file" ]]
      echo "$file" >> "$CALLS"
      cp "$path" "$REMOTE/"
      if [[ "$MODE" == corrupt ]]; then echo wrong >> "$REMOTE/$file"; fi
      if [[ "$MODE" == interrupt ]]; then exit 8; fi
    done
    ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 }
  );
  const upload = (mode = '') => {
    const calls = join(root, 'calls');
    writeFileSync(calls, '');
    const run = publishRustRun('Upload to the release', root, {
      PATH: bin + ':' + process.env.PATH,
      REMOTE: remote,
      CALLS: calls,
      DIST: dist,
      TAG_NAME: 'v1.2.3',
      GITHUB_REPOSITORY: 'o/r',
      REVISION: 'a'.repeat(40),
      TAG_SHA: (mode === 'moved' ? 'b' : 'a').repeat(40),
      MODE: mode,
      TMPDIR: root
    });
    return {
      ...run,
      uploads: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean)
    };
  };
  const reset = (assets: string[]) => {
    rmSync(remote, { recursive: true, force: true });
    mkdirSync(remote);
    for (const file of assets) writeFileSync(join(remote, file), file);
  };
  try {
    reset([]);
    const fresh = upload();
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.deepEqual(fresh.uploads, files);
    const replay = upload();
    assert.equal(replay.status, 0, replay.stderr);
    assert.deepEqual(replay.uploads, []);
    reset([]);
    assert.equal(upload('interrupt').status, 8);
    const resume = upload();
    assert.equal(resume.status, 0, resume.stderr);
    assert.deepEqual(resume.uploads, files.slice(1));
    for (const file of files) {
      reset([file]);
      writeFileSync(join(remote, file), 'changed');
      const mismatch = upload();
      assert.notEqual(mismatch.status, 0);
      assert.deepEqual(mismatch.uploads, []);
    }
    reset(files);
    writeFileSync(join(remote, 'SHA256SUMS'), 'changed');
    assert.notEqual(upload().status, 0);
    reset(['SHA256SUMS']);
    const incomplete = upload();
    assert.notEqual(incomplete.status, 0);
    assert.deepEqual(incomplete.uploads, []);
    reset([]);
    const moved = upload('moved');
    assert.notEqual(moved.status, 0);
    assert.deepEqual(moved.uploads, []);
    const broken = upload('corrupt');
    assert.notEqual(broken.status, 0);
    assert.deepEqual(broken.uploads, files.slice(0, 2));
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

test('workflows cannot route worker PRs through legacy queue branches', () => {
  for (const file of readdirSync('.github/workflows')) {
    if (!/\.ya?ml$/.test(file)) continue;
    const source = readFileSync(`.github/workflows/${file}`, 'utf8');
    assert.doesNotMatch(
      source,
      /QUEUE_APP_PRIVATE_KEY|ai\/queue[-/]|\/(?:_?queue-branch|_?fast-forward-queue)\.ya?ml/,
      file
    );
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

test('npm publishes the packed archive once with the selected credentials', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow npm-'));
  try {
    const file = '_publish-npm.yml';
    const job = parse(readFileSync(`.github/workflows/${file}`, 'utf8')).jobs
      .publish;
    assert.equal(job.environment, 'npm');
    assert.equal(job.permissions['id-token'], 'write');
    const steps = job.steps;
    const pack = steps.findIndex(
      (step: { name: string }) => step.name === 'Pack'
    );
    assert.equal(steps[pack - 1].name, 'Compute prerelease version');
    assert.equal(steps[pack + 1].name, 'Check npm publication');
    const install = steps[pack + 2];
    assert.match(install.uses, /^kirchDev\/bumpthis@[a-f0-9]{40}$/);
    assert.match(install.with.version, /^bumpthis-v\d+\.\d+\.\d+$/);
    assert.equal(install.with.command, '--version');
    assert.equal(steps[pack + 3].name, 'Publish');
    assert.deepEqual(steps[pack + 3].env, {
      NODE_AUTH_TOKEN: '${{ secrets.NPM_TOKEN }}',
      PUBLISH_TAG:
        "${{ inputs.prerelease && steps.version.outputs.tag || 'latest' }}"
    });
    const run = (body: string, token: string, tag: string) =>
      spawnSync('bash', ['-c', body], {
        cwd: root,
        encoding: 'utf8',
        env: {
          PATH: root + ':/usr/bin',
          RUNNER_TEMP: root,
          NODE_AUTH_TOKEN: token,
          PUBLISH_TAG: tag
        }
      });
    writeFileSync(
      join(root, 'pnpm'),
      '#!/bin/sh\n[ "$1 $2" = "pack --out" ] && : > "$3"\n',
      { mode: 0o755 }
    );
    const packed = run(steps[pack].run, '', 'latest');
    assert.equal(packed.status, 0, packed.stderr);
    for (const tool of ['npm', 'bumpthis']) {
      writeFileSync(
        join(root, tool),
        `#!/bin/sh
set -eu
printf '%s\\n' "${tool}" "\${NODE_AUTH_TOKEN-absent}" "$@"
[ -f "$RUNNER_TEMP/package.tgz" ]
[ "$PUBLISH_TAG" != fail ]
`,
        { mode: 0o755 }
      );
    }
    const publish = script('Publish', file);
    const archive = join(root, 'package.tgz');
    for (const tag of ['latest', 'dev-main', 'dev']) {
      const trusted = run(publish, '', tag);
      assert.equal(trusted.status, 0, trusted.stderr);
      assert.deepEqual(trusted.stdout.trim().split('\n'), [
        'bumpthis',
        'absent',
        'publish',
        'npm',
        archive,
        '--tag',
        tag,
        '--provenance',
        '--write'
      ]);
    }
    const legacy = run(publish, 'explicit', 'latest');
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.deepEqual(legacy.stdout.trim().split('\n'), [
      'npm',
      'explicit',
      'publish',
      archive,
      '--access',
      'public',
      '--provenance',
      '--tag',
      'latest'
    ]);
    const failed = run(publish, '', 'fail');
    assert.equal(failed.status, 1);
    assert.equal(
      failed.stdout.split('\n').filter((line) => line === 'publish').length,
      1
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('crates.io selects only missing versions explicitly enabled for publication', () => {
  const root = mkdtempSync(join(tmpdir(), 'publish-crates-'));
  try {
    const output = join(root, 'out');
    const body = script(
      'Select unpublished workspace versions',
      '_publish-crates.yml'
    );
    const run = (status: number) =>
      spawnSync(
        'bash',
        [
          '-c',
          `
      cargo() { echo '{"packages":[{"name":"new","version":"1","publish":["crates-io"]},{"name":"old","version":"2","publish":["crates-io"]},{"name":"private","publish":[]},{"name":"implicit","publish":null}]}'; }
      sleep() { :; }
      curl() {
        if [[ "$*" == */old/2 ]]; then
          echo '{"version":{"crate":"old","num":"2","yanked":false}}' > "$RUNNER_TEMP/version"
          echo 200
        else
          echo ${status}
        fi
      }
      ${body}
    `
        ],
        {
          env: {
            ...process.env,
            RUNNER_TEMP: root,
            GITHUB_OUTPUT: output,
            GITHUB_REPOSITORY: 'test/repo'
          },
          encoding: 'utf8'
        }
      );
    const result = run(404);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, 'utf8'), 'packages=new\n');
    assert.notEqual(run(503).status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
