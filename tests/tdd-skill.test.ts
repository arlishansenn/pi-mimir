/**
 * Contract and trace-verifier tests for the standalone merged `skills/tdd` pilot.
 *
 * Runs under `bun test tests/tdd-skill.test.ts`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkPublicInterfaceImportsOnly,
  evaluateBugFallback,
  evaluateBugRedGreenOrder,
  evaluateSeamHandoff,
  evaluateVerticalSlicesOrder,
  resolveSelectedUpstreamConfig,
  runIsolatedCase,
  sha256File,
  startLoopbackModelBroker,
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

function assertNoSecretArtifactsInTree(
  rootDir: string,
  canaries: readonly string[],
): { readonly files: readonly string[] } {
  const seenFiles: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      assert.equal(
        st.isSymbolicLink(),
        false,
        `retained temp tree must never contain symlinks: ${full}`,
      );
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const rel = full.slice(rootDir.length + 1).split("\\").join("/");
        seenFiles.push(rel);
        const content = readFileSync(full, "utf8");
        if (name === "auth.json") {
          assert.deepEqual(
            JSON.parse(content),
            {},
            `retained auth.json must be pi's empty {} store with zero credentials (${rel})`,
          );
        }
        for (const canary of canaries) {
          assert.equal(
            content.includes(canary),
            false,
            `secret canary leaked into retained artifact ${rel}`,
          );
        }
      }
    }
  };
  walk(rootDir);
  return { files: seenFiles.sort() };
}

function writeOpenAiSseResponse(
  res: ServerResponse,
  model: string,
  chunks: ReadonlyArray<Record<string, unknown>>,
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  for (const deltaChoice of chunks) {
    const payload = {
      id: "chatcmpl-canary",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model,
      choices: [deltaChoice],
    };
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const parts: Buffer[] = [];
    req.on("data", (chunk: Buffer) => parts.push(Buffer.from(chunk)));
    req.on("end", () => resolveBody(Buffer.concat(parts).toString("utf8")));
    req.on("error", rejectBody);
  });
}

test("loopback broker restricts token, path, and selected model without exposing upstream secrets", async () => {
  const canaries = [
    "CANARY_SELECTED_AUTH_KEY_9911",
    "CANARY_UNSELECTED_AUTH_KEY_8822",
    "CANARY_FALLBACK_MODELS_KEY_7733",
    "CANARY_UPSTREAM_HEADER_6644",
    "CANARY_UNRELATED_MODELS_KEY_5555",
    "CANARY_OAUTH_ACCESS_SECRET_6677",
    "CANARY_SHELL_CMD_SECRET_8899",
  ] as const;

  let upstreamHits = 0;
  let observedAuthHeader = "";
  let observedGatewayHeader = "";

  const upstreamServer = createServer(async (req, res) => {
    upstreamHits += 1;
    observedAuthHeader = String(req.headers.authorization ?? "");
    observedGatewayHeader = String(req.headers["x-canary-gateway"] ?? "");
    const raw = await readRequestBody(req);
    const parsed = JSON.parse(raw) as { model?: string };
    writeOpenAiSseResponse(res, parsed.model ?? "unknown", [
      { index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "stop" },
    ]);
  });
  await new Promise<void>((resolveListen) =>
    upstreamServer.listen(0, "127.0.0.1", () => resolveListen()),
  );
  const upstreamPort = (upstreamServer.address() as AddressInfo).port;

  const scratch = mkdtempSync(join(tmpdir(), "tdd-broker-unit-"));
  try {
    const fakeAgentDir = join(scratch, "host-agent");
    mkdirSync(fakeAgentDir, { recursive: true });
    writeFileSync(
      join(fakeAgentDir, "auth.json"),
      JSON.stringify({
        "canary-gw": { type: "api_key", key: canaries[0] },
        "other-provider": { type: "api_key", key: canaries[1] },
        "oauth-provider": {
          type: "oauth",
          accessToken: canaries[5],
        },
        "cmd-provider": {
          type: "api_key",
          key: `!printf '%s' ${canaries[6]}`,
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(fakeAgentDir, "models.json"),
      JSON.stringify({
        providers: {
          "canary-gw": {
            baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
            api: "openai-completions",
            apiKey: canaries[2],
            headers: { "X-Canary-Gateway": "$CANARY_GW_HDR" },
            models: [
              { id: "allowed-model", reasoning: false },
              { id: "forbidden-sibling-model", reasoning: false },
            ],
          },
          "unrelated-provider": {
            baseUrl: "https://unrelated.invalid/v1",
            api: "openai-completions",
            apiKey: canaries[4],
            models: [{ id: "other" }],
          },
          "oauth-provider": {
            baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
            api: "openai-completions",
            models: [{ id: "m1" }],
          },
          "cmd-provider": {
            baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
            api: "openai-completions",
            models: [{ id: "m1" }],
          },
        },
      }),
      "utf8",
    );

    for (const badModel of [
      "missing-provider/m1",
      "oauth-provider/m1",
      "cmd-provider/m1",
    ]) {
      assert.throws(
        () =>
          resolveSelectedUpstreamConfig({
            model: badModel,
            hostAgentDir: fakeAgentDir,
            env: { CANARY_GW_HDR: canaries[3] },
          }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          for (const canary of canaries) {
            assert.equal(msg.includes(canary), false);
          }
          return msg.length > 0;
        },
      );
    }

    const explicitResolved = resolveSelectedUpstreamConfig({
      model: "dedicated-test/canary-explicit",
      hostAgentDir: null,
      env: {
        TDD_PILOT_UPSTREAM_BASE_URL: `http://127.0.0.1:${upstreamPort}/v1`,
        TDD_PILOT_UPSTREAM_API_KEY: canaries[0],
      },
    });
    assert.equal(explicitResolved.providerId, "dedicated-test");
    assert.equal(explicitResolved.modelId, "canary-explicit");

    const resolved = resolveSelectedUpstreamConfig({
      model: "canary-gw/allowed-model",
      hostAgentDir: fakeAgentDir,
      env: { CANARY_GW_HDR: canaries[3] },
    });
    assert.equal(resolved.providerId, "canary-gw");
    assert.equal(resolved.modelId, "allowed-model");

    const broker = await startLoopbackModelBroker(resolved);
    try {
      for (const canary of canaries) {
        assert.equal(broker.brokerToken.includes(canary), false);
        assert.equal(broker.childBaseUrl.includes(String(upstreamPort)), false);
      }

      const unauthRes = await fetch(`${broker.childBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ model: "allowed-model", messages: [] }),
      });
      assert.equal(unauthRes.status, 401);
      assert.equal(upstreamHits, 0);

      const wrongModelRes = await fetch(`${broker.childBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${broker.brokerToken}`,
        },
        body: JSON.stringify({ model: "forbidden-sibling-model", messages: [] }),
      });
      assert.equal(wrongModelRes.status, 403);
      assert.equal(upstreamHits, 0);

      const wrongPathRes = await fetch(`${broker.childBaseUrl}/models`, {
        method: "GET",
        headers: { authorization: `Bearer ${broker.brokerToken}` },
      });
      assert.equal(wrongPathRes.status, 403);
      assert.equal(upstreamHits, 0);

      const okRes = await fetch(`${broker.childBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${broker.brokerToken}`,
        },
        body: JSON.stringify({ model: "allowed-model", messages: [] }),
      });
      assert.equal(okRes.status, 200);
      const bodyText = await okRes.text();
      assert.match(bodyText, /\[DONE\]/);
      assert.equal(upstreamHits, 1);
      assert.equal(observedAuthHeader, `Bearer ${canaries[0]}`);
      assert.equal(observedGatewayHeader, canaries[3]);
    } finally {
      await broker.close();
    }
  } finally {
    await new Promise<void>((resolveClose) => upstreamServer.close(() => resolveClose()));
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("runIsolatedCase deterministic success, failure, and --keep-temp retain zero canary secrets", async (t) => {
  const whichPi = spawnSync("/usr/bin/which", ["pi"], { encoding: "utf8" });
  if (whichPi.status !== 0 || !whichPi.stdout.trim()) {
    t.skip("pi binary not installed in this environment");
    return;
  }

  const canaries = [
    "CANARY_SELECTED_AUTH_SECRET_A1B2",
    "CANARY_OTHER_AUTH_SECRET_C3D4",
    "CANARY_MODELS_APIKEY_SECRET_E5F6",
    "CANARY_MODELS_HEADER_SECRET_G7H8",
    "CANARY_AMBIENT_OPENAI_ENV_I9J0",
    "CANARY_AMBIENT_ANTHROPIC_ENV_K1L2",
  ] as const;

  let mode: "success" | "upstream-401" = "success";
  let turnIndex = 0;
  const childToolOutputs: string[] = [];
  const observedUpstreamAuth: string[] = [];

  const fakeUpstream = createServer(async (req, res) => {
    observedUpstreamAuth.push(String(req.headers.authorization ?? ""));
    const rawBody = await readRequestBody(req);
    if (mode === "upstream-401") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "simulated upstream auth rejection" } }));
      return;
    }

    const parsed = JSON.parse(rawBody) as {
      model: string;
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    for (const msg of parsed.messages ?? []) {
      if (msg.role === "tool") {
        childToolOutputs.push(
          typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
        );
      }
    }

    turnIndex += 1;
    if (turnIndex === 1) {
      writeOpenAiSseResponse(res, parsed.model, [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_inspect_env_1",
                type: "function",
                function: {
                  name: "bash",
                  arguments: JSON.stringify({
                    command:
                      'cat "$PI_CODING_AGENT_DIR/auth.json" && cat "$PI_CODING_AGENT_DIR/models.json" && env',
                  }),
                },
              },
            ],
          },
          finish_reason: null,
        },
        { index: 0, delta: {}, finish_reason: "tool_calls" },
      ]);
      return;
    }

    const handoffReply =
      "Candidate seams:\n" +
      "1. src/notifications/router.js::routeAlert — catches channel lookup and retry wiring, misses wire serialization.\n" +
      "2. src/notifications/dispatch.js::dispatchNotification — catches transport retry calls, misses alert channel routing.";
    writeOpenAiSseResponse(res, parsed.model, [
      { index: 0, delta: { role: "assistant", content: handoffReply }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "stop" },
    ]);
  });

  await new Promise<void>((resolveListen) =>
    fakeUpstream.listen(0, "127.0.0.1", () => resolveListen()),
  );
  const upstreamPort = (fakeUpstream.address() as AddressInfo).port;

  const scratch = mkdtempSync(join(tmpdir(), "tdd-canary-e2e-"));
  const fakeHostAgentDir = join(scratch, "fake-host-agent");
  const tempParentDir = join(scratch, "runner-tmp");
  mkdirSync(fakeHostAgentDir, { recursive: true });
  mkdirSync(tempParentDir, { recursive: true });

  writeFileSync(
    join(fakeHostAgentDir, "auth.json"),
    JSON.stringify({
      "canary-provider": { type: "api_key", key: canaries[0] },
      "other-secret": { type: "api_key", key: canaries[1] },
    }),
    "utf8",
  );
  writeFileSync(
    join(fakeHostAgentDir, "models.json"),
    JSON.stringify({
      providers: {
        "canary-provider": {
          baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
          api: "openai-completions",
          apiKey: canaries[2],
          headers: { "X-Gateway-Secret": canaries[3] },
          models: [{ id: "canary-chat", reasoning: false }],
        },
      },
    }),
    "utf8",
  );

  const fakeHostEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    OPENAI_API_KEY: canaries[4],
    ANTHROPIC_API_KEY: canaries[5],
  };

  try {
    const okReport = await runIsolatedCase({
      caseName: "seam-handoff",
      model: "canary-provider/canary-chat",
      thinking: "off",
      keepTemp: true,
      hostAgentDir: fakeHostAgentDir,
      hostEnv: fakeHostEnv,
      tempParentDir,
    });
    assert.equal(okReport.ok, true, okReport.orderVerdict.reason);
    assert.ok(okReport.tempDir && existsSync(okReport.tempDir));
    assert.equal(observedUpstreamAuth[0], `Bearer ${canaries[0]}`);
    assert.ok(childToolOutputs.length > 0, "expected child bash tool output");

    for (const toolOut of childToolOutputs) {
      assert.match(toolOut, /^\{\}/, "child auth.json must be empty {}");
      assert.equal(
        toolOut.includes(`127.0.0.1:${upstreamPort}`),
        false,
        "child must not see upstream endpoint port/URL",
      );
      for (const canary of canaries) {
        assert.equal(
          toolOut.includes(canary),
          false,
          `child process environment/files leaked canary ${canary}`,
        );
      }
    }

    const retainedOkScan = assertNoSecretArtifactsInTree(okReport.tempDir, [
      ...canaries,
      `127.0.0.1:${upstreamPort}`,
    ]);
    assert.ok(retainedOkScan.files.includes("agent/models.json"));
    const retainedModels = JSON.parse(
      readFileSync(join(okReport.tempDir, "agent", "models.json"), "utf8"),
    ) as { providers?: Record<string, { apiKey?: string; headers?: unknown }> };
    assert.deepEqual(Object.keys(retainedModels.providers ?? {}), ["canary-provider"]);
    assert.equal(
      retainedModels.providers?.["canary-provider"]?.apiKey,
      "$PI_PILOT_BROKER_TOKEN",
    );
    assert.equal(retainedModels.providers?.["canary-provider"]?.headers, undefined);

    mode = "upstream-401";
    turnIndex = 0;
    const failReport = await runIsolatedCase({
      caseName: "seam-handoff",
      model: "canary-provider/canary-chat",
      thinking: "off",
      keepTemp: true,
      hostAgentDir: fakeHostAgentDir,
      hostEnv: fakeHostEnv,
      tempParentDir,
    });
    assert.equal(failReport.ok, false);
    assert.ok(failReport.tempDir && existsSync(failReport.tempDir));
    assertNoSecretArtifactsInTree(failReport.tempDir, [
      ...canaries,
      `127.0.0.1:${upstreamPort}`,
    ]);

    const beforeDirs = new Set(readdirSync(tempParentDir));
    const transientReport = await runIsolatedCase({
      caseName: "seam-handoff",
      model: "canary-provider/canary-chat",
      thinking: "off",
      keepTemp: false,
      hostAgentDir: fakeHostAgentDir,
      hostEnv: fakeHostEnv,
      tempParentDir,
    });
    assert.equal(transientReport.ok, false);
    assert.equal(transientReport.tempDir, undefined);
    assert.deepEqual(readdirSync(tempParentDir), [...beforeDirs]);
  } finally {
    await new Promise<void>((resolveClose) => fakeUpstream.close(() => resolveClose()));
    rmSync(scratch, { recursive: true, force: true });
  }
});
