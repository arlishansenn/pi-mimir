import { readFileSync } from "node:fs";
import * as path from "node:path";

export const MODE_ENTRY = "pstack-mode";
export const MODE_STATUS = "pstack: poteto mode";
export const HUB_MESSAGE_TYPE = "pstack-poteto-hub";

export type ModeCommandAction =
  | { kind: "status" }
  | { kind: "off" }
  | { kind: "on" }
  | { kind: "task"; task: string };

export interface PotetoHub {
  filePath: string;
  baseDir: string;
  body: string;
  block: string;
}

export interface MessageLike {
  role?: string;
  content?: unknown;
  isError?: boolean;
  timestamp?: number;
}

export interface SessionEntryLike {
  id?: string;
  type: string;
  customType?: string;
  data?: unknown;
  content?: unknown;
  message?: MessageLike;
  firstKeptEntryId?: string;
  targetId?: string;
  replacement?: { content: unknown } | null;
}

export interface SessionManagerLike {
  getBranch?(): readonly SessionEntryLike[];
  buildContextEntries?(): readonly SessionEntryLike[];
  buildSessionProjection?(): { messages: readonly MessageLike[] };
}

export function parseModeCommand(args: string): ModeCommandAction {
  const trimmed = args.trim();
  if (trimmed === "" || /^on$/i.test(trimmed)) return { kind: "on" };
  if (/^status$/i.test(trimmed)) return { kind: "status" };
  if (/^(off|disable|stop)$/i.test(trimmed)) return { kind: "off" };
  return { kind: "task", task: trimmed };
}

function normalizeNewlines(value: string): string {
  return value.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function stripFrontmatter(raw: string): string {
  const normalized = normalizeNewlines(raw);
  if (!normalized.startsWith("---\n")) return normalized.trim();
  const endIndex = normalized.indexOf("\n---", 3);
  if (endIndex === -1) return normalized.trim();
  return normalized.slice(endIndex + 4).trim();
}

export function loadPotetoHub(packageRoot: string): PotetoHub | undefined {
  const baseDir = path.join(packageRoot, "skills", "poteto-mode");
  const filePath = path.join(baseDir, "SKILL.md");
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
  const body = stripFrontmatter(raw);
  if (!body) return undefined;
  const block = `<skill name="poteto-mode" location="${filePath}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`;
  return { filePath, baseDir, body, block };
}

export function readPotetoModeFromBranch(entries: readonly SessionEntryLike[]): boolean {
  let enabled = false;
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== MODE_ENTRY) continue;
    enabled = Boolean((entry.data as { enabled?: boolean } | undefined)?.enabled);
  }
  return enabled;
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const candidate = block as { type?: unknown; text?: unknown };
    if (candidate.type === "text" && typeof candidate.text === "string") {
      parts.push(candidate.text);
    }
  }
  return parts.join("\n");
}

export function hasFullHubInText(text: string, hubBody: string): boolean {
  if (!text || !hubBody) return false;
  return normalizeNewlines(text).includes(hubBody);
}

export function hasFullHubInMessage(message: MessageLike | undefined, hubBody: string): boolean {
  if (!message) return false;
  if (message.role === "toolResult") {
    if (message.isError === true) return false;
    return hasFullHubInText(extractContentText(message.content), hubBody);
  }
  if (message.role === "user" || message.role === "custom") {
    return hasFullHubInText(extractContentText(message.content), hubBody);
  }
  return false;
}

export function hasFullHubInMessages(messages: readonly MessageLike[], hubBody: string): boolean {
  return messages.some((message) => hasFullHubInMessage(message, hubBody));
}

