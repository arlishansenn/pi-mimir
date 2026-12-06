/**
 * Contract tests for the bundled `skills/research` skill and its wiring into
 * `poteto-mode`, `poteto-mode/playbooks/investigation.md`, and `poteto-help`.
 *
 * Runs under `bun test tests/research-skill.test.ts`.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const RESEARCH_SKILL_PATH = join(REPO_ROOT, "skills", "research", "SKILL.md");

function parseFrontmatter(content: string): Map<string, string> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(content);
  assert.ok(match, "SKILL.md must begin with YAML frontmatter");
  const fields = new Map<string, string>();
  for (const line of (match[1] ?? "").split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const rawValue = line.slice(colon + 1).trim();
    const unquoted =
      rawValue.length >= 2 &&
      ((rawValue.startsWith('"') && rawValue.endsWith('"')) ||
        (rawValue.startsWith("'") && rawValue.endsWith("'")))
        ? rawValue.slice(1, -1)
        : rawValue;
    fields.set(key, unquoted);
  }
  return fields;
}

test("skills/research/SKILL.md exists with valid model-invoked frontmatter and researcher delegation", () => {
  assert.ok(existsSync(RESEARCH_SKILL_PATH), "skills/research/SKILL.md must exist");

  const content = readFileSync(RESEARCH_SKILL_PATH, "utf8");
  const fm = parseFrontmatter(content);

  assert.equal(fm.get("name"), "research", "frontmatter name must be research");

  const description = fm.get("description") ?? "";
  assert.ok(description.length > 0, "frontmatter description must be non-empty");
  assert.ok(
    !/^[>|[]/.test(description),
    "frontmatter description must be a clean scalar",
  );
  assert.ok(
    description.length <= 1024,
    "frontmatter description must stay under 1024 characters",
  );

  assert.notEqual(
    fm.get("disable-model-invocation"),
    "true",
    "skills/research must remain model-invoked",
  );
  assert.doesNotMatch(
    content,
    /^disable-model-invocation:\s*true$/m,
    "skills/research must not set disable-model-invocation: true",
  );

  assert.match(content, /\bresearcher\b/, "skills/research must reference researcher");
  assert.ok(
    !content.includes("/Users/"),
    "skills/research/SKILL.md must not contain hardcoded /Users/ paths",
  );
});

test("poteto-mode, investigation playbook, and poteto-help wire in research", () => {
  const wiredFiles = [
    {
      path: join(REPO_ROOT, "skills", "poteto-mode", "SKILL.md"),
      patterns: [/\bresearch\b/],
    },
    {
      path: join(REPO_ROOT, "skills", "poteto-mode", "playbooks", "investigation.md"),
      patterns: [/\bresearch\b/, /\bresearcher\b/],
    },
    {
      path: join(REPO_ROOT, "skills", "poteto-help", "SKILL.md"),
      patterns: [/\/skill:research\b/, /\(\.\.\/research\/SKILL\.md\)/],
    },
  ];

  for (const { path: filePath, patterns } of wiredFiles) {
    assert.ok(existsSync(filePath), `expected wired file to exist: ${filePath}`);
    const content = readFileSync(filePath, "utf8");
    for (const pattern of patterns) {
      assert.match(
        content,
        pattern,
        `${filePath} must match ${String(pattern)}`,
      );
    }
    assert.ok(
      !content.includes("/Users/"),
      `${filePath} must not contain hardcoded /Users/ paths`,
    );
  }
});

test("poteto-help documents the non-pstack installed-skill discovery bridge", () => {
  const potetoHelpPath = join(REPO_ROOT, "skills", "poteto-help", "SKILL.md");
  const content = readFileSync(potetoHelpPath, "utf8");

  assert.ok(
    !content.includes("/Users/"),
    "skills/poteto-help/SKILL.md must not contain hardcoded /Users/ paths",
  );

  const notInPstackMatch = /Not in pstack:\n([\s\S]*?)(?:\n## |\n*$)/.exec(
    content,
  );
  assert.ok(
    notInPstackMatch,
    "skills/poteto-help/SKILL.md must contain a 'Not in pstack:' section",
  );

  const section = notInPstackMatch[1] ?? "";
  assert.match(
    section,
    /\binstalled skills\b/i,
    "Not in pstack section must direct scanning other installed skills",
  );
  assert.match(
    section,
    /\bdescription\b/i,
    "Not in pstack section must mention matching installed skills by description",
  );
  assert.match(
    section,
    /external skill router/i,
    "Not in pstack section must mention routing through an installed external skill router when available",
  );
  assert.match(
    section,
    /\/skill:poteto-mode\b/,
    "Not in pstack section must note compatibility with /skill:poteto-mode",
  );
});
