import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';

const body = parse(
  readFileSync('.github/workflows/_publish-goreleaser.yml', 'utf8')
);
const job = body.jobs.goreleaser;
const verify = job.steps.at(-1);
const project = 'terraform-provider-fixture';
const tag = 'v1.2.3';
const prefix = project + '_1.2.3_';
const linux = prefix + 'linux_arm64.zip';
const windows = prefix + 'windows_386.zip';
const manifest = prefix + 'manifest.json';
const source = 'terraform-registry-manifest.json';
const sums = prefix + 'SHA256SUMS';
const signature = sums + '.sig';

// The fake GitHub API stores the uploaded bytes. Later reads return their
// actual digests, including a second page and binary downloads by asset ID.
const gh = `#!/usr/bin/env python3
import hashlib, json, os, sys
from pathlib import Path
from urllib.parse import urlsplit, parse_qs

args = sys.argv[1:]
assert args[0] == "api" and os.environ["GH_TOKEN"] == "offline"
repo = "repos/" + os.environ["GITHUB_REPOSITORY"]
remote = Path("remote")
url = "https://uploads.github.com/" + repo + "/releases/17/assets"
mode = os.environ.get("MODE")
def emit(data):
    print(json.dumps(data))
if args[1:3] == ["--method", "POST"]:
    endpoint = urlsplit(args[3])
    assert args[3].split("?")[0] == url
    name = parse_qs(endpoint.query)["name"][0]
    with open("writes", "a") as log:
        log.write(name + "\\n")
    data = Path(args[args.index("--input")+1]).read_bytes()
    with (remote / name).open("xb") as asset:
        asset.write(data + b"!" if os.environ.get("CORRUPT") == name else data)
    if os.environ.get("LOST_RESPONSE") == name:
        sys.exit(1)
elif args[1] == repo + "/git/ref/tags/v1.2.3":
    emit({"object": {"sha": "moved" if mode == "moved" else os.environ["TAG_OBJECT"]}})
elif args[1] == repo + "/releases/tags/v1.2.3":
    replaced = mode == "replace" and Path("writes").exists()
    emit({"id": 18 if replaced else 17, "draft": mode == "draft", "tag_name": "v1.2.3",
          "upload_url": url + "{?name,label}"})
elif args[1] == repo + "/releases/17/assets?per_page=100":
    assert "--paginate" in args and "--slurp" in args
    if mode == "delay" and Path("writes").exists() and not Path("lag").exists():
        Path("lag").touch()
        emit([[]])
        sys.exit(0)
    items = []
    for i, path in enumerate(sorted(remote.iterdir())):
        data = path.read_bytes()
        digest = None if mode == "legacy" else "sha256:" + hashlib.sha256(data).hexdigest()
        state = "starter" if mode == "incomplete" else "uploaded"
        items.append(dict(id=i+1, name=path.name, digest=digest, size=len(data), state=state))
    emit([items if mode == "duplicate" else items[:1], items[1:]])
elif args[1].startswith(repo + "/releases/assets/"):
    assert "Accept: application/octet-stream" in args
    path = sorted(remote.iterdir())[int(args[1].split("/")[-1])-1]
    sys.stdout.buffer.write(b"truncated" if mode == "truncated" else path.read_bytes())
else:
    raise ValueError(args)
`;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'provider-'));
  const path = (...parts: string[]) => join(root, ...parts);
  const local = (name: string) => path('dist', name);
  const remote = (name: string) => path('remote', name);
  const env = {
    PATH: root + ':' + process.env.PATH,
    HOME: root,
    GNUPGHOME: path('keys'),
    GIT_CONFIG_NOSYSTEM: '1',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_REPOSITORY: 'example/' + project,
    TAG_NAME: tag,
    GH_TOKEN: 'offline'
  };
  const exec = (command: string, ...args: string[]) =>
    execFileSync(command, args, {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: 'pipe'
    }).trim();
  t.after(() => {
    spawnSync('gpgconf', ['--kill', 'gpg-agent'], { cwd: root, env });
    rmSync(root, { force: true, recursive: true });
  });
  for (const dir of ['keys', 'dist', 'remote'])
    mkdirSync(path(dir), { mode: 0o700 });
  writeFileSync(path('gh'), gh, { mode: 0o755 });
  // JSON is valid YAML. The fixture has no dependency on a runner's yq.
  writeFileSync(path('yq'), '#!/bin/sh\n[ "$1" = -o=json ] && cat "$3"\n', {
    mode: 0o755
  });
  writeFileSync(
    path(source),
    JSON.stringify({
      version: 1,
      metadata: { protocol_versions: ['6.0'] }
    })
  );
  writeFileSync(path('README file'), 'bundled documentation');
  exec('git', 'init', '-q');
  exec('git', 'config', 'user.email', 'test@example.invalid');
  exec('git', 'config', 'user.name', 'Fixture');
  exec('git', 'add', source, 'README file');
  exec('git', 'commit', '-qm', 'fixture');
  exec('git', 'tag', '-a', tag, '-m', 'annotated');
  exec('git', 'remote', 'add', 'origin', root);
  const commit = exec('git', 'rev-parse', 'HEAD');
  const tagObject = exec('git', 'rev-parse', 'refs/tags/' + tag);
  const gpg = (...args: string[]) =>
    exec('gpg', '--batch', '--passphrase', '', ...args);
  gpg(
    '--quick-generate-key',
    'Provider <test@example.invalid>',
    'ed25519',
    'cert',
    '0'
  );
  const fingerprint = gpg('--with-colons', '--list-keys')
    .split('\n')
    .find((row) => row.startsWith('fpr:'))!
    .split(':')[9];
  gpg('--quick-add-key', fingerprint, 'ed25519', 'sign', '0');

  const targets = ['linux_arm64_v8.0', 'windows_386_sse2'];
  const extra = [
    {
      glob: source,
      name_template: '{{ .ProjectName }}_{{ .Version }}_manifest.json'
    }
  ];
  const config = {
    project_name: project,
    builds: [{ targets }],
    release: {
      mode: 'append',
      github: { owner: 'example', name: project },
      extra_files: extra
    },
    checksum: { extra_files: extra }
  };
  writeFileSync(local('config.yaml'), JSON.stringify(config));
  writeFileSync(
    local('metadata.json'),
    JSON.stringify({
      project_name: project,
      version: '1.2.3',
      tag,
      commit
    })
  );
  const items = [
    { type: 'Checksum', name: sums },
    { type: 'Signature', name: signature },
    ...targets.flatMap((target, i) => {
      const exe = project + '_v1.2.3' + (i ? '.exe' : '');
      const name = i ? windows : linux;
      const binary = 'dist/' + target + '/' + exe;
      mkdirSync(local(target));
      writeFileSync(path(binary), 'provider for ' + target);
      exec(
        'python3',
        '-I',
        '-c',
        'import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w") as z: z.write(sys.argv[2],sys.argv[3])',
        local(name),
        binary,
        exe
      );
      return [
        { type: 'Binary', name: exe, target, path: binary },
        { type: 'Archive', name, target, path: 'dist/' + name }
      ];
    })
  ];
  writeFileSync(local('artifacts.json'), JSON.stringify(items));
  const rows = [linux, windows, manifest].map((name) => {
    const data = readFileSync(name === manifest ? path(source) : local(name));
    return createHash('sha256').update(data).digest('hex') + '  ' + name;
  });
  function sign(lines = rows, ...flags: string[]) {
    writeFileSync(local(sums), lines.join('\n') + '\n');
    gpg(
      '--yes',
      ...flags,
      '--local-user',
      fingerprint,
      '--detach-sign',
      '--output',
      local(signature),
      local(sums)
    );
  }
  sign();
  function run(extra: Record<string, string> = {}) {
    const result = spawnSync('python3', ['-I', '-c', verify.run], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...env,
        TAG_OBJECT: tagObject,
        GPG_FINGERPRINT: fingerprint,
        ...extra
      }
    });
    assert.ifError(result.error);
    return result;
  }
  const writes = () =>
    existsSync(path('writes'))
      ? readFileSync(path('writes'), 'utf8').trim().split('\n')
      : [];
  return { path, local, remote, run, writes, exec, rows, sign, config };
}

