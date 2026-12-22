<div align="center">

# 🤖 workflows

**Write a CI workflow once — every repo in the estate runs it**

</div>

---

```yaml
jobs:
  promotion-pr:
    uses: kirchDev/workflows/.github/workflows/_promotion-pr.yml@9f3c1a2 # v0.1.0
```

That's it. A repo carries a stub with the trigger; the workflow body lives here, once.

## 🤔 Why

The canonical workflows used to live in [`scaffold`](https://github.com/TitusKirch/scaffold) and were _copied_ into every new repo, where they immediately began to drift. Measured across the 27 repos of both owners:

| Workflow                 | Repos | Variants | Lines     |
| :----------------------- | ----: | -------: | :-------- |
| `fast-forward-queue.yml` |    26 |        8 | 189 – 397 |
| `ci.yml`                 |    25 |       24 | 42 – 696  |
| `queue-branch.yml`       |    23 |        6 | 175 / 195 |
| `release.yml`     |    22 |       18 | 37 – 178  |
| `dev-pr.yml`             |    20 |        2 | 38        |
| `codeql.yml`             |    18 |       15 | 47 – 68   |

`dev-pr.yml` is the outlier that proves the point: two variants differing only in the runner label, 760 lines doing one thing. Everything else has already fragmented — `ci.yml` is effectively unique per repo, and `fast-forward-queue.yml` splits into a 10-repo group, a 6-repo group, and six smaller ones carrying a fix the others never got. A fix meant 20 commits, and nothing told you which repos you had missed. A call has none of that. The body is fixed in one place, and every repo picks the fix up on its next bump.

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
    uses: kirchDev/workflows/.github/workflows/_promotion-pr.yml@9f3c1a2 # v0.1.0
```

Then delete the body that used to live in that file. Nothing else moves. List `stage` in the trigger even on a repo that has no `stage` branch — a filter naming a branch that doesn't exist is a no-op, and it keeps the stub identical everywhere.

> [!IMPORTANT]
> A called workflow's jobs report as `<caller-job> / <body-job>`, so the check that was `Open or update dev → main PR` becomes `Promotion PR / Open or update the draft PR`. Any **branch-protection rule requiring the old name keeps waiting for a check that will never arrive.** Update the rule in the same change, once per repo.

## 📦 Available workflows

A **body** is prefixed with `_` and runs only via `workflow_call`. Anything without the prefix is an ordinary workflow — including this repo's own stubs.

28 bodies in six groups: **branch flow** (`_promotion-pr.yml`, `_queue-branch.yml`, `_fast-forward-queue.yml`), **releasing** (`_release-please.yml`, `_release-owned-files.yml`, `_publish-npm.yml`, `_publish-goreleaser.yml`, `_publish-rust-binaries.yml`), **deploying** (`_deploy-forge.yml`, `_deploy-wrangler.yml`), **CI** (`_ci-check.yml`, plus one body per stack — Node, Laravel, Go, OpenTofu, Rust, Gradle, E2E, Lighthouse), **reporting and short-circuits** (`_codeql.yml`, `_coverage.yml`, `_verified.yml`, `_record-verified.yml`, `_detect-changes.yml`, `_record-area-fingerprints.yml`), and **upkeep** (`_open-regenerated-pr.yml`, `_skills-update.yml`, `_cleanup-sync-branch.yml`).

<details>
<summary>All 28 bodies, and why <code>ci.yml</code> is not one of them</summary>

| Body                      | What it does                                            | Status      |
| :------------------------ | :------------------------------------------------------ | :---------- |
| `_promotion-pr.yml`       | Opens and updates the rolling draft promotion PR        | ✅ reusable |
| `_queue-branch.yml`       | Cuts the queue branch on the first worker PR            | ✅ reusable |
| `_fast-forward-queue.yml` | Lands the queue onto the integration branch             | ✅ reusable |
| `_codeql.yml`             | CodeQL analysis                                         | ✅ reusable |
| `_release-please.yml`     | Release PRs and tags                                    | ✅ reusable |
| `_release-owned-files.yml` | Refuses `dev` edits to files owned by bumpthis or release-please | ✅ reusable |
| `_publish-npm.yml`        | npm publish — stable from the tag, prerelease from a branch | ✅ reusable |
| `_publish-goreleaser.yml` | Signed Terraform provider artifacts                     | ✅ reusable |
| `_publish-rust-binaries.yml` | Static Linux binaries of a Rust CLI, with SHA-256 checksums, on its release | ✅ reusable |
| `_deploy-forge.yml`       | Laravel Forge deployment, with a `validate-secrets` job  | ✅ reusable |
| `_deploy-wrangler.yml`    | Cloudflare Workers deployment via Wrangler               | ✅ reusable |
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

`ci.yml` is the one workflow that does not become a single body. Its 24 variants are four families — 11 repos running one gate, 5 Node libraries, 2 Laravel packages, 3 Terraform providers — plus three repos with pipelines of their own. Every family now has its body, and the three outliers compose from the pieces rather than hand over their pipeline.

Two bodies were written **ahead of their second caller**, against this repo's usual rule. `app` has Lighthouse and no E2E; `gildstone` has E2E — already as a local `workflow_call` body — and no Lighthouse. They are the same gattung (Laravel plus a JS frontend), so each holds the half the other is missing. `oggsbreinig` is a third repo of that shape with no `ci.yml` yet, and `saas-template` exists to produce more. Waiting there would mean the third repo starts by copying eighty lines.

What stays repo-owned: `infrastructure`'s `plan` and `apply` — every other deploy calls `_deploy-forge.yml` or `_deploy-wrangler.yml`.

</details>

## ✨ Features

- **🤖 Body and stub** — the trigger stays in the repo it fires in, the logic lives here. A stub is 8 lines and has nothing left to drift.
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

## 🔒 Queue landing

Two bodies carry the AI drain's queue: `_queue-branch.yml` cuts the branch the worker PRs are grouped behind, `_fast-forward-queue.yml` opens its PR and lands it by fast-forward once a human has approved it.

Both derive what the old copies configured by hand:

| Value | Old copies | Body |
| :--- | :--- | :--- |
| Integration branch | `env: INTEGRATION_BRANCH`, kept in step with the trigger by hand | read off the PR's base, or resolved from whether `dev` exists |
| Bitwarden secret id | a literal per owner, wrong in four repos | `github.repository_owner` |
| Queue branch prefix | `env:` in every copy, identical in all 47 | fixed in the body — estate policy, never per-repo |
| Expected checks | whatever happened to be visible | the required status checks on the integration branch |

**Green means every expected check, passed in the queue PR's own run.** `pick` reads the required checks of the integration branch from its rulesets and branch protection and waits until each has passed in a `pull_request` run; a skipped one, or one green only in a `push` run, does not count, and red anywhere stops the landing. A repo whose integration branch requires no check cannot land a queue PR — the job fails and says so, because a check that has not registered yet cannot be told from one that does not exist. Both bodies read every page of open PRs, count only this repository's branches, and stop with an error when two queue PRs are open; a dispatch naming one of them lands it.

**The dispatch stays in the calling repo, and that is structural.** A reusable workflow cannot be dispatched — `workflow_call` is its only trigger — so the `workflow_dispatch` that lands a queue branch has to live in the stub. ADR-0008's human gate therefore provably remains in the repo it protects, while the 375 lines of picking, approval-checking and patching move here.

<details>
<summary>The fast-forward stub, and the check it adds</summary>

```yaml
# .github/workflows/fast-forward-queue.yml — the stub's job block
jobs:
  fast-forward-queue:
    name: Fast-forward Queue
    permissions:
      contents: read
      pull-requests: read
      checks: read
      statuses: read
    uses: kirchDev/workflows/.github/workflows/_fast-forward-queue.yml@9f3c1a2 # v0.1.0
    with:
      pr: ${{ inputs.pr }}
    secrets:
      BWS_ACCESS_TOKEN: ${{ secrets.BWS_ACCESS_TOKEN }}
```

> [!IMPORTANT]
> `_fast-forward-queue.yml` gained a `Resolve the integration branch` job that the old copies did not have — it is where the `env:` literal went. It reports as a new check, and the three jobs that follow it now depend on it.

</details>

The App follows the owner: `kirchDev` and `TitusKirch` run under the kirchDev Queue App, `sirargonNet` and `kirch-ostendorf` under the Kirch & Ostendorf Queue App — separate from their Release App, because the queue identity is the merge-gate bypass. Those two owners have no Bitwarden in CI, so their stubs pass the PEM instead of `BWS_ACCESS_TOKEN`, and the bodies fail with an error if it is missing or empty ([ADR-0012](docs/99.adr/0012-extend-the-pem-secret-to-the-queue-and-regenerated-pr-bodies.md)):

```yaml
    secrets:
      QUEUE_APP_PRIVATE_KEY: ${{ secrets.QUEUE_APP_PRIVATE_KEY }}
```

`_open-regenerated-pr.yml` and `_skills-update.yml` open their PR under the owner's Release App the same way: those two owners pass `RELEASE_APP_PRIVATE_KEY` (and may leave out `app-id` where the body has one).

## 🔐 Reference policy & secrets

**Callers pin a commit SHA**, with the version as a trailing comment — the same way this repo pins `actions/checkout` and `bitwarden/sm-action`. Moving tags are published and work: every release moves `v<major>` onto itself, so `@v0` follows the newest `v0.x.y` exactly as `actions/checkout@v7` does. The stubs use a SHA anyway, and Dependabot raises the bumps — the alias exists for callers who want the other trade.

That review gate is the point. `queue-branch.yml` and `fast-forward-queue.yml` read a PEM from Bitwarden and mint a GitHub App token whose entire purpose is bypassing merge gates on integration branches. On a moving ref, write access to this repo would be unreviewed write access to every repo in the estate.

**Secrets are named, never inherited.** A stub passes exactly what its body needs, one key at a time — as the queue and release stubs on this page do. `secrets: inherit` would hand a body everything the calling repo holds — including secrets added long after anyone read the stub.

> [!NOTE]
> The Bitwarden **secret ids** in the workflow bodies are vault identifiers, not credentials: they name an entry that only `BWS_ACCESS_TOKEN` can open, and that token is a GitHub secret which never appears in a file.
>
> The id differs per owner, so every body derives it from `github.repository_owner` rather than carrying a literal. That is not tidiness: as a literal it was wrong in **four repos for the Queue App and two more for the Release App** — a mismatch resolves for nobody, silently, until someone dispatches the workflow. Deriving it makes the error impossible.

## 🔍 CodeQL

One body, one pin. The 15 copies it replaces differed in almost nothing else: `v4`, `v4.37.3`, `v4.37.4`, `v4.37.8`, `v4.37.9` and a raw SHA were all in circulation for the same two steps.

The one real axis is the language set, so it is the one input:

```yaml
jobs:
  codeql:
    uses: kirchDev/workflows/.github/workflows/_codeql.yml@9f3c1a2 # v0.1.0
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
    uses: kirchDev/workflows/.github/workflows/_release-please.yml@9f3c1a2 # v0.1.0
    secrets:
      BWS_ACCESS_TOKEN: ${{ secrets.BWS_ACCESS_TOKEN }}

  publish:
    needs: release-please
    if: needs.release-please.outputs.release-created == 'true'
    uses: kirchDev/workflows/.github/workflows/_publish-npm.yml@9f3c1a2 # v0.1.0
    with:
      tag-name: ${{ needs.release-please.outputs.tag-name }}
    secrets:
      NPM_TOKEN: ${{ secrets.NPM_TOKEN }}
```

`_publish-npm.yml` publishes in the caller's `npm` environment, which kirchDev/infrastructure restricts to `main`. The package's trusted publisher on npmjs.com names that environment along with the caller's workflow file, so a copy of the workflow on another branch cannot publish.

**A Rust CLI ships prebuilt binaries** through `_publish-rust-binaries.yml`, which builds the tag and attaches the assets to the release release-please just created. It needs no secret; the job uploads with the caller's `GITHUB_TOKEN`, so the calling job grants `contents: write`:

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
| `runner` | `ubuntu-latest` | Runner label; every target is cross-compiled on it with cargo-zigbuild |
| `timeout-minutes` | `30` | Build timeout |

The asset names are the contract consumers download by. Each target is one `<binary>-<target-triple>.tar.gz`, holding only the executable `<binary>` at the archive root, and one `SHA256SUMS` in `sha256sum -c` format covers every archive:

```sh
base=https://github.com/<owner>/<repo>/releases/download/v1.2.3
curl -fsSLO "$base/bumpthis-aarch64-unknown-linux-musl.tar.gz"
curl -fsSL "$base/SHA256SUMS" | sha256sum -c --ignore-missing
```

The binaries are static musl builds, so they run in any container and on any runner without a glibc floor; a crate that links a C library needs rustls or a vendored build. The build uses `--locked`, and `cargo install` from source is unaffected. `SHA256SUMS` is uploaded last, and a release that already carries it is never replaced, so a pinned checksum stays valid. Releases have to stay mutable until the job finishes — with GitHub's immutable releases on, the upload is refused.

> [!IMPORTANT]
> `sirargonNet` and `kirch-ostendorf` have no Bitwarden access in CI, so their callers pass the Kirch & Ostendorf Release App's PEM directly and skip `BWS_ACCESS_TOKEN`. The body then never touches Bitwarden, and fails with an error if the secret is missing or empty ([ADR-0011](docs/99.adr/0011-accept-the-release-app-pem-as-a-secret-where-bitwarden-is-absent.md)):
>
> ```yaml
>     secrets:
>       RELEASE_APP_PRIVATE_KEY: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
> ```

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
    types: [opened, synchronize, reopened, labeled, unlabeled]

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
| npm | 4 | `_publish-npm.yml` | `tag-name`, `NPM_TOKEN` |
| Terraform registry | 5 | `_publish-goreleaser.yml` | `tag-name`, and `environment` or `BWS_ACCESS_TOKEN` |
| Rust CLI binaries on the GitHub release | 1 | `_publish-rust-binaries.yml` | `tag-name` |
| Laravel Forge | 2 | `_deploy-forge.yml` | `forge_*`, mapped from `<PREFIX>_FORGE_*` |
| Cloudflare Workers | 1 | `_deploy-wrangler.yml` | `BWS_ACCESS_TOKEN` |
| `infrastructure` | 1 | own job | — |

> [!IMPORTANT]
> Two of the four npm repos were missing the prerelease-version fix the other two carry: because release-please bumps the version on `main` only, a `dev` branch published a version semver ranked **below** the latest release, so `@dev` resolved to something older than `@latest`. The body derives the base from the last published release instead. Migrating `forgemap` and `envprism` onto it is a fix, not a port.

The prerelease job is a second call with `prerelease: true`; it gates itself on the branch rather than on `release-created`.

</details>

## 🧪 CI

CI is the one place where a body is a **job**, not a whole workflow. A single body with `run-test`, `run-coverage`, `needs-postgres` switches would turn every stub into a config file — and a value the caller maintains is a copy, which is the thing this repo exists to remove.

For the 11 Node repos whose CI is a set of checks, the stub is two lines of job:

```yaml
jobs:
  check:
    name: CI
    uses: kirchDev/workflows/.github/workflows/_ci-check.yml@9f3c1a2 # v0.1.0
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
    uses: kirchDev/workflows/.github/workflows/_verified.yml@9f3c1a2 # v0.1.0

  check:
    needs: verified
    if: needs.verified.outputs.skip != 'true'
    uses: kirchDev/workflows/.github/workflows/_ci-check.yml@9f3c1a2 # v0.1.0

  record-verified:
    needs: [verified, check]
    if: needs.check.result == 'success'
    uses: kirchDev/workflows/.github/workflows/_record-verified.yml@9f3c1a2 # v0.1.0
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
      - uses: kirchDev/workflows/.github/actions/setup-node-pnpm@9f3c1a2 # v0.1.0
      - run: pnpm something-only-this-repo-does
```

So a repo that needs a body plus one extra step writes its own job instead of forking the body.

> [!NOTE]
> The bodies here deliberately do **not** use that action. A reusable workflow resolves `./…` against the **caller's** workspace rather than its own repository, so a body would have to name `kirchDev/workflows/…@<ref>` in full — and `uses:` takes no expression, so that ref would be hard-coded. A caller pinning the body to one SHA would then silently run an action from another. Four duplicated setup lines are cheaper than a pin that lies.

</details>

<details>
<summary>Monorepo inputs, Rust toolchains, Gradle projects and Laravel databases</summary>

### Monorepo checks and caches

`_ci-check.yml`, `_ci-rust.yml` and `_ci-gradle.yml` accept `gate: false` when
composed beneath a caller-owned gate that depends on every reusable call and
rejects failures and cancellations. The default is `true`, preserving the stable
`<caller-job> / Gate` check for existing branch protection. Only opt out after
confirming branch protection requires the caller's aggregate check.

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
