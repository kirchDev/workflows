import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

function workflow(name: string) {
  return parse(readFileSync(`.github/workflows/_ci-${name}.yml`, 'utf8'));
}

test('Laravel coverage and Pest run independently and either can fail Gate', () => {
  const { jobs } = workflow('laravel');
  const { test: pest, coverage, gate } = jobs;
  for (const job of [pest, coverage]) {
    assert.equal(job.needs, undefined);
    assert.equal(job['continue-on-error'], undefined);
    assert.equal(job['runs-on'], '${{ inputs.heavy-runner || inputs.runner }}');
  }
  assert.equal(pest.strategy['fail-fast'], false);
  assert.equal(coverage.name, 'Coverage (PCOV)');
  assert.equal(coverage.outputs.report, 'coverage.xml');
  const run = coverage.steps.find((step: { run?: string }) =>
    step.run?.includes('--coverage')
  );
  assert.equal(run.env.MIN_COVERAGE, '${{ inputs.min-coverage }}');
  assert.equal(run['continue-on-error'], undefined);
  const failed = spawnSync(
    'bash',
    [
      '-ec',
      `function vendor/bin/pest { printf '%s\\n' "$@"; return 17; }\n${run.run}`
    ],
    { env: { ...process.env, MIN_COVERAGE: '93.5' }, encoding: 'utf8' }
  );
  assert.equal(failed.status, 17, failed.stderr);
  assert.deepEqual(failed.stdout.trim().split('\n'), [
    '--coverage',
    '--coverage-cobertura=coverage.xml',
    '--min=93.5'
  ]);
  const upload = coverage.steps.find((step: { uses?: string }) =>
    step.uses?.startsWith('actions/upload-artifact@')
  );
  assert.equal(upload.with.name, 'coverage-cobertura');
  assert.equal(upload.with.path, 'coverage.xml');

  assert.equal(gate.name, 'Gate');
  assert.equal(gate.if, '${{ !cancelled() }}');
  assert.deepEqual(
    [...gate.needs].sort(),
    Object.keys(jobs)
      .filter((id) => id !== 'gate')
      .sort()
  );
  const [check] = gate.steps;
  assert.equal(check.env.RESULTS, "${{ join(needs.*.result, ' ') }}");
  for (const id of ['test', 'coverage']) {
    for (const status of ['success', 'failure', 'cancelled']) {
      const results = gate.needs.map((name: string) =>
        name === id ? status : name === 'test-mysql' ? 'skipped' : 'success'
      );
      const result = spawnSync('bash', ['-c', check.run], {
        env: { ...process.env, RESULTS: results.join(' ') },
        encoding: 'utf8'
      });
      assert.equal(
        result.status,
        status === 'success' ? 0 : 1,
        `${id}: ${status}`
      );
      if (status !== 'success') assert.match(result.stdout, /::error::/);
    }
  }
});

test('Rust uses the requested runner unless the caller supplies a platform matrix', () => {
  const { on, jobs } = workflow('rust');
  const { inputs } = on.workflow_call;
  assert.equal(inputs.runner.default, 'ubuntu-latest');
  assert.equal(inputs.platforms.default, '');
  assert.equal(
    jobs.build.strategy.matrix.os,
    "${{ fromJSON(inputs.platforms || format('[{0}]', toJSON(inputs.runner))) }}"
  );
  assert.equal(jobs.build['runs-on'], '${{ matrix.os }}');
  assert.equal(
    jobs.build.name,
    "Rust (${{ matrix.os }}${{ matrix.part && format(', {0}', matrix.part) }})"
  );
  assert.equal(jobs.build.strategy['fail-fast'], false);
  assert.equal(jobs.deny['runs-on'], '${{ inputs.runner }}');
  assert.equal(jobs.gate['runs-on'], '${{ inputs.runner }}');
  assert.deepEqual(jobs.gate.needs, ['deny', 'build']);
  assert.equal(jobs.gate.if, '${{ !cancelled() && inputs.gate }}');
});

test('Node jobs cache the pnpm store by root and nested lockfiles and still install', () => {
  for (const [body, names] of [
    ['node', ['typecheck', 'test', 'build']],
    ['check', ['check']]
  ] as const) {
    const { jobs, on } = workflow(body);
    for (const name of names) {
      const job = jobs[name];
      assert.equal(job['runs-on'], '${{ inputs.runner }}');
      const steps = job.steps;
      const setup = steps.find((step: { uses?: string }) =>
        step.uses?.startsWith('actions/setup-node@')
      );
      assert.equal(setup.with.cache, 'pnpm');
      const pattern = setup.with['cache-dependency-path'];
      assert.equal(matchesGlob('package.json', pattern), false);
      for (const path of ['pnpm-lock.yaml', 'apps/www/pnpm-lock.yaml']) {
        assert.ok(matchesGlob(path, pattern), `${body}/${name}: ${path}`);
      }
      for (const step of steps) {
        if (step.uses?.startsWith('actions/cache')) {
          assert.doesNotMatch(step.with.path, /node_modules/);
        }
      }
      const install = steps.find((step: { run?: string }) =>
        step.run?.includes(body === 'node' ? 'pnpm install' : 'INSTALL_COMMAND')
      );
      assert.ok(steps.indexOf(install) > steps.indexOf(setup));
      assert.equal(install.if, undefined);
      if (body === 'check') {
        assert.equal(
          on.workflow_call.inputs.install.default,
          'pnpm install --frozen-lockfile'
        );
        assert.equal(install.env.INSTALL_COMMAND, '${{ inputs.install }}');
      } else {
        assert.equal(install.run, 'pnpm install --frozen-lockfile');
      }
    }
  }
});

