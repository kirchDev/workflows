---
title: 'Keep product workflows with the product'
description: 'Products own the automation that depends on their behaviour. Callers compose it with shared CI and local policy.'
status: 'accepted'
date: '2026-12-31'
---

## Context

A reusable workflow can serve many repositories while depending on a single product. A change to how Duxt renders a site, for example, can invalidate the assembly and verification steps in every copy of its build. Maintaining those steps in kirchDev/workflows gives a single product contract two release schedules.

## Decision

The repository that defines a product contract owns its Actions and reusable workflows. It tests, documents and releases them alongside the product. This includes Duxt’s site build, bumpthis’s release workflow and discovery of release-owned files and the gitignore-sync check. A step that fits an existing job can remain an Action. The same ownership applies to product-specific agent skills, such as `duxt` and `upgrade-duxt`.

kirchDev/workflows owns checks and policies that make sense across products, such as a language test matrix or promotion between branches. [ADR-0009](/adr/0009-write-a-body-before-its-second-caller) governs when to extract such a shared body. The caller owns triggers, required check names, access to environments, publication decisions and its own application tests.

When responsibilities overlap, the product exposes a versioned result and the caller applies policy to it. Callers pin external dependencies directly and pass each secret by name. For example, bumpthis identifies the release-owned files and kirchDev/workflows enforces the PR policy that protects them.

## Consequences

- A product can change its implementation and its integration tests in one change. Consumers choose when to adopt the release.
- A public integration needs a source its consumers can access. A private implementation may need a separately published adapter.
- Consumers gain more upstream pins. Each product must publish its compatibility requirements and exercise a real consumer checkout.

## Alternatives considered

- **Centralise every widely used workflow.** Popularity does not identify who can validate a changed product contract.
- **Copy integrations into each caller.** Each release would require independent fixes to the same behaviour.
