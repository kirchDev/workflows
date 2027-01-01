# Changelog

# 0.32.0 (2027-01-01)

## Features

- apply CI exclusions on selected pull request bases

# 0.31.1 (2026-12-31)

## Performance

- **ci-rust:** let pinned builds ignore the runner's stable compiler

# 0.31.0 (2026-12-31)

## Features

- verify planned jobs and parallel Rust release targets
- scope CI jobs by event and verify npm publications
- report CI jobs that a change cannot affect
- **ci-rust:** let callers run slow tests in their own job
- **coverage:** read split reports and let callers own the gate

## Bug fixes

- verify provider assets, queue Forge deployments and require successful CI jobs

## Performance

- balance test groups and accelerate the planned CI graph

# 0.30.0 (2026-12-31)

## Features

- plan CI from merge trees and verify every expected job in shadow mode
- publish Rust workspaces with crates.io trusted publishing

## Performance

- avoid compiling minisign dependencies on macOS

# 0.29.0 (2026-12-31)

## Features

- build Rust CLIs and Duxt sites and test local distributions

# 0.28.0 (2026-12-29)

## Breaking changes

- read every key from GitHub secrets
- **ci:** retire legacy queue branch workflows

## Features

- **npm:** publish packed archives with bumpthis trusted publishing

## Bug fixes

- **release-owned-files:** protect the versions bumpthis discovers
- **release-owned-files:** follow a filter in a version file key

# 0.27.0 (2026-12-22)

## Features

- read the app and signing keys from an environment the caller names

# 0.26.0 (2026-12-20)

## Features

- **ci:** verify native GitHub merge groups

## Bug fixes

- **codeql:** read the merge-group comparator by pinned SHA without a checkout

# 0.25.0 (2026-12-19)

## Features

- **ci-check:** support opt-in test sharding

## [0.24.0](https://github.com/kirchDev/workflows/compare/v0.23.0...v0.24.0) (2026-12-17)


### Features

