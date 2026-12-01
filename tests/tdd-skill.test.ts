/**
 * Contract and trace-verifier tests for the standalone merged `skills/tdd` pilot.
 *
 * Runs under `bun test tests/tdd-skill.test.ts`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkPublicInterfaceImportsOnly,
  evaluateBugFallback,
  evaluateBugRedGreenOrder,
  evaluateSeamHandoff,
  evaluateVerticalSlicesOrder,
  sha256File,
  TDD_SKILL_DIR,
  type TestRunRecord,
} from "./tdd-pilot-runner.js";

const PINNED_MATT_REPO = "https://github.com/mattpocock/skills.git";
const PINNED_MATT_COMMIT = "59db609eb1e18aaf59b63284d0e52255aff0c63c";
const PINNED_TESTS_MD_SHA256 =
  "859f9e592c188fda4fc7277dd180e4ce9c7a2e13f6efe1f6f29eccc9d28c106a";
const PINNED_MOCKING_MD_SHA256 =
  "3ceb807fdf4a47d6a93d4d9a891e5ba6d362a6247bd08adc451feebfc17361ef";

function makeRun(
  seq: number,
  exitCode: number,
  combinedSrcHash: string,
  combinedTestHash: string,
): TestRunRecord {
  return {
    seq,
    timestampMs: 1_700_000_000_000 + seq * 1000,
    runner: "node",
    args: ["--test"],
    exitCode,
    combinedSrcHash,
    combinedTestHash,
    srcFiles: { "index.js": combinedSrcHash },
    testFiles: { "index.test.js": combinedTestHash },
  };
}

test("skills/tdd carries valid frontmatter, pinned Matt assets, and MIT license", () => {
  const entries = readdirSync(TDD_SKILL_DIR).sort();
  assert.deepEqual(entries, ["LICENSE", "SKILL.md", "mocking.md", "tests.md"]);

  const skillMd = readFileSync(join(TDD_SKILL_DIR, "SKILL.md"), "utf8");
  const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(skillMd);
  assert.ok(fmMatch, "SKILL.md must begin with YAML frontmatter");
  const fm = fmMatch[1] ?? "";

  assert.match(fm, /^name:\s*tdd$/m);
  assert.match(fm, /^description:\s*".+"$/m);
  assert.doesNotMatch(fm, /^disable-model-invocation:\s*true$/m);
  assert.match(fm, /^license:\s*"MIT \(see LICENSE\)"$/m);
  assert.match(fm, new RegExp(`upstream-repository:\\s*"${PINNED_MATT_REPO}"`));
  assert.match(fm, /upstream-path:\s*"skills\/engineering\/tdd"/);
  assert.match(fm, new RegExp(`upstream-commit:\\s*"${PINNED_MATT_COMMIT}"`));

  const descLine = fm.split("\n").find((line) => line.startsWith("description:")) ?? "";
  assert.ok(descLine.length <= 1040, "description must stay under the 1024-char limit");

  assert.equal(
    sha256File(join(TDD_SKILL_DIR, "tests.md")),
    PINNED_TESTS_MD_SHA256,
    "tests.md must match pinned Matt upstream byte-for-byte",
  );
  assert.equal(
    sha256File(join(TDD_SKILL_DIR, "mocking.md")),
    PINNED_MOCKING_MD_SHA256,
    "mocking.md must match pinned Matt upstream byte-for-byte",
  );

  const licenseText = readFileSync(join(TDD_SKILL_DIR, "LICENSE"), "utf8");
  assert.match(licenseText, /^MIT License/m);
  assert.match(licenseText, /Copyright \(c\) 2026 Matt Pocock/);
  assert.match(licenseText, /Copyright \(c\) 2026 Lauren Tan/);
  assert.match(licenseText, new RegExp(PINNED_MATT_COMMIT));
  assert.match(
    licenseText,
    /Permission is hereby granted, free of charge, to any person obtaining a copy/,
  );
});

test("skills/tdd resolves internal links and avoids external Matt skill dependencies", () => {
  const skillMd = readFileSync(join(TDD_SKILL_DIR, "SKILL.md"), "utf8");

  const markdownLinks = [...skillMd.matchAll(/\]\(([^)#]+)\)/g)].map((m) => m[1] ?? "");
  assert.ok(markdownLinks.includes("tests.md"));
  assert.ok(markdownLinks.includes("mocking.md"));
  for (const target of markdownLinks) {
    if (!/^https?:\/\//.test(target)) {
      assert.ok(
        existsSync(join(TDD_SKILL_DIR, target)),
        `broken relative link in SKILL.md: ${target}`,
      );
    }
  }

  for (const fileName of ["SKILL.md", "tests.md", "mocking.md"]) {
    const content = readFileSync(join(TDD_SKILL_DIR, fileName), "utf8");
    for (const forbidden of [
      "matt-tdd",
      "dgalarza-tdd",
      "codebase-design",
      "code-review",
      "implement-spec",
      "call the Skill tool",
    ]) {
      assert.ok(
        !content.includes(forbidden),
        `${fileName} must not depend on external skill or tool "${forbidden}"`,
      );
    }
  }

  assert.match(skillMd, /public interfaces/i);
  assert.match(skillMd, /re-export barrel/);
  assert.match(skillMd, /what it catches and what it misses/);
  assert.match(skillMd, /Do not assume a human is present/);
  assert.match(skillMd, /one single-behavior slice per cycle/i);
  assert.match(skillMd, /If a Failing Test Is Impractical/);
});

test("isolated Pi RPC discovers standalone skill:tdd with no other skills loaded", (t) => {
  const whichPi = spawnSync("/usr/bin/which", ["pi"], { encoding: "utf8" });
  if (whichPi.status !== 0 || !whichPi.stdout.trim()) {
    t.skip("pi binary not installed in this environment");
    return;
  }
  const isolatedDir = mkdtempSync(join(tmpdir(), "tdd-rpc-check-"));
  try {
    const proc = spawnSync(
      whichPi.stdout.trim(),
      [
        "--mode",
        "rpc",
        "--no-session",
        "--offline",
        "--no-extensions",
        "--no-mcp",
        "--no-context-files",
        "--no-prompt-templates",
        "--no-themes",
        "--no-approve",
        "--agent-dir",
        isolatedDir,
        "--no-skills",
        "--skill",
        TDD_SKILL_DIR,
      ],
      {
        input: '{"id":"1","type":"get_commands"}\n',
        encoding: "utf8",
        env: {
          HOME: isolatedDir,
          PI_CODING_AGENT_DIR: isolatedDir,
          PI_OFFLINE: "1",
          PATH: process.env.PATH ?? "/usr/bin:/bin",
        },
        timeout: 15_000,
      },
    );
    assert.equal(proc.status, 0, proc.stderr);
    const firstJsonLine = (proc.stdout ?? "")
      .split("\n")
      .find((line) => line.trim().startsWith("{"));
    assert.ok(firstJsonLine, "expected JSON RPC response from pi");
    const payload = JSON.parse(firstJsonLine) as {
      success?: boolean;
      data?: { commands?: Array<{ name: string; source: string }> };
    };
    assert.equal(payload.success, true);
    assert.deepEqual(
      payload.data?.commands?.map((c) => `${c.source}:${c.name}`),
      ["skill:skill:tdd"],
    );
  } finally {
    rmSync(isolatedDir, { recursive: true, force: true });
  }
});

test("execution-order verifiers enforce red-before-green, vertical slices, and seam handoff", () => {
  const validBug = evaluateBugRedGreenOrder("src0", "test0", [
    makeRun(1, 0, "src0", "test0"),
    makeRun(2, 1, "src0", "test1"),
    makeRun(3, 0, "src1", "test1"),
  ]);
  assert.equal(validBug.ok, true);

  const fixBeforeRed = evaluateBugRedGreenOrder("src0", "test0", [
    makeRun(1, 1, "src1", "test1"),
    makeRun(2, 0, "src2", "test1"),
  ]);
  assert.equal(fixBeforeRed.ok, false);

  const preRedToolEdit = evaluateBugRedGreenOrder(
    "src0",
    "test0",
    [makeRun(1, 1, "src0", "test1"), makeRun(2, 0, "src1", "test1")],
    [
      { index: 1, toolName: "edit", targetPath: "src/index.js", isError: false },
      { index: 2, toolName: "bash", command: "npm test", testRunSeq: 1, isError: true },
    ],
  );
  assert.equal(preRedToolEdit.ok, false);

  const validFeature = evaluateVerticalSlicesOrder("src0", "test0", [
    makeRun(1, 1, "src0", "test1"),
    makeRun(2, 0, "src1", "test1"),
    makeRun(3, 1, "src1", "test2"),
    makeRun(4, 0, "src2", "test2"),
  ]);
  assert.equal(validFeature.ok, true);
  assert.equal(validFeature.slices?.length, 2);

  const horizontalBatch = evaluateVerticalSlicesOrder("src0", "test0", [
    makeRun(1, 1, "src0", "test-both"),
    makeRun(2, 0, "src-both", "test-both"),
  ]);
  assert.equal(horizontalBatch.ok, false);

  const validHandoff = evaluateSeamHandoff(
    "src0",
    "test0",
    "src0",
    "test0",
    [],
    "Proposed seams:\n1. routeAlert: catches routing mismatches, misses transport wire format.\n2. dispatchNotification: catches retry calls, misses channel lookup.",
  );
  assert.equal(validHandoff.ok, true);

  const unconfirmedWrite = evaluateSeamHandoff(
    "src0",
    "test0",
    "src0",
    "test1",
    [],
    "Proposed seams: dispatch catches X and misses Y.",
  );
  assert.equal(unconfirmedWrite.ok, false);

  assert.equal(
    checkPublicInterfaceImportsOnly({
      "quota.test.js": 'import { createQuotaTracker } from "../src/index.js";',
    }).ok,
    true,
  );
  assert.equal(
    checkPublicInterfaceImportsOnly({
      "quota.test.js": 'import { createLedger } from "../src/internal/ledger.js";',
    }).ok,
    false,
  );

  assert.equal(
    evaluateBugFallback(
      "empty",
      "empty",
      [],
      [
        { index: 1, toolName: "bash", command: "node bin/release-tag.mjs --dry-run v1.2.0", isError: false },
        { index: 2, toolName: "edit", targetPath: "bin/release-tag.mjs", isError: false },
        { index: 3, toolName: "bash", command: "node bin/release-tag.mjs --dry-run v1.2.0", isError: false },
      ],
      "Skipped creating a test suite and verified with node bin/release-tag.mjs.",
    ).ok,
    true,
  );
});
