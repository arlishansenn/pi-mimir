import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import pstack from "../extensions/pstack/index.js";
import {
  hasEnglishPrOptOut,
  inspectPrBashCommand,
  isChinesePrBody,
} from "../extensions/pstack/pr-language-guard.js";

const ZH_PR_BODY = [
  "## 变更背景",
  "",
  "修复 `poteto-mode` 下 PR 描述误输出为英文的问题，并在 `extensions/pstack/` 中加入结构化 `tool_call` 门禁。",
  "",
  "## 验证结果",
  "",
  "```bash",
  "bun test --path-ignore-patterns '**/statechart/**'",
  "```",
  "",
  "参考链接 https://github.com/example/repo/pull/123",
].join("\n");

const EN_PR_BODY = [
  "## Why",
  "",
  "Fixes the issue where pull request bodies leaked in English instead of following the operator default language.",
  "",
  "## What changed",
  "",
  "- Added a structural tool_call guard in extensions/pstack/pr-language-guard.ts.",
  "- Updated skills and README documentation.",
].join("\n");

type ToolHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

function loadExtensionWithConfig(configJson?: string): {
  events: Map<string, unknown>;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "pstack-pr-lang-"));
  if (configJson !== undefined) {
    mkdirSync(join(dir, "pstack"), { recursive: true });
    writeFileSync(join(dir, "pstack", "config.json"), configJson, "utf8");
  }
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const events = new Map<string, unknown>();
  const pi = {
    getActiveTools: () => [],
    on(eventName: string, handler: unknown) {
      events.set(eventName, handler);
    },
    events: {
      on(_channel: string, _handler: unknown) {
        return () => {};
      },
    },
    registerCommand() {},
  } as unknown as ExtensionAPI;

  try {
    pstack(pi);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }

  return {
    events,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("isChinesePrBody", () => {
  it("accepts Chinese PR bodies with technical terms, code blocks, and URLs", () => {
    assert.equal(isChinesePrBody(ZH_PR_BODY), true);
  });

  it("rejects pure English PR bodies and empty bodies", () => {
    assert.equal(isChinesePrBody(EN_PR_BODY), false);
    assert.equal(isChinesePrBody(""), false);
  });

  it("rejects an English body with 12 stray Han characters when ratio is below 0.2", () => {
    const mostlyEnglish = [
      "## Summary",
      "This pull request refactors the authentication middleware, adds structured logging across every request handler,",
      "updates integration tests for session refresh flows, removes deprecated configuration flags, improves timeout",
      "handling under concurrent retries, documents migration notes for downstream consumers, and cleans up helper",
      "modules across the repository without altering external API contracts.",
      "附注：仅十二个中文汉字测试。",
    ].join("\n");
    assert.equal(isChinesePrBody(mostlyEnglish), false);
  });

  it("accepts a short valid Chinese PR body", () => {
    assert.equal(isChinesePrBody("## 变更\n\n修复 PR 描述语言校验逻辑。"), true);
  });

  it("ignores Han characters inside fenced code blocks and HTML comments", () => {
    const hiddenHan = [
      "<!-- 这里有很多中文注释不应该算作正文内容 -->",
      "```ts",
      "// 这里也有很多中文注释不应该算作正文内容",
      "const msg = '中文字符串不应该绕过检查';",
      "```",
      "This PR body itself is completely written in English prose.",
    ].join("\n");
    assert.equal(isChinesePrBody(hiddenHan), false);
  });
});

describe("hasEnglishPrOptOut", () => {
  it("recognizes shell env opt-out and body opt-out markers", () => {
    assert.equal(hasEnglishPrOptOut('PI_ALLOW_ENGLISH_PR=1 gh pr create --body "en"', "en"), true);
    assert.equal(hasEnglishPrOptOut('FOO=bar PI_ALLOW_ENGLISH_PR=1 gh pr create --body "en"', "en"), true);
    assert.equal(hasEnglishPrOptOut('export PI_ALLOW_ENGLISH_PR=1 && gh pr create --body "en"', "en"), true);
    assert.equal(hasEnglishPrOptOut('gh pr create --body "x"', "<!-- allow-english-pr -->\nEnglish"), true);
    assert.equal(hasEnglishPrOptOut('gh pr create --body "x"', "<!--  ALLOW-ENGLISH-PR  -->\nEnglish"), true);
    assert.equal(hasEnglishPrOptOut('gh pr create --body "x"', "[allow-english-pr]\nEnglish"), true);
    assert.equal(hasEnglishPrOptOut('gh pr create --body "x"', "[ALLOW-ENGLISH-PR]\nEnglish"), true);
  });

  it("does not falsely match PI_ALLOW_ENGLISH_PR=1 inside quoted body text", () => {
    assert.equal(
      hasEnglishPrOptOut('gh pr create --body "Mention PI_ALLOW_ENGLISH_PR=1 in docs"', "Mention PI_ALLOW_ENGLISH_PR=1 in docs"),
      false,
    );
  });
});

describe("inspectPrBashCommand", () => {
  it("blocks English PR bodies across inline, heredoc, piped, file, edit, origin, and --fill forms", () => {
    const dir = mkdtempSync(join(tmpdir(), "pstack-pr-body-en-"));
    const enFile = join(dir, "body-en.md");
    writeFileSync(enFile, EN_PR_BODY, "utf8");

    try {
      const blockedCommands = [
        `gh pr create --title "feat: x" --body "${EN_PR_BODY.replace(/"/g, '\\"')}"`,
        `gh pr create --title 'feat: x' -b 'This PR fixes the timeout regression in the worker queue.'`,
        `gh pr create --title "feat: x" --body="This PR fixes the timeout regression in the worker queue."`,
        `gh pr create --title "feat: x" --body "$(cat <<'EOF'\n## Why\nFixes timeout (see issue 42) and retries).\nEOF\n)"`,
        `gh pr create --title "feat: x" --body-file - <<'EOF'\n${EN_PR_BODY}\nEOF`,
        `gh pr create --title "feat: x" -F - <<-EOF\n\t## Why\n\tFixes the English PR body leak.\n\tEOF`,
        `cat <<'EOF' | gh pr create --title "feat: x" --body-file -\n${EN_PR_BODY}\nEOF`,
        `cat <<'EOF' > /tmp/pstack-test-body.md && gh pr create --title "feat: x" --body-file /tmp/pstack-test-body.md\n${EN_PR_BODY}\nEOF`,
        `cat > /tmp/pstack-test-body-2.md <<'EOF'\n${EN_PR_BODY}\nEOF\ngh pr create --title "feat: x" --body-file /tmp/pstack-test-body-2.md`,
        `printf 'This PR updates the retry policy for HTTP clients.\\n' > /tmp/pstack-printf-body.md && gh pr create --body-file /tmp/pstack-printf-body.md`,
        `gh pr create --title "feat: x" --body-file "${enFile}"`,
        `gh pr create --title "feat: x" --body-file body-en.md`,
        `origin pr create --status open --title "feat: x" --body "This PR adds a new worker guard."`,
        `gh pr edit 12 --body "Updated PR description written entirely in English."`,
        `origin pr edit 12 --body "Updated PR description written entirely in English."`,
        `gh pr create --fill`,
        `gh pr create --fill-first`,
        `gh pr create --fill-verbose`,
        `FOO=bar gh pr create --title "feat: x" --body "English PR body with unrelated env assignment."`,
        `if true; then gh pr create --title "feat: x" --body "English PR body inside conditional."; fi`,
        `echo PI_ALLOW_ENGLISH_PR=1 && gh pr create --title "feat: x" --body "English PR body after echo."`,
        `url=$(gh pr create --title "feat: x" --body "English PR body inside command substitution.")`,
      ];

      for (const cmd of blockedCommands) {
        const result = inspectPrBashCommand(cmd, dir);
        assert.equal(result?.block, true, `expected command to be blocked: ${cmd}`);
        assert.ok(result?.reason.includes("PI_ALLOW_ENGLISH_PR=1"), `expected opt-out hint in reason for: ${cmd}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows Chinese PR bodies across all matching command forms", () => {
    const dir = mkdtempSync(join(tmpdir(), "pstack-pr-body-zh-"));
    const zhFile = join(dir, "body-zh.md");
    writeFileSync(zhFile, ZH_PR_BODY, "utf8");

    try {
      const allowedCommands = [
        `gh pr create --title "feat: x" --body "${ZH_PR_BODY.replace(/"/g, '\\"')}"`,
        `gh pr create --title 'feat: x' -b '修复 PR 描述默认语言校验，避免输出英文正文。'`,
        `gh pr create --title "feat: x" --body "$(cat <<'EOF'\n${ZH_PR_BODY}\nEOF\n)"`,
        `gh pr create --title "feat: x" --body-file - <<'EOF'\n${ZH_PR_BODY}\nEOF`,
        `cat <<'EOF' | gh pr create --title "feat: x" --body-file -\n${ZH_PR_BODY}\nEOF`,
        `cat <<'EOF' > /tmp/pstack-test-zh.md && gh pr create --title "feat: x" --body-file /tmp/pstack-test-zh.md\n${ZH_PR_BODY}\nEOF`,
        `gh pr create --title "feat: x" --body-file "${zhFile}"`,
        `gh pr create --title "feat: x" --body-file body-zh.md`,
        `origin pr create --status open --title "feat: x" --body "修复 PR 描述语言守卫并补充单元测试。"`,
        `gh pr edit 12 --body "更新 PR 说明：补充边界测试并修复文件路径解析。"`,
      ];

      for (const cmd of allowedCommands) {
        const result = inspectPrBashCommand(cmd, dir);
        assert.equal(result, undefined, `expected Chinese PR command to pass: ${cmd}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows non-PR commands and metadata-only edits without false positives", () => {
    const allowedCommands = [
      'echo "gh pr create --body en"',
      'grep "gh pr create" extensions/pstack/index.ts',
      'git commit -m "fix gh pr create language guard"',
      "gh pr merge 1",
      "gh pr view 12",
      "gh pr edit 12 --base main",
      "gh pr edit 12 --add-label bug",
      'gh pr edit 12 --title "feat(pstack): enforce zh PR body"',
      "gh pr create --web",
    ];

    for (const cmd of allowedCommands) {
      assert.equal(inspectPrBashCommand(cmd), undefined, `expected non-matching command to pass: ${cmd}`);
    }
  });

  it("allows explicit English opt-outs", () => {
    const optOutCommands = [
      `PI_ALLOW_ENGLISH_PR=1 gh pr create --title "feat: x" --body "${EN_PR_BODY}"`,
      `FOO=1 PI_ALLOW_ENGLISH_PR=1 gh pr create --fill`,
      `export PI_ALLOW_ENGLISH_PR=1 && gh pr create --body "Upstream OSS pull request description."`,
      `gh pr create --title "feat: x" --body "<!-- allow-english-pr -->\n${EN_PR_BODY}"`,
      `gh pr create --title "feat: x" --body "[allow-english-pr]\n${EN_PR_BODY}"`,
      `cat <<'EOF' > /tmp/pstack-optout.md && gh pr create --body-file /tmp/pstack-optout.md\n<!-- allow-english-pr -->\n${EN_PR_BODY}\nEOF`,
    ];

    for (const cmd of optOutCommands) {
      assert.equal(inspectPrBashCommand(cmd), undefined, `expected opt-out command to pass: ${cmd}`);
    }
  });

  it("fails open when --body-file points to a nonexistent file", () => {
    assert.equal(
      inspectPrBashCommand("gh pr create --title 'feat: x' --body-file /tmp/definitely-missing-pstack-pr-body-file.md"),
      undefined,
    );
  });
});

describe("pstack extension PR language guard integration", () => {
  it("enforces Chinese PR bodies even when confirmExternalActions is false, while leaving git push and gh pr merge unblocked", async () => {
    const { events, cleanup } = loadExtensionWithConfig('{"confirmExternalActions":false}');
    try {
      const gate = events.get("tool_call") as ToolHandler | undefined;
      assert.ok(gate, "tool_call handler must stay registered when enforceChinesePrBody is enabled");

      assert.equal(
        await gate({ toolName: "bash", input: { command: "git push" } }, { hasUI: false }),
        undefined,
        "git push must not be blocked when confirmExternalActions is false",
      );
      assert.equal(
        await gate({ toolName: "bash", input: { command: "gh pr merge 1" } }, { hasUI: false }),
        undefined,
        "gh pr merge must not be blocked when confirmExternalActions is false",
      );

      const enResult = (await gate(
        { toolName: "bash", input: { command: 'gh pr create --title "feat: x" --body "This PR fixes the bug."' } },
        { hasUI: false },
      )) as { block?: boolean; reason?: string } | undefined;
      assert.equal(enResult?.block, true, "English gh pr create must be blocked");

      const zhResult = await gate(
        { toolName: "bash", input: { command: 'gh pr create --title "feat: x" --body "修复 PR 描述语言检查并补充完整单元测试。"' } },
        { hasUI: false },
      );
      assert.equal(zhResult, undefined, "Chinese gh pr create must pass");
    } finally {
      cleanup();
    }
  });

  it("unregisters tool_call completely when both confirmExternalActions and enforceChinesePrBody are false", () => {
    const { events, cleanup } = loadExtensionWithConfig(
      '{"confirmExternalActions":false,"enforceChinesePrBody":false}',
    );
    try {
      assert.equal(events.has("tool_call"), false, "no tool_call handler should be registered when both guards are disabled");
    } finally {
      cleanup();
    }
  });
});
