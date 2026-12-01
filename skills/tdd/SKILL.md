---
name: tdd
description: "Build features in single-behavior red-green vertical slices through public interfaces, or fix bugs with a failing regression test first and a practical fallback when a test is impractical. Use when asked for /skill:tdd, TDD, red-green, test-first implementation, seam-guided testing, or a failing regression test."
license: "MIT (see LICENSE)"
metadata:
  upstream-repository: "https://github.com/mattpocock/skills.git"
  upstream-path: "skills/engineering/tdd"
  upstream-commit: "59db609eb1e18aaf59b63284d0e52255aff0c63c"
---

# Test-Driven Development

Drive behavioral changes with an executable red-to-green loop using the project's own test command. Prefer the narrowest command that runs the target file or test case, then run surrounding tests before finishing.

When exploring the codebase, read `GLOSSARY.md` or `CONTEXT.md` (if present) so test names and interface vocabulary match the project's domain language, and respect ADRs in the touched area.

## What a Good Test Is

Tests verify observable behavior through **public interfaces**: return values, caller-visible state, typed errors callers branch on, and effects at external system boundaries. Code can change completely; tests survive refactors because they assert capability rather than internal structure.

Derive every expected value from an independent source of truth: a known literal, a worked example, or the requirement. Mock only at external system boundaries (network APIs, clocks, randomness, external services), never internal modules or collaborators you control. See [tests.md](tests.md) for public-interface examples and [mocking.md](mocking.md) for boundary-mocking patterns.

## Seams: Where Tests Go

A **seam** is the public boundary under test: the module entrypoint or interface where callers observe behavior without reaching into private helpers or storage internals. Tests live at seams, never against internals.

- **Caller-passed seam list.** If your caller passes a path to a seam list, read it and resolve which seam the module under test sits on. Exclude the seam's own definition site and any re-export barrel so a seam does not report itself or its forwarding files as consumers.
- **Unconfirmed or ambiguous seams.** Write no test at an unconfirmed seam. Stop before writing tests and hand the decision back to your caller when:
  - a passed seam-list path does not resolve, or the module under test matches zero seams or more than one seam in that list;
  - your caller requires pre-agreed seams without passing a seam-list path; or
  - multiple candidate public boundaries exist and the task does not identify which interface owns the behavior.
  Give each proposed seam a one-line note on **what it catches and what it misses**. **Do not assume a human is present** because you may be running in an unattended turn with nobody to ask.
- **Standalone clear interface.** When no seam list is in play and the task targets one clear public interface, state that public seam explicitly and test directly through it.

## New Features and Behavior Changes: Vertical Slices

Slice requested capabilities into small, user-observable **tracer-bullet** behaviors ordered from the simplest happy path to variations, boundaries, and caller-visible error paths. Keep upcoming behaviors as a short plan, never as pre-written bulk tests.

Execute **one single-behavior slice per cycle**:

1. **Red.** Write **one** focused test through the public interface for the next behavior only. Run the test command before editing production code and confirm it fails because that behavior is missing. If it fails from a setup/import mistake or passes immediately, fix the test or pick the next uncovered behavior and rerun until the failure is real.
2. **Green.** Write the **minimum production code** needed to make that single failing test pass. Do not pre-implement later behaviors or add speculative generality. Run the test command and confirm green before starting the next slice.

Repeat one red-to-green cycle per behavior until all requested behaviors pass, keeping structural refactoring out of the red-to-green step (clean up duplication only while green and rerun immediately).

## Bug Fixes: Red Before Green and Practical Fallback

When fixing a bug with a clear, cheap local test path, make the broken behavior executable before changing production code:

1. **Understand the bug.** Identify intended behavior, current behavior, affected public boundary, and smallest reproduction.
2. **Choose the narrowest executable check.** Prefer the closest unit, component, integration, or regression test suite already covering that boundary without inventing heavy harness plumbing from scratch.
3. **Write and run the failing test first.** Add one focused regression test encoding intended behavior, then run it before touching production code to confirm it fails for the intended reason.
4. **Fix and rerun.** Make the smallest production change that restores intended behavior while preserving nearby contracts, then rerun the regression test and nearby checks to confirm green.

### If a Failing Test Is Impractical

Do not force a test when reproducing the bug in the suite requires broad harness setup, brittle internal mocks, slow end-to-end infrastructure, production-only state, vague reproduction steps, or large unrelated fixture churn. Prefer no new test over a bad test. Reproduce the bug before fixing and verify the fix afterward with the closest executable check instead: a targeted reproduction command, script, CLI or browser run, snapshot comparison, or log assertion.

## Anti-Patterns and Guardrails

- **Horizontal slicing.** Writing multiple behaviors' tests up front before implementing, or implementing multiple behaviors before running the next failing test.
- **Implementation-coupled tests.** Mocking internal collaborators, calling private helpers, or bypassing the public interface to inspect internal storage.
- **Tautological assertions.** Computing expected values with the same logic as the code under test instead of independent literals.
- **Weakened contracts.** Changing or loosening assertions to match broken production code.

## Final Response

Report execution evidence rather than outcome claims:

- Name the public seam tested, or list candidate seams with what each catches and misses when handing seam selection back to the caller.
- For each vertical slice or bug fix, name the test command run, the pre-change red failure observed, and the post-change green run.
- When a failing test was impractical for a bug fix, state why and report the closest executable check run instead.