* **release-owned-files:** support bumpthis configuration ([#131](https://github.com/kirchDev/workflows/issues/131)) ([a0a2fe7](https://github.com/kirchDev/workflows/commit/a0a2fe7af52daf3994cc6716835c6c00e3410273))

## [0.23.0](https://github.com/kirchDev/workflows/compare/v0.22.0...v0.23.0) (2026-12-08)


### Features

* **ci-laravel:** add optional MySQL and MariaDB runs ([#124](https://github.com/kirchDev/workflows/issues/124)) ([ebde421](https://github.com/kirchDev/workflows/commit/ebde42117914992fcf367be179258143042c7280))
* **release-please:** expose release outputs for a selected package ([#117](https://github.com/kirchDev/workflows/issues/117)) ([4e4eef4](https://github.com/kirchDev/workflows/commit/4e4eef478d169cc2e9ffe05ffb3ef0e90e57b72d))


### Reverts

* **release-please:** remove the unreleased package selector ([#121](https://github.com/kirchDev/workflows/issues/121)) ([e9c48c6](https://github.com/kirchDev/workflows/commit/e9c48c63df65d06c8413d3c6cedc4b313a64c4e5))

## [0.22.0](https://github.com/kirchDev/workflows/compare/v0.21.0...v0.22.0) (2026-12-04)


### Features

* **publish-rust-binaries:** publish static Linux binaries and SHA-256 checksums on a release ([#112](https://github.com/kirchDev/workflows/issues/112)) ([1689c88](https://github.com/kirchDev/workflows/commit/1689c88271d433414b67d578c3368e3cf4e46520))

## [0.21.0](https://github.com/kirchDev/workflows/compare/v0.20.0...v0.21.0) (2026-12-03)


### Features

* **publish-npm:** publish in the caller's npm environment ([#108](https://github.com/kirchDev/workflows/issues/108)) ([c479724](https://github.com/kirchDev/workflows/commit/c479724e200b327fca0d0e356f1a95e7f05a0ed9))

## [0.20.0](https://github.com/kirchDev/workflows/compare/v0.19.4...v0.20.0) (2026-12-02)


### Features

* **release-owned-files:** refuse dev edits to what release-please writes on main ([b12a839](https://github.com/kirchDev/workflows/commit/b12a839ed29d16a3c588d10abc43d5dfbb379fb9)), closes [#99](https://github.com/kirchDev/workflows/issues/99)


### Bug Fixes

* **ci-check:** keep a multiline gate part in one error annotation ([9998127](https://github.com/kirchDev/workflows/commit/99981276beba53913c2a6b7ceef664d6311bdecd)), closes [#95](https://github.com/kirchDev/workflows/issues/95)
* **ci-check:** name every unsplit gate part and fall back only without a gate ([44d579e](https://github.com/kirchDev/workflows/commit/44d579edf26f0c24591ab1537928adcd7081736c)), closes [#95](https://github.com/kirchDev/workflows/issues/95)
* **ci-check:** stop dropping a script part the resolver cannot split ([055fd80](https://github.com/kirchDev/workflows/commit/055fd80663f7aa893dbce12789479adff0c6603f)), closes [#95](https://github.com/kirchDev/workflows/issues/95)
* **release-owned-files:** cover every strategy, skip a cancelled Gate, name the label command ([9c437f7](https://github.com/kirchDev/workflows/commit/9c437f75f291eab55dfd2bc605c991c08ae7ff7a)), closes [#99](https://github.com/kirchDev/workflows/issues/99)
* **release-owned-files:** own every version file the strategy writes, compared by value ([099b5b6](https://github.com/kirchDev/workflows/commit/099b5b679689dedbf8c0c17ceccee81d8658e4d4)), closes [#99](https://github.com/kirchDev/workflows/issues/99)

## [0.19.4](https://github.com/kirchDev/workflows/compare/v0.19.3...v0.19.4) (2026-12-02)


### Bug Fixes

* **release-please:** delete only the released PR's branch, not every release-please branch ([#102](https://github.com/kirchDev/workflows/issues/102)) ([1bf612c](https://github.com/kirchDev/workflows/commit/1bf612c01a1d902d09825098496aa32e63e61f8c))

## [0.19.3](https://github.com/kirchDev/workflows/compare/v0.19.2...v0.19.3) (2026-11-26)


### Bug Fixes

* **fast-forward-queue:** consider exactly one queue PR of this repository, on any page ([72b8fb0](https://github.com/kirchDev/workflows/commit/72b8fb0ea67e0690142a3d85b5fd15902263d390))
* **fast-forward-queue:** land only once every required check passed in the PR's own run ([#96](https://github.com/kirchDev/workflows/issues/96)) ([72b8fb0](https://github.com/kirchDev/workflows/commit/72b8fb0ea67e0690142a3d85b5fd15902263d390))
* **queue-branch:** find the open queue branch on every page and only in this repository ([72b8fb0](https://github.com/kirchDev/workflows/commit/72b8fb0ea67e0690142a3d85b5fd15902263d390))

## [0.19.2](https://github.com/kirchDev/workflows/compare/v0.19.1...v0.19.2) (2026-11-25)


### Bug Fixes

* **ci-go:** default golangci-lint to v2.15.0 ([b54bf0f](https://github.com/kirchDev/workflows/commit/b54bf0f761097858a63d0f61cd9d00edb79c088c))
* **ci-rust:** move the rust-toolchain pin to the current stable head ([87271f8](https://github.com/kirchDev/workflows/commit/87271f8fc333316df68f6fc24aafd0da6627fbac))

## [0.19.1](https://github.com/kirchDev/workflows/compare/v0.19.0...v0.19.1) (2026-11-24)


### Bug Fixes

* **ci-check:** run the check on push events ([22899b7](https://github.com/kirchDev/workflows/commit/22899b7d133dd99db1c773113fb11d66c7f89c62))

## [0.19.0](https://github.com/kirchDev/workflows/compare/v0.18.0...v0.19.0) (2026-11-24)


### Features

* **skills-update:** refresh the project agent skills into the integration branch ([449caad](https://github.com/kirchDev/workflows/commit/449caad62ccc32cfba97a861c39f8b2199ceafdb))


### Bug Fixes

* **ci-check:** run every check before failing the gate ([8e44423](https://github.com/kirchDev/workflows/commit/8e44423201e3508ada827f0ca6721aa9b09ef77d))
* **codeql:** skip the analysis on draft pull requests ([c79655a](https://github.com/kirchDev/workflows/commit/c79655abcb0d6f27b671cee01b4dda3fa68597ca))
* **deps:** move the bodies' action pins to their current releases ([b42af5c](https://github.com/kirchDev/workflows/commit/b42af5c078ff6800d85f16ada729964dcad0deed))

## [0.18.0](https://github.com/kirchDev/workflows/compare/v0.17.0...v0.18.0) (2026-11-02)


### Features

* **detect-changes:** decide areas by content fingerprint ([#82](https://github.com/kirchDev/workflows/issues/82)) ([6be1d10](https://github.com/kirchDev/workflows/commit/6be1d10140a590eb91b15e00e2098357d43be07c))

## [0.17.0](https://github.com/kirchDev/workflows/compare/v0.16.0...v0.17.0) (2026-10-20)


### Features

* **ci-rust:** accept an explicit toolchain input ([#75](https://github.com/kirchDev/workflows/issues/75)) ([045efc0](https://github.com/kirchDev/workflows/commit/045efc0ee651fc1a3c0891f42124b3c6777b9280))

## [0.16.0](https://github.com/kirchDev/workflows/compare/v0.15.0...v0.16.0) (2026-10-20)


### Features

* pick the queue and regenerated-pr apps by owner ([#72](https://github.com/kirchDev/workflows/issues/72)) ([df09d8d](https://github.com/kirchDev/workflows/commit/df09d8d07139a623e975b734ca859671a296313e))

## [0.15.0](https://github.com/kirchDev/workflows/compare/v0.14.1...v0.15.0) (2026-10-20)


### Features

* **release-please:** pick the release app by owner ([#70](https://github.com/kirchDev/workflows/issues/70)) ([2a6d8f4](https://github.com/kirchDev/workflows/commit/2a6d8f44929747651bf551c5cf5249da221a7009))

## [0.14.1](https://github.com/kirchDev/workflows/compare/v0.14.0...v0.14.1) (2026-10-12)


### Bug Fixes

* **ci-go:** default golangci-lint to v2.14.0 ([eb38486](https://github.com/kirchDev/workflows/commit/eb38486b72fc501687d800edb2db99da156fb5ca))
* **ci-gradle:** pin setup-gradle to the v6.4.0 commit ([75055af](https://github.com/kirchDev/workflows/commit/75055af1e78c05d555135fafc89b65c3bf65c450))

## [0.14.0](https://github.com/kirchDev/workflows/compare/v0.13.0...v0.14.0) (2026-10-12)


### Features

* **ci-rust:** support lighter CI debug information ([0c6fff7](https://github.com/kirchDev/workflows/commit/0c6fff77f5ef6dbbcbee6a7c93e805ee7783bb16))
* **ci:** allow caller-owned aggregate gates ([51cbc3c](https://github.com/kirchDev/workflows/commit/51cbc3c3340f85070f0459a00622896043696504))


### Bug Fixes

* **ci-rust:** write only constant profile environment values ([fd563a2](https://github.com/kirchDev/workflows/commit/fd563a2ace30a3455f18df0e0b100241eaf0a72e))

## [0.13.0](https://github.com/kirchDev/workflows/compare/v0.12.1...v0.13.0) (2026-10-12)


### Features

* **ci-check:** support authenticated history checkout ([7b54376](https://github.com/kirchDev/workflows/commit/7b54376628ec397751fd2af67ee42238166ee146))
* **ci-gradle:** add cached wrapper checks and smoke coverage ([50ad848](https://github.com/kirchDev/workflows/commit/50ad848c39839229d26f2c56cd82b67179ee0031))
* **ci-rust:** respect repository toolchains and cargo options ([3d2c378](https://github.com/kirchDev/workflows/commit/3d2c3784af27c1e5fb9cf96cff633754ef1001e3))


### Bug Fixes

* **ci:** detect changes without redundant or unauthenticated fetches ([d605501](https://github.com/kirchDev/workflows/commit/d6055011f5b976e6da1b7124a797ebcbe986f416))

## [0.12.1](https://github.com/kirchDev/workflows/compare/v0.12.0...v0.12.1) (2026-10-11)


### Bug Fixes

* **ci:** stop persisting checkout credentials ([90d5cdf](https://github.com/kirchDev/workflows/commit/90d5cdf436140200493692d1b03677d7ac393b9b))
* pin the remaining actions and close the queue landing race ([#56](https://github.com/kirchDev/workflows/issues/56)) ([5fe981a](https://github.com/kirchDev/workflows/commit/5fe981a5547d0ee467f5cda6376828b4fb3dfe67))
* **publish:** move onto the release tag after an unparameterised checkout ([522f374](https://github.com/kirchDev/workflows/commit/522f374c3b194516868e85eb5bf5408f33509409))
* **publish:** restrict checkouts to trusted release sources ([b086b4f](https://github.com/kirchDev/workflows/commit/b086b4fa9c7b43c39f70e8e5e70b27be01f7b575))

## [0.12.0](https://github.com/kirchDev/workflows/compare/v0.11.0...v0.12.0) (2026-09-14)


### Features

* **ci:** add a Java setup input to the check, E2E and Lighthouse bodies ([490c525](https://github.com/kirchDev/workflows/commit/490c5252789874bb537b6f2a63d2678cbf207136)), closes [#50](https://github.com/kirchDev/workflows/issues/50)

## [0.11.0](https://github.com/kirchDev/workflows/compare/v0.10.0...v0.11.0) (2026-09-13)


### Features

* **ci-check:** let a caller cache remote source downloads ([33c7730](https://github.com/kirchDev/workflows/commit/33c7730fe3622b4e3bafef3f046c21df6862cbc5)), closes [#47](https://github.com/kirchDev/workflows/issues/47)

## [0.10.0](https://github.com/kirchDev/workflows/compare/v0.9.0...v0.10.0) (2026-09-09)


### Features

* **ci-rust:** let a caller name the rust-cache key family ([c179b81](https://github.com/kirchDev/workflows/commit/c179b8183ff12de16acbb2f2237af993dfc7c4cb))
* **ci-rust:** let a caller name the rust-cache key family ([#44](https://github.com/kirchDev/workflows/issues/44)) ([4383d6b](https://github.com/kirchDev/workflows/commit/4383d6b5b0e0aba9c561fc9b81a7131cff08d4c0))

## [0.9.0](https://github.com/kirchDev/workflows/compare/v0.8.2...v0.9.0) (2026-09-08)


### Features

* **deploy:** add central bodies for Forge and Wrangler deployments ([#41](https://github.com/kirchDev/workflows/issues/41)) ([0c4dc41](https://github.com/kirchDev/workflows/commit/0c4dc41d9c52f0af9bdc2ff209a6e7d4b4986ac3))

## [0.8.2](https://github.com/kirchDev/workflows/compare/v0.8.1...v0.8.2) (2026-09-06)


### Bug Fixes

* **workflows:** pin every third-party action to a commit SHA ([#38](https://github.com/kirchDev/workflows/issues/38)) ([32512f8](https://github.com/kirchDev/workflows/commit/32512f806c34b5ae4feb3375ae13eeebd6276b72))

## [0.8.1](https://github.com/kirchDev/workflows/compare/v0.8.0...v0.8.1) (2026-09-06)


### Bug Fixes

* give the release-please and promotion-pr bodies their own concurrency group ([#34](https://github.com/kirchDev/workflows/issues/34)) ([a375f91](https://github.com/kirchDev/workflows/commit/a375f91afe6aff5742432eaee4259d2dafba602c))

## [0.8.0](https://github.com/kirchDev/workflows/compare/v0.7.0...v0.8.0) (2026-09-05)


### ⚠ BREAKING CHANGES

* move to pnpm 12
* this repository now requires pnpm 12.

### Bug Fixes

* **promotion-pr:** treat nothing to promote as success ([#30](https://github.com/kirchDev/workflows/issues/30)) ([3c77eb0](https://github.com/kirchDev/workflows/commit/3c77eb0e1bb8fca2fe657466f3ba84541728775e))


### Reverts

* go back to pnpm 11.25.0 ([014f31d](https://github.com/kirchDev/workflows/commit/014f31da66fc29c78488dd2ff62a876d92c8fb78))


### Miscellaneous Chores

* move to pnpm 12 ([e3664bc](https://github.com/kirchDev/workflows/commit/e3664bc98e76698fc42747b6f939580e5f4648b1))
* pilot pnpm 12 and align the toolchain ([1be842c](https://github.com/kirchDev/workflows/commit/1be842cf1880151a12f2a47cf0fa0b1e275f079a))

## [0.7.0](https://github.com/kirchDev/workflows/compare/v0.6.0...v0.7.0) (2026-09-02)


### Features

* **ci:** give the generator the caller's own token ([6f83e36](https://github.com/kirchDev/workflows/commit/6f83e361f3a8bceac9da4c1a956a1e4253ae9cd5))
* **ci:** let the change check decide who gets assigned ([2a0d17a](https://github.com/kirchDev/workflows/commit/2a0d17a95724aa61f431a1ccf5cca575693a0c06))

## [0.6.0](https://github.com/kirchDev/workflows/compare/v0.5.0...v0.6.0) (2026-09-02)


### Features

* **ci:** add a body for regenerating a file and opening a PR ([de4cc4c](https://github.com/kirchDev/workflows/commit/de4cc4cb72f1202979b0a577443d114d73954980))
* **ci:** let a caller answer whether the regenerated file really changed ([bcdb23c](https://github.com/kirchDev/workflows/commit/bcdb23ce80a2e1e385a3ab08cf32a358268883b9))

## [0.5.0](https://github.com/kirchDev/workflows/compare/v0.4.0...v0.5.0) (2026-09-02)


### Features

* **ci:** let the gate body install PHP for a Laravel repo's Pint ([51880db](https://github.com/kirchDev/workflows/commit/51880dba3034f355b59a847c25f8073136098997))

## [0.4.0](https://github.com/kirchDev/workflows/compare/v0.3.0...v0.4.0) (2026-09-02)


### Features

* **ci:** add a body for the bot sync-branch cleanup ([02436f0](https://github.com/kirchDev/workflows/commit/02436f0d750fb26b7ff38b3c97273bf491d1ce9b))
* prove every caller input exists on the body it calls ([f2f54fe](https://github.com/kirchDev/workflows/commit/f2f54fe8a82d5faf5510408cecaea49eb96c982a))

## [0.3.0](https://github.com/kirchDev/workflows/compare/v0.2.0...v0.3.0) (2026-09-02)


### Features

* **ci:** clean up merged release-please branches in the body ([ab7aa43](https://github.com/kirchDev/workflows/commit/ab7aa433a6d1e0208148a6fded930ae191c5cd65))
* **ci:** let a caller name the runner its jobs run on ([97df12c](https://github.com/kirchDev/workflows/commit/97df12c12dea7930d6349fc6b24e5fb836a3ea2e))

## [0.2.0](https://github.com/kirchDev/workflows/compare/v0.1.3...v0.2.0) (2026-09-02)


### ⚠ BREAKING CHANGES

* **ci:** the required status check becomes <caller-job> / Gate. A rule naming a body job keeps waiting, and ci.yml may no longer carry paths-ignore — a workflow that does not trigger reports no check, and a required check that never reports blocks the merge rather than failing it.

### Features

* **ci:** end every CI body in a stable Gate job ([e268a5d](https://github.com/kirchDev/workflows/commit/e268a5db494880adb92446eadb578b39d3a20cc6))

## [0.1.3](https://github.com/kirchDev/workflows/compare/v0.1.2...v0.1.3) (2026-09-01)


### Bug Fixes

* **ci:** restore the static analysis job the body had dropped ([8d2c761](https://github.com/kirchDev/workflows/commit/8d2c761170b79fb00925dee8506f6d9abbcfa249))

## [0.1.2](https://github.com/kirchDev/workflows/compare/v0.1.1...v0.1.2) (2026-09-01)


### Bug Fixes

* **ci:** stop two bodies in one caller from cancelling each other ([64216e0](https://github.com/kirchDev/workflows/commit/64216e005e6d3bcf2844ed051445ae2779e3e02c))

## [0.1.1](https://github.com/kirchDev/workflows/compare/v0.1.0...v0.1.1) (2026-09-01)


### Bug Fixes

* **ci:** run the analysis when a draft becomes ready ([edeffcd](https://github.com/kirchDev/workflows/commit/edeffcd93e15380e5db8880eb035a5ef2be5a1ad))
* **ci:** scan once per change instead of twice ([2008c11](https://github.com/kirchDev/workflows/commit/2008c11ae01fb0d5052d6fed8a589379cc244f56))

## 0.1.0 (2026-09-01)


### Features

* **actions:** ship the node setup as a composite action ([68bb427](https://github.com/kirchDev/workflows/commit/68bb4273539c7cb172400a61dd19c66185ea4305))
* **ci:** add the Rust body and the Lighthouse shard merge ([a720bfc](https://github.com/kirchDev/workflows/commit/a720bfcc22938708d1f1042fd8345d6588e99889))
* **ci:** add the stack family bodies ([53a23b0](https://github.com/kirchDev/workflows/commit/53a23b06c53c1dfdaa9a3c8929269a0cb6b28b40))
* **ci:** give the audit its own sticky comment ([7dc410c](https://github.com/kirchDev/workflows/commit/7dc410c0caa51f62d21973fada3fd5c746fba65b))
* **ci:** report coverage through kirchDev/coverage-report ([4000c0b](https://github.com/kirchDev/workflows/commit/4000c0bfa22027fa56d5b314fd4973d726c01054))
* **ci:** run the repo's gate from a reusable body ([804dee8](https://github.com/kirchDev/workflows/commit/804dee83701fd0c1a6ae059721fd9601cc9a09a9))
* **ci:** skip work that cannot fail ([79f7027](https://github.com/kirchDev/workflows/commit/79f70274ec8ecaffd2107c38a197ac54ac352a28))
* **codeql:** analyse from a reusable body ([1dd03e4](https://github.com/kirchDev/workflows/commit/1dd03e4efac0658587008f8db45998b0cf24f402))
* **promotion-pr:** open the promotion PR from a reusable body ([0190471](https://github.com/kirchDev/workflows/commit/0190471612f6a9069d77133e3b8e404aa825d357))
* **queue:** land the queue from reusable bodies ([44c9a8e](https://github.com/kirchDev/workflows/commit/44c9a8ee81d72e9774f50e5df96319ed6f4098cc))
* **release:** cut releases from a reusable body ([8b8b9e6](https://github.com/kirchDev/workflows/commit/8b8b9e6067377d52a105ceec661ef9cf5c98aa67))
* **release:** publish npm packages and provider artifacts from reusable bodies ([3a0b7f2](https://github.com/kirchDev/workflows/commit/3a0b7f2b1390fb73d0a2b83a1e7fa97aa4e1cfdb))


### Bug Fixes

* restore the core, git and node stacks ([eee34a8](https://github.com/kirchDev/workflows/commit/eee34a8760e6cb5195a691158702db100a530853))
* **security:** pass every command input through env, not into the script ([464b42d](https://github.com/kirchDev/workflows/commit/464b42de6cfe99497ab6cfe928a4a6401be3d06f))


### Miscellaneous Chores

* request 0.1.0 as the first release ([2336166](https://github.com/kirchDev/workflows/commit/2336166946eea7381b44f3d2305f7e7f2c745f93))
