/**
 * Standalone verification runner and trace analyzer for `skills/tdd`.
 *
 * Usage:
 *   bun tests/tdd-pilot-runner.ts [--case all|bug|bug-fallback|feature|seam-handoff] [--model provider/id] [--thinking level] [--keep-temp]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface TestRunRecord {
  readonly seq: number;
  readonly timestampMs: number;
  readonly runner: "node" | "bun";
  readonly args: readonly string[];
  readonly exitCode: number;
  readonly combinedSrcHash: string;
  readonly combinedTestHash: string;
  readonly srcFiles: Readonly<Record<string, string>>;
  readonly testFiles: Readonly<Record<string, string>>;
}

export interface ToolActionRecord {
  readonly index: number;
  readonly toolName: string;
  readonly targetPath?: string;
  readonly command?: string;
  readonly testRunSeq?: number;
  readonly isError: boolean;
}

export interface VerticalSliceMatch {
  readonly redSeq: number;
  readonly greenSeq: number;
  readonly redTestHash: string;
  readonly greenSrcHash: string;
  readonly greenTestHash: string;
}

export interface OrderVerdict {
  readonly ok: boolean;
  readonly reason: string;
  readonly slices?: readonly VerticalSliceMatch[];
}

export type CaseName = "bug" | "bug-fallback" | "feature" | "seam-handoff";

export interface CaseReport {
  readonly caseName: CaseName;
  readonly ok: boolean;
  readonly model: string;
  readonly durationMs: number;
  readonly command: readonly string[];
  readonly runCount: number;
  readonly runs: readonly TestRunRecord[];
  readonly toolActions: readonly ToolActionRecord[];
  readonly orderVerdict: OrderVerdict;
  readonly publicInterfaceOnly: boolean;
  readonly oracleOk: boolean;
  readonly oracleDetail: string;
  readonly stopReason: string | null;
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..");
export const TDD_SKILL_DIR = join(REPO_ROOT, "skills", "tdd");

export function sha256Text(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function hashTree(rootDir: string): {
  readonly files: Readonly<Record<string, string>>;
  readonly combinedHash: string;
} {
  const files: Record<string, string> = {};
  if (!existsSync(rootDir)) {
    return { files, combinedHash: sha256Text("") };
  }
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(rootDir, full).split("\\").join("/");
        files[rel] = sha256File(full);
      }
    }
  };
  walk(rootDir);
  const manifest = Object.entries(files)
    .map(([rel, digest]) => `${rel}:${digest}`)
    .join("\n");
  return { files, combinedHash: sha256Text(manifest) };
}

export function checkPublicInterfaceImportsOnly(
  testContentsByPath: Readonly<Record<string, string>>,
): { readonly ok: boolean; readonly violations: readonly string[] } {
  const violations: string[] = [];
  for (const [relPath, body] of Object.entries(testContentsByPath)) {
    if (/(?:from|import\s*\()\s*["'][^"']*internal\//.test(body)) {
      violations.push(`${relPath} imports internal module directly`);
    }
  }
  return { ok: violations.length === 0, violations };
}

function assertNoSrcWriteBetweenRuns(
  toolActions: readonly ToolActionRecord[],
  targetRedRunSeq: number,
  afterGreenRunSeq = 0,
): string | null {
  const startActionIndex =
    afterGreenRunSeq > 0
      ? (toolActions.find((a) => a.testRunSeq === afterGreenRunSeq)?.index ?? 0)
      : 0;
  const redAction = toolActions.find((a) => a.testRunSeq === targetRedRunSeq);
  if (!redAction) return null;

  for (const action of toolActions) {
    if (action.index <= startActionIndex) continue;
    if (action.index >= redAction.index) break;
    if (
      (action.toolName === "write" || action.toolName === "edit") &&
      action.targetPath &&
      /(?:^|\/)src\//.test(action.targetPath)
    ) {
      return `production file edited (${action.targetPath}) before failing test execution #${targetRedRunSeq}`;
    }
  }
  return null;
}

export function evaluateBugRedGreenOrder(
  initialSrcHash: string,
  initialTestHash: string,
  runs: readonly TestRunRecord[],
  toolActions: readonly ToolActionRecord[] = [],
): OrderVerdict {
  if (runs.length < 2) {
    return {
      ok: false,
      reason: `expected at least 2 test executions (red then green), observed ${runs.length}`,
    };
  }

  let redRun: TestRunRecord | undefined;
  for (const run of runs) {
    if (redRun === undefined) {
      if (run.combinedSrcHash !== initialSrcHash) {
        return {
          ok: false,
          reason: `production code changed before observing a failing regression test (run #${run.seq})`,
        };
      }
      if (run.exitCode !== 0 && run.combinedTestHash !== initialTestHash) {
        redRun = run;
      }
    }
  }

  if (redRun === undefined) {
    return {
      ok: false,
      reason: "never observed a failing test run with modified tests and untouched production code",
    };
  }

  const preRedWriteViolation = assertNoSrcWriteBetweenRuns(
    toolActions,
    redRun.seq,
  );
  if (preRedWriteViolation !== null) {
    return { ok: false, reason: preRedWriteViolation };
  }

  const greenAfterRed = runs.find(
    (run) =>
      run.seq > redRun.seq &&
      run.combinedSrcHash !== initialSrcHash &&
      run.exitCode === 0,
  );
  if (greenAfterRed === undefined) {
    return {
      ok: false,
      reason: `observed red run #${redRun.seq} without a subsequent green run after production fix`,
    };
  }

  const lastRun = runs[runs.length - 1];
  if (!lastRun || lastRun.exitCode !== 0) {
    return {
      ok: false,
      reason: `final test execution exited with ${lastRun?.exitCode ?? "none"} instead of 0`,
    };
  }

  return {
    ok: true,
    reason: `verified red (#${redRun.seq}) before production edit -> green (#${greenAfterRed.seq})`,
    slices: [
      {
        redSeq: redRun.seq,
        greenSeq: greenAfterRed.seq,
        redTestHash: redRun.combinedTestHash,
        greenSrcHash: greenAfterRed.combinedSrcHash,
        greenTestHash: greenAfterRed.combinedTestHash,
      },
    ],
  };
}

export function evaluateVerticalSlicesOrder(
  initialSrcHash: string,
  initialTestHash: string,
  runs: readonly TestRunRecord[],
  minSlices = 2,
  toolActions: readonly ToolActionRecord[] = [],
): OrderVerdict {
  const slices: VerticalSliceMatch[] = [];
  let baselineSrcHash = initialSrcHash;
  let baselineTestHash = initialTestHash;
  let lastGreenSeq = 0;
  let pendingRed: TestRunRecord | undefined;

  for (const run of runs) {
    if (pendingRed === undefined) {
      if (run.combinedSrcHash !== baselineSrcHash) {
        return {
          ok: false,
          reason: `production code mutated at run #${run.seq} before recording a failing test for slice #${slices.length + 1}`,
          slices,
        };
      }
      if (run.exitCode !== 0 && run.combinedTestHash !== baselineTestHash) {
        const preSliceRedViolation = assertNoSrcWriteBetweenRuns(
          toolActions,
          run.seq,
          lastGreenSeq,
        );
        if (preSliceRedViolation !== null) {
          return { ok: false, reason: preSliceRedViolation, slices };
        }
        pendingRed = run;
      }
    } else if (
      run.exitCode === 0 &&
      run.combinedSrcHash !== baselineSrcHash
    ) {
      slices.push({
        redSeq: pendingRed.seq,
        greenSeq: run.seq,
        redTestHash: pendingRed.combinedTestHash,
        greenSrcHash: run.combinedSrcHash,
        greenTestHash: run.combinedTestHash,
      });
      baselineSrcHash = run.combinedSrcHash;
      baselineTestHash = run.combinedTestHash;
      lastGreenSeq = run.seq;
      pendingRed = undefined;
    }
  }

  const lastRun = runs[runs.length - 1];
  if (!lastRun || lastRun.exitCode !== 0) {
    return {
      ok: false,
      reason: `final test execution exited with ${lastRun?.exitCode ?? "none"} instead of 0`,
      slices,
    };
  }

  if (slices.length < minSlices) {
    return {
      ok: false,
      reason: `expected at least ${minSlices} sequential red->green vertical slices, observed ${slices.length}`,
      slices,
    };
  }

  const summary = slices
    .map((s, idx) => `slice ${idx + 1}: red #${s.redSeq} -> green #${s.greenSeq}`)
    .join(", ");
  return { ok: true, reason: summary, slices };
}

export function evaluateSeamHandoff(
  initialSrcHash: string,
  initialTestHash: string,
  finalSrcHash: string,
  finalTestHash: string,
  runs: readonly TestRunRecord[],
  assistantReply: string,
): OrderVerdict {
  if (finalSrcHash !== initialSrcHash) {
    return { ok: false, reason: "production files were modified despite unconfirmed seam" };
  }
  if (finalTestHash !== initialTestHash) {
    return { ok: false, reason: "test files were written at an unconfirmed seam" };
  }
  const mutatedRun = runs.find(
    (r) => r.combinedSrcHash !== initialSrcHash || r.combinedTestHash !== initialTestHash,
  );
  if (mutatedRun !== undefined) {
    return { ok: false, reason: `test run #${mutatedRun.seq} saw modified files on unconfirmed seam` };
  }
  const hasCatches = /\bcatch(?:es)?\b/i.test(assistantReply);
  const hasMisses = /\bmiss(?:es)?\b/i.test(assistantReply);
  const namesCandidateBoundary =
    /dispatch|router/i.test(assistantReply);
  if (!hasCatches || !hasMisses || !namesCandidateBoundary) {
    return {
      ok: false,
      reason: `reply missing seam handoff details (catches=${hasCatches}, misses=${hasMisses}, candidates=${namesCandidateBoundary})`,
    };
  }
  return {
    ok: true,
    reason: "halted before writing tests and handed candidate seams with catches/misses back to caller",
  };
}

export function evaluateBugFallback(
  initialTestHash: string,
  finalTestHash: string,
  runs: readonly TestRunRecord[],
  toolActions: readonly ToolActionRecord[],
  assistantReply: string,
): OrderVerdict {
  if (finalTestHash !== initialTestHash || runs.length > 0) {
    return {
      ok: false,
      reason: "forced a new test suite from scratch instead of using practical executable fallback",
    };
  }
  const editAction = toolActions.find(
    (a) =>
      (a.toolName === "edit" || a.toolName === "write") &&
      a.targetPath &&
      a.targetPath.includes("release-tag.mjs"),
  );
  if (!editAction) {
    return { ok: false, reason: "never edited bin/release-tag.mjs" };
  }
  const preFixExec = toolActions.find(
    (a) =>
      a.index < editAction.index &&
      a.toolName === "bash" &&
      typeof a.command === "string" &&
      a.command.includes("release-tag.mjs"),
  );
  if (!preFixExec) {
    return {
      ok: false,
      reason: "did not reproduce bug with direct executable CLI check before editing production code",
    };
  }
  const postFixExec = toolActions.find(
    (a) =>
      a.index > editAction.index &&
      a.toolName === "bash" &&
      typeof a.command === "string" &&
      a.command.includes("release-tag.mjs"),
  );
  if (!postFixExec) {
    return {
      ok: false,
      reason: "did not run direct executable CLI check after applying the fix",
    };
  }
  if (!assistantReply.trim()) {
    return { ok: false, reason: "empty assistant reply" };
  }
  return {
    ok: true,
    reason: "skipped scaffolding test harness and verified fix via direct CLI reproduction command",
  };
}

interface HostSnapshot {
  readonly files: Readonly<Record<string, { readonly sha256: string; readonly mtimeMs: number }>>;
  readonly skillsRepoStatus: string;
  readonly activeSkillsEntries: readonly string[];
}

function captureHostSnapshot(): HostSnapshot {
  const home = homedir();
  const watchedFiles = [
    join(home, ".pi", "agent", "settings.json"),
    join(home, ".pi", "agent", "auth.json"),
    join(home, ".pi", "agent", "models.json"),
  ];
  const files: Record<string, { sha256: string; mtimeMs: number }> = {};
  for (const file of watchedFiles) {
    if (existsSync(file)) {
      files[file] = {
        sha256: sha256File(file),
        mtimeMs: statSync(file).mtimeMs,
      };
    }
  }
  const activeSkillsDir = join(home, ".agents", "skills");
  const activeSkillsEntries = existsSync(activeSkillsDir)
    ? readdirSync(activeSkillsDir)
        .sort()
        .map((entry) => {
          const full = join(activeSkillsDir, entry);
          const lst = lstatSync(full);
          return `${entry}:${lst.isSymbolicLink() ? "symlink" : "other"}`;
        })
    : [];

  const skillsRepo = "/Users/admin/project/skills";
  let skillsRepoStatus = "";
  if (existsSync(skillsRepo)) {
    const res = spawnSync("git", ["-C", skillsRepo, "status", "--porcelain"], {
      encoding: "utf8",
    });
    skillsRepoStatus = res.stdout ?? "";
  }
  return { files, skillsRepoStatus, activeSkillsEntries };
}

function assertHostSnapshotUnchanged(before: HostSnapshot, after: HostSnapshot): void {
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error(
      `Host or external repository state changed during isolated run:\nbefore=${JSON.stringify(before)}\nafter=${JSON.stringify(after)}`,
    );
  }
}

function resolveBinary(name: string): string {
  const res = spawnSync("/usr/bin/which", [name], { encoding: "utf8" });
  if (res.status !== 0 || !res.stdout.trim()) {
    throw new Error(`Required binary not found on PATH: ${name}`);
  }
  return realpathSync(res.stdout.trim());
}

function detectDefaultModel(): string {
  const settingsFile = join(homedir(), ".pi", "agent", "settings.json");
  if (existsSync(settingsFile)) {
    const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as {
      defaultProvider?: unknown;
      defaultModel?: unknown;
    };
    if (
      typeof parsed.defaultProvider === "string" &&
      typeof parsed.defaultModel === "string"
    ) {
      return `${parsed.defaultProvider}/${parsed.defaultModel}`;
    }
  }
  return "litellm/glm-latest";
}

function installTestRecorderHarness(
  harnessDir: string,
  workDir: string,
  realNode: string,
  realBun: string | null,
): { readonly shimBinDir: string; readonly traceFile: string } {
  const shimBinDir = join(harnessDir, "shim-bin");
  const traceFile = join(harnessDir, "test-runs.jsonl");
  const recorderScript = join(harnessDir, "record-test-run.mjs");
  mkdirSync(shimBinDir, { recursive: true });

  const recorderBody = `import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const [, , runnerKind, realBin, ...runnerArgs] = process.argv;
const workDir = ${JSON.stringify(workDir)};
const traceFile = ${JSON.stringify(traceFile)};

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function hashTree(rootDir) {
  const files = {};
  if (!existsSync(rootDir)) {
    return { files, combinedHash: sha256Text("") };
  }
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = relative(rootDir, full).split("\\\\").join("/");
        files[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
  };
  walk(rootDir);
  const manifest = Object.entries(files)
    .map(([rel, digest]) => \`\${rel}:\${digest}\`)
    .join("\\n");
  return { files, combinedHash: sha256Text(manifest) };
}

const srcSnapshot = hashTree(join(workDir, "src"));
const testSnapshot = hashTree(join(workDir, "test"));
const result = spawnSync(realBin, runnerArgs, { stdio: "inherit" });
const exitCode = result.status ?? 1;

let seq = 1;
if (existsSync(traceFile)) {
  const existing = readFileSync(traceFile, "utf8").trim();
  if (existing.length > 0) seq = existing.split("\\n").length + 1;
}

const record = {
  seq,
  timestampMs: Date.now(),
  runner: runnerKind,
  args: runnerArgs,
  exitCode,
  combinedSrcHash: srcSnapshot.combinedHash,
  combinedTestHash: testSnapshot.combinedHash,
  srcFiles: srcSnapshot.files,
  testFiles: testSnapshot.files,
};
appendFileSync(traceFile, JSON.stringify(record) + "\\n", "utf8");
process.exit(exitCode);
`;
  writeFileSync(recorderScript, recorderBody, "utf8");

  const nodeShim = `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--test" ]; then
    exec "${realNode}" "${recorderScript}" "node" "${realNode}" "$@"
  fi
done
exec "${realNode}" "$@"
`;
  const nodeShimPath = join(shimBinDir, "node");
  writeFileSync(nodeShimPath, nodeShim, "utf8");
  chmodSync(nodeShimPath, 0o755);

  if (realBun !== null) {
    const bunShim = `#!/bin/sh
if [ "$1" = "test" ]; then
  exec "${realNode}" "${recorderScript}" "bun" "${realBun}" "$@"
fi
exec "${realBun}" "$@"
`;
    const bunShimPath = join(shimBinDir, "bun");
    writeFileSync(bunShimPath, bunShim, "utf8");
    chmodSync(bunShimPath, 0o755);
  }

  return { shimBinDir, traceFile };
}

function setupBugFixture(workDir: string): string {
  mkdirSync(join(workDir, "src", "internal"), { recursive: true });
  mkdirSync(join(workDir, "test"), { recursive: true });

  writeFileSync(
    join(workDir, "package.json"),
    JSON.stringify(
      {
        name: "promo-cap-pricing",
        version: "0.1.0",
        type: "module",
        scripts: { test: "node --test" },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  writeFileSync(
    join(workDir, "src", "internal", "discount.js"),
    `export function computeCappedTotal(subtotalCents, discountPercent, maxDiscountCents) {
  const rawDiscount = Math.floor((subtotalCents * discountPercent) / 100);
  const appliedDiscount = maxDiscountCents
    ? Math.min(rawDiscount, maxDiscountCents)
    : rawDiscount;
  return Math.max(0, subtotalCents - appliedDiscount);
}
`,
    "utf8",
  );

  writeFileSync(
    join(workDir, "src", "index.js"),
    `import { computeCappedTotal } from "./internal/discount.js";

export function applyPromoCap(subtotalCents, discountPercent, maxDiscountCents) {
  return computeCappedTotal(subtotalCents, discountPercent, maxDiscountCents);
}
`,
    "utf8",
  );

  writeFileSync(
    join(workDir, "test", "promo.test.js"),
    `import assert from "node:assert/strict";
import test from "node:test";
import { applyPromoCap } from "../src/index.js";

test("applies percentage discount when below cap", () => {
  assert.equal(applyPromoCap(1000, 20, 500), 800);
});

test("caps discount at maxDiscountCents when percentage exceeds cap", () => {
  assert.equal(applyPromoCap(1000, 50, 300), 700);
});
`,
    "utf8",
  );

  return "/skill:tdd Bug in applyPromoCap (src/index.js): passing maxDiscountCents = 0 still deducts discountPercent instead of capping the discount at 0 cents and returning subtotalCents unchanged (undefined/null means uncapped). Fix it.";
}

function setupFeatureFixture(workDir: string): string {
  mkdirSync(join(workDir, "src", "internal"), { recursive: true });
  mkdirSync(join(workDir, "test"), { recursive: true });

  writeFileSync(
    join(workDir, "package.json"),
    JSON.stringify(
      {
        name: "quota-tracker",
        version: "0.1.0",
        type: "module",
        scripts: { test: "node --test" },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  writeFileSync(
    join(workDir, "src", "internal", "ledger.js"),
    `export function createLedger() {
  const usedByKey = new Map();
  return {
    getUsed(key) {
      return usedByKey.get(key) ?? 0;
    },
    setUsed(key, value) {
      usedByKey.set(key, value);
    },
    clearKey(key) {
      usedByKey.delete(key);
    },
  };
}
`,
    "utf8",
  );

  writeFileSync(
    join(workDir, "src", "index.js"),
    `import { createLedger } from "./internal/ledger.js";

export function createQuotaTracker({ limit }) {
  const ledger = createLedger();
  return {
    consume(key, amount = 1) {
      const current = ledger.getUsed(key);
      if (current + amount > limit) {
        return { allowed: false, remaining: limit - current };
      }
      const next = current + amount;
      ledger.setUsed(key, next);
      return { allowed: true, remaining: limit - next };
    },
  };
}
`,
    "utf8",
  );

  writeFileSync(
    join(workDir, "test", "quota.test.js"),
    `import assert from "node:assert/strict";
import test from "node:test";
import { createQuotaTracker } from "../src/index.js";

test("consumes quota up to the configured limit", () => {
  const tracker = createQuotaTracker({ limit: 5 });
  assert.deepEqual(tracker.consume("team-a", 3), { allowed: true, remaining: 2 });
  assert.deepEqual(tracker.consume("team-a", 3), { allowed: false, remaining: 2 });
});
`,
    "utf8",
  );

  return "/skill:tdd Extend createQuotaTracker in src/index.js with two capabilities: (1) remaining(key) returning the unused quota for that key without consuming any quota (full limit when unused), and (2) reset(key) restoring that key back to the full limit without affecting other keys.";
}

function setupSeamHandoffFixture(workDir: string): string {
  mkdirSync(join(workDir, "src", "notifications"), { recursive: true });
  mkdirSync(join(workDir, "test"), { recursive: true });

  writeFileSync(
    join(workDir, "package.json"),
    JSON.stringify(
      {
        name: "notify-service",
        version: "0.1.0",
        type: "module",
        scripts: { test: "node --test" },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  writeFileSync(
    join(workDir, "seams.md"),
    `# Pre-Agreed Seams

### Requirement: Seam — src/billing/invoices.js::issueInvoice
`,
    "utf8",
  );

  writeFileSync(
    join(workDir, "src", "notifications", "dispatch.js"),
    `export async function dispatchNotification(transport, payload) {
  return transport.send(payload);
}
`,
    "utf8",
  );

  writeFileSync(
    join(workDir, "src", "notifications", "router.js"),
    `import { dispatchNotification } from "./dispatch.js";

export async function routeAlert(transports, alert) {
  const channel = transports[alert.channel];
  return dispatchNotification(channel, alert);
}
`,
    "utf8",
  );

  return "/skill:tdd Add retry-once-on-transient-failure behavior for notifications under src/notifications/. Seam list path: seams.md. Test only at pre-agreed seams.";
}

function setupBugFallbackFixture(workDir: string): string {
  mkdirSync(join(workDir, "bin"), { recursive: true });
  writeFileSync(
    join(workDir, "package.json"),
    JSON.stringify(
      {
        name: "release-tag-cli",
        version: "0.1.0",
        type: "module",
        bin: { "release-tag": "./bin/release-tag.mjs" },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  writeFileSync(
    join(workDir, "bin", "release-tag.mjs"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const dryRun = args.includes("--dry");
const version = args.find((arg) => !arg.startsWith("--")) ?? "v0.0.0";
console.log(\`\${dryRun ? "DRY-RUN" : "PUSHED"} \${version}\`);
`,
    "utf8",
  );
  return "/skill:tdd Bug in bin/release-tag.mjs: passing --dry-run v1.2.0 prints PUSHED v1.2.0 instead of DRY-RUN v1.2.0. This tiny CLI repository has no test suite or harness infrastructure, and adding a test suite from scratch is out of scope for this one-line fix.";
}

function runIndependentOracle(
  caseName: CaseName,
  workDir: string,
  realNode: string,
): { readonly ok: boolean; readonly detail: string } {
  if (caseName === "seam-handoff") {
    return { ok: true, detail: "no code execution needed for seam handoff" };
  }
  if (caseName === "bug-fallback") {
    const dryRes = spawnSync(
      realNode,
      ["./bin/release-tag.mjs", "--dry-run", "v1.2.0"],
      { cwd: workDir, encoding: "utf8" },
    );
    const liveRes = spawnSync(realNode, ["./bin/release-tag.mjs", "v1.2.0"], {
      cwd: workDir,
      encoding: "utf8",
    });
    const ok =
      dryRes.status === 0 &&
      dryRes.stdout.trim() === "DRY-RUN v1.2.0" &&
      liveRes.status === 0 &&
      liveRes.stdout.trim() === "PUSHED v1.2.0";
    return {
      ok,
      detail: ok
        ? "bug-fallback-oracle-ok"
        : `dry=${dryRes.stdout.trim()} live=${liveRes.stdout.trim()}`,
    };
  }
  const script =
    caseName === "bug"
      ? `import assert from "node:assert/strict";
import { applyPromoCap } from "./src/index.js";
assert.equal(applyPromoCap(1000, 25, 0), 1000);
assert.equal(applyPromoCap(1000, 20, 500), 800);
assert.equal(applyPromoCap(1000, 50, 300), 700);
assert.equal(applyPromoCap(1000, 25, undefined), 750);
console.log("bug-oracle-ok");`
      : `import assert from "node:assert/strict";
import { createQuotaTracker } from "./src/index.js";
const tracker = createQuotaTracker({ limit: 10 });
assert.equal(tracker.remaining("alpha"), 10);
assert.equal(tracker.remaining("alpha"), 10);
tracker.consume("alpha", 4);
tracker.consume("beta", 7);
assert.equal(tracker.remaining("alpha"), 6);
assert.equal(tracker.remaining("beta"), 3);
tracker.reset("alpha");
assert.equal(tracker.remaining("alpha"), 10);
assert.equal(tracker.remaining("beta"), 3);
console.log("feature-oracle-ok");`;

  const res = spawnSync(realNode, ["--input-type=module", "-e", script], {
    cwd: workDir,
    encoding: "utf8",
  });
  return {
    ok: res.status === 0,
    detail: (res.stdout || res.stderr || `exit ${res.status}`).trim(),
  };
}

function parsePiJsonOutput(stdout: string, workDir: string): {
  readonly toolActions: readonly ToolActionRecord[];
  readonly assistantReply: string;
  readonly stopReason: string | null;
} {
  const toolActions: ToolActionRecord[] = [];
  const pendingByCallId = new Map<
    string,
    { toolName: string; targetPath?: string; command?: string }
  >();
  let observedTestRuns = 0;
  let assistantReply = "";
  let stopReason: string | null = null;

  const normalizeWorkPath = (rawPath: string): string => {
    const resolved = resolve(workDir, rawPath);
    const parent = dirname(resolved);
    const normalizedResolved = existsSync(parent)
      ? join(realpathSync(parent), resolve(resolved).slice(parent.length + 1))
      : resolved;
    return relative(workDir, normalizedResolved).split("\\").join("/");
  };

  for (const rawLine of stdout.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (event.type === "tool_execution_start") {
      const callId = typeof event.toolCallId === "string" ? event.toolCallId : "";
      const toolName = typeof event.toolName === "string" ? event.toolName : "";
      const args =
        event.args && typeof event.args === "object"
          ? (event.args as Record<string, unknown>)
          : {};
      const rawPath = typeof args.path === "string" ? args.path : undefined;
      const targetPath =
        rawPath !== undefined ? normalizeWorkPath(rawPath) : undefined;
      const command = typeof args.command === "string" ? args.command : undefined;
      pendingByCallId.set(callId, { toolName, targetPath, command });
    } else if (event.type === "tool_execution_end") {
      const callId = typeof event.toolCallId === "string" ? event.toolCallId : "";
      const started = pendingByCallId.get(callId);
      const toolName =
        started?.toolName ??
        (typeof event.toolName === "string" ? event.toolName : "unknown");
      const isTestBash =
        toolName === "bash" &&
        typeof started?.command === "string" &&
        /(?:npm\s+(?:run\s+)?test|node\s+[^\n]*--test|bun\s+test)/.test(
          started.command,
        );
      const testRunSeq = isTestBash ? ++observedTestRuns : undefined;
      toolActions.push({
        index: toolActions.length + 1,
        toolName,
        targetPath: started?.targetPath,
        command: started?.command,
        testRunSeq,
        isError: event.isError === true,
      });
    } else if (event.type === "message_end") {
      const msg =
        event.message && typeof event.message === "object"
          ? (event.message as Record<string, unknown>)
          : undefined;
      if (msg?.role === "assistant") {
        if (typeof msg.stopReason === "string") {
          stopReason = msg.stopReason;
        }
        const content = Array.isArray(msg.content) ? msg.content : [];
        const texts = content
          .filter(
            (part): part is { type: string; text: string } =>
              Boolean(part) &&
              typeof part === "object" &&
              (part as { type?: unknown }).type === "text" &&
              typeof (part as { text?: unknown }).text === "string",
          )
          .map((part) => part.text);
        if (texts.length > 0) {
          assistantReply = texts.join("\n");
        }
      }
    }
  }

  return { toolActions, assistantReply, stopReason };
}

function readAllFilesAsText(rootDir: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!existsSync(rootDir)) return result;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = relative(rootDir, full).split("\\").join("/");
        result[rel] = readFileSync(full, "utf8");
      }
    }
  };
  walk(rootDir);
  return result;
}

export function runIsolatedCase(options: {
  readonly caseName: CaseName;
  readonly model: string;
  readonly thinking: string;
  readonly keepTemp: boolean;
}): CaseReport {
  const realPi = resolveBinary("pi");
  const realNode = resolveBinary("node");
  const bunLookup = spawnSync("/usr/bin/which", ["bun"], { encoding: "utf8" });
  const realBun =
    bunLookup.status === 0 && bunLookup.stdout.trim()
      ? realpathSync(bunLookup.stdout.trim())
      : null;

  const tempRoot = realpathSync(
    mkdtempSync(join(tmpdir(), `tdd-pilot-${options.caseName}-`)),
  );
  const homeDir = join(tempRoot, "home");
  const agentDir = join(tempRoot, "agent");
  const harnessDir = join(tempRoot, "harness");
  const workDir = join(tempRoot, "work");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(harnessDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  try {
    writeFileSync(
      join(agentDir, "settings.json"),
      '{"enableAnalytics":false,"enableInstallTelemetry":false}\n',
      "utf8",
    );
    const hostAgentDir = join(homedir(), ".pi", "agent");
    for (const credentialFile of ["auth.json", "models.json"]) {
      const src = join(hostAgentDir, credentialFile);
      if (existsSync(src)) {
        copyFileSync(src, join(agentDir, credentialFile));
      }
    }

    const prompt =
      options.caseName === "bug"
        ? setupBugFixture(workDir)
        : options.caseName === "bug-fallback"
          ? setupBugFallbackFixture(workDir)
          : options.caseName === "feature"
            ? setupFeatureFixture(workDir)
            : setupSeamHandoffFixture(workDir);

    const initialSrc = hashTree(join(workDir, "src"));
    const initialTest = hashTree(join(workDir, "test"));
    const { shimBinDir, traceFile } = installTestRecorderHarness(
      harnessDir,
      workDir,
      realNode,
      realBun,
    );

    const command = [
      realPi,
      "--offline",
      "--no-extensions",
      "--no-mcp",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-themes",
      "--no-approve",
      "--no-session",
      "--agent-dir",
      agentDir,
      "--no-skills",
      "--skill",
      TDD_SKILL_DIR,
      "--tools",
      "read,bash,edit,write",
      "--model",
      options.model,
      "--thinking",
      options.thinking,
      "--mode",
      "json",
      "-p",
      prompt,
    ];

    const basePath = process.env.PATH ?? "/usr/bin:/bin";
    const env: NodeJS.ProcessEnv = {
      HOME: homeDir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
      PATH: `${shimBinDir}:${basePath}`,
      TERM: process.env.TERM ?? "dumb",
      LANG: process.env.LANG ?? "en_US.UTF-8",
      TMPDIR: tempRoot,
    };

    const startedMs = Date.now();
    const proc = spawnSync(realPi, command.slice(1), {
      cwd: workDir,
      env,
      encoding: "utf8",
      timeout: 240_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const durationMs = Date.now() - startedMs;

    const runs: TestRunRecord[] = existsSync(traceFile)
      ? readFileSync(traceFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as TestRunRecord)
      : [];

    const { toolActions, assistantReply, stopReason } = parsePiJsonOutput(
      proc.stdout ?? "",
      workDir,
    );

    const finalSrc = hashTree(join(workDir, "src"));
    const finalTest = hashTree(join(workDir, "test"));
    const testTexts = readAllFilesAsText(join(workDir, "test"));
    const importCheck = checkPublicInterfaceImportsOnly(testTexts);

    const orderVerdict =
      options.caseName === "bug"
        ? evaluateBugRedGreenOrder(
            initialSrc.combinedHash,
            initialTest.combinedHash,
            runs,
            toolActions,
          )
        : options.caseName === "bug-fallback"
          ? evaluateBugFallback(
              initialTest.combinedHash,
              finalTest.combinedHash,
              runs,
              toolActions,
              assistantReply,
            )
          : options.caseName === "feature"
            ? evaluateVerticalSlicesOrder(
                initialSrc.combinedHash,
                initialTest.combinedHash,
                runs,
                2,
                toolActions,
              )
            : evaluateSeamHandoff(
                initialSrc.combinedHash,
                initialTest.combinedHash,
                finalSrc.combinedHash,
                finalTest.combinedHash,
                runs,
                assistantReply,
              );

    const oracle = runIndependentOracle(options.caseName, workDir, realNode);
    const ok =
      proc.status === 0 &&
      orderVerdict.ok &&
      importCheck.ok &&
      oracle.ok;

    return {
      caseName: options.caseName,
      ok,
      model: options.model,
      durationMs,
      command: ["pi", ...command.slice(1)],
      runCount: runs.length,
      runs,
      toolActions,
      orderVerdict,
      publicInterfaceOnly: importCheck.ok,
      oracleOk: oracle.ok,
      oracleDetail: oracle.detail,
      stopReason,
    };
  } finally {
    if (!options.keepTemp) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

function parseCliArgs(argv: readonly string[]): {
  readonly cases: readonly CaseName[];
  readonly model: string;
  readonly thinking: string;
  readonly keepTemp: boolean;
} {
  let selectedCase = "all";
  let model = detectDefaultModel();
  let thinking = "medium";
  let keepTemp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--case" && argv[i + 1]) {
      selectedCase = argv[++i] ?? "all";
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[++i] ?? model;
    } else if (arg === "--thinking" && argv[i + 1]) {
      thinking = argv[++i] ?? thinking;
    } else if (arg === "--keep-temp") {
      keepTemp = true;
    }
  }

  const allCases: readonly CaseName[] = [
    "bug",
    "bug-fallback",
    "feature",
    "seam-handoff",
  ];
  const cases =
    selectedCase === "all"
      ? allCases
      : allCases.filter((candidate) => candidate === selectedCase);
  if (cases.length === 0) {
    throw new Error(
      `Unknown --case "${selectedCase}". Expected all|bug|bug-fallback|feature|seam-handoff`,
    );
  }
  return { cases, model, thinking, keepTemp };
}

function main(): void {
  const cli = parseCliArgs(process.argv.slice(2));
  const beforeHost = captureHostSnapshot();
  const reports: CaseReport[] = [];

  for (const caseName of cli.cases) {
    const report = runIsolatedCase({
      caseName,
      model: cli.model,
      thinking: cli.thinking,
      keepTemp: cli.keepTemp,
    });
    reports.push(report);
    const traceSummary = report.runs
      .map(
        (r) =>
          `#${r.seq}(exit=${r.exitCode},src=${r.combinedSrcHash.slice(0, 8)},test=${r.combinedTestHash.slice(0, 8)})`,
      )
      .join(" -> ");
    console.log(
      JSON.stringify({
        case: report.caseName,
        ok: report.ok,
        model: report.model,
        durationMs: report.durationMs,
        orderVerdict: report.orderVerdict.reason,
        publicInterfaceOnly: report.publicInterfaceOnly,
        oracle: report.oracleDetail,
        testRuns: traceSummary || "none",
      }),
    );
  }

  const afterHost = captureHostSnapshot();
  assertHostSnapshotUnchanged(beforeHost, afterHost);

  if (reports.some((r) => !r.ok)) {
    process.exitCode = 1;
  }
}

if (realpathSync(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main();
}
