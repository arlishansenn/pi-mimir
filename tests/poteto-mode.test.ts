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

  it("mid-run compaction fallback in context hook supplies full hub when missing and skips when present", async () => {
    const h = createHarness();
    await h.emit("session_start", { reason: "startup" });
    await h.runCommand("poteto-mode", "on");

    const compactedWithoutHub = [
      { role: "compactionSummary", summary: "earlier work summarized" },
      { role: "user", content: [{ type: "text", text: "continue" }] },
    ];
    const injected = await h.emit("context", {
      type: "context",
      messages: compactedWithoutHub,
    }) as { messages?: Array<{ role: string; content?: unknown }> } | undefined;

    assert.ok(injected?.messages, "context fallback must inject hub after mid-run compaction");
    assert.equal(injected.messages.length, compactedWithoutHub.length + 1);
    assert.ok(extractMessageText(injected.messages.at(-1)?.content).includes(EXPECTED_HUB_BODY));

    // Re-running context with the injected messages must not duplicate it
    const secondPass = await h.emit("context", {
      type: "context",
      messages: injected.messages,
    });
    assert.equal(secondPass, undefined, "context fallback must not duplicate hub when already present");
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
      const disabledHarness = createHarness({ configDir: dir });
      assert.equal(disabledHarness.events.has("tool_call"), false, "guard disabled by config");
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
    for (const [name, src] of [["mode.ts", modeSrc], ["index.ts", indexSrc]] as const) {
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
});
