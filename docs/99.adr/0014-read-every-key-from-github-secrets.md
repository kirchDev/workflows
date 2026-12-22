---
title: 'Read every key from GitHub secrets'
description: 'The bodies no longer read Bitwarden. A caller passes each key as a named GitHub secret, and the queue bodies serve sirargonNet and kirch-ostendorf only.'
status: 'accepted'
date: '2026-12-22'
---

## Context

The bodies read their App and signing keys from Bitwarden at runtime, with one access token that opened every key of an owner. [ADR-0011](/adr/0011-accept-the-release-app-pem-as-a-secret-where-bitwarden-is-absent) and [ADR-0012](/adr/0012-extend-the-pem-secret-to-the-queue-and-regenerated-pr-bodies) added a second path for the owners without Bitwarden in CI: the key itself, as a secret.

kirchDev and TitusKirch have moved to that path. kirchDev/infrastructure writes each key into the environment of the repo that needs it ([ADR-0013](/adr/0013-read-keys-from-an-environment-the-caller-names)). Both owners have also stopped landing through a queue.

## Decision

A body takes every key as a GitHub secret the caller passes by name. `BWS_ACCESS_TOKEN`, the vault ids and the Bitwarden steps are gone. A missing key stops the job with an error that names it.

`_queue-branch.yml` and `_fast-forward-queue.yml` stay for `sirargonNet` and `kirch-ostendorf`, under the Kirch & Ostendorf Queue App. They refuse every other owner.

This replaces the Bitwarden half of ADR-0011 and ADR-0012. Their App per owner still holds.

## Consequences

- One leaked key no longer opens the others.
- A caller that still passes `BWS_ACCESS_TOKEN` has to change its secrets when it raises its pin, because GitHub refuses a secret the body does not declare. An existing pin keeps working.
- `_deploy-wrangler.yml` is removed. It read all its secrets from Bitwarden and has no caller.

## Alternatives considered

- **Keep Bitwarden as a fallback.** It would leave a path nobody runs or tests, and a reason to keep the shared token.
- **Remove the queue bodies too.** `sirargonNet` and `kirch-ostendorf` still use them.
