---
title: 'Read keys from an environment the caller names'
description: 'The bodies that hold the Release App or GPG key take an optional environment input and run their job in it, so the key is reachable from the allowed branches only.'
status: 'accepted'
date: '2026-12-22'
---

## Context

A secret at repository level is readable by a workflow on any branch. kirchDev/infrastructure now keeps the Release App and signing keys in environments that admit only the branches that need them. A caller cannot pass such a secret on: `workflow_call` has no environment, and a job that calls a body cannot name one.

## Decision

`_release-please.yml`, `_open-regenerated-pr.yml`, `_skills-update.yml` and `_publish-goreleaser.yml` take an optional `environment` input and run the job that holds the key in it. The job reads `RELEASE_APP_PRIVATE_KEY`, or `GPG_PRIVATE_KEY` and `GPG_PASSPHRASE`, from there. A set key wins over Bitwarden, as in [ADR-0011](/adr/0011-accept-the-release-app-pem-as-a-secret-where-bitwarden-is-absent).

The environment is used with `deployment: false`, because opening a pull request or a release deploys nothing.

## Consequences

- A caller that does not pass the input keeps its behaviour. GitHub reads an empty name as no environment and creates none.
- A name the calling repo does not have is created by GitHub on the first run, open to every branch. The environment has to exist first.
- A run from a branch the environment does not admit fails before its first step. A `workflow_dispatch` has to start from an admitted branch.

## Alternatives considered

- **A fixed name, as `_publish-npm.yml` has.** It would create the environment in every repo that has not moved yet, `sirargonNet` and `kirch-ostendorf` included.
- **Deriving it from the owner.** Repos move one at a time, so the owner does not decide it.
