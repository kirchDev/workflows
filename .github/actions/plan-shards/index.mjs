import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync
} from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

function parse(input, name) {
  try {
    return JSON.parse(input);
  } catch {
    // A native parse error can quote caller data in the runner log.
    throw new Error(`${name} must be valid JSON.`);
  }
}

function readTestsFile(file) {
  try {
    const workspace = realpathSync(process.env.GITHUB_WORKSPACE || '.');
    const path = realpathSync(resolve(workspace, file));
    const local = relative(workspace, path);
    if (!isAbsolute(local) && local !== '..' && !local.startsWith(`..${sep}`)) {
      // Inspect and read the same open file. Opening a named pipe must not
      // block the runner while it waits for a writer.
      const fd = openSync(
        path,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0)
      );
      try {
        if (fstatSync(fd).isFile()) {
          return new TextDecoder('utf-8', { fatal: true }).decode(
            readFileSync(fd)
          );
        }
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    // Filesystem errors can include the untrusted file name.
  }
  throw new Error(
    'tests-file must be a readable UTF-8 file inside the workspace.'
  );
}

function readTests() {
  const inline = process.env.INPUT_TESTS;
  const file = process.env['INPUT_TESTS-FILE'];
  if (Boolean(inline) === Boolean(file)) {
    throw new Error('Supply exactly one of tests or tests-file.');
  }
  const tests = file
    ? parse(readTestsFile(file), 'tests-file')
    : parse(inline, 'tests');
  if (!Array.isArray(tests) || !tests.length) {
    throw new Error('tests must be a nonempty JSON array.');
  }
  if (tests.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new Error('tests must contain only nonempty string IDs.');
  }
  if (new Set(tests).size !== tests.length) {
    throw new Error('tests must contain unique IDs.');
  }
  return tests;
}

function readTimings() {
  const timings = parse(process.env.INPUT_TIMINGS || '{}', 'timings');
  if (!timings || typeof timings !== 'object' || Array.isArray(timings)) {
    throw new Error('timings must be a JSON object.');
  }
  const entries = Object.entries(timings);
  for (const [id, seconds] of entries) {
    if (!id.trim() || !Number.isFinite(seconds) || seconds < 0) {
      throw new Error(
        'timings must map test IDs to finite, nonnegative seconds.'
      );
    }
  }
  return new Map(entries);
}

function median(tests, timings) {
  const known = tests
    .filter((id) => timings.has(id))
    .map((id) => timings.get(id))
    .sort((a, b) => a - b);
  if (!known.length) return 1;
  const lower = known[Math.floor((known.length - 1) / 2)];
  const upper = known[Math.floor(known.length / 2)];
  return lower + (upper - lower) / 2;
}

function plan(tests, timings, requested) {
  const count = Math.min(requested, tests.length, 256);
  const jobs = Array.from({ length: count }, () => ({ total: 0, tests: [] }));
  const estimate = median(tests, timings);
  const seconds = (id) => timings.get(id) ?? estimate;

  // Longest first, breaking ties by ID independently of the runner's locale.
  tests.sort((a, b) => seconds(b) - seconds(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const id of tests) {
    let lightest = jobs[0];
    for (const job of jobs) {
      // Prefer fewer tests on ties, even when all timings round to zero.
      if (
        job.total < lightest.total ||
        (job.total === lightest.total &&
          job.tests.length < lightest.tests.length)
      ) {
        lightest = job;
      }
    }
    lightest.tests.push(id);
    lightest.total += seconds(id);
  }
  return {
    include: jobs.map(({ tests }, index) => ({ shard: index + 1, tests }))
  };
}

function writeOutputs(matrix) {
  const output = `matrix=${JSON.stringify(matrix)}\ncount=${matrix.include.length}\n`;
  if (Buffer.byteLength(output, 'utf16le') > 1024 * 1024) {
    throw new Error('The shard matrix exceeds the 1 MB job output limit.');
  }
  try {
    appendFileSync(process.env.GITHUB_OUTPUT, output);
  } catch {
    throw new Error('Could not write to GITHUB_OUTPUT.');
  }
}

try {
  const raw = process.env.INPUT_SHARDS?.trim();
  const shards = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(shards) || shards < 1) {
    throw new Error('shards must be a positive decimal integer.');
  }
  writeOutputs(plan(readTests(), readTimings(), shards));
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exitCode = 1;
}
