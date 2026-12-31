---
title: 'Extend the caller-owned gate to the coverage body'
description: '_coverage.yml accepts gate: false under the conditions of ADR-0010.'
status: 'accepted'
date: '2026-12-31'
---

## Context

[ADR-0010](/adr/0010-allow-callers-to-own-the-aggregate-gate) lets a caller with its own aggregate gate turn off the gate of the Check, Rust and Gradle bodies. The coverage body kept its gate. In a composed pipeline the report usually runs last, so that gate starts one more runner at the very end to repeat the result of a single job.

## Decision

`_coverage.yml` accepts `gate` with the default and the conditions of ADR-0010. The input removes the `Gate` job and nothing else. The report still fails on a missing report and on the patch minimum.

## Consequences

Callers that do not pass `gate` keep `<caller-job> / Gate`. A caller that opts out has to require `success` from every report it planned, because GitHub counts a skipped check as passed.
