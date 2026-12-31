---
title: 'Resolve shared setup at the workflow revision'
description: 'A body may share setup through a composite action of this repository, which GitHub resolves at the revision the caller pins.'
status: 'accepted'
date: '2026-12-31'
---

> **Supersedes** [ADR-0006](/adr/0006-keep-the-composite-action-out-of-the-bodies)

## Context

A reusable workflow and its setup must follow one revision. A path beginning with `./` reads from the runner workspace, which contains the caller’s files after checkout. A separate literal SHA for the setup would give callers two independent revisions to audit. ADR-0006 therefore kept the setup inline.

An [external forgemap run](https://github.com/kirchDev/forgemap/actions/runs/52884151617/job/163719992845) compared the setup action that GitHub ran with its blob in the pinned kirchDev/workflows tree. The blobs matched, and the workspace held the forgemap merge candidate.

## Decision

A reusable workflow may share setup through a composite action in its own repository at its own commit. Use [GitHub’s `$/` reference](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idstepsuses) for this dependency. The caller chooses the workflow revision through its full SHA pin. Callers that use the action directly pin it to the same revision.

Keep setup inline when the job needs different ordering or checkout semantics.

The calling repository still composes the jobs. A reusable workflow never calls another reusable workflow.

## Consequences

- One reviewed pin covers changes to both the body and its shared setup.
- An update to the action can affect several jobs at once.
- Local workflow tests alone cannot establish that an external checkout and the action came from their respective revisions.
- Environments without support for the self-repository reference need inline setup.