test('the existing job keeps its environment, native build parallelism and one non-cancelling publisher across tags', () => {
  assert.equal(body.concurrency.group, 'publish-goreleaser');
  assert.equal(body.concurrency.queue, 'max');
  assert.equal(body.concurrency['cancel-in-progress'], false);
  assert.equal(job.name, 'Build and sign provider artifacts');
  assert.equal(job['runs-on'], '${{ inputs.runner }}');
  assert.equal(
    job.if,
    "github.event_name == 'push' || github.event_name == 'workflow_dispatch' || github.event_name == 'release'"
  );
  assert.deepEqual(job.permissions, { contents: 'write' });
  assert.deepEqual(job.environment, {
    name: '${{ inputs.environment }}',
    deployment: false
  });
  const build = job.steps.at(-2);
  assert.match(build.uses, /^goreleaser\/goreleaser-action@[a-f0-9]{40}$/);
  assert.match(build.with.version, /^v2\.\d+\.\d+$/);
  assert.equal(build.with.args, 'release --clean --skip=publish,announce');
  assert.deepEqual(build.env, {
    GPG_FINGERPRINT: '${{ steps.import_gpg.outputs.fingerprint }}'
  });
  assert.equal(verify.env.GPG_FINGERPRINT, build.env.GPG_FINGERPRINT);
  assert.equal(verify.env.TAG_NAME, '${{ inputs.tag-name }}');
  assert.equal(verify.env.GH_TOKEN, '${{ github.token }}');
  assert.doesNotMatch(verify.run, /\$\{\{|--clobber/);
});

test('the tag checkout gives tracked ZIP inputs the commit time', (t) => {
  const { exec, path } = fixture(t);
  const checkout = job.steps.find(
    (step: { name: string }) => step.name === 'Switch to the release tag'
  );
  utimesSync(path('README file'), 1_100_000_000, 1_100_000_000);
  exec('bash', '-c', checkout.run);
  assert.equal(
    statSync(path('README file')).mtimeMs,
    Number(exec('git', 'log', '-1', '--format=%ct')) * 1000
  );
  assert.equal(
    exec('git', 'status', '--porcelain', '--untracked-files=no'),
    ''
  );
});

test('a late read after parallel uploads retries the inventory without repeating writes', (t) => {
  const { run, writes, path } = fixture(t);
  const result = run({ MODE: 'delay' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(path('lag')));
  assert.deepEqual(writes().slice(0, 3).sort(), [linux, manifest, windows]);
  assert.deepEqual(writes().slice(3), [sums, signature]);
});

test('a lost upload response stops publication and a rerun sends only missing files, signature last', (t) => {
  const { run, writes, remote, local, sign, rows, path } = fixture(t);
  writeFileSync(remote('unrelated.txt'), 'preserve');
  copyFileSync(local(windows), remote(windows));
  const failed = run({ LOST_RESPONSE: linux });
  assert.notEqual(failed.status, 0);
  assert.ok(existsSync(remote(linux)));
  assert.ok(!existsSync(remote(sums)) && !existsSync(remote(signature)));
  const retry = run({ MODE: 'legacy' });
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /Verified 2 targets/);
  assert.deepEqual(writes().slice(0, 2).sort(), [linux, manifest]);
  assert.deepEqual(writes().slice(2), [sums, signature]);
  assert.deepEqual(readFileSync(remote(manifest)), readFileSync(path(source)));
  assert.equal(readFileSync(remote('unrelated.txt'), 'utf8'), 'preserve');
  const original = readFileSync(remote(signature));
  sign(rows, '--armor');
  assert.notDeepEqual(readFileSync(local(signature)), original);
  const again = run();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(writes().length, 4);
  assert.deepEqual(readFileSync(remote(signature)), original);
});

test('a self-consistent subset, duplicate checksums, missing manifest and wrong signer fail before upload', (t) => {
  const { config, local, rows, run, sign, writes } = fixture(t);
  const reject = (pattern: RegExp, env = {}) => {
    const result = run(env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, pattern);
    assert.deepEqual(writes(), []);
  };
  reject(/unexpected GPG signer/, { GPG_FINGERPRINT: 'A'.repeat(40) });
  sign([...rows, rows[0]]);
  reject(/SHA256SUMS must cover/);
  sign(rows.slice(0, 2));
  reject(/SHA256SUMS must cover/);
  sign();
  writeFileSync(local(signature), 'unsigned');
  reject(/Invalid detached signature/);
  sign();
  config.builds[0].targets.push('freebsd_amd64_v1');
  writeFileSync(local('config.yaml'), JSON.stringify(config));
  reject(/Incomplete Binary target set/);
});

test('a truncated signature download fails the final check and recovery only reads', (t) => {
  const { run, writes } = fixture(t);
  const result = run({ MODE: 'truncated' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Download digest mismatch/);
  assert.equal(writes().at(-1), signature);
  const retry = run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(writes().length, 5);
  assert.doesNotMatch(retry.stdout, /Uploading/);
});

test('the checked-out manifest and the exact binary for each target must match the signed package', (t) => {
  const { local, path, run, writes } = fixture(t);
  const original = readFileSync(path(source));
  writeFileSync(path(source), original.toString().replace('6.0', '5.0'));
  const changed = run();
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /manifest differs from the tagged file/);
  writeFileSync(path(source), original);
  writeFileSync(
    local('linux_arm64_v8.0/' + project + '_v1.2.3'),
    'other binary'
  );
  const wrong = run();
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /Wrong provider/);
  assert.deepEqual(writes(), []);
});

test('existing bytes, incomplete uploads, duplicate names, invalid signatures and release identity fail closed', (t) => {
  const { local, remote, writes, run } = fixture(t);
  writeFileSync(remote('other'), 'unmanaged');
  writeFileSync(remote(windows), Buffer.alloc(statSync(local(windows)).size));
  const conflict = run();
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /Conflicting release asset/);
  copyFileSync(local(windows), remote(windows));
  for (const mode of ['incomplete', 'duplicate', 'moved', 'draft']) {
    assert.notEqual(run({ MODE: mode }).status, 0, mode);
  }
  writeFileSync(remote(signature), 'wrong signature');
  const invalid = run();
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Invalid detached signature/);
  assert.deepEqual(writes(), []);
});

test('a successful API response cannot advance an incomplete or replaced release', (t) => {
  const { local, remote, run, path } = fixture(t);
  const corrupted = run({ CORRUPT: linux });
  assert.notEqual(corrupted.status, 0);
  assert.match(corrupted.stderr, /Conflicting release asset/);
  assert.ok(!existsSync(remote(sums)));
  copyFileSync(local(linux), remote(linux));
  rmSync(path('writes'));
  const replaced = run({ MODE: 'replace' });
  assert.notEqual(replaced.status, 0);
  assert.match(replaced.stderr, /Release was replaced/);
  assert.ok(!existsSync(remote(signature)));
  assert.deepEqual(
    readdirSync(path('remote')).sort(),
    [linux, windows, manifest, sums].sort()
  );
});
