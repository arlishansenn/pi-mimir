import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { confirmUser, preferredAskTool } from "./interaction.js";
import { registerPstackRoles } from "./roles.js";
import {
  confirmExternalActionsEnabled,
  detectPstackHost,
  enforceChinesePrBodyEnabled,
  resolvePstackConfigFile,
} from "./config.js";
import { inspectPrBashCommand } from "./pr-language-guard.js";
import {
  createHubCustomMessage,
  getEffectiveContextMessages,
  hasFullHubInMessage,
  hasFullHubInMessages,
  hasFullHubInText,
  insertHubInStablePrefix,
  loadPotetoHub,
  MODE_ENTRY,
  MODE_STATUS,
  parseModeCommand,
  readPotetoModeFromBranch,
} from "./mode.js";

function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

function knownExternalWrite(command: string): string | undefined {
  const patterns: Array<[RegExp, string]> = [
    [/\bgit\s+push\b/, "git push"],
    [/\bgh\s+pr\s+(create|edit|merge|close)\b/, "GitHub pull-request mutation"],
    [/\bgt\s+(submit|merge|create)\b/, "Graphite mutation"],
    [/\b(terraform|tofu)\s+(apply|destroy)\b/, "infrastructure mutation"],
    [/\bkubectl\s+(apply|delete|rollout)\b/, "Kubernetes mutation"],
    [/\b(vercel|flyctl|railway)\s+(deploy|promote)\b/, "deployment"],
    [/\brm\s+(-[A-Za-z]*r|--recursive)/, "recursive deletion"],
  ];
  return patterns.find(([pattern]) => pattern.test(command))?.[1];
}

const MODE_COMPLETIONS = [
  { value: "on", label: "on", description: "Enable sticky Poteto Mode without starting a task" },
  { value: "off", label: "off", description: "Disable sticky Poteto Mode for this session" },
  { value: "status", label: "status", description: "Show sticky Poteto Mode status" },
];