type CacheStep = {
  uses: string;
  with: { path: string; key: string; 'restore-keys': string };
  if?: string;
};

function verifyDownloads(cache: CacheStep, php: string) {
  assert.match(cache.uses, /^actions\/cache(?:\/restore)?@[a-f0-9]{40}$/);
  assert.equal(cache.with.path, '${{ runner.temp }}/composer-cache/files');
  const { key, 'restore-keys': restore } = cache.with;
  assert.ok(key.includes("${{ hashFiles('composer.json', 'composer.lock') }}"));
  const family =
    'composer-${{ runner.os }}-${{ runner.arch }}-php-' + php + '-';
  const prefixes = restore.trim().split('\n');
  assert.equal(prefixes.at(-1), family);
  for (const prefix of [key, ...prefixes])
    assert.ok(prefix.startsWith(family), prefix);
}

test('each Pest dependency selection can warm its own downloads after pinning Laravel', () => {
  const { steps } = workflow('laravel').jobs.test;
  const pin = steps.findIndex(
    (step: { name?: string }) => step.name === 'Pin Laravel version'
  );
  const cache = steps.find((step: CacheStep) =>
    step.uses?.startsWith('actions/cache@')
  );
  const install = steps.find((step: { run?: string }) =>
    step.run?.includes('composer update')
  );
  assert.ok(
    pin >= 0 &&
      pin < steps.indexOf(cache) &&
      steps.indexOf(cache) < steps.indexOf(install)
  );
  verifyDownloads(cache, '${{ matrix.php }}');
  assert.ok(cache.with.key.includes('${{ matrix.laravel }}'));
  assert.ok(cache.with.key.includes('${{ matrix.dependencies }}'));
  assert.equal(
    install.env.COMPOSER_CACHE_DIR,
    '${{ runner.temp }}/composer-cache'
  );
  assert.equal(install.if, undefined);
  assert.match(install.run, /--prefer-lowest --prefer-stable/);
});

test('unconstrained Laravel installs share downloads with one writer per runner class', () => {
  const { jobs } = workflow('laravel');
  const writers = new Set<string>();
  for (const [writer, ...readers] of [
    ['coverage', 'test-pgsql', 'test-mysql', 'test-mariadb'],
    ['lint', 'static-analysis']
  ]) {
    const runner =
      writer === 'coverage'
        ? '${{ inputs.heavy-runner || inputs.runner }}'
        : '${{ inputs.runner }}';
    const cacheFor = (id: string): CacheStep => {
      const job = jobs[id];
      assert.equal(job['runs-on'], runner);
      const caches = job.steps.filter((step: CacheStep) =>
        step.uses?.startsWith('actions/cache')
      );
      assert.equal(caches.length, 1, id);
      const [cache] = caches;
      verifyDownloads(cache, '${{ inputs.coverage-php }}');
      const install = job.steps.find(
        (step: { run?: string }) =>
          step.run === 'composer update --prefer-dist --no-progress'
      );
      assert.ok(job.steps.indexOf(cache) < job.steps.indexOf(install));
      assert.equal(
        install.env.COMPOSER_CACHE_DIR,
        '${{ runner.temp }}/composer-cache'
      );
      assert.equal(install.if, undefined);
      return cache;
    };
    const source = cacheFor(writer);
    assert.ok(source.uses.startsWith('actions/cache@'));
    writers.add(source.with.key);
    for (const id of readers) {
      const reader = cacheFor(id);
      assert.ok(reader.uses.startsWith('actions/cache/restore@'), id);
      assert.deepEqual(reader.with, source.with);
    }
    const prefix = source.with['restore-keys'].split('\n')[0];
    assert.ok(prefix.includes("hashFiles('composer.json', 'composer.lock')"));
    assert.ok(source.with.key.startsWith(prefix));
    for (const key of writers) assert.ok(key.startsWith(prefix));
  }
  assert.equal(writers.size, 2);
});

test('only the first PHP-enabled check shard saves the Composer install cache', () => {
  const { steps } = workflow('check').jobs.check;
  const caches: CacheStep[] = steps.filter(
    (step: CacheStep) =>
      step.uses?.startsWith('actions/cache') &&
      step.with.path.includes('composer-cache')
  );
  assert.equal(caches.length, 2);
  const writer = caches.find((step) => step.uses.startsWith('actions/cache@'));
  const reader = caches.find((step) =>
    step.uses.startsWith('actions/cache/restore@')
  );
  assert.ok(writer && reader);
  assert.equal(writer.if, 'inputs.setup-php && strategy.job-index == 0');
  assert.equal(reader.if, 'inputs.setup-php && strategy.job-index != 0');
  verifyDownloads(writer, '${{ inputs.php-version }}');
  assert.ok(writer.with.key.includes('-install-'));
  assert.deepEqual(reader.with, writer.with);

  const install = steps.find((step: { run?: string }) =>
    step.run?.startsWith('composer install')
  );
  assert.ok(
    caches.every((cache) => steps.indexOf(cache) < steps.indexOf(install))
  );
  assert.equal(install.if, 'inputs.setup-php');
  assert.equal(
    install.env.COMPOSER_CACHE_DIR,
    '${{ runner.temp }}/composer-cache'
  );
});
