<div align="center">

# 🤖 workflows

**Compose CI from shared checks and product-owned workflows**

</div>

---

```yaml
jobs:
  promotion-pr:
    uses: kirchDev/workflows/.github/workflows/_promotion-pr.yml@54754bd1c870ecac49a83b0e64f0e66dd8de7ff3 # v0.30.0
```

The caller chooses the trigger and the jobs to run. kirchDev/workflows maintains shared checks and branch policy. Products own their integrations under [ADR-0015](docs/99.adr/0015-keep-product-workflows-with-the-product.md).

## 🤔 Why

The canonical workflows used to live in [`scaffold`](https://github.com/TitusKirch/scaffold) and were _copied_ into every new repo, where they immediately began to drift. Measured across the 27 repos of both owners:

| Workflow                 | Repos | Variants | Lines     |
| :----------------------- | ----: | -------: | :-------- |
| `ci.yml`                 |    25 |       24 | 42 – 696  |
| `release.yml`     |    22 |       18 | 37 – 178  |
| `dev-pr.yml`             |    20 |        2 | 38        |
| `codeql.yml`             |    18 |       15 | 47 – 68   |

The two versions of `dev-pr.yml` differed only in their runner labels. With one shared body, a fix reaches each caller on its next version bump.

## 🚀 Setup

Add the stub to the calling repo. It carries the trigger and nothing else:

```yaml
# .github/workflows/promotion-pr.yml
name: Promotion PR
on:
  push:
    branches: [dev, stage]
jobs:
  promotion-pr:
    name: Promotion PR
    uses: kirchDev/workflows/.github/workflows/_promotion-pr.yml@54754bd1c870ecac49a83b0e64f0e66dd8de7ff3 # v0.30.0
```

Then delete the body that used to live in that file. Nothing else moves. List `stage` in the trigger even on a repo that has no `stage` branch — a filter naming a branch that doesn't exist is a no-op, and it keeps the stub identical everywhere.

> [!IMPORTANT]
> A called workflow's jobs report as `<caller-job> / <body-job>`, so the check that was `Open or update dev → main PR` becomes `Promotion PR / Open or update the draft PR`. Any **branch-protection rule requiring the old name keeps waiting for a check that will never arrive.** Keep the old name reporting until the new check passes, then update the rule. Verify another PR before removing the old check.

## 📦 Available workflows

A **body** is prefixed with `_` and runs only via `workflow_call`. Anything without the prefix is an ordinary workflow — including this repo's own stubs.

The reusable jobs cover branch flow, releases, deployment, builds, tests, reporting and upkeep. The calling repository combines the jobs into its own dependency graph. See the [CI planning guide](docs/1.guides/7.plan-ci.md) for a complete example.

<details>
<summary>Shared workflows and the jobs composed by each caller</summary>

| Body                      | What it does                                            | Status      |
| :------------------------ | :------------------------------------------------------ | :---------- |
| `_promotion-pr.yml`       | Opens and updates the rolling draft promotion PR        | ✅ reusable |
| `_codeql.yml`             | CodeQL analysis                                         | ✅ reusable |
| `_release-please.yml`     | Release PRs and tags                                    | ✅ reusable |
| `_release-owned-files.yml` | Refuses `dev` edits to files owned by bumpthis or release-please | ✅ reusable |
| `_publish-npm.yml`        | npm publish — stable from the tag, prerelease from a branch | ✅ reusable |
| `_publish-goreleaser.yml` | Signed Terraform provider artifacts                     | ✅ reusable |
| `_publish-crates.yml` | Publish and verify the explicitly enabled crates from a tagged workspace | ✅ reusable |
| `_build-rust-cli.yml` | Build and smoke-test native CLI archives on each supported platform | ✅ reusable |
| `_test-cli-distribution.yml` | Test the packaged command and installation on native runners | ✅ reusable |
| `_build-duxt-site.yml` | Static sites for existing callers during migration to kirchDev/duxt | ✅ reusable |
| `_publish-rust-binaries.yml` | Static Linux binaries of a Rust CLI, with SHA-256 checksums, on its release | ✅ reusable |
| `_deploy-forge.yml`       | Laravel Forge deployment, with a `validate-secrets` job  | ✅ reusable |
| `_ci-check.yml`           | The gate 11 repos run, derived from `package.json`       | ✅ reusable |
| `_verified.yml`           | Has this tree already passed? — outputs `skip`           | ✅ reusable |
| `_record-verified.yml`    | Marks a tree verified once the caller's jobs are green   | ✅ reusable |
| `_detect-changes.yml`     | Which parts a PR touched — outputs `changes`             | ✅ reusable |
| `_record-area-fingerprints.yml` | Marks areas green by content fingerprint, as commit statuses | ✅ reusable |
| `_ci-node.yml`            | typecheck, test, build for Node libraries                | ✅ reusable |
| `_ci-laravel.yml`         | Pest across PHP × Laravel, PostgreSQL, optional MySQL and MariaDB, PCOV, Pint | ✅ reusable |
| `_ci-go.yml`              | gofmt, vet, golangci-lint, build, unit + acceptance      | ✅ reusable |
| `_ci-tofu.yml`            | fmt, validate, tflint, trivy for OpenTofu                | ✅ reusable |
| `_ci-e2e.yml`             | Playwright against a real backend, with browser cache    | ✅ reusable |
| `_ci-lighthouse.yml`      | Sharded Lighthouse audit, one runner per page            | ✅ reusable |
| `_ci-rust.yml`            | Toolchain, cached build, fmt, clippy, tests, cargo-deny  | ✅ reusable |
| `_ci-gradle.yml`          | The repository's Gradle wrapper on Temurin, with caches  | ✅ reusable |
| `_coverage.yml`           | One sticky comment via `kirchDev/coverage-report`        | ✅ reusable |
| `_skills-update.yml`      | Refreshes the skills.sh project skills, PR into the integration branch | ✅ reusable |
| `_open-regenerated-pr.yml` | Regenerates files and opens a PR only if they changed  | ✅ reusable |
| `_cleanup-sync-branch.yml` | Deletes a bot's re-pointed sync branch after its PR merged | ✅ reusable |

In `ci.yml`, each caller chooses the relevant languages and platforms. Application-specific work stays local, including infrastructure plans, applies and the Cloudflare Workers deployment for linear-github-sync. Shared Laravel Forge deployments use `_deploy-forge.yml`.

</details>

## ✨ Features

- **🤖 Bodies and callers** — each repository owns its triggers, runner choices, secrets and deployment policy.
- **🧭 Topology detection** — the promotion PR finds its own target by asking whether a `stage` branch exists. No flag, no second variant.
- **🛡️ Pinned by SHA** — callers pin a commit, so a push here reaches nobody until a bump PR is reviewed and merged.
- **🔐 Named secrets** — a stub hands over exactly what its body needs, never `secrets: inherit`.
- **🧪 Dogfooded** — this repo carries the same stubs as everyone else and calls its own bodies by local path, so a broken body it can run here fails here first.

## 🔁 Promotion PR & branch topology

The estate runs two branch flows, and `_promotion-pr.yml` detects which one it is in rather than being configured for it:

| Push to | `stage` exists? | Draft PR opened |
| :------ | :-------------- | :-------------- |
| `dev`   | no              | `dev` → `main`  |
| `dev`   | yes             | `dev` → `stage` |
| `stage` | yes             | `stage` → `main` |

**The branch topology is the configuration.** Creating a `stage` branch promotes a repo to the three-stage flow; deleting it demotes the repo back. Every repo keeps the same stub either way, which is what stops a second copied variant from existing.

> [!TIP]
> Mark the promotion PR ready and **use a merge commit** so the release workflow can read the individual release-worthy commits.

If the topology changes while a promotion PR is open, the workflow warns on the run rather than retargeting a PR someone may already be reviewing. Retarget or close it by hand.

## Migrating off AI queue branches

Remove the `queue-branch.yml` and `fast-forward-queue.yml` callers before updating the workflow pin. Retarget open worker PRs to `dev` if it exists, otherwise to `main`. Wait for the required checks on each PR before merging. Retire the Queue App key once no callers use it.

GitHub's [native merge groups](docs/1.guides/3.use-native-github-merge-groups.md) keep their existing CI triggers.

## 🔐 Reference policy & secrets

**Callers pin a commit SHA**, with the version as a trailing comment — the same way this repo pins `actions/checkout` and `actions/create-github-app-token`. Moving tags are published and work: every release moves `v<major>` onto itself, so `@v0` follows the newest `v0.x.y` exactly as `actions/checkout@v7` does. The stubs use a SHA anyway, and Dependabot raises the bumps — the alias exists for callers who want the other trade.

A release workflow can mint a GitHub App token with write access to the caller. Pinning the workflow lets each caller review changes before granting that access.

**Secrets are named, never inherited.** A stub passes exactly what its body needs, one key at a time — as the release stub on this page does. `secrets: inherit` would hand a body everything the calling repo holds — including secrets added long after anyone read the stub.

**Every key is a GitHub secret of the calling repo**, best kept in an environment ([ADR-0014](docs/99.adr/0014-read-every-key-from-github-secrets.md)). The App client ids in the bodies are public identifiers, not credentials.

## 🔍 CodeQL

One body, one pin. The 15 copies it replaces differed in almost nothing else: `v4`, `v4.37.3`, `v4.37.4`, `v4.37.8`, `v4.37.9` and a raw SHA were all in circulation for the same two steps.

The one real axis is the language set, so it is the one input:

```yaml
jobs:
  codeql:
    uses: kirchDev/workflows/.github/workflows/_codeql.yml@54754bd1c870ecac49a83b0e64f0e66dd8de7ff3 # v0.30.0
    with:
      languages: '["actions", "go", "javascript-typescript"]'
```

Omit `languages` for the default `["actions", "javascript-typescript"]`. Adding `go` is enough on its own — the body switches that language to `build-mode: autobuild` and runs `setup-go`, because CodeQL rejects `none` for Go. In the copied files, adding Go meant forking the whole workflow.

## 🏷️ Releases

`_release-please.yml` opens the release PR and cuts the tag under the owner's Release App — the kirchDev Release App for `kirchDev` and `TitusKirch`, the Kirch & Ostendorf Release App for `sirargonNet` and `kirch-ostendorf`. **Publishing is a separate body per target**, composed by the caller — because 10 of the 22 repos publish nothing at all, and npm and GoReleaser need different secrets:

```yaml
jobs:
  release-please:
    permissions:
      contents: write
      pull-requests: write
    uses: kirchDev/workflows/.github/workflows/_release-please.yml@54754bd1c870ecac49a83b0e64f0e66dd8de7ff3 # v0.30.0
    with:
      environment: release # limited to `main` in the calling repo
    secrets:
      RELEASE_APP_PRIVATE_KEY: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}

  publish:
    needs: release-please
    if: needs.release-please.outputs.release-created == 'true'
    permissions:
      contents: read
      id-token: write
    uses: kirchDev/workflows/.github/workflows/_publish-npm.yml@54754bd1c870ecac49a83b0e64f0e66dd8de7ff3 # v0.30.0
    with:
      tag-name: ${{ needs.release-please.outputs.tag-name }}
```

`_publish-npm.yml` publishes in the caller's `npm` environment, which kirchDev/infrastructure restricts to `main`. The package's trusted publisher on npmjs.com names that environment along with the caller's workflow file, so a copy of the workflow on another branch cannot publish.

The workflow builds the package, sets the prerelease version when requested and runs `pnpm pack`. bumpthis publishes that archive with provenance through npm Trusted Publishing. Callers without a trusted publisher can pass `NPM_TOKEN` explicitly to select `npm publish` for the same archive. An OIDC failure stops the job.

**Rust workspaces** can use `_publish-crates.yml` from the tagged push to `main`. Configure the `crates-io` environment and Trusted Publishing. Only packages declaring `publish = ["crates-io"]` participate. Cargo orders the missing packages. The final check reads back each registry archive, validates its checksum and compares Cargo’s recorded revision to the checkout or, for unchanged versions, its history.

**Rust CLI releases** use `_publish-rust-binaries.yml`. Read-only runners build the targets in parallel at the same tag revision. Only the publisher receives `contents: write` through the caller's `GITHUB_TOKEN`.

```yaml
  binaries:
    needs: release-please
    if: needs.release-please.outputs.release-created == 'true'
    permissions:
      contents: write
    uses: kirchDev/workflows/.github/workflows/_publish-rust-binaries.yml@<sha> # v0.x.y
    with:
      tag-name: ${{ needs.release-please.outputs.tag-name }}
```

| Input | Default | Meaning |
| :--- | :--- | :--- |
| `tag-name` | required | The tag to build, and the release that receives the assets — release-please's `tag-name` output |
| `working-directory` | `.` | Directory of the `Cargo.toml` whose package defines the binary |
| `binary` | derived | The bin target to publish; needed only when the package defines more than one |
| `targets` | `["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"]` | JSON array of Linux musl target triples |
| `runner` | `ubuntu-latest` | Runner label for each parallel cargo-zigbuild job |
| `timeout-minutes` | `30` | Build timeout |

The asset names are the contract consumers download by. Each target is one `<binary>-<target-triple>.tar.gz`, holding only the executable `<binary>` at the archive root, and one `SHA256SUMS` in `sha256sum -c` format covers every archive:

```sh
base=https://github.com/<owner>/<repo>/releases/download/v1.2.3
curl -fsSLO "$base/bumpthis-aarch64-unknown-linux-musl.tar.gz"
curl -fsSL "$base/SHA256SUMS" | sha256sum -c --ignore-missing
```

The binaries are static musl builds, so they run in any container and on any runner without a glibc floor; a crate that links a C library needs rustls or a vendored build. The build uses `--locked`, and `cargo install` from source is unaffected. The publisher checks the full matrix for this attempt, compares existing assets byte for byte, uploads only missing archives and verifies them before publishing `SHA256SUMS`. It reads the checksums back too. A changed tag or mismatched asset fails the job. If a partial retry lacks an artifact from the current attempt, rerun the complete workflow. Releases have to stay mutable until the job finishes — with GitHub's immutable releases on, the upload is refused.

`_release-please.yml`, `_open-regenerated-pr.yml` and `_skills-update.yml` all act as the owner's Release App, so each caller passes that App's PEM as `RELEASE_APP_PRIVATE_KEY`. `sirargonNet` and `kirch-ostendorf` may leave out `app-id` of `_open-regenerated-pr.yml`.

**Keep the key in an environment.** `_release-please.yml`, `_open-regenerated-pr.yml`, `_skills-update.yml` and `_publish-goreleaser.yml` take an optional `environment`. The job then runs in that environment of the calling repo and reads `RELEASE_APP_PRIVATE_KEY`, or `GPG_PRIVATE_KEY` and `GPG_PASSPHRASE`, from it. The caller still passes the secret by name, or it is empty in the body ([GitHub docs](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows), [ADR-0013](docs/99.adr/0013-read-keys-from-an-environment-the-caller-names.md)):

```yaml
    with:
      environment: release # limited to `main` in the calling repo
    secrets:
      RELEASE_APP_PRIVATE_KEY: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
```

Create the environment first and limit it to the branches that need it: GitHub creates a missing one on the first run, open to every branch. Without `environment` nothing changes.

**Release-owned files stay off `dev`.** A `dev`-side edit to the version or the top of the changelog can conflict in a later promotion PR. `_release-owned-files.yml` fails a pull request into `dev` that modifies or deletes release-owned content. Adding a missing file passes so a repo can onboard its release tool on `dev`.

- **bumpthis** uses the base branch's `bumpthis.toml`, `bumpthis.yaml` or `bumpthis.json`. It protects configured changelogs, version files and marker files, with `CHANGELOG.md` as the default at each component root. A repo without named components uses its root. The versions in `package.json` and `Cargo.toml` at a component root and the crate's entry in `Cargo.lock` are protected without a config entry, because bumpthis discovers and writes them itself. If the check cannot resolve a version selector, it protects the whole file. Multiple native configs or an unreadable config fail the check.
- **release-please** uses the base branch's config and manifest when there is no native bumpthis config. It protects the manifest, each package's changelog, the versions its release strategy writes and its `extra-files` entries. The guard follows release-please 17.6.0, with gaps for `java-yoshi-mono-repo`'s `librarian.yaml`, `php-yoshi`'s client entry file and extra writes by workspace plugins. A repo without release configuration passes.

```yaml
on:
  pull_request:
    branches: [main, dev] # into main the check skips and Gate still reports
    types: [opened, synchronize, reopened, ready_for_review, labeled, unlabeled]

jobs:
  release-owned-files:
    name: Release-owned files
    uses: kirchDev/workflows/.github/workflows/_release-owned-files.yml@<sha> # v0.x.y
```

Require `Release-owned files / Gate`. A deliberate exception carries the **`release-please: override`** label, which keeps it visible on the pull request instead of in a ruleset bypass. Keep `labeled`/`unlabeled` in the trigger, because the label is read off the event. The body only reads labels, so create the label once in the calling repo; the failure message repeats the command:

```sh
gh label create 'release-please: override'
```

<details>
<summary>Which publish body a repo composes on, and the prerelease fix</summary>

Which body a repo composes on:

| Target | Repos | Body | Passes |
| :--- | ---: | :--- | :--- |
| nothing | 10 | — | — |
| npm | 4 | `_publish-npm.yml` | `tag-name`, optional `NPM_TOKEN` |
| Terraform registry | 5 | `_publish-goreleaser.yml` | `tag-name`, `GPG_PRIVATE_KEY`, `GPG_PASSPHRASE` |
| Rust CLI binaries on the GitHub release | 1 | `_publish-rust-binaries.yml` | `tag-name` |
| Laravel Forge | 2 | `_deploy-forge.yml` | `forge_*`, mapped from `<PREFIX>_FORGE_*` |
| Cloudflare Workers | 1 | own job | — |
| `infrastructure` | 1 | own job | — |

> [!IMPORTANT]
> Two of the four npm repos were missing the prerelease-version fix the other two carry: because release-please bumps the version on `main` only, a `dev` branch published a version semver ranked **below** the latest release, so `@dev` resolved to something older than `@latest`. The body derives the base from the last published release instead. Migrating `forgemap` and `envprism` onto it is a fix, not a port.

The prerelease job is a second call with `prerelease: true`; it gates itself on the branch rather than on `release-created`.

</details>

## 🧪 CI

For a multi-stack repository, [plan and verify the graph](docs/1.guides/7.plan-ci.md) with the `ci-plan` and `ci-gate` actions. Start in shadow mode. Check documentation-only changes, shared inputs and every supported platform before enabling selection. A stable `CI / Gate` checks the results even when some jobs can be skipped. Keep independent CodeQL rules separate.

Split long suites with [time-weighted test groups](docs/1.guides/8.plan-test-shards.md) and see [CI dependency caching](docs/1.guides/9.cache-ci-dependencies.md) for lockfiles, Composer archives and runner selection. Pin each external action and workflow to its reviewed full commit SHA.

For a repository with just a Node check script, a single job is sufficient.

```yaml
jobs:
  check:
    name: CI
    uses: kirchDev/workflows/.github/workflows/_ci-check.yml@54754bd1c870ecac49a83b0e64f0e66dd8de7ff3 # v0.30.0
```

A repo that commits straight onto its integration branch may add `push: branches: [dev]` to the stub's trigger: the check runs on every push and the `Gate` judges it, and only a draft pull request skips both.

**The check list is derived, not listed.** Each repo already declares its checks in `package.json`, in order — `"check": "pnpm lint && pnpm format && pnpm typecheck && pnpm check:policy"` — and the copied workflows listed those same commands a second time as steps. The body splits the gate script into its `pnpm <task>` calls and runs each as its own step of a single job, which reports as `CI / Lint & Format`.

<details>
<summary>Resolving the gate script, the tree-hash markers, and extending a body that almost fits</summary>

It resolves recursively, because a gate can chain another aggregate — `skills` runs `verify`, which calls `check`, which is `lint && format`:

| Repo | Resolved checks |
| :--- | :--- |
| `meta` | lint, format, typecheck, **validate** |
| `gitignore-sync` | lint, format, typecheck, **check:policy**, test |
| `skills` | lint, format, **skills:check**, typecheck, test |

The repo-specific ones come along without being listed anywhere here. Adding a check stays a `package.json` edit that CI picks up with no workflow change.

A script is split only when every `&&` part is a bare `pnpm <task>` call. A nested script with any other part — a task with arguments, a raw command — runs whole as one task, so `"examples:build": "pnpm build && pnpm -r --filter \"./examples/*\" build"` stays `examples:build`. The gate script itself never runs whole: every part it cannot split fails the run with an `::error::` naming it, for the caller to move into a named script. The `fallback-tasks` run only when the gate script is absent; an empty one fails as well.

A repo whose gate lives under another name passes it:

```yaml
    with:
      gate-script: verify
```

A repo whose checks download remote sources — a Nuxt Content site reading `repo` sources — can cache them across runs by naming the command that works out the key:

```yaml
    with:
      remote-source-cache-command: node ./bin/duxt-cache-key.mjs --github >> "$GITHUB_OUTPUT"
```

The command appends `cacheable`, `key` and a multi-line `paths` to `$GITHUB_OUTPUT`; the body restores and saves those paths with `actions/cache` under that exact key, and skips both unless `cacheable` is `true`. Left empty, which is the default, nothing runs. A cache saved by a pull request serves only that pull request's reruns, so a hit across pull requests needs a writer on the default branch — a caller's `push` run, or the default branch's own workflow — running the identical command.

A repo whose gate also chains a Gradle build asks for a JDK, the same way a Laravel repo asks for PHP with `setup-php`:

```yaml
    with:
      setup-java: true # java-version defaults to '25', java-distribution to temurin
```

The body installs it through `actions/setup-java` with `cache: gradle`, so a re-run of the same pull request restores the Gradle wrapper and dependencies instead of downloading them; toolchains are not cached, because Gradle finds the installed JDK and provisions nothing. `_ci-e2e.yml` and `_ci-lighthouse.yml` take the same three inputs. `cache: gradle` keys on the repo's Gradle build files, so the opt-in expects them to exist.

### Adding a check needs no workflow change

Because the job list comes from the gate script, a repo adds a check by editing `package.json` alone. The `.gitignore` drift check is the worked example:

```jsonc
"gitignore:check": "gitignore-sync check",
"check": "pnpm lint && pnpm format && pnpm typecheck && pnpm gitignore:check"
```

`_ci-check.yml` resolves the gate, finds `gitignore:check` and runs it with its own log group and its own error line — the same mechanism that carries `validate`, `check:policy` and `skills:check`. Nothing here is listed anywhere in this repo.

> [!NOTE]
> That check deliberately gets **no body of its own**. A body earns its place by encapsulating a job *environment* — permissions that are easy to get wrong, artifacts moving between jobs, or several implementations converging into one, which is what `_coverage.yml` does. [`kirchDev/gitignore-sync`](https://github.com/kirchDev/gitignore-sync) needs `contents: read` and returns an exit code, and it already ships its own composite action for the two repos with no gate script. A body would be a file calling an action calling a CLI.

**One job, one step per check — not a matrix.** Jobs share nothing: separate runner, separate filesystem, separate `node_modules`. Fanning four ten-second tasks over four jobs means four checkouts and four installs, which for a one-to-two-minute run makes it slower and burns four runners instead of one. Each task gets its own log group and its own error line instead, so a red build still names the check that failed. The matrix earns its overhead in the Laravel and Go bodies, where a single job runs for minutes and where `test` should be a required check on its own.

### Skipping work that cannot fail

Two bodies cut runtime without touching a pipeline. They are complementary — one skips a run whose bytes already passed, the other skips jobs a change cannot affect:

```yaml
jobs:
  verified:
    uses: kirchDev/workflows/.github/workflows/_verified.yml@54754bd1c870ecac49a83b0e64f0e66dd8de7ff3 # v0.30.0

  check:
    needs: verified
    if: needs.verified.outputs.skip != 'true'
    uses: kirchDev/workflows/.github/workflows/_ci-check.yml@54754bd1c870ecac49a83b0e64f0e66dd8de7ff3 # v0.30.0

  record-verified:
    needs: [verified, check]
    if: needs.check.result == 'success'
    uses: kirchDev/workflows/.github/workflows/_record-verified.yml@54754bd1c870ecac49a83b0e64f0e66dd8de7ff3 # v0.30.0
    with:
      tree: ${{ needs.verified.outputs.tree }}
```

The marker keys on the **tree hash**, so it names the content rather than the commit — two commits share a marker only when every byte matches. It is a git ref, not `actions/cache`, because the cache is branch-scoped and a marker written on `dev` would be invisible on `stage`. It fails open: no answer means a full run, never a skipped one.

**Which jobs the marker stands for is the caller's decision** — that is why `record-verified` takes its `if:` in the stub. Gating it on lint alone would record a tree as verified that was never tested.

#### Per area, by content fingerprint

`_verified.yml` is all or nothing: one changed byte anywhere runs the whole suite. `_detect-changes.yml` with `fingerprint: true` makes the same decision **per area** — each filter gets a fingerprint over the blobs its patterns match, and an area is skipped only when a green run already recorded exactly that fingerprint. A red or cancelled predecessor does not count, and there is no diff against it: a revert, a retry, a release PR and the push that follows a merged PR all land on a fingerprint that already passed.

```yaml
jobs:
  changes:
    permissions:
      contents: read
      statuses: read # without it every area runs, with a warning
      pull-requests: read # lets a squash merge find what its PR recorded
    uses: kirchDev/workflows/.github/workflows/_detect-changes.yml@<sha> # v0.x.y
    with:
      fingerprint: true
      filters: |
        core:
          - services/core/**
          - .github/workflows/ci.yml

  # … jobs gated on contains(fromJSON(needs.changes.outputs.changes), 'core'), then gate …

  record-areas:
    needs: [changes, gate]
    if: needs.gate.result == 'success' && github.event.pull_request.draft != true
    permissions:
      statuses: write
    uses: kirchDev/workflows/.github/workflows/_record-area-fingerprints.yml@<sha> # v0.x.y
    with:
      fingerprints: ${{ needs.changes.outputs.fingerprints }}
      areas: '*'
```

The record is a `ci-area/<name>` **commit status** with the fingerprint as its description — not `actions/cache`, which expires after seven days, and not a file parallel runs would overwrite. The lookup reads the last 100 commits of this commit's history, the base branch and the default branch, plus the commits of associated pull requests, so a squash merge still finds what its PR recorded. Recording the verified areas again is what keeps them inside that window.

- **`areas` is a claim about what passed.** Pass `'*'` only when every area job is gated on `changes` alone. An area skipped for any other reason — a draft, a release-only PR, a job-level `if:` — must be left out.
- **List the CI files in the filters.** The fingerprint covers what the patterns match and nothing else; an area whose filter omits `ci.yml` keeps its green verdict across a change to the job that checks it.
- **Only the plain filter subset is fingerprinted** — list items, quoted or not, matched through git's `:(glob)` pathspec. Negations, status prefixes, anchors, braces and extglobs would match differently, so such an area gets no fingerprint and runs every time, with a warning.
- **Fails open everywhere.** No tree, no lookup or no statuses permission means the area runs; a fork's read-only token records nothing.

### When a body almost fits

A body is taken whole or not at all — there is no way to override one step. For that case each Node body's setup also exists as a composite action, which runs **in your own job**:

```yaml
jobs:
  custom:
    runs-on: ubuntu-latest
    steps:
      - uses: kirchDev/workflows/.github/actions/setup-node-pnpm@54754bd1c870ecac49a83b0e64f0e66dd8de7ff3 # v0.30.0
      - run: pnpm something-only-this-repo-does
```

So a repo that needs a body plus one extra step writes its own job instead of forking the body.

> [!NOTE]
> Pin the action to the same SHA as the bodies you call. A body here may use it too, through [GitHub's `$/` reference](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idstepsuses). That resolves to this repository at the body's own commit, so the pin you review covers both ([ADR-0016](docs/99.adr/0016-resolve-shared-setup-at-the-workflow-revision.md)). The Node bodies still repeat the setup steps inline.

</details>

<details>
<summary>Monorepo inputs, Rust toolchains, Gradle projects and Laravel databases</summary>

### Monorepo checks and caches

`_ci-check.yml`, `_ci-rust.yml`, `_ci-gradle.yml` and `_coverage.yml` accept
`gate: false` when composed beneath a caller-owned gate that depends on every
reusable call and rejects failures and cancellations. The default is `true`,
preserving the stable `<caller-job> / Gate` check for existing branch protection.
Only opt out after confirming branch protection requires the caller's aggregate
check. GitHub counts a skipped check as passed, so a rule that still names the
body's gate would no longer block anything.

`_ci-check.yml` accepts `test-shards`, a JSON array of labels such as `'[1,2,3]'`.
Opt in when the resolved `test` task reads `CI_TEST_SHARD` as a one-based
index and total, for example `2/3`, and runs that partition. The first runner
also runs the other resolved checks. `Gate` requires every shard to succeed.
Use this input with independent test data on each runner. The remote-source
cache requires a single runner so it can save the complete source set.

`_ci-check.yml` accepts `fetch-depth` (default `1`). Set it to `0` when a
repository check compares migration filenames or other inputs against a base
commit. Checkout fetches the history before removing its credentials; install
commands do not need an authenticated `git fetch` afterwards.

`_coverage.yml` reads one `artifact`. For a suite split over several jobs, pass
`artifact-pattern` instead and upload one artifact per part and attempt:

```yaml
jobs:
  coverage:
    strategy:
      matrix:
        part: [unit, slow]
    outputs: # each part sets only its own, so a rerun of one keeps the other's
      unit: ${{ matrix.part == 'unit' && github.run_attempt || '' }}
      slow: ${{ matrix.part == 'slow' && github.run_attempt || '' }}
    # … run the part and upload its lcov.info as
    # coverage-${{ matrix.part }}-${{ github.run_attempt }}

  coverage-report:
    needs: coverage
    permissions:
      contents: read
      pull-requests: write
      checks: write
    uses: kirchDev/workflows/.github/workflows/_coverage.yml@<sha> # v0.x.y
    with:
      artifact-pattern: coverage-{unit-${{ needs.coverage.outputs.unit }},slow-${{ needs.coverage.outputs.slow }}}
      reports: |
        coverage-unit-${{ needs.coverage.outputs.unit }}/lcov.info
        coverage-slow-${{ needs.coverage.outputs.slow }}/lcov.info
```

- **Each path starts with the name of its artifact.** The pattern has to match at least two artifacts, otherwise the job fails. A suite with one artifact keeps using `artifact`.
- **A missing or empty report fails the job.** With a pattern the job skips the checkout and reads only from a new temporary directory, so neither a committed nor an old report can take its place. The workspace stays as it is.
- **A line counts as covered when any part ran it.** No part can judge a floor for the whole suite. Keep that check in a job of your own that sees them all.

`_detect-changes.yml` uses the pull request API without checking out the repository.
Branch pushes compare against the commit before the push, with history fetched
by checkout. `force: true` returns every filter name without a checkout. Keep the
filters in the calling repository, including shared contracts and generators.
With `fingerprint: true` the diff is not consulted at all: a blob-less, depth-1
fetch of the tree under test feeds the fingerprints, and the job additionally
needs `statuses: read`.

`_ci-rust.yml` finds `rust-toolchain.toml` or `rust-toolchain` from its
`working-directory` up to the repository root and installs that toolchain. Without
one it retains the stable fallback. Optional `toolchain` (for example
`nightly-2026-10-07`) wins over a pin file and becomes the working directory's
override. A named toolchain installs with `--profile minimal` plus `components`, so
rustup before 1.28 (Ubuntu's package) works; rustup 1.28+ still installs a pin file
as written. With a pin or `toolchain`, a slim self-hosted runner without rustup
fails with an error: pass `system-dependencies: rustup` on Ubuntu or add it to
the image.
`locked: true` requires the lockfile to stay
unchanged; `all-features: false` selects the crate's default features, while
`features` selects additional features. Existing callers retain `locked: false`
and `all-features: true`. Use `cache-shared-key` consistently when a trusted branch
run should populate the cache consumed by pull requests. A cache written by a PR
serves that PR's reruns, not other PRs.

Optional `test-split` takes part of a test name as cargo prints it, such as
`import::tests`, and splits every platform into two jobs. `Rust (<platform>, split)`
runs the tests whose name contains it. `Rust (<platform>, rest)` runs fmt, Clippy
and all other tests and writes the cache. `Gate` requires both. Empty keeps the
single job.

With Rust's built-in test harness, doctests included, every test runs in exactly
one of the two jobs. A new or renamed test is never lost, and a name that matches
nothing leaves all tests in `rest`. A target with `harness = false` gets the same
arguments and has to support both a name filter and `--skip`. If it ignores
`--skip`, tests can go missing while both jobs stay green.

Each platform needs a second runner that repeats the setup and the build. Before
keeping the split, compare the time until your gate reports, including the wait
for that runner.

Optional `profile-debug: line-tables-only` reduces dev/test debug information
while keeping file/line backtraces. Empty preserves the repository's profiles.
The override is set before restoring the Rust cache, so its `CARGO` environment
fingerprint separates incompatible builds. Give PR checks and branch cache
writers the same setting; local builds and release profiles are unaffected.

### Gradle projects

`_ci-gradle.yml` runs the repository wrapper with Temurin and `setup-gradle`.
Set `working-directory` and `java-version`; `tasks` defaults to `check`. An empty
task list fails. Optional `node-version` enables pnpm and Node setup, and
`prepare-command` runs from the checkout root to install dependencies or stage
compiler inputs. Preparation receives a read-only repository token.

The named `GRADLE_ENCRYPTION_KEY` secret supplies Gradle's configuration-cache
encryption key. In the pinned `setup-gradle` (v6.4.1), persisting that project cache
also requires the action's separate opt-in/licensing; the key alone does not
enable it ([upstream contract](https://github.com/gradle/actions/blob/b9bee63ef481cc545e4517ec730544a4d8b1dfa0/sources/src/cache-service.ts)).
Dependency and task caches work independently. Trusted branch and same-repo PR
runs may write the cache; fork PRs only read. Trigger a caller on the integration
branch to populate caches for new PRs. The body preserves failed test reports and
reports a stable `Gate`; `gradle-smoke.yml` exercises it against a pinned wrapper
and a minimal fixture on every PR and integration push.

### Laravel databases

`_ci-laravel.yml` always runs the suite on SQLite and PostgreSQL. A package that
also supports MySQL or MariaDB switches each on separately:

```yaml
    with:
      mysql: true # MySQL 8.4
      mariadb: true # MariaDB 11.8
```

Each adds one `composer test` run on the `coverage-php` version, with
`DB_CONNECTION` set to `mysql` or `mariadb`, the database's default collation and
its data directory in memory. A failing run fails the `Gate`; one left off, which is
the default, is skipped and passes.

</details>

## 🤝 Contributing

PRs welcome. Conventional Commits required (enforced via commitlint). Husky runs the project's linters/formatters on `git commit`.

> [!TIP]
> Run `pnpm check:fix` before pushing — CI will catch what husky missed.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full workflow.

## 🛣️ Versioning

This repository uses [bumpthis](https://github.com/kirchDev/bumpthis) for [Semantic Versioning](https://semver.org/). Pushes to `main` prepare a release PR that updates the private `package.json` version and [CHANGELOG.md](CHANGELOG.md). Merging the release PR triggers publication.

Callers pin the commit of an exact `vX.Y.Z` release tag. Those tags stay fixed after publication, and the moving `v0` alias tracks the latest stable 0.x release.

## 📄 License

[MIT](LICENSE) © [Titus Kirch](https://github.com/TitusKirch/) / [IT-Dienstleistungen Titus Kirch](https://kirch.dev)
