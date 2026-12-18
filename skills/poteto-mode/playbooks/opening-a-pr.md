### Opening a PR

Invoked at the end of every other playbook.

Work from a git worktree off trunk, and keep unrelated work out of it. Rebase into small, landable commits. Run the **unslop** pass over the diff before commit.

Title: `type(scope): <subject>`, writing `<subject>` in the user's language (**Simplified Chinese by default**, keeping `type(scope):` prefixes, real code symbols, technical terms, and paths in English). Body: write prose in the user's language (**Simplified Chinese by default**, keeping technical terms, code symbols, paths, and commands in English). Follow `/skill:to-pr` if invoked, or keep this concise one-minute briefing under 40 lines in Chinese with these `##` headings in order (Chinese or bilingual headings allowed), dropping empty ones: `## Why`, `## What changed`, `## Scope`, `## Tradeoffs` (only rejected alternatives a reviewer would otherwise ask about), `## Blast Radius`, `## Verification`. For explicit English-only upstream/OSS PRs, include `<!-- allow-english-pr -->` in the body or prefix the command with `PI_ALLOW_ENGLISH_PR=1`.

Stack follow-ups by base branch. Open PRs ready, through the run's PR tool with `draft: false`. Without one, use `gh pr create` without `--draft`, or `origin pr create --status open` when Origin's CLI resolves the repository. Opening a PR does not start a babysit.
