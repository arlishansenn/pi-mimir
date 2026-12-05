import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import pstack from "../extensions/pstack/index.js";
import { loadPotetoHub } from "../extensions/pstack/mode.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_DIR = join(REPO_ROOT, "skills", "poteto-mode");
const SKILL_FILE = join(SKILL_DIR, "SKILL.md");

function loadExpectedHubBody(): string {
  const raw = readFileSync(SKILL_FILE, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const end = raw.indexOf("\n---", 3);
  assert.notEqual(end, -1, "poteto-mode SKILL.md should have frontmatter");
  return raw.slice(end + 4).trim();
}

const EXPECTED_HUB_BODY = loadExpectedHubBody();
const EXPANDED_SKILL_BLOCK = `<skill name="poteto-mode" location="${SKILL_FILE}">\nReferences are relative to ${SKILL_DIR}.\n\n${EXPECTED_HUB_BODY}\n</skill>`;

interface FakeEntry {
  id: string;
  parentId: string | null;
  type: string;
  customType?: string;
  data?: unknown;
  content?: unknown;
  display?: boolean;
  message?: {
    role: string;
    content: unknown;
    customType?: string;
    isError?: boolean;
  };
  firstKeptEntryId?: string;
  summary?: string;
  targetId?: string;
  replacement?: { content: unknown } | null;
}

interface CommandDef {
  description?: string;
  handler: (args: string, ctx: unknown) => Promise<void> | void;
  getArgumentCompletions?: (prefix: string) => unknown;
}

class FakeSession {
  private entries: FakeEntry[] = [];
  private seq = 0;

  append(entry: Omit<FakeEntry, "id" | "parentId">): string {
    const id = `e${++this.seq}`;
    const parentId = this.entries[this.entries.length - 1]?.id ?? null;
    this.entries.push({ ...entry, id, parentId });
    return id;
  }

  getBranch(): FakeEntry[] {
    return [...this.entries];
  }

  buildContextEntries(): FakeEntry[] {
    const branch = this.getBranch();
    let compactIdx = -1;
    for (let i = 0; i < branch.length; i++) {
      if (branch[i]?.type === "compaction") compactIdx = i;
    }
    if (compactIdx < 0) return branch;
    const compaction = branch[compactIdx]!;
    const kept: FakeEntry[] = [compaction];
    let foundFirstKept = false;
    for (let i = 0; i < compactIdx; i++) {
      const entry = branch[i]!;
      if (entry.id === compaction.firstKeptEntryId) foundFirstKept = true;
      if (foundFirstKept && !(entry.type === "message" && entry.message?.role === "system")) {
        kept.push(entry);
      }
    }
    for (let i = compactIdx + 1; i < branch.length; i++) {
      kept.push(branch[i]!);
    }
    return kept;
  }

  buildSessionProjection(): { messages: Array<{ role: string; content?: unknown; customType?: string; isError?: boolean; summary?: string }> } {
    const active = this.buildContextEntries();
    const edits = new Map<string, FakeEntry>();
    for (const entry of active) {
      if (entry.type === "context_edit" && entry.targetId) edits.set(entry.targetId, entry);
    }
    const messages: Array<{ role: string; content?: unknown; customType?: string; isError?: boolean; summary?: string }> = [];
    for (let i = 0; i < active.length; i++) {
      const entry = active[i]!;
      const edit = edits.get(entry.id);
      if (edit && edit.replacement === null) continue;
      if (entry.type === "compaction" && i === 0) {
        messages.push({ role: "compactionSummary", summary: entry.summary ?? "summary" });
      } else if (entry.type === "message" && entry.message) {
        messages.push(
          edit?.replacement ? { ...entry.message, content: edit.replacement.content } : entry.message,
        );
      } else if (entry.type === "custom_message") {
        messages.push({
          role: "custom",
          customType: entry.customType,
          content: edit?.replacement ? edit.replacement.content : entry.content,
        });
      }
    }
    return { messages };
  }
}

function createHarness(options: {
  hasUI?: boolean;
  session?: FakeSession;
  sessionManagerMode?: "full" | "branchOnly";
  configDir?: string;
} = {}) {
  const session = options.session ?? new FakeSession();
  const hasUI = options.hasUI ?? true;
  const events = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const commands = new Map<string, CommandDef>();
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const sentUserMessages: Array<{ content: unknown; options: unknown }> = [];
  const sentCustomMessages: Array<{ message: unknown; options: unknown }> = [];
  const statusUpdates: Array<{ key: string; value: string | undefined }> = [];
  const notifications: Array<{ text: string; level?: string }> = [];

  const sessionManager = options.sessionManagerMode === "branchOnly"
    ? { getBranch: () => session.getBranch() }
    : {
        getBranch: () => session.getBranch(),
        buildContextEntries: () => session.buildContextEntries(),
        buildSessionProjection: () => session.buildSessionProjection(),
      };

  const ctx = {
    hasUI,
    sessionManager,
    ui: {
      setStatus(key: string, value: string | undefined) {
        statusUpdates.push({ key, value });
      },
      notify(text: string, level?: string) {
        notifications.push({ text, level });
      },
    },
  };

  const pi = {
    getActiveTools: () => [],
    on(eventName: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = events.get(eventName) ?? [];
      list.push(handler);
      events.set(eventName, list);
    },
    events: {
      on(_channel: string, _handler: unknown) {
        return () => {};
      },
    },
    registerCommand(name: string, definition: CommandDef) {
      commands.set(name, definition);
    },
    appendEntry(customType: string, data?: unknown) {
      appendedEntries.push({ customType, data });
      session.append({ type: "custom", customType, data });
    },
    sendUserMessage(content: unknown, opts?: unknown) {
      sentUserMessages.push({ content, options: opts });
    },
    sendMessage(message: unknown, opts?: unknown) {
      sentCustomMessages.push({ message, options: opts });
    },
  } as unknown as ExtensionAPI;

  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const tempDir = options.configDir ?? mkdtempSync(join(tmpdir(), "pstack-mode-test-"));
  process.env.PI_CODING_AGENT_DIR = tempDir;
  try {
    pstack(pi);
  } finally {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    if (!options.configDir) rmSync(tempDir, { recursive: true, force: true });
  }

  async function emit(name: string, event: unknown) {
    const handlers = events.get(name) ?? [];
    let last: unknown;
    for (const handler of handlers) {
      last = await handler(event, ctx);
    }
    return last;
  }

  async function runCommand(name: string, args = "") {
    const cmd = commands.get(name);
    assert.ok(cmd, `command /${name} must be registered`);
    await cmd.handler(args, ctx);
  }

  return {
    session,
    ctx,
    events,
    commands,
    appendedEntries,
    sentUserMessages,
    sentCustomMessages,
    statusUpdates,
    notifications,
    emit,
    runCommand,
  };
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part): part is { type: string; text: string } => typeof part === "object" && part !== null && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

describe("pstack poteto-mode lifecycle", () => {
  it("/skill:poteto-mode is one-shot and leaves sticky mode off when off", async () => {
    const h = createHarness();
    await h.emit("session_start", { reason: "startup" });

    await h.emit("input", { text: "/skill:poteto-mode fix the bug", source: "interactive" });
    assert.equal(h.appendedEntries.length, 0, "one-shot skill must not persist mode entry");
    assert.equal(h.statusUpdates.at(-1)?.value, undefined, "one-shot skill must not set sticky status");

    const turn1 = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: `${EXPANDED_SKILL_BLOCK}\n\nfix the bug`,
      systemPrompt: "base",
    }) as { systemPrompt?: string; message?: unknown } | undefined;
    assert.equal(turn1, undefined, "one-shot skill must not enable sticky prompt/injection");

    h.session.append({ type: "message", message: { role: "user", content: `${EXPANDED_SKILL_BLOCK}\n\nfix the bug` } });
    const turn2 = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "next unrelated question",
      systemPrompt: "base",
    });
    assert.equal(turn2, undefined, "mode must remain off on later turns");
  });

  it("/skill:poteto-mode leaves sticky mode on when already on and does not duplicate the hub", async () => {
    const h = createHarness();
    await h.emit("session_start", { reason: "startup" });
    await h.runCommand("poteto-mode", "on");
    const entriesAfterEnable = h.appendedEntries.length;

    await h.emit("input", { text: "/skill:poteto-mode inspect auth", source: "interactive" });
    assert.equal(h.appendedEntries.length, entriesAfterEnable, "one-shot skill must not append extra mode entries");

    const turn = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: `${EXPANDED_SKILL_BLOCK}\n\ninspect auth`,
      systemPrompt: "base",
    }) as { systemPrompt?: string; message?: unknown } | undefined;
    assert.ok(turn?.systemPrompt?.includes("Poteto Mode"), "sticky mode remains enabled");
    assert.equal(turn?.message, undefined, "must not duplicate hub when current prompt already contains full hub");
  });

  it("bare /poteto-mode and /poteto-mode on enable sticky mode without starting a task", async () => {
    for (const args of ["", "   ", "on", "ON"]) {
      const h = createHarness();
      await h.emit("session_start", { reason: "startup" });

      await h.runCommand("poteto-mode", args);
      assert.equal(h.sentUserMessages.length, 0, `"/poteto-mode ${args}" must not start a task`);
      assert.equal(h.sentCustomMessages.length, 0, `"/poteto-mode ${args}" must not send a custom message`);
      assert.deepEqual(h.appendedEntries.at(-1), { customType: "pstack-mode", data: { enabled: true } });
      assert.equal(h.statusUpdates.at(-1)?.value, "pstack: poteto mode");
      assert.ok(h.notifications.some((n) => /enabled/i.test(n.text)), "must notify enabled");
    }
  });

  it("/poteto-mode <task> enables sticky mode and starts the task without raw /skill prefix", async () => {
    const h = createHarness();
    await h.emit("session_start", { reason: "startup" });

    await h.runCommand("poteto-mode", "fix the retry regression");
    assert.deepEqual(h.appendedEntries.at(-1), { customType: "pstack-mode", data: { enabled: true } });
    assert.equal(h.statusUpdates.at(-1)?.value, "pstack: poteto mode");
    assert.deepEqual(h.sentUserMessages, [
      { content: "fix the retry regression", options: { deliverAs: "followUp" } },
    ]);
  });

  it("tasks starting with on/off/status followed by more words are treated as tasks, not subcommands", async () => {
    for (const task of ["on the login page fix css", "status page returns 500", "off by one error in parser"]) {
      const h = createHarness();
      await h.emit("session_start", { reason: "startup" });

      await h.runCommand("poteto-mode", task);
      assert.deepEqual(h.appendedEntries.at(-1), { customType: "pstack-mode", data: { enabled: true } });
      assert.deepEqual(h.sentUserMessages, [{ content: task, options: { deliverAs: "followUp" } }]);
    }
  });

  it("/poteto-mode status is strictly read-only in both off and on states", async () => {
    const h = createHarness();
    await h.emit("session_start", { reason: "startup" });
    h.statusUpdates.length = 0;

    await h.runCommand("poteto-mode", "status");
    assert.equal(h.appendedEntries.length, 0, "status must not persist entries");
    assert.equal(h.sentUserMessages.length, 0, "status must not start a task");
    assert.equal(h.sentCustomMessages.length, 0, "status must not send custom messages");
    assert.equal(h.statusUpdates.length, 0, "status must not mutate status bar");
    assert.match(h.notifications.at(-1)?.text ?? "", /disabled|off/i);

    await h.runCommand("poteto-mode", "on");
    const entriesBeforeStatus = h.appendedEntries.length;
    const statusCountBefore = h.statusUpdates.length;
    await h.runCommand("poteto-mode", "status");
    assert.equal(h.appendedEntries.length, entriesBeforeStatus, "status must not persist entries when enabled");
    assert.equal(h.sentUserMessages.length, 0, "status must not start a task when enabled");
    assert.equal(h.statusUpdates.length, statusCountBefore, "status must not mutate status bar when enabled");
    assert.match(h.notifications.at(-1)?.text ?? "", /enabled|on/i);
  });

  it("loads the full hub once when effective context lacks it and does not repeat while retained", async () => {
    const h = createHarness();
    await h.emit("session_start", { reason: "startup" });
    await h.runCommand("poteto-mode", "on");

    const turn1 = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "fix the bug",
      systemPrompt: "base",
    }) as { systemPrompt?: string; message?: { customType: string; content: unknown; display: boolean } } | undefined;

    assert.ok(turn1?.message, "first sticky turn must load full hub");
    const hubText = extractMessageText(turn1.message.content);
    assert.ok(hubText.includes(EXPECTED_HUB_BODY), "injected hub must contain full SKILL.md body");
    assert.ok(hubText.includes(`location="${SKILL_FILE}"`), "hub location must point to bundled SKILL.md");
    assert.ok(hubText.includes(`References are relative to ${SKILL_DIR}.`), "hub baseDir must point to bundled skill dir");

    h.session.append({ type: "message", message: { role: "user", content: "fix the bug" } });
    h.session.append({
      type: "custom_message",
      customType: turn1.message.customType,
      content: turn1.message.content,
      display: turn1.message.display,
    });
    h.session.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });

    const turn2 = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "add tests",
      systemPrompt: "base",
    }) as { systemPrompt?: string; message?: unknown } | undefined;

    assert.ok(turn2?.systemPrompt?.includes("Poteto Mode"), "sticky prompt remains active");
    assert.equal(turn2?.message, undefined, "must not repeat full hub when retained in effective context");

    const ctxResult = await h.emit("context", {
      type: "context",
      messages: h.session.buildSessionProjection().messages,
    });
    assert.equal(ctxResult, undefined, "context hook must not touch messages when full hub is already present");
  });

  it("reloads the full hub once after compaction drops it, and does not reload if compaction kept it", async () => {
    const h = createHarness();
    await h.emit("session_start", { reason: "startup" });
    await h.runCommand("poteto-mode", "on");

    // Turn 1 loads hub
    const turn1 = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "step 1",
      systemPrompt: "base",
    }) as { message?: { customType: string; content: unknown; display: boolean } };
    assert.ok(turn1?.message);

    h.session.append({ type: "message", message: { role: "user", content: "step 1" } });
    const hubEntryId = h.session.append({
      type: "custom_message",
      customType: turn1.message.customType,
      content: turn1.message.content,
      display: turn1.message.display,
    });
    const laterUserId = h.session.append({ type: "message", message: { role: "user", content: "step 2" } });

    // Compaction 1: hub entry IS kept (firstKeptEntryId = hubEntryId)
    h.session.append({
      type: "compaction",
      firstKeptEntryId: hubEntryId,
      summary: "compacted earlier chat; poteto-mode was active",
    });

    const afterKeptCompaction = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "step 3",
      systemPrompt: "base",
    }) as { message?: unknown };
    assert.equal(afterKeptCompaction?.message, undefined, "must not duplicate hub when compaction retained it");

    // Compaction 2: hub entry is DROPPED (firstKeptEntryId = laterUserId)
    h.session.append({
      type: "compaction",
      firstKeptEntryId: laterUserId,
      summary: "compacted everything including hub; mentions poteto-mode only in summary",
    });

    const afterDroppedCompaction = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "step 4",
      systemPrompt: "base",
    }) as { message?: { customType: string; content: unknown; display: boolean } };
    assert.ok(afterDroppedCompaction?.message, "must reload full hub once after compaction drops it");
    assert.ok(extractMessageText(afterDroppedCompaction.message.content).includes(EXPECTED_HUB_BODY));

    // Persist the reloaded hub, then verify step 5 does NOT reload again
    h.session.append({
      type: "custom_message",
      customType: afterDroppedCompaction.message.customType,
      content: afterDroppedCompaction.message.content,
      display: afterDroppedCompaction.message.display,
    });
    const step5 = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "step 5",
      systemPrompt: "base",
    }) as { message?: unknown };
    assert.equal(step5?.message, undefined, "must not repeat reloaded hub on subsequent turn");
  });

  it("mid-run compaction fallback in context hook inserts hub in a stable prefix without mutating history", async () => {
    const h = createHarness();
    await h.emit("session_start", { reason: "startup" });
    await h.runCommand("poteto-mode", "on");
    const entriesBefore = h.session.getBranch().length;

    const req1Input = [
      { role: "compactionSummary", summary: "earlier work summarized", timestamp: 1000 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "echo_step", arguments: { step: "1" } }],
        timestamp: 1001,
      },
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "echo_step",
        content: [{ type: "text", text: "step 1 ok" }],
        isError: false,
        timestamp: 1002,
      },
    ];
    const req1Snapshot = structuredClone(req1Input);
    const req1Out = await h.emit("context", {
      type: "context",
      messages: req1Input,
    }) as { messages?: Array<{ role: string; content?: unknown; timestamp?: number }> } | undefined;

    assert.ok(req1Out?.messages, "context fallback must inject hub after mid-run compaction");
    assert.deepEqual(req1Input, req1Snapshot, "context hook must not mutate caller input array");
    assert.equal(h.session.getBranch().length, entriesBefore, "context fallback must stay request-local and not persist session entries");
    assert.equal(req1Out.messages.length, req1Input.length + 1);
    assert.equal(req1Out.messages[0]?.role, "compactionSummary");
    assert.equal(req1Out.messages[1]?.role, "custom", "hub must be inserted immediately after compactionSummary, not at tail");
    assert.ok(extractMessageText(req1Out.messages[1]?.content).includes(EXPECTED_HUB_BODY));
    assert.equal(req1Out.messages[2]?.role, "assistant", "tool call must stay directly paired with its toolResult");
    assert.equal(req1Out.messages[3]?.role, "toolResult");

    // Second consecutive request in the same run (after another tool call/result):
    // prefix must remain identical across both requests.
    const req2Input = [
      ...req1Input,
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_2", name: "echo_step", arguments: { step: "2" } }],
        timestamp: 1003,
      },
      {
        role: "toolResult",
        toolCallId: "call_2",
        toolName: "echo_step",
        content: [{ type: "text", text: "step 2 ok" }],
        isError: false,
        timestamp: 1004,
      },
    ];
    const req2Out = await h.emit("context", {
      type: "context",
      messages: req2Input,
    }) as { messages?: Array<{ role: string; content?: unknown; timestamp?: number }> } | undefined;

    assert.ok(req2Out?.messages, "second post-compaction request must also carry request-local hub");
    assert.deepEqual(
      req2Out.messages.slice(0, req1Out.messages.length),
      req1Out.messages,
      "prefix across consecutive post-compaction requests must be identical",
    );
    assert.equal(h.session.getBranch().length, entriesBefore, "second context fallback must remain request-local");

    // Re-running context with the injected messages must not duplicate it
    const secondPass = await h.emit("context", {
      type: "context",
      messages: req1Out.messages,
    });
    assert.equal(secondPass, undefined, "context fallback must not duplicate hub when already present");
  });

  it("context hook places hub after latest compactionSummary or at start without overwriting user messages or splitting tool pairs", async () => {
    const h = createHarness();
    await h.emit("session_start", { reason: "startup" });
    await h.runCommand("poteto-mode", "on");

    // Case 1: compactionSummary followed by a real user message — real user message stays intact
    const withRealUser = [
      { role: "compactionSummary", summary: "summary", timestamp: 2000 },
      { role: "user", content: [{ type: "text", text: "keep my exact prompt" }], timestamp: 2001 },
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "t", arguments: {} }], timestamp: 2002 },
      { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2003 },
    ];
    const resRealUser = await h.emit("context", { type: "context", messages: withRealUser }) as {
      messages?: Array<{ role: string; content?: unknown }>;
    };
    assert.equal(resRealUser?.messages?.[0]?.role, "compactionSummary");
    assert.ok(extractMessageText(resRealUser?.messages?.[1]?.content).includes(EXPECTED_HUB_BODY));
    assert.deepEqual(resRealUser?.messages?.[2], withRealUser[1], "real user message must not be overwritten");
    assert.equal(resRealUser?.messages?.[3]?.role, "assistant");
    assert.equal(resRealUser?.messages?.[4]?.role, "toolResult");

    // Case 2: multiple compactionSummary messages — insert after the latest one
    const multiCompaction = [
      { role: "compactionSummary", summary: "older", timestamp: 100 },
      { role: "user", content: "middle", timestamp: 101 },
      { role: "compactionSummary", summary: "latest", timestamp: 200 },
      { role: "user", content: "recent", timestamp: 201 },
    ];
    const resMulti = await h.emit("context", { type: "context", messages: multiCompaction }) as {
      messages?: Array<{ role: string; content?: unknown }>;
    };
    assert.equal(resMulti?.messages?.[2]?.role, "compactionSummary");
    assert.ok(extractMessageText(resMulti?.messages?.[3]?.content).includes(EXPECTED_HUB_BODY));
    assert.deepEqual(resMulti?.messages?.[4], multiCompaction[3]);

    // Case 3: no compactionSummary — insert at start before real user message (and stable across follow-up)
    const noSummary1 = [
      { role: "user", content: [{ type: "text", text: "first prompt" }], timestamp: 300 },
      { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "t", arguments: {} }], timestamp: 301 },
      { role: "toolResult", toolCallId: "c2", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 302 },
    ];
    const noSummary2 = [
      ...noSummary1,
      { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "t", arguments: {} }], timestamp: 303 },
      { role: "toolResult", toolCallId: "c3", content: [{ type: "text", text: "ok2" }], isError: false, timestamp: 304 },
    ];
    const resNoSum1 = await h.emit("context", { type: "context", messages: noSummary1 }) as {
      messages?: Array<{ role: string; content?: unknown }>;
    };
    const resNoSum2 = await h.emit("context", { type: "context", messages: noSummary2 }) as {
      messages?: Array<{ role: string; content?: unknown }>;
    };
    assert.ok(extractMessageText(resNoSum1?.messages?.[0]?.content).includes(EXPECTED_HUB_BODY));
    assert.deepEqual(resNoSum1?.messages?.[1], noSummary1[0], "real user message must stay intact after leading hub");
    assert.deepEqual(resNoSum2?.messages?.slice(0, resNoSum1?.messages?.length), resNoSum1?.messages);

    // Case 4: defensive — leading system message (non-Pi host) or toolResult right at boundary
    const withLeadingSystem = [
      { role: "system", content: "sys", timestamp: 10 },
      { role: "user", content: "hi", timestamp: 11 },
    ];
    const resSys = await h.emit("context", { type: "context", messages: withLeadingSystem }) as {
      messages?: Array<{ role: string; content?: unknown }>;
    };
    assert.equal(resSys?.messages?.[0]?.role, "system");
    assert.ok(extractMessageText(resSys?.messages?.[1]?.content).includes(EXPECTED_HUB_BODY));

    const boundaryToolResult = [
      { role: "compactionSummary", summary: "s", timestamp: 500 },
      { role: "toolResult", toolCallId: "orphan", content: [{ type: "text", text: "out" }], isError: false, timestamp: 501 },
      { role: "user", content: "next", timestamp: 502 },
    ];
    const resBoundary = await h.emit("context", { type: "context", messages: boundaryToolResult }) as {
      messages?: Array<{ role: string; content?: unknown }>;
    };
    assert.equal(resBoundary?.messages?.[1]?.role, "toolResult", "must not insert hub directly before a toolResult");
    assert.ok(extractMessageText(resBoundary?.messages?.[2]?.content).includes(EXPECTED_HUB_BODY));
  });

  it("/poteto-mode off stops all future restoration including after compaction", async () => {
    const h = createHarness();
    await h.emit("session_start", { reason: "startup" });
    await h.runCommand("poteto-mode", "on");

    const turn1 = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "step 1",
      systemPrompt: "base",
    }) as { message?: { customType: string; content: unknown; display: boolean } };
    assert.ok(turn1?.message);
    h.session.append({
      type: "custom_message",
      customType: turn1.message.customType,
      content: turn1.message.content,
      display: turn1.message.display,
    });
    const afterHubId = h.session.append({ type: "message", message: { role: "user", content: "step 2" } });
    h.session.append({ type: "compaction", firstKeptEntryId: afterHubId, summary: "compacted" });

    await h.runCommand("poteto-mode", "off");
    assert.deepEqual(h.appendedEntries.at(-1), { customType: "pstack-mode", data: { enabled: false } });
    assert.equal(h.statusUpdates.at(-1)?.value, undefined);

    const nextTurn = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "normal turn",
      systemPrompt: "base",
    });
    assert.equal(nextTurn, undefined, "off must stop sticky system prompt and hub restoration");

    const ctxAfterOff = await h.emit("context", {
      type: "context",
      messages: [{ role: "compactionSummary", summary: "compacted" }, { role: "user", content: "normal turn" }],
    });
    assert.equal(ctxAfterOff, undefined, "off must stop context-hook hub restoration");
  });

  it("restores old saved pstack-mode entries and supports hosts exposing only getBranch()", async () => {
    const session = new FakeSession();
    // Legacy saved session state: custom entry pstack-mode { enabled: true }, no hub message
    session.append({ type: "custom", customType: "pstack-mode", data: { enabled: true } });
    const oldUser = session.append({ type: "message", message: { role: "user", content: "old turn" } });
    session.append({ type: "compaction", firstKeptEntryId: oldUser, summary: "old summary" });

    const h = createHarness({ session, sessionManagerMode: "branchOnly" });
    await h.emit("session_start", { reason: "resume" });
    assert.equal(h.statusUpdates.at(-1)?.value, "pstack: poteto mode", "must restore old enabled state");

    const turn = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "resumed turn",
      systemPrompt: "base",
    }) as { message?: { customType: string; content: unknown } };
    assert.ok(turn?.message, "must load full hub once when resuming old saved state without hub");
    assert.ok(extractMessageText(turn.message.content).includes(EXPECTED_HUB_BODY));
  });

  it("recognizes existing full hub from earlier one-shot /skill:poteto-mode or context_edit omission", async () => {
    const session = new FakeSession();
    const skillMsgId = session.append({
      type: "message",
      message: { role: "user", content: `${EXPANDED_SKILL_BLOCK}\n\ninitial task` },
    });

    const h = createHarness({ session });
    await h.emit("session_start", { reason: "startup" });
    await h.runCommand("poteto-mode", "on");

    // Full hub already present from earlier one-shot /skill:poteto-mode -> no duplicate
    const retained = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "follow up",
      systemPrompt: "base",
    }) as { message?: unknown };
    assert.equal(retained?.message, undefined, "must not duplicate hub when one-shot skill message is retained");

    // If context_edit removes that message, effective context lacks hub -> reload once
    session.append({ type: "context_edit", targetId: skillMsgId, replacement: null });
    const afterOmit = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "after context edit",
      systemPrompt: "base",
    }) as { message?: { content: unknown } };
    assert.ok(afterOmit?.message, "must reload hub when context_edit omits prior hub");
    assert.ok(extractMessageText(afterOmit.message.content).includes(EXPECTED_HUB_BODY));
  });

  it("syncs sticky mode state on session_tree navigation", async () => {
    const session = new FakeSession();
    const h = createHarness({ session });
    await h.emit("session_start", { reason: "startup" });
    await h.runCommand("poteto-mode", "on");
    assert.equal(h.statusUpdates.at(-1)?.value, "pstack: poteto mode");

    // Simulate /tree jumping to a branch where mode was disabled
    session.append({ type: "custom", customType: "pstack-mode", data: { enabled: false } });
    await h.emit("session_tree", { newLeafId: "branch-off" });
    assert.equal(h.statusUpdates.at(-1)?.value, undefined, "session_tree must clear status on off branch");

    const turn = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "hello",
      systemPrompt: "base",
    });
    assert.equal(turn, undefined, "session_tree to off branch must disable sticky mode");
  });

  it("preserves external-action guard when config disables or enables it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pstack-mode-guard-"));
    try {
      const enabledHarness = createHarness({ configDir: dir });
      assert.ok(enabledHarness.events.has("tool_call"), "guard registered by default");

      mkdirSync(join(dir, "pstack"), { recursive: true });
      writeFileSync(join(dir, "pstack", "config.json"), '{"confirmExternalActions":false}', "utf8");
      const externalOffHarness = createHarness({ configDir: dir });
      assert.equal(externalOffHarness.events.has("tool_call"), true, "PR language guard stays registered by default");
      assert.equal(
        await externalOffHarness.emit("tool_call", { toolName: "bash", input: { command: "git push" } }),
        undefined,
        "external-action confirmation is disabled when confirmExternalActions is false",
      );
      const prBlocked = await externalOffHarness.emit("tool_call", {
        toolName: "bash",
        input: { command: 'gh pr create --title "feat: x" --body "English PR body only."' },
      }) as { block?: boolean } | undefined;
      assert.equal(prBlocked?.block, true, "English PR body stays blocked when only confirmExternalActions is false");

      writeFileSync(
        join(dir, "pstack", "config.json"),
        '{"confirmExternalActions":false,"enforceChinesePrBody":false}',
        "utf8",
      );
      const allDisabledHarness = createHarness({ configDir: dir });
      assert.equal(allDisabledHarness.events.has("tool_call"), false, "tool_call unregistered when both guards are disabled");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores partial hub snippets, assistant quotes, and errored tool results, but recognizes full read toolResult", async () => {
    const session = new FakeSession();
    session.append({ type: "message", message: { role: "user", content: EXPECTED_HUB_BODY.slice(0, 200) } });
    session.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: EXPECTED_HUB_BODY }] } });
    session.append({
      type: "message",
      message: { role: "toolResult", isError: true, content: [{ type: "text", text: EXPECTED_HUB_BODY }] },
    });

    const h = createHarness({ session });
    await h.emit("session_start", { reason: "startup" });
    await h.runCommand("poteto-mode", "on");

    const missing = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "work",
      systemPrompt: "base",
    }) as { message?: { content: unknown } };
    assert.ok(missing?.message, "partial snippet, assistant text, and errored toolResult must not satisfy full hub");

    session.append({
      type: "message",
      message: { role: "toolResult", isError: false, content: [{ type: "text", text: readFileSync(SKILL_FILE, "utf8") }] },
    });
    const satisfied = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "next",
      systemPrompt: "base",
    }) as { message?: unknown };
    assert.equal(satisfied?.message, undefined, "non-error full SKILL.md toolResult satisfies full hub");
  });

  it("handles custom triggers in before_agent_start, headless commands, and missing SKILL.md safely", async () => {
    const h = createHarness({ hasUI: false });
    await h.emit("session_start", { reason: "startup" });
    await h.runCommand("poteto-mode", "status");
    await h.runCommand("poteto-mode", "on");

    const customMissing = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "custom",
      message: { role: "custom", customType: "other", content: "background finished", display: false, timestamp: 1 },
      systemPrompt: "base",
    }) as { message?: { content: unknown } };
    assert.ok(customMissing?.message, "custom trigger lacking hub must load hub once");

    const customWithHub = await h.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "custom",
      message: { role: "custom", customType: "pstack-poteto-hub", content: EXPANDED_SKILL_BLOCK, display: false, timestamp: 2 },
      systemPrompt: "base",
    }) as { message?: unknown };
    assert.equal(customWithHub?.message, undefined, "custom trigger carrying full hub must not duplicate it");

    await h.runCommand("poteto-mode", "off");
    assert.equal(loadPotetoHub(join(tmpdir(), "nonexistent-pstack-root-for-test")), undefined);
  });

  it("contains no hardcoded user paths in pstack mode sources", () => {
    const modeSrc = readFileSync(join(REPO_ROOT, "extensions", "pstack", "mode.ts"), "utf8");
    const indexSrc = readFileSync(join(REPO_ROOT, "extensions", "pstack", "index.ts"), "utf8");
    const prGuardSrc = readFileSync(join(REPO_ROOT, "extensions", "pstack", "pr-language-guard.ts"), "utf8");
    for (const [name, src] of [["mode.ts", modeSrc], ["index.ts", indexSrc], ["pr-language-guard.ts", prGuardSrc]] as const) {
      assert.equal(/\/Users\/|\/home\/|~\/\.pi\//.test(src), false, `${name} must not hardcode user paths`);
    }
  });
});

