/**
 * Standalone verification runner and trace analyzer for `skills/tdd`.
 *
 * Usage:
 *   bun tests/tdd-pilot-runner.ts [--case all|bug|bug-fallback|feature|seam-handoff] [--model provider/id] [--thinking level] [--upstream-base-url url] [--upstream-api api] [--keep-temp]
 *
 * Credential isolation & limits:
 *   - Host `auth.json` and `models.json` are never copied or linked into disposable dirs.
 *   - Child `pi` connects only to an ephemeral `127.0.0.1:0` parent broker restricted to
 *     the single selected `provider/model` via a per-run `$PI_PILOT_BROKER_TOKEN`; upstream
 *     credentials stay in parent memory and never land in child env or `--keep-temp` files.
 *   - Dedicated test endpoints can also be supplied via `TDD_PILOT_UPSTREAM_BASE_URL` and
 *     `TDD_PILOT_UPSTREAM_API_KEY` (with optional `TDD_PILOT_UPSTREAM_API`).
 *   - `HOME` / `PI_CODING_AGENT_DIR` / `env` isolation prevents accidental secret exposure
 *     and tmp retention; it is not an OS-level security sandbox for child shell commands.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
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
  readonly tempDir?: string;
}

export interface ExplicitUpstreamConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly api?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly authHeader?: boolean;
}

export interface ResolvedUpstreamConfig {
  readonly providerId: string;
  readonly modelId: string;
  readonly api: string;
  readonly upstreamOrigin: string;
  readonly upstreamBasePath: string;
  readonly apiKey?: string;
  readonly authHeader: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly reasoning: boolean;
  readonly modelMetadata: Readonly<Record<string, unknown>>;
}

export interface LoopbackModelBroker {
  readonly childBaseUrl: string;
  readonly brokerToken: string;
  close(): Promise<void>;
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

interface HostFileStat {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly isSymlink: boolean;
}

interface HostSnapshot {
  readonly files: Readonly<Record<string, HostFileStat>>;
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
  const files: Record<string, HostFileStat> = {};
  for (const file of watchedFiles) {
    if (existsSync(file)) {
      const st = lstatSync(file);
      files[file] = {
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        isSymlink: st.isSymbolicLink(),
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

const BROKER_TOKEN_ENV = "PI_PILOT_BROKER_TOKEN";
const ALLOWED_BROKER_SUFFIXES = new Set([
  "/chat/completions",
  "/responses",
  "/messages",
  "/v1/chat/completions",
  "/v1/responses",
  "/v1/messages",
]);
const BUILTIN_HTTP_PROVIDERS: Readonly<
  Record<
    string,
    {
      readonly baseUrl: string;
      readonly api: string;
      readonly envVars: readonly string[];
      readonly authHeader: boolean;
    }
  >
> = {
  openai: { baseUrl: "https://api.openai.com/v1", api: "openai-completions", envVars: ["OPENAI_API_KEY"], authHeader: true },
  anthropic: { baseUrl: "https://api.anthropic.com", api: "anthropic-messages", envVars: ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"], authHeader: false },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", api: "openai-completions", envVars: ["OPENROUTER_API_KEY"], authHeader: true },
  deepseek: { baseUrl: "https://api.deepseek.com", api: "openai-completions", envVars: ["DEEPSEEK_API_KEY"], authHeader: true },
  groq: { baseUrl: "https://api.groq.com/openai/v1", api: "openai-completions", envVars: ["GROQ_API_KEY"], authHeader: true },
  mistral: { baseUrl: "https://api.mistral.ai/v1", api: "openai-completions", envVars: ["MISTRAL_API_KEY"], authHeader: true },
  xai: { baseUrl: "https://api.x.ai/v1", api: "openai-completions", envVars: ["XAI_API_KEY"], authHeader: true },
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function resolveConfigTemplate(
  raw: string,
  env: Readonly<Record<string, string | undefined>>,
  fieldLabel: string,
): string {
  if (raw.startsWith("!")) {
    throw new Error(
      `Shell command credentials are not supported by the pilot broker (${fieldLabel}); pass dedicated credentials via TDD_PILOT_UPSTREAM_API_KEY`,
    );
  }
  return raw.replace(
    /\$\$|\$!|\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (token, bracedName?: string, bareName?: string) => {
      if (token === "$$" || token === "$!") return token.slice(1);
      const varName = bracedName ?? bareName ?? "";
      const val = env[varName];
      if (!val) {
        throw new Error(`Unresolved environment variable ${token} in ${fieldLabel}`);
      }
      return val;
    },
  );
}

function hasAuthHeader(headers: Readonly<Record<string, string>>): boolean {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === "authorization" || lower === "x-api-key") return true;
  }
  return false;
}

export function resolveSelectedUpstreamConfig(options: {
  readonly model: string;
  readonly hostAgentDir?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly upstream?: ExplicitUpstreamConfig;
}): ResolvedUpstreamConfig {
  const slashIdx = options.model.indexOf("/");
  if (slashIdx <= 0 || slashIdx === options.model.length - 1) {
    throw new Error(`Expected --model in "<provider>/<model>" format, got "${options.model}"`);
  }
  const providerId = options.model.slice(0, slashIdx);
  const modelId = options.model.slice(slashIdx + 1);
  const env = options.env ?? process.env;

  const explicitBaseUrl = options.upstream?.baseUrl ?? env.TDD_PILOT_UPSTREAM_BASE_URL;
  if (explicitBaseUrl) {
    const parsedUrl = new URL(explicitBaseUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`Unsupported upstream protocol: ${parsedUrl.protocol}`);
    }
    const api = options.upstream?.api ?? env.TDD_PILOT_UPSTREAM_API ?? "openai-completions";
    const apiKey = options.upstream?.apiKey ?? env.TDD_PILOT_UPSTREAM_API_KEY;
    const headers = { ...(options.upstream?.headers ?? {}) };
    if (!apiKey && !hasAuthHeader(headers)) {
      throw new Error(
        `Missing API key for explicit upstream "${providerId}/${modelId}" (set TDD_PILOT_UPSTREAM_API_KEY)`,
      );
    }
    return {
      providerId,
      modelId,
      api,
      upstreamOrigin: parsedUrl.origin,
      upstreamBasePath: parsedUrl.pathname.replace(/\/+$/, ""),
      apiKey,
      authHeader: options.upstream?.authHeader ?? api !== "anthropic-messages",
      headers,
      reasoning: true,
      modelMetadata: {},
    };
  }

  const agentDir =
    options.hostAgentDir === undefined
      ? (env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"))
      : options.hostAgentDir;

  const providerCfg =
    agentDir && existsSync(join(agentDir, "models.json"))
      ? asRecord(
          asRecord(
            JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")),
          )?.providers,
        )?.[providerId]
      : undefined;
  const providerRec = asRecord(providerCfg);

  const storedAuthEntry =
    agentDir && existsSync(join(agentDir, "auth.json"))
      ? asRecord(
          asRecord(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")))?.[
            providerId
          ],
        )
      : undefined;

  const builtin = BUILTIN_HTTP_PROVIDERS[providerId];
  const modelList = Array.isArray(providerRec?.models)
    ? (providerRec.models as unknown[])
    : [];
  const modelEntry = modelList.map(asRecord).find((m) => m?.id === modelId);
  const overrideEntry = asRecord(asRecord(providerRec?.modelOverrides)?.[modelId]);

  const rawBaseUrl =
    (typeof modelEntry?.baseUrl === "string" ? modelEntry.baseUrl : undefined) ??
    (typeof providerRec?.baseUrl === "string" ? providerRec.baseUrl : undefined) ??
    builtin?.baseUrl;
  if (!rawBaseUrl) {
    throw new Error(
      `Provider "${providerId}" is not configured for HTTP brokering (selected "${providerId}/${modelId}")`,
    );
  }
  const parsedUrl = new URL(rawBaseUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Unsupported upstream protocol for "${providerId}": ${parsedUrl.protocol}`);
  }

  const api =
    (typeof modelEntry?.api === "string" ? modelEntry.api : undefined) ??
    (typeof providerRec?.api === "string" ? providerRec.api : undefined) ??
    builtin?.api ??
    "openai-completions";

  const storedEnv = (asRecord(storedAuthEntry?.env) ?? {}) as Record<string, string>;
  const mergedEnv: Record<string, string | undefined> = { ...env, ...storedEnv };

  const headers: Record<string, string> = {};
  for (const source of [providerRec?.headers, overrideEntry?.headers, modelEntry?.headers]) {
    const rec = asRecord(source);
    if (!rec) continue;
    for (const [hdrKey, hdrVal] of Object.entries(rec)) {
      if (typeof hdrVal === "string") {
        headers[hdrKey] = resolveConfigTemplate(hdrVal, mergedEnv, `${providerId}.headers.${hdrKey}`);
      }
    }
  }

  let apiKey: string | undefined;
  let authHeader =
    typeof providerRec?.authHeader === "boolean"
      ? providerRec.authHeader
      : (builtin?.authHeader ?? api !== "anthropic-messages");

  if (storedAuthEntry !== undefined) {
    if (storedAuthEntry.type !== "api_key" || typeof storedAuthEntry.key !== "string") {
      throw new Error(
        `Provider "${providerId}" uses non-API-key credentials in auth.json; supply dedicated test credentials via TDD_PILOT_UPSTREAM_BASE_URL and TDD_PILOT_UPSTREAM_API_KEY`,
      );
    }
    apiKey = resolveConfigTemplate(storedAuthEntry.key, mergedEnv, `${providerId}.auth.key`);
  } else if (typeof providerRec?.apiKey === "string") {
    apiKey = resolveConfigTemplate(providerRec.apiKey, mergedEnv, `${providerId}.models.apiKey`);
  } else if (providerId === "anthropic" && mergedEnv.ANTHROPIC_AUTH_TOKEN) {
    apiKey = mergedEnv.ANTHROPIC_AUTH_TOKEN;
    authHeader = true;
  } else if (builtin) {
    apiKey = builtin.envVars.map((name) => mergedEnv[name]).find(Boolean);
  }

  if (!apiKey && !hasAuthHeader(headers)) {
    throw new Error(`No API key available for selected model "${providerId}/${modelId}"`);
  }

  const modelMetadata: Record<string, unknown> = {};
  for (const key of [
    "thinkingLevelMap",
    "compat",
    "contextWindow",
    "maxTokens",
    "input",
    "samplingParams",
    "samplingParamsByThinkingLevel",
  ]) {
    const val = modelEntry?.[key] ?? overrideEntry?.[key];
    if (val !== undefined) modelMetadata[key] = val;
  }
  if (modelMetadata.compat === undefined && providerRec?.compat !== undefined) {
    modelMetadata.compat = providerRec.compat;
  }

  const reasoning =
    typeof modelEntry?.reasoning === "boolean"
      ? modelEntry.reasoning
      : typeof overrideEntry?.reasoning === "boolean"
        ? overrideEntry.reasoning
        : true;

  return {
    providerId,
    modelId,
    api,
    upstreamOrigin: parsedUrl.origin,
    upstreamBasePath: parsedUrl.pathname.replace(/\/+$/, ""),
    apiKey,
    authHeader,
    headers,
    reasoning,
    modelMetadata,
  };
}

function tokensEqualConstantTime(provided: string, expected: string): boolean {
  const digestA = createHash("sha256").update(provided, "utf8").digest();
  const digestB = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

function extractClientToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim()) {
    return xApiKey.trim();
  }
  return null;
}

function readHttpBodyBounded(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      const buf = Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        rejectBody(new Error("Broker request body exceeded limit"));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", rejectBody);
  });
}

function sendJsonError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { message } }));
}

export async function startLoopbackModelBroker(
  upstream: ResolvedUpstreamConfig,
): Promise<LoopbackModelBroker> {
  const brokerToken = randomBytes(24).toString("hex");
  const sockets = new Set<Socket>();

  const server = createServer(async (req, res) => {
    try {
      const providedToken = extractClientToken(req);
      if (!providedToken || !tokensEqualConstantTime(providedToken, brokerToken)) {
        sendJsonError(res, 401, "Invalid or missing broker token");
        return;
      }

      if (req.method !== "POST") {
        sendJsonError(res, 403, "Broker allows POST requests only");
        return;
      }

      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname.includes("..")) {
        sendJsonError(res, 403, "Invalid request path");
        return;
      }
      const basePath = upstream.upstreamBasePath;
      if (basePath !== "" && !reqUrl.pathname.startsWith(`${basePath}/`)) {
        sendJsonError(res, 403, "Request path outside configured provider base path");
        return;
      }
      const suffix =
        basePath === "" ? reqUrl.pathname : reqUrl.pathname.slice(basePath.length);
      if (!ALLOWED_BROKER_SUFFIXES.has(suffix)) {
        sendJsonError(res, 403, `Broker disallows endpoint "${suffix}"`);
        return;
      }

      const rawBody = await readHttpBodyBounded(req, 16 * 1024 * 1024);
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(rawBody.toString("utf8"));
      } catch {
        sendJsonError(res, 400, "Invalid JSON request body");
        return;
      }
      const requestedModel =
        parsedBody && typeof parsedBody === "object"
          ? (parsedBody as { model?: unknown }).model
          : undefined;
      if (requestedModel !== upstream.modelId) {
        sendJsonError(
          res,
          403,
          `Broker restricts requests to model "${upstream.modelId}"`,
        );
        return;
      }

      const outboundHeaders: Record<string, string> = {};
      for (const passHeader of [
        "content-type",
        "accept",
        "anthropic-version",
        "anthropic-beta",
        "openai-beta",
      ]) {
        const val = req.headers[passHeader];
        if (typeof val === "string" && val.length > 0) {
          outboundHeaders[passHeader] = val;
        }
      }
      if (upstream.apiKey && !hasAuthHeader(upstream.headers)) {
        if (upstream.authHeader) {
          outboundHeaders.authorization = `Bearer ${upstream.apiKey}`;
        } else {
          outboundHeaders["x-api-key"] = upstream.apiKey;
        }
      }
      for (const [k, v] of Object.entries(upstream.headers)) {
        outboundHeaders[k] = v;
      }

      const abortController = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abortController.abort();
      });

      const upstreamRes = await fetch(
        `${upstream.upstreamOrigin}${reqUrl.pathname}${reqUrl.search}`,
        {
          method: "POST",
          headers: outboundHeaders,
          body: new Uint8Array(rawBody),
          signal: abortController.signal,
        },
      );

      const responseHeaders: Record<string, string> = {};
      for (const hdr of ["content-type", "cache-control", "x-request-id", "retry-after"]) {
        const val = upstreamRes.headers.get(hdr);
        if (val !== null) responseHeaders[hdr] = val;
      }
      res.writeHead(upstreamRes.status, responseHeaders);
      res.flushHeaders();

      if (upstreamRes.body) {
        for await (const chunk of upstreamRes.body) {
          res.write(Buffer.from(chunk));
        }
      }
      res.end();
    } catch {
      if (!res.headersSent) {
        sendJsonError(res, 502, "Broker upstream request failed");
      } else {
        res.end();
      }
    }
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const port = (server.address() as AddressInfo).port;
  const childBaseUrl = `http://127.0.0.1:${port}${upstream.upstreamBasePath}`;

  return {
    childBaseUrl,
    brokerToken,
    async close(): Promise<void> {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

function spawnChildAsync(
  bin: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  },
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveProc, rejectProc) => {
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(Buffer.from(chunk)));
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      killTimer.unref();
    }, options.timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      rejectProc(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolveProc({
        status: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

export async function runIsolatedCase(options: {
  readonly caseName: CaseName;
  readonly model: string;
  readonly thinking: string;
  readonly keepTemp: boolean;
  readonly hostAgentDir?: string | null;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly upstream?: ExplicitUpstreamConfig;
  readonly tempParentDir?: string;
}): Promise<CaseReport> {
  const realPi = resolveBinary("pi");
  const realNode = resolveBinary("node");
  const bunLookup = spawnSync("/usr/bin/which", ["bun"], { encoding: "utf8" });
  const realBun =
    bunLookup.status === 0 && bunLookup.stdout.trim()
      ? realpathSync(bunLookup.stdout.trim())
      : null;

  const resolvedUpstream = resolveSelectedUpstreamConfig({
    model: options.model,
    hostAgentDir: options.hostAgentDir,
    env: options.hostEnv,
    upstream: options.upstream,
  });

  const parentTmp = options.tempParentDir ?? tmpdir();
  const tempRoot = realpathSync(
    mkdtempSync(join(parentTmp, `tdd-pilot-${options.caseName}-`)),
  );
  const homeDir = join(tempRoot, "home");
  const agentDir = join(tempRoot, "agent");
  const harnessDir = join(tempRoot, "harness");
  const workDir = join(tempRoot, "work");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(harnessDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const broker = await startLoopbackModelBroker(resolvedUpstream);
  try {
    writeFileSync(
      join(agentDir, "settings.json"),
      '{"enableAnalytics":false,"enableInstallTelemetry":false}\n',
      "utf8",
    );
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify(
        {
          providers: {
            [resolvedUpstream.providerId]: {
              baseUrl: broker.childBaseUrl,
              api: resolvedUpstream.api,
              apiKey: `$${BROKER_TOKEN_ENV}`,
              authHeader: true,
              models: [
                {
                  id: resolvedUpstream.modelId,
                  reasoning: resolvedUpstream.reasoning,
                  ...resolvedUpstream.modelMetadata,
                },
              ],
            },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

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

    const hostEnv = options.hostEnv ?? process.env;
    const basePath = hostEnv.PATH ?? "/usr/bin:/bin";
    const env: NodeJS.ProcessEnv = {
      HOME: homeDir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
      [BROKER_TOKEN_ENV]: broker.brokerToken,
      PATH: `${shimBinDir}:${basePath}`,
      TERM: hostEnv.TERM ?? "dumb",
      LANG: hostEnv.LANG ?? "en_US.UTF-8",
      TMPDIR: tempRoot,
    };

    const startedMs = Date.now();
    const proc = await spawnChildAsync(realPi, command.slice(1), {
      cwd: workDir,
      env,
      timeoutMs: 240_000,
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
      proc.stdout,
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
      stopReason !== "error" &&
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
      ...(options.keepTemp ? { tempDir: tempRoot } : {}),
    };
  } finally {
    await broker.close();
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
  readonly upstream?: ExplicitUpstreamConfig;
} {
  let selectedCase = "all";
  let model = detectDefaultModel();
  let thinking = "medium";
  let keepTemp = false;
  let upstreamBaseUrl: string | undefined;
  let upstreamApi: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--case" && argv[i + 1]) {
      selectedCase = argv[++i] ?? "all";
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[++i] ?? model;
    } else if (arg === "--thinking" && argv[i + 1]) {
      thinking = argv[++i] ?? thinking;
    } else if (arg === "--upstream-base-url" && argv[i + 1]) {
      upstreamBaseUrl = argv[++i];
    } else if (arg === "--upstream-api" && argv[i + 1]) {
      upstreamApi = argv[++i];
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
  const upstream: ExplicitUpstreamConfig | undefined = upstreamBaseUrl
    ? {
        baseUrl: upstreamBaseUrl,
        apiKey: process.env.TDD_PILOT_UPSTREAM_API_KEY ?? "",
        api: upstreamApi,
      }
    : undefined;
  return { cases, model, thinking, keepTemp, upstream };
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const beforeHost = captureHostSnapshot();
  const reports: CaseReport[] = [];

  for (const caseName of cli.cases) {
    const report = await runIsolatedCase({
      caseName,
      model: cli.model,
      thinking: cli.thinking,
      keepTemp: cli.keepTemp,
      upstream: cli.upstream,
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
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