export default function(pi: ExtensionAPI) {
  registerPstackRoles(pi);
  const configFile = resolvePstackConfigFile(detectPstackHost(pi));
  const confirmExternalActions = confirmExternalActionsEnabled(configFile);
  const enforceChinesePrBody = enforceChinesePrBodyEnabled(configFile);
  const root = packageRoot();

  let potetoMode = false;

  function syncModeFromBranch(ctx: ExtensionContext) {
    const entries = ctx.sessionManager?.getBranch?.() ?? [];
    potetoMode = readPotetoModeFromBranch(entries);
    if (ctx.hasUI)
      ctx.ui.setStatus(MODE_ENTRY, potetoMode ? MODE_STATUS : undefined);
  }

  pi.on("session_start", (_event, ctx) => {
    syncModeFromBranch(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    syncModeFromBranch(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    const sections: string[] = [];
    if (ctx.hasUI) {
      const ask = preferredAskTool(pi);
      if (ask) sections.push(`When you need user input, use the ${ask} tool.`);
    }
    let hubMessage: ReturnType<typeof createHubCustomMessage> | undefined;
    if (potetoMode) {
      const hub = loadPotetoHub(root);
      const skillPath = hub?.filePath ?? path.join(root, "skills", "poteto-mode", "SKILL.md");
      sections.push(
        `Pstack Poteto Mode is enabled for this session. Follow its persisted workflow: track non-trivial work in the session's task tools, select and read the matching playbook, delegate through the subagent tool when delegation helps, verify real behavior, and name only principles that changed a decision. The full skill is at ${skillPath}.`,
      );
      if (hub) {
        const triggerHasHub =
          event.messageType === "custom"
            ? hasFullHubInMessage(event.message, hub.body)
            : typeof event.prompt === "string" && hasFullHubInText(event.prompt, hub.body);
        const contextMessages = getEffectiveContextMessages(ctx.sessionManager);
        if (!triggerHasHub && !hasFullHubInMessages(contextMessages, hub.body)) {
          hubMessage = createHubCustomMessage(hub);
        }
      }
    }
    if (!confirmExternalActions)
      sections.push(
        "The pstack external-action confirmation guard is disabled by config. Run recognized external commands (pushes, pull-request updates, merges, deployments) without asking. Still pause for irreversible writes: force-pushes to shared branches, deployments, data deletion, and customer messages.",
      );
    if (sections.length === 0 && !hubMessage) return;
    return {
      ...(sections.length > 0 ? { systemPrompt: `${event.systemPrompt}\n\n${sections.join("\n\n")}` } : {}),
      ...(hubMessage ? { message: hubMessage } : {}),
    };
  });

  pi.on("context", (event) => {
    if (!potetoMode) return;
    const hub = loadPotetoHub(root);
    if (!hub || hasFullHubInMessages(event.messages, hub.body)) return;
    return {
      messages: insertHubInStablePrefix(event.messages, hub),
    };
  });

  if (enforceChinesePrBody || confirmExternalActions)
    pi.on("tool_call", async (event, ctx) => {
      if (event.toolName !== "bash") return;
      const input = event.input as { command?: string };
      if (enforceChinesePrBody && input.command) {
        const prBlock = inspectPrBashCommand(
          input.command,
          (ctx as { cwd?: string } | undefined)?.cwd,
        );
        if (prBlock) return prBlock;
      }
      if (!confirmExternalActions) return;
      const operation = input.command
        ? knownExternalWrite(input.command)
        : undefined;
      if (!operation) return;
      if (!ctx.hasUI)
        return {
          block: true,
          reason: `${operation} requires explicit user confirmation; a non-interactive host cannot request it.`,
        };
      let approved: boolean | undefined;
      try {
        approved = await confirmUser(
          ctx, pi, "Confirm external or irreversible action", `Allow ${operation}?`, input.command,
        );
      } catch (error) {
        return { block: true, reason: `Cannot confirm ${operation}: ${error instanceof Error ? error.message : String(error)}` };
      }
      if (!approved)
        return { block: true, reason: `User declined ${operation}.` };
    });

  pi.registerCommand("poteto-mode", {
    description:
      "Enable, inspect, or disable sticky pstack Poteto Mode for this session. Usage: /poteto-mode [on|task] | /poteto-mode status | /poteto-mode off",
    getArgumentCompletions(prefix: string) {
      const normalized = prefix.trim().toLowerCase();
      const matches = MODE_COMPLETIONS.filter((item) => item.value.startsWith(normalized));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      const action = parseModeCommand(args);
      if (action.kind === "status") {
        if (!ctx.hasUI) return;
        if (!potetoMode) {
          ctx.ui.notify("Poteto Mode is disabled for this session.", "info");
          return;
        }
        const hub = loadPotetoHub(root);
        const loaded = hub
          ? hasFullHubInMessages(getEffectiveContextMessages(ctx.sessionManager), hub.body)
          : false;
        ctx.ui.notify(
          loaded
            ? "Poteto Mode is enabled for this session (full hub loaded in active context)."
            : "Poteto Mode is enabled for this session (full hub will load on the next turn).",
          "info",
        );
        return;
      }
      if (action.kind === "off") {
        potetoMode = false;
        pi.appendEntry(MODE_ENTRY, { enabled: false });
        if (ctx.hasUI) {
          ctx.ui.setStatus(MODE_ENTRY, undefined);
          ctx.ui.notify("Poteto Mode disabled for this session.", "info");
        }
        return;
      }
      potetoMode = true;
      pi.appendEntry(MODE_ENTRY, { enabled: true });
      if (ctx.hasUI) ctx.ui.setStatus(MODE_ENTRY, MODE_STATUS);
      if (action.kind === "on") {
        if (ctx.hasUI) ctx.ui.notify("Poteto Mode enabled for this session.", "info");
        return;
      }
      pi.sendUserMessage(action.task, { deliverAs: "followUp" });
    },
  });

}