function activeEntriesFromBranch(entries: readonly SessionEntryLike[]): SessionEntryLike[] {
  let compactionIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]?.type === "compaction") compactionIdx = i;
  }
  if (compactionIdx < 0) return [...entries];
  const compaction = entries[compactionIdx];
  if (!compaction) return [...entries];
  const firstKeptEntryId = compaction.firstKeptEntryId;
  const active: SessionEntryLike[] = [compaction];
  let foundFirstKept = false;
  for (let i = 0; i < compactionIdx; i++) {
    const entry = entries[i];
    if (!entry) continue;
    if (firstKeptEntryId && entry.id === firstKeptEntryId) foundFirstKept = true;
    if (foundFirstKept && !(entry.type === "message" && entry.message?.role === "system")) {
      active.push(entry);
    }
  }
  for (let i = compactionIdx + 1; i < entries.length; i++) {
    const entry = entries[i];
    if (entry) active.push(entry);
  }
  return active;
}

function projectEntriesToMessages(entries: readonly SessionEntryLike[]): MessageLike[] {
  const edits = new Map<string, SessionEntryLike>();
  for (const entry of entries) {
    if (entry.type === "context_edit" && typeof entry.targetId === "string") {
      edits.set(entry.targetId, entry);
    }
  }
  const messages: MessageLike[] = [];
  for (const entry of entries) {
    const edit = typeof entry.id === "string" ? edits.get(entry.id) : undefined;
    if (edit && edit.replacement === null) continue;
    if (entry.type === "message" && entry.message) {
      messages.push(
        edit?.replacement
          ? { ...entry.message, content: edit.replacement.content }
          : entry.message,
      );
    } else if (entry.type === "custom_message") {
      messages.push({
        role: "custom",
        content: edit?.replacement ? edit.replacement.content : entry.content,
      });
    }
  }
  return messages;
}

export function getEffectiveContextMessages(
  sessionManager: SessionManagerLike | undefined,
): readonly MessageLike[] {
  if (!sessionManager) return [];
  if (typeof sessionManager.buildSessionProjection === "function") {
    return sessionManager.buildSessionProjection().messages;
  }
  if (typeof sessionManager.buildContextEntries === "function") {
    return projectEntriesToMessages(sessionManager.buildContextEntries());
  }
  if (typeof sessionManager.getBranch === "function") {
    return projectEntriesToMessages(activeEntriesFromBranch(sessionManager.getBranch()));
  }
  return [];
}

export function createHubCustomMessage(hub: PotetoHub) {
  return {
    customType: HUB_MESSAGE_TYPE,
    content: hub.block,
    display: false,
  };
}

export function createHubAgentMessage(hub: PotetoHub, timestamp = Date.now()) {
  return {
    role: "custom" as const,
    customType: HUB_MESSAGE_TYPE,
    content: hub.block,
    display: false,
    timestamp,
  };
}

export function findStableHubInsertIndex(messages: readonly MessageLike[]): number {
  let lastCompactionIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "compactionSummary") lastCompactionIdx = i;
  }

  let insertIdx = lastCompactionIdx >= 0 ? lastCompactionIdx + 1 : 0;
  if (lastCompactionIdx < 0) {
    while (insertIdx < messages.length && messages[insertIdx]?.role === "system") {
      insertIdx++;
    }
  }
  while (insertIdx < messages.length && messages[insertIdx]?.role === "toolResult") {
    insertIdx++;
  }
  return insertIdx;
}

export function insertHubInStablePrefix<T extends MessageLike>(
  messages: readonly T[],
  hub: PotetoHub,
): Array<T | ReturnType<typeof createHubAgentMessage>> {
  const insertIdx = findStableHubInsertIndex(messages);
  const prevTs = insertIdx > 0 ? messages[insertIdx - 1]?.timestamp : undefined;
  const nextTs = messages[insertIdx]?.timestamp;
  const anchorTimestamp =
    typeof prevTs === "number" && Number.isFinite(prevTs)
      ? prevTs
      : typeof nextTs === "number" && Number.isFinite(nextTs)
        ? nextTs
        : 0;
  const hubMessage = createHubAgentMessage(hub, anchorTimestamp);
  return [...messages.slice(0, insertIdx), hubMessage, ...messages.slice(insertIdx)];
}