function hasPiBinary(): boolean {
  const probe = spawnSync("pi", ["--version"], { stdio: "ignore" });
  return probe.status === 0;
}

describe("pstack poteto-mode real Pi RPC session", { skip: !hasPiBinary() }, () => {
  it("verifies one-shot skill, bare/on no-task, single hub load, post-compaction reload, off, and legacy resume in real pi", async () => {
    const requests: Array<{ messages?: Array<{ role: string; content: unknown }> }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model?: string;
          stream?: boolean;
          messages?: Array<{ role: string; content: unknown }>;
        };
        requests.push({ messages: parsed.messages });
        const replyText = "Acknowledged. ".repeat(40);
        if (parsed.stream !== false) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model ?? "mock-1",
            choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }],
          })}\n\n`);
          res.write(`data: ${JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model ?? "mock-1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion",
            created: 1,
            model: parsed.model ?? "mock-1",
            choices: [{ index: 0, message: { role: "assistant", content: replyText }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          }));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const rootTmp = mkdtempSync(join(tmpdir(), "pstack-real-pi-"));
    const agentDir = join(rootTmp, "agent");
    const sessionDir = join(rootTmp, "sessions");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ compaction: { keepRecentTokens: 200, reserveTokens: 200 } }),
      "utf8",
    );

    const mockProviderFile = join(rootTmp, "mock-provider.ts");
    writeFileSync(
      mockProviderFile,
      `export default function (pi) {
  pi.registerProvider("mock-local", {
    baseUrl: "http://127.0.0.1:${addr.port}/v1",
    apiKey: "mock-key",
    api: "openai-completions",
    models: [{
      id: "mock-1",
      name: "Mock 1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096,
    }],
  });
}
`,
      "utf8",
    );

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, NO_PROXY: "127.0.0.1,localhost" };
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
      delete cleanEnv[key];
    }

    const baseArgs = [
      "--mode", "rpc",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-tools",
      "-e", join(REPO_ROOT, "extensions", "pstack"),
      "-e", mockProviderFile,
      "--skill", join(REPO_ROOT, "skills", "poteto-mode"),
      "--provider", "mock-local",
      "--model", "mock-1",
      "--session-dir", sessionDir,
    ];

    const countHubCopies = (req: { messages?: Array<{ role: string; content: unknown }> } | undefined): number => {
      let count = 0;
      for (const m of req?.messages ?? []) {
        if (m.role === "system" || m.role === "developer") continue;
        const text = extractMessageText(m.content).replace(/\r\n/g, "\n");
        let idx = 0;
        while ((idx = text.indexOf(EXPECTED_HUB_BODY, idx)) !== -1) {
          count++;
          idx += EXPECTED_HUB_BODY.length;
        }
      }
      return count;
    };

    const systemPromptOf = (req: { messages?: Array<{ role: string; content: unknown }> } | undefined): string =>
      (req?.messages ?? [])
        .filter((m) => m.role === "system" || m.role === "developer")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");

    const openRpc = (extraArgs: string[] = []) => {
      const proc = spawn("pi", [...baseArgs, ...extraArgs], { env: cleanEnv, stdio: ["pipe", "pipe", "pipe"] });
      let buf = "";
      let seq = 0;
      const waiters: Array<(rec: Record<string, unknown>) => boolean> = [];
      const uiEvents: Array<Record<string, unknown>> = [];
      proc.stdout.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const rec = JSON.parse(line) as Record<string, unknown>;
          if (rec.type === "extension_ui_request") uiEvents.push(rec);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i]!(rec)) waiters.splice(i, 1);
          }
        }
      });
      const waitFor = (pred: (rec: Record<string, unknown>) => boolean, timeoutMs = 15000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("RPC waitFor timed out")), timeoutMs);
          waiters.push((rec) => {
            if (!pred(rec)) return false;
            clearTimeout(timer);
            resolve(rec);
            return true;
          });
        });
      const send = (cmd: Record<string, unknown>) => {
        const id = `r-${++seq}`;
        const p = waitFor((r) => r.type === "response" && r.id === id);
        proc.stdin.write(`${JSON.stringify({ ...cmd, id })}\n`);
        return p;
      };
      const promptAndWait = async (message: string) => {
        const settled = waitFor((r) => r.type === "agent_settled");
        const res = await send({ type: "prompt", message });
        assert.equal(res.success, true, `prompt failed: ${JSON.stringify(res)}`);
        const disp = (res.data as { disposition?: string } | undefined)?.disposition;
        if (disp === "handled") {
          const ran = await Promise.race([
            settled.then(() => true),
            new Promise<boolean>((r) => setTimeout(() => r(false), 300)),
          ]);
          return { res, ran };
        }
        await settled;
        return { res, ran: true };
      };
      const close = async () => {
        proc.stdin.end();
        await new Promise<void>((resolve) => proc.once("exit", () => resolve()));
      };
      return { send, promptAndWait, uiEvents, close };
    };

    try {
      // 1. One-shot /skill:poteto-mode leaves sticky mode off; /poteto-mode status is read-only
      {
        const rpc = openRpc();
        try {
          const r0 = requests.length;
          await rpc.promptAndWait("/skill:poteto-mode explain alpha");
          assert.equal(requests.length, r0 + 1);
          assert.equal(countHubCopies(requests.at(-1)), 1);
          assert.equal(systemPromptOf(requests.at(-1)).includes("Pstack Poteto Mode is enabled"), false);

          const statusRes = await rpc.promptAndWait("/poteto-mode status");
          assert.equal(statusRes.ran, false);
          assert.equal(requests.length, r0 + 1);
          assert.match(String(rpc.uiEvents.filter((e) => e.method === "notify").at(-1)?.message ?? ""), /disabled/i);

          await rpc.promptAndWait("unrelated question");
          assert.equal(systemPromptOf(requests.at(-1)).includes("Pstack Poteto Mode is enabled"), false);
        } finally {
          await rpc.close();
        }
      }

      // 2. Sticky lifecycle: bare/on no-task -> single load -> no repeat -> real compaction drops hub -> single reload -> off stops future restoration
      {
        const rpc = openRpc();
        try {
          const r0 = requests.length;
          assert.equal((await rpc.promptAndWait("/poteto-mode")).ran, false);
          assert.equal((await rpc.promptAndWait("/poteto-mode on")).ran, false);
          assert.equal(requests.length, r0);

          const readEntries = async () => {
            const st = await rpc.send({ type: "get_state" });
            const sf = (st.data as { sessionFile?: string }).sessionFile;
            assert.ok(sf);
            return readFileSync(sf, "utf8")
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line) as Record<string, unknown>);
          };
          const hubEntryCount = (entries: Array<Record<string, unknown>>) =>
            entries.filter((e) => e.type === "custom_message" && e.customType === "pstack-poteto-hub").length;

          await rpc.promptAndWait("turn 1");
          assert.equal(countHubCopies(requests.at(-1)), 1);
          assert.equal(hubEntryCount(await readEntries()), 1);

          await rpc.promptAndWait(`turn 2 ${"padding ".repeat(80)}`);
          assert.equal(countHubCopies(requests.at(-1)), 1);
          assert.equal(hubEntryCount(await readEntries()), 1);

          await rpc.promptAndWait(`turn 3 ${"filler ".repeat(120)}`);
          assert.equal(countHubCopies(requests.at(-1)), 1);
          assert.equal(hubEntryCount(await readEntries()), 1);

          const c1 = await rpc.send({ type: "compact" });
          assert.equal(c1.success, true);
          const entriesAfterC1 = await readEntries();
          const firstHubIdx = entriesAfterC1.findIndex((e) => e.type === "custom_message" && e.customType === "pstack-poteto-hub");
          const firstKeptIdx = entriesAfterC1.findIndex((e) => e.id === (c1.data as { firstKeptEntryId?: string }).firstKeptEntryId);
          assert.ok(firstHubIdx !== -1 && firstKeptIdx > firstHubIdx, "compaction must drop earlier hub entry");

          await rpc.promptAndWait("turn 4 after compaction");
          assert.equal(countHubCopies(requests.at(-1)), 1);
          assert.equal(hubEntryCount(await readEntries()), 2);

          await rpc.promptAndWait("turn 5 retained");
          assert.equal(countHubCopies(requests.at(-1)), 1);
          assert.equal(hubEntryCount(await readEntries()), 2);

          assert.equal((await rpc.promptAndWait("/poteto-mode off")).ran, false);
          await rpc.promptAndWait(`turn 6 off ${"padding ".repeat(140)}`);
          assert.equal(systemPromptOf(requests.at(-1)).includes("Pstack Poteto Mode is enabled"), false);

          const c2 = await rpc.send({ type: "compact" });
          assert.equal(c2.success, true);
          await rpc.promptAndWait("turn 7 off after compaction");
          assert.equal(countHubCopies(requests.at(-1)), 0);
          assert.equal(hubEntryCount(await readEntries()), 2);
        } finally {
          await rpc.close();
        }
      }

      // 3. Legacy saved session restores sticky mode and loads hub once
      {
        const legacyFile = join(sessionDir, "legacy.jsonl");
        const now = new Date().toISOString();
        const lines = [
          JSON.stringify({ type: "session", version: 3, id: "legacy1234", timestamp: now, cwd: REPO_ROOT }),
          JSON.stringify({ type: "custom", id: "aaaa1111", parentId: null, timestamp: now, customType: "pstack-mode", data: { enabled: true } }),
          JSON.stringify({ type: "message", id: "bbbb2222", parentId: "aaaa1111", timestamp: now, message: { role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 } }),
          JSON.stringify({
            type: "message",
            id: "cccc3333",
            parentId: "bbbb2222",
            timestamp: now,
            message: {
              role: "assistant",
              content: [{ type: "text", text: "old reply" }],
              api: "openai-completions",
              provider: "mock-local",
              model: "mock-1",
              usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "stop",
              timestamp: 2,
            },
          }),
        ];
        writeFileSync(legacyFile, `${lines.join("\n")}\n`, "utf8");

        const rpc = openRpc(["--session", legacyFile]);
        try {
          await rpc.promptAndWait("resumed turn 1");
          assert.equal(systemPromptOf(requests.at(-1)).includes("Pstack Poteto Mode is enabled"), true);
          assert.equal(countHubCopies(requests.at(-1)), 1);

          await rpc.promptAndWait("resumed turn 2");
          assert.equal(countHubCopies(requests.at(-1)), 1);
        } finally {
          await rpc.close();
        }
      }
    } finally {
      server.close();
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("keeps serialized provider request prefix stable across consecutive requests after real mid-run compaction without mutating history", async () => {
    interface SerializedProviderRequest {
      model?: string;
      tools?: unknown[];
      messages?: Array<{
        role: string;
        content?: unknown;
        tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        tool_call_id?: string;
      }>;
    }

    const mainRequests: SerializedProviderRequest[] = [];
    const compactionRequests: SerializedProviderRequest[] = [];

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as SerializedProviderRequest & {
          stream?: boolean;
        };
        const isCompactionSummary = !parsed.tools || parsed.tools.length === 0;

        const sendText = (text: string, promptTokens: number, completionTokens: number) => {
          const usage = {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          };
          if (parsed.stream !== false) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({
              id: "chatcmpl-midrun",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model ?? "mock-midrun-1",
              choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
            })}\n\n`);
            res.write(`data: ${JSON.stringify({
              id: "chatcmpl-midrun",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model ?? "mock-midrun-1",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage,
            })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
          } else {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              id: "chatcmpl-midrun",
              object: "chat.completion",
              created: 1,
              model: parsed.model ?? "mock-midrun-1",
              choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
              usage,
            }));
          }
        };

        const sendToolCall = (
          callId: string,
          step: string,
          promptTokens: number,
          completionTokens: number,
        ) => {
          const usage = {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({
            id: `chatcmpl-${callId}`,
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model ?? "mock-midrun-1",
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [{
                  index: 0,
                  id: callId,
                  type: "function",
                  function: { name: "echo_step", arguments: JSON.stringify({ step }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`);
          res.write(`data: ${JSON.stringify({
            id: `chatcmpl-${callId}`,
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model ?? "mock-midrun-1",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage,
          })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        };

        if (isCompactionSummary) {
          compactionRequests.push(parsed);
          sendText(
            "## Goal\nRun harmless echo steps.\n\n## Progress\n### Done\n- [x] Started step flow.\n\n## Next Steps\n1. Continue remaining echo steps.",
            120,
            40,
          );
          return;
        }

        mainRequests.push(parsed);
        const turnIndex = mainRequests.length;
        if (turnIndex === 1) {
          // Exceed contextWindow (12000) - reserveTokens (2000) = 10000 to trigger real mid-run auto-compaction
          sendToolCall("call_step_1", "1", 11000, 50);
          return;
        }
        if (turnIndex === 2) {
          // First request after mid-run compaction: issue a second harmless tool call (low usage so no second compaction)
          sendToolCall("call_step_2", "2", 600, 40);
          return;
        }
        if (turnIndex === 3) {
          // Second consecutive request after mid-run compaction in the same run: finish the run
          sendText("All harmless tool steps completed.", 700, 30);
          return;
        }
        sendText(`Turn ${turnIndex} done.`, 300, 20);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const rootTmp = mkdtempSync(join(tmpdir(), "pstack-real-pi-midrun-"));
    const agentDir = join(rootTmp, "agent");
    const sessionDir = join(rootTmp, "sessions");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ compaction: { enabled: true, keepRecentTokens: 200, reserveTokens: 2000 } }),
      "utf8",
    );

    const mockExtFile = join(rootTmp, "mock-midrun-ext.ts");
    writeFileSync(
      mockExtFile,
      `export default function (pi) {
  pi.registerProvider("mock-midrun", {
    baseUrl: "http://127.0.0.1:${addr.port}/v1",
    apiKey: "mock-key",
    api: "openai-completions",
    models: [{
      id: "mock-midrun-1",
      name: "Mock Midrun 1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 12000,
      maxTokens: 4096,
    }],
  });
  pi.registerTool({
    name: "echo_step",
    label: "Echo Step",
    description: "Harmless in-memory step echo tool for testing.",
    parameters: {
      type: "object",
      properties: { step: { type: "string" } },
      required: ["step"],
    },
    async execute(_toolCallId, params) {
      const step = String(params?.step ?? "");
      const payload = step === "1"
        ? "step 1 completed " + "padding ".repeat(200)
        : "step " + step + " completed";
      return {
        content: [{ type: "text", text: payload }],
        details: { step },
      };
    },
  });
  pi.on("session_start", () => {
    pi.setActiveTools(["echo_step"]);
  });
}
`,
      "utf8",
    );

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, NO_PROXY: "127.0.0.1,localhost" };
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
      delete cleanEnv[key];
    }

    const args = [
      "--mode", "rpc",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "-e", join(REPO_ROOT, "extensions", "pstack"),
      "-e", mockExtFile,
      "--skill", join(REPO_ROOT, "skills", "poteto-mode"),
      "--provider", "mock-midrun",
      "--model", "mock-midrun-1",
      "--session-dir", sessionDir,
    ];

    const proc = spawn("pi", args, { env: cleanEnv, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    let seq = 0;
    const waiters: Array<(rec: Record<string, unknown>) => boolean> = [];
    const allEvents: Array<Record<string, unknown>> = [];
    proc.stdout.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const rec = JSON.parse(line) as Record<string, unknown>;
        allEvents.push(rec);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!(rec)) waiters.splice(i, 1);
        }
      }
    });
    const waitFor = (pred: (rec: Record<string, unknown>) => boolean, timeoutMs = 15000) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("RPC waitFor timed out")), timeoutMs);
        waiters.push((rec) => {
          if (!pred(rec)) return false;
          clearTimeout(timer);
          resolve(rec);
          return true;
        });
      });
    const send = (cmd: Record<string, unknown>) => {
      const id = `m-${++seq}`;
      const p = waitFor((r) => r.type === "response" && r.id === id);
      proc.stdin.write(`${JSON.stringify({ ...cmd, id })}\n`);
      return p;
    };
    const promptAndWait = async (message: string) => {
      const settled = waitFor((r) => r.type === "agent_settled");
      const res = await send({ type: "prompt", message });
      assert.equal(res.success, true, `prompt failed: ${JSON.stringify(res)}`);
      const disp = (res.data as { disposition?: string } | undefined)?.disposition;
      if (disp === "handled") {
        await Promise.race([settled, new Promise<void>((r) => setTimeout(r, 250))]);
        return;
      }
      await settled;
    };
    const readEntries = async () => {
      const st = await send({ type: "get_state" });
      const sf = (st.data as { sessionFile?: string }).sessionFile;
      assert.ok(sf);
      return readFileSync(sf, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    };
    const hubCopyIndices = (req: SerializedProviderRequest): number[] => {
      const indices: number[] = [];
      for (let i = 0; i < (req.messages?.length ?? 0); i++) {
        const m = req.messages![i]!;
        if (m.role === "system" || m.role === "developer") continue;
        const text = extractMessageText(m.content).replace(/\r\n/g, "\n");
        let pos = 0;
        while ((pos = text.indexOf(EXPECTED_HUB_BODY, pos)) !== -1) {
          indices.push(i);
          pos += EXPECTED_HUB_BODY.length;
        }
      }
      return indices;
    };

    try {
      await promptAndWait("/poteto-mode on");
      assert.equal(mainRequests.length, 0);

      // Single user prompt driving two harmless tool calls with real mid-run auto-compaction between call 1 and call 2
      await promptAndWait("run harmless multi-step tool flow");

      assert.ok(compactionRequests.length >= 1, "real mid-run auto-compaction must fire via loopback summarization");
      const compactionStart = allEvents.find((e) => e.type === "compaction_start");
      const compactionEnd = allEvents.find((e) => e.type === "compaction_end");
      assert.equal(compactionStart?.reason, "threshold", "mid-run compaction must trigger on threshold");
      assert.equal(compactionEnd?.aborted, false, "mid-run compaction must complete without abort");
      assert.equal(compactionEnd?.errorMessage, undefined, `mid-run compaction failed: ${JSON.stringify(compactionEnd)}`);
      assert.ok(compactionEnd?.result, `mid-run compaction must return result: ${JSON.stringify(compactionEnd)}`);
      assert.equal(mainRequests.length, 3, "run must execute 1 pre-compaction + 2 consecutive post-compaction requests");

      const entriesAfterRun1 = await readEntries();
      const firstHubEntryIdx = entriesAfterRun1.findIndex(
        (e) => e.type === "custom_message" && e.customType === "pstack-poteto-hub",
      );
      const compactionEntry = entriesAfterRun1.find((e) => e.type === "compaction");
      assert.ok(compactionEntry, "mid-run compaction must persist a compaction entry");
      const toolResultsAfterRun1 = entriesAfterRun1.filter(
        (e) => e.type === "message" && (e.message as { role?: string } | undefined)?.role === "toolResult",
      );
      assert.equal(toolResultsAfterRun1.length, 2, "run must execute both harmless tool calls");
      for (const tr of toolResultsAfterRun1) {
        assert.equal((tr.message as { isError?: boolean } | undefined)?.isError, false, "harmless echo_step tool calls must succeed");
      }

      const firstKeptIdx = entriesAfterRun1.findIndex((e) => e.id === compactionEntry.firstKeptEntryId);
      assert.ok(
        firstHubEntryIdx !== -1 && firstKeptIdx > firstHubEntryIdx,
        `mid-run compaction must drop earlier persisted hub (firstHubIdx=${firstHubEntryIdx}, firstKeptIdx=${firstKeptIdx}, entries=${JSON.stringify(entriesAfterRun1.map((e) => ({ id: e.id, type: e.type, customType: e.customType, role: (e.message as { role?: string } | undefined)?.role, isError: (e.message as { isError?: boolean } | undefined)?.isError, len: extractMessageText((e.message as { content?: unknown } | undefined)?.content).length, preview: extractMessageText((e.message as { content?: unknown } | undefined)?.content).slice(0, 60) })))})`,
      );

      // Request-local insertion during mid-run must NOT append extra persisted hub entries or alter user history
      const persistedHubsAfterRun1 = entriesAfterRun1.filter(
        (e) => e.type === "custom_message" && e.customType === "pstack-poteto-hub",
      );
      assert.equal(
        persistedHubsAfterRun1.length,
        1,
        "mid-run context fallback is request-local and must not persist additional hub entries mid-run",
      );
      const userEntriesAfterRun1 = entriesAfterRun1.filter(
        (e) => e.type === "message" && (e.message as { role?: string } | undefined)?.role === "user",
      );
      assert.equal(userEntriesAfterRun1.length, 1, "user-visible history must keep exactly the original user message");
      assert.ok(
        extractMessageText((userEntriesAfterRun1[0]?.message as { content?: unknown } | undefined)?.content).includes(
          "run harmless multi-step tool flow",
        ),
        "real user message must remain intact and un-overwritten",
      );

      // Inspect the two consecutive serialized provider requests AFTER mid-run compaction (requests 2 and 3)
      const reqAfter1 = mainRequests[1]!;
      const reqAfter2 = mainRequests[2]!;
      const req1HubIndices = hubCopyIndices(reqAfter1);
      const req2HubIndices = hubCopyIndices(reqAfter2);
      assert.equal(req1HubIndices.length, 1, "first post-compaction request must include exactly one full hub copy");
      assert.equal(req2HubIndices.length, 1, "second post-compaction request must include exactly one full hub copy");

      const compactionSummaryIdx1 = (reqAfter1.messages ?? []).findIndex(
        (m) => m.role === "user" && extractMessageText(m.content).includes("<summary>"),
      );
      assert.ok(compactionSummaryIdx1 >= 0, "post-compaction request must contain compaction summary message");
      assert.equal(
        req1HubIndices[0],
        compactionSummaryIdx1 + 1,
        "hub must be inserted immediately after compactionSummary in a stable prefix, not at tail",
      );
      assert.equal(
        req2HubIndices[0],
        req1HubIndices[0],
        "hub index must stay identical across consecutive post-compaction requests",
      );

      // Tool call / tool result pairs must stay directly adjacent and after the prefix hub
      const assistant1Idx = (reqAfter1.messages ?? []).findIndex(
        (m) => m.role === "assistant" && m.tool_calls?.some((tc) => tc.id === "call_step_1"),
      );
      const tool1Idx = (reqAfter1.messages ?? []).findIndex(
        (m) => m.role === "tool" && m.tool_call_id === "call_step_1",
      );
      assert.ok(assistant1Idx > req1HubIndices[0]!, "kept tool call must follow the stable prefix hub");
      assert.equal(tool1Idx, assistant1Idx + 1, "tool call and tool result must never be split");

      const assistant2Idx = (reqAfter2.messages ?? []).findIndex(
        (m) => m.role === "assistant" && m.tool_calls?.some((tc) => tc.id === "call_step_2"),
      );
      const tool2Idx = (reqAfter2.messages ?? []).findIndex(
        (m) => m.role === "tool" && m.tool_call_id === "call_step_2",
      );
      assert.equal(tool2Idx, assistant2Idx + 1, "second tool call and tool result must stay adjacent");

      // Serialized provider request prefix stability across the two consecutive post-compaction requests
      assert.equal(reqAfter2.model, reqAfter1.model);
      assert.deepEqual(reqAfter2.tools, reqAfter1.tools);
      assert.ok(
        (reqAfter2.messages?.length ?? 0) > (reqAfter1.messages?.length ?? 0),
        "second post-compaction request must extend the first with the second tool call/result",
      );
      assert.deepEqual(
        reqAfter2.messages!.slice(0, reqAfter1.messages!.length),
        reqAfter1.messages,
        "serialized provider request prefix must remain byte-for-byte identical across consecutive post-compaction requests",
      );
      assert.equal(
        JSON.stringify(reqAfter2.messages!.slice(0, reqAfter1.messages!.length)),
        JSON.stringify(reqAfter1.messages),
      );

      // Next user turn after the run completes: before_agent_start persists the hub once into JSONL
      await promptAndWait("follow-up turn after mid-run compaction");
      assert.equal(hubCopyIndices(mainRequests[3]!).length, 1);
      const entriesAfterRun2 = await readEntries();
      const persistedHubsAfterRun2 = entriesAfterRun2.filter(
        (e) => e.type === "custom_message" && e.customType === "pstack-poteto-hub",
      );
      assert.equal(
        persistedHubsAfterRun2.length,
        2,
        "next turn start must persist one post-compaction hub entry into session JSONL",
      );

      // Third turn retains the persisted hub without adding another entry
      await promptAndWait("third turn retains persisted hub");
      assert.equal(hubCopyIndices(mainRequests[4]!).length, 1);
      const entriesAfterRun3 = await readEntries();
      assert.equal(
        entriesAfterRun3.filter((e) => e.type === "custom_message" && e.customType === "pstack-poteto-hub").length,
        2,
        "retained persisted hub must not duplicate on later turns",
      );
    } finally {
      proc.stdin.end();
      await new Promise<void>((resolve) => proc.once("exit", () => resolve()));
      server.close();
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });
});
