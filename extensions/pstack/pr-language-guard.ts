import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";

export interface PrLanguageBlockResult {
  block: true;
  reason: string;
}

const NON_CHINESE_BODY_REASON =
  "PR body must be written in Simplified Chinese (keep technical terms, code symbols, paths, and Conventional Commit titles in English). Rewrite the PR body in Chinese (e.g. using /skill:to-pr or Chinese headings/prose) and retry. For legitimate English-only upstream/OSS PRs, include <!-- allow-english-pr --> in the body or prefix the command with PI_ALLOW_ENGLISH_PR=1.";

const AUTO_FILL_PR_BODY_REASON =
  "Do not use --fill/--fill-first/--fill-verbose on PR create because it auto-fills English commit messages as the PR body. Write an explicit Simplified Chinese PR body via --body or --body-file (keep technical terms, code symbols, paths, and Conventional Commit titles in English), or prefix the command with PI_ALLOW_ENGLISH_PR=1 for legitimate English-only upstream/OSS PRs.";

type WordPart =
  | { kind: "literal"; text: string }
  | { kind: "double"; text: string }
  | { kind: "unquoted"; text: string }
  | { kind: "cmdsub"; command: string };

interface Word {
  parts: WordPart[];
  hasQuotes: boolean;
}

interface HeredocRef {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
  body: string;
}

interface Redir {
  kind: "stdout" | "stdin" | "herestring";
  append: boolean;
  target: Word;
}

interface EnvAssignment {
  name: string;
  value: Word;
}

interface SimpleCommand {
  envAssignments: EnvAssignment[];
  args: Word[];
  heredocs: HeredocRef[];
  redirs: Redir[];
  pipedFrom?: SimpleCommand;
}

const ENV_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const BODY_OPT_OUT_RE = /<!--\s*allow-english-pr\s*-->|\[allow-english-pr\]/i;
const FILL_FLAGS = new Set(["--fill", "--fill-first", "--fill-verbose"]);

export function isChinesePrBody(body: string): boolean {
  const prose = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/https?:\/\/\S+/g, " ");

  const hanCount = (prose.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const asciiWords = (prose.match(/[A-Za-z]{2,}/g) ?? []).length;

  return (
    (hanCount >= 12 && hanCount / Math.max(1, hanCount + asciiWords) >= 0.2) ||
    (asciiWords <= 20 && hanCount >= 8)
  );
}

export function hasEnglishPrOptOut(command: string, body: string): boolean {
  if (BODY_OPT_OUT_RE.test(body)) return true;
  const commands = parseBashCommands(command);
  return hasCommandEnglishOptOut(commands);
}

export function inspectPrBashCommand(
  command: string,
  cwd?: string,
): PrLanguageBlockResult | undefined {
  const commands = parseBashCommands(command);
  if (hasCommandEnglishOptOut(commands)) return undefined;

  const state: EvalState = {
    cwd: cwd ?? process.cwd(),
    vars: new Map(),
    inlineFiles: new Map(),
    stdoutByCmd: new Map(),
  };

  return inspectCommands(commands, command, state);
}

interface EvalState {
  cwd: string;
  vars: Map<string, string>;
  inlineFiles: Map<string, string>;
  stdoutByCmd: Map<SimpleCommand, string>;
}

function inspectCommands(
  commands: SimpleCommand[],
  originalCommand: string,
  state: EvalState,
): PrLanguageBlockResult | undefined {
  for (const cmd of commands) {
    // Check nested command substitutions first (e.g. url=$(gh pr create --body "...")).
    for (const assign of cmd.envAssignments) {
      const nested = inspectWordCommandSubstitutions(assign.value, originalCommand, state);
      if (nested) return nested;
    }
    for (const arg of cmd.args) {
      const nested = inspectWordCommandSubstitutions(arg, originalCommand, state);
      if (nested) return nested;
    }

    if (cmd.args.length === 0) {
      for (const assign of cmd.envAssignments) {
        state.vars.set(assign.name, evalWord(assign.value, state));
      }
      continue;
    }

    const unwrapped = unwrapCommand(cmd, state);
    if (!unwrapped) continue;

    const { argv, argEntries, envAssignments } = unwrapped;
    const cmdName = argv[0] ?? "";

    if (cmdName === "export") {
      for (const arg of argv.slice(1)) {
        const match = ENV_ASSIGNMENT_RE.exec(arg);
        if (match && match[1] !== undefined && match[2] !== undefined) {
          state.vars.set(match[1], match[2]);
        }
      }
      continue;
    }

    if (cmdName === "cd" && argv[1]) {
      const target = resolvePath(argv[1], state.cwd);
      state.cwd = target;
      continue;
    }

    const prCheck = checkPrInvocation(cmd, argEntries, envAssignments, originalCommand, state);
    if (prCheck) return prCheck;

    const produced = computeCommandStdout(cmd, argv, state);
    if (produced !== undefined) {
      state.stdoutByCmd.set(cmd, produced);
      recordStdoutRedirs(cmd, produced, state);
    }

    if (cmdName === "tee") {
      const stdinText = resolveCommandStdin(cmd, state);
      if (stdinText !== undefined) {
        let append = false;
        const targets: string[] = [];
        for (const arg of argv.slice(1)) {
          if (arg === "-a" || arg === "--append") {
            append = true;
          } else if (!arg.startsWith("-")) {
            targets.push(arg);
          }
        }
        for (const target of targets) {
          writeInlineFile(resolvePath(target, state.cwd), stdinText, append, state);
        }
        state.stdoutByCmd.set(cmd, stdinText);
        recordStdoutRedirs(cmd, stdinText, state);
      }
    }
  }

  return undefined;
}

function inspectWordCommandSubstitutions(
  word: Word,
  originalCommand: string,
  state: EvalState,
): PrLanguageBlockResult | undefined {
  for (const part of word.parts) {
    if (part.kind !== "cmdsub") continue;
    const innerCommands = parseBashCommands(part.command);
    if (hasCommandEnglishOptOut(innerCommands)) continue;
    const nestedState: EvalState = {
      cwd: state.cwd,
      vars: new Map(state.vars),
      inlineFiles: new Map(state.inlineFiles),
      stdoutByCmd: new Map(),
    };
    const result = inspectCommands(innerCommands, originalCommand, nestedState);
    if (result) return result;
  }
  return undefined;
}

function checkPrInvocation(
  cmd: SimpleCommand,
  argEntries: EvaluatedWord[],
  envAssignments: Array<{ name: string; value: string }>,
  originalCommand: string,
  state: EvalState,
): PrLanguageBlockResult | undefined {
  const binary = argEntries[0]?.text ?? "";
  const isGh = binary === "gh" || binary.endsWith("/gh");
  const isOrigin = binary === "origin" || binary.endsWith("/origin");
  if (!isGh && !isOrigin) return undefined;

  if (argEntries[1]?.text !== "pr") return undefined;
  const subcommand = argEntries[2]?.text;
  if (subcommand !== "create" && subcommand !== "edit") return undefined;

  if (envAssignments.some((e) => e.name === "PI_ALLOW_ENGLISH_PR" && e.value === "1")) {
    return undefined;
  }

  const parsed = parsePrFlags(argEntries.slice(3), isGh);
  if (!parsed.bodySource) {
    if (subcommand === "create" && parsed.hasFill) {
      return { block: true, reason: AUTO_FILL_PR_BODY_REASON };
    }
    return undefined;
  }

  let body: string | undefined;
  if (parsed.bodySource.kind === "inline") {
    body = parsed.bodySource.text;
  } else if (parsed.bodySource.path === "-") {
    body = resolveCommandStdin(cmd, state);
  } else {
    body = readFileFromStateOrDisk(parsed.bodySource.path, state);
  }

  if (body === undefined) return undefined;
  if (hasEnglishPrOptOut(originalCommand, body)) return undefined;
  if (isChinesePrBody(body)) return undefined;

  return { block: true, reason: NON_CHINESE_BODY_REASON };
}

type BodySource =
  | { kind: "inline"; text: string | undefined }
  | { kind: "file"; path: string };

function parsePrFlags(
  args: Array<{ text: string; opaqueOnly: boolean }>,
  isGh: boolean,
): { bodySource?: BodySource; hasFill: boolean } {
  let bodySource: BodySource | undefined;
  let hasFill = false;

  for (let i = 0; i < args.length; i++) {
    const entry = args[i]!;
    const arg = entry.text;
    if (arg === "--") break;

    if (arg === "--body" || arg === "-b") {
      if (i + 1 < args.length) {
        const val = args[++i]!;
        bodySource = { kind: "inline", text: val.opaqueOnly ? undefined : val.text };
      }
      continue;
    }
    if (arg.startsWith("--body=")) {
      bodySource = {
        kind: "inline",
        text: entry.opaqueOnly ? undefined : arg.slice("--body=".length),
      };
      continue;
    }
    if (arg.startsWith("-b=")) {
      bodySource = {
        kind: "inline",
        text: entry.opaqueOnly ? undefined : arg.slice("-b=".length),
      };
      continue;
    }

    if (arg === "--body-file" || arg === "-F") {
      if (i + 1 < args.length) {
        bodySource = { kind: "file", path: args[++i]!.text };
      }
      continue;
    }
    if (arg.startsWith("--body-file=")) {
      bodySource = { kind: "file", path: arg.slice("--body-file=".length) };
      continue;
    }
    if (arg.startsWith("-F=")) {
      bodySource = { kind: "file", path: arg.slice("-F=".length) };
      continue;
    }

    if (FILL_FLAGS.has(arg) || (isGh && arg === "-f")) {
      hasFill = true;
    }
  }

  return { bodySource, hasFill };
}

interface EvaluatedWord {
  text: string;
  opaqueOnly: boolean;
}

function unwrapCommand(
  cmd: SimpleCommand,
  state: EvalState,
): {
  argv: string[];
  argEntries: EvaluatedWord[];
  envAssignments: Array<{ name: string; value: string }>;
} | undefined {
  const envAssignments = cmd.envAssignments.map((e) => ({
    name: e.name,
    value: evalWord(e.value, state),
  }));
  let argEntries = cmd.args.map((arg) => evalWordDetailed(arg, state));

  let sawShellPrefix = false;
  while (argEntries.length > 0) {
    const head = argEntries[0]!.text;
    if (
      head === "if" ||
      head === "then" ||
      head === "elif" ||
      head === "else" ||
      head === "do" ||
      head === "!" ||
      head === "{" ||
      head === "time" ||
      head === "exec"
    ) {
      sawShellPrefix = true;
      argEntries = argEntries.slice(1);
      continue;
    }

    if (sawShellPrefix) {
      const match = ENV_ASSIGNMENT_RE.exec(head);
      if (match && match[1] !== undefined && match[2] !== undefined) {
        envAssignments.push({ name: match[1], value: match[2] });
        argEntries = argEntries.slice(1);
        continue;
      }
      sawShellPrefix = false;
    }

    if (head === "env") {
      let i = 1;
      while (i < argEntries.length) {
        const token = argEntries[i]!.text;
        if (token === "--") {
          i++;
          break;
        }
        if (token === "-u" || token === "-C" || token === "--unset" || token === "--chdir") {
          i += 2;
          continue;
        }
        if (token.startsWith("-") && token !== "-") {
          i++;
          continue;
        }
        const match = ENV_ASSIGNMENT_RE.exec(token);
        if (match && match[1] !== undefined && match[2] !== undefined) {
          envAssignments.push({ name: match[1], value: match[2] });
          i++;
          continue;
        }
        break;
      }
      argEntries = argEntries.slice(i);
      continue;
    }

    if (head === "command") {
      let i = 1;
      let lookupOnly = false;
      while (i < argEntries.length) {
        const token = argEntries[i]!.text;
        if (token === "--") {
          i++;
          break;
        }
        if (token === "-v" || token === "-V") {
          lookupOnly = true;
          break;
        }
        if (token === "-p") {
          i++;
          continue;
        }
        break;
      }
      if (lookupOnly) return undefined;
      argEntries = argEntries.slice(i);
      continue;
    }

    break;
  }

  if (argEntries.length === 0) return undefined;
  return {
    argv: argEntries.map((entry) => entry.text),
    argEntries,
    envAssignments,
  };
}

function hasCommandEnglishOptOut(commands: SimpleCommand[]): boolean {
  const emptyState: EvalState = {
    cwd: process.cwd(),
    vars: new Map(),
    inlineFiles: new Map(),
    stdoutByCmd: new Map(),
  };

  for (const cmd of commands) {
    for (const assign of cmd.envAssignments) {
      if (assign.name === "PI_ALLOW_ENGLISH_PR" && evalWord(assign.value, emptyState) === "1") {
        return true;
      }
    }

    if (cmd.args.length === 0) continue;

    const unwrapped = unwrapCommand(cmd, emptyState);
    if (!unwrapped) continue;

    if (unwrapped.envAssignments.some((e) => e.name === "PI_ALLOW_ENGLISH_PR" && e.value === "1")) {
      return true;
    }

    if (unwrapped.argv[0] === "export") {
      for (const arg of unwrapped.argv.slice(1)) {
        if (arg === "PI_ALLOW_ENGLISH_PR=1") return true;
      }
    }
  }

  return false;
}

function resolveCommandStdin(cmd: SimpleCommand, state: EvalState): string | undefined {
  if (cmd.heredocs.length > 0) {
    const last = cmd.heredocs[cmd.heredocs.length - 1]!;
    return last.quoted ? last.body : expandVariables(last.body, state.vars);
  }

  for (let i = cmd.redirs.length - 1; i >= 0; i--) {
    const redir = cmd.redirs[i]!;
    if (redir.kind === "herestring") {
      return evalWord(redir.target, state);
    }
    if (redir.kind === "stdin") {
      return readFileFromStateOrDisk(evalWord(redir.target, state), state);
    }
  }

  if (cmd.pipedFrom) {
    return state.stdoutByCmd.get(cmd.pipedFrom);
  }

  return undefined;
}

function computeCommandStdout(
  cmd: SimpleCommand,
  argv: string[],
  state: EvalState,
): string | undefined {
  const name = argv[0] ?? "";

  if (name === "cat") {
    const files: string[] = [];
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--") {
        files.push(...argv.slice(i + 1));
        break;
      }
      if (arg === "-" || !arg.startsWith("-")) {
        files.push(arg);
      }
    }

    if (files.length === 0 || (files.length === 1 && files[0] === "-")) {
      return resolveCommandStdin(cmd, state);
    }

    const parts: string[] = [];
    for (const file of files) {
      const content =
        file === "-" ? resolveCommandStdin(cmd, state) : readFileFromStateOrDisk(file, state);
      if (content === undefined) return undefined;
      parts.push(content);
    }
    return parts.join("");
  }

  if (name === "echo") {
    let i = 1;
    let interpretEscapes = false;
    let noNewline = false;
    while (i < argv.length && /^-[neE]+$/.test(argv[i]!)) {
      const flags = argv[i]!;
      if (flags.includes("n")) noNewline = true;
      if (flags.includes("e")) interpretEscapes = true;
      if (flags.includes("E")) interpretEscapes = false;
      i++;
    }
    const joined = argv.slice(i).join(" ");
    const text = interpretEscapes ? unescapeCString(joined) : joined;
    return noNewline ? text : `${text}\n`;
  }

  if (name === "printf") {
    let i = 1;
    if (argv[i] === "--") i++;
    if (argv[i] === "-v") return undefined;
    const format = argv[i];
    if (format === undefined) return undefined;
    return formatPrintf(format, argv.slice(i + 1));
  }

  return undefined;
}

function formatPrintf(format: string, args: string[]): string {
  if (args.length === 0) return unescapeCString(format);

  let result = "";
  let argIndex = 0;
  let iterations = 0;

  while (iterations === 0 || (argIndex < args.length && iterations < 1000)) {
    iterations++;
    const startArgIndex = argIndex;
    let out = "";
    for (let i = 0; i < format.length; i++) {
      const ch = format[i]!;
      if (ch === "\\" && i + 1 < format.length) {
        const next = format[++i]!;
        out += decodeEscape(next);
        continue;
      }
      if (ch === "%" && i + 1 < format.length) {
        const next = format[++i]!;
        if (next === "%") {
          out += "%";
          continue;
        }
        if (next === "s") {
          out += args[argIndex++] ?? "";
          continue;
        }
        if (next === "b") {
          out += unescapeCString(args[argIndex++] ?? "");
          continue;
        }
        out += args[argIndex++] ?? "";
        continue;
      }
      out += ch;
    }
    result += out;
    if (argIndex === startArgIndex) break;
  }

  return result;
}

function decodeEscape(ch: string): string {
  switch (ch) {
    case "n":
      return "\n";
    case "r":
      return "\r";
    case "t":
      return "\t";
    case "\\":
      return "\\";
    case "'":
      return "'";
    case '"':
      return '"';
    default:
      return `\\${ch}`;
  }
}

function unescapeCString(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "\\" && i + 1 < input.length) {
      out += decodeEscape(input[++i]!);
    } else {
      out += ch;
    }
  }
  return out;
}

function recordStdoutRedirs(cmd: SimpleCommand, content: string, state: EvalState): void {
  for (const redir of cmd.redirs) {
    if (redir.kind !== "stdout") continue;
    const rawTarget = evalWord(redir.target, state);
    if (!rawTarget || rawTarget === "/dev/null") continue;
    writeInlineFile(resolvePath(rawTarget, state.cwd), content, redir.append, state);
  }
}

function writeInlineFile(filePath: string, content: string, append: boolean, state: EvalState): void {
  if (append && state.inlineFiles.has(filePath)) {
    state.inlineFiles.set(filePath, `${state.inlineFiles.get(filePath)}${content}`);
  } else {
    state.inlineFiles.set(filePath, content);
  }
}

function resolvePath(rawPath: string, baseCwd: string): string {
  if (rawPath === "~") return homedir();
  if (rawPath.startsWith("~/")) return path.join(homedir(), rawPath.slice(2));
  return path.resolve(baseCwd, rawPath);
}

function readFileFromStateOrDisk(rawPath: string, state: EvalState): string | undefined {
  const resolved = resolvePath(rawPath, state.cwd);
  if (state.inlineFiles.has(resolved)) {
    return state.inlineFiles.get(resolved);
  }
  try {
    return readFileSync(resolved, "utf8");
  } catch {
    return undefined;
  }
}

function evalWord(word: Word, state: EvalState): string {
  return evalWordDetailed(word, state).text;
}

function evalWordDetailed(word: Word, state: EvalState): EvaluatedWord {
  let out = "";
  let hasOpaqueCmdSub = false;
  let hasNonFlagStaticText = false;

  for (let idx = 0; idx < word.parts.length; idx++) {
    const part = word.parts[idx]!;
    if (part.kind === "literal") {
      out += part.text;
      if (part.text.trim().length > 0) hasNonFlagStaticText = true;
    } else if (part.kind === "double" || part.kind === "unquoted") {
      const expanded = expandVariables(part.text, state.vars);
      out += expanded;
      const isFlagPrefix =
        idx === 0 && part.kind === "unquoted" && /^(?:--body|-b)=$/.test(expanded);
      if (!isFlagPrefix && expanded.trim().length > 0) {
        hasNonFlagStaticText = true;
      }
    } else if (part.kind === "cmdsub") {
      const evaluated = evalCommandSubstitution(part.command, state);
      if (evaluated === undefined) {
        hasOpaqueCmdSub = true;
      } else {
        out += evaluated;
        if (evaluated.trim().length > 0) hasNonFlagStaticText = true;
      }
    }
  }

  return {
    text: out,
    opaqueOnly: hasOpaqueCmdSub && !hasNonFlagStaticText,
  };
}

function expandVariables(text: string, vars: Map<string, string>): string {
  if (vars.size === 0 || !text.includes("$")) return text;
  return text.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare;
      return name !== undefined && vars.has(name) ? (vars.get(name) ?? "") : match;
    },
  );
}

function evalCommandSubstitution(
  subCommand: string,
  parentState: EvalState,
): string | undefined {
  const commands = parseBashCommands(subCommand);
  const subState: EvalState = {
    cwd: parentState.cwd,
    vars: new Map(parentState.vars),
    inlineFiles: new Map(parentState.inlineFiles),
    stdoutByCmd: new Map(),
  };

  const outputs: string[] = [];
  let sawOpaque = false;

  for (const cmd of commands) {
    if (cmd.args.length === 0) {
      for (const assign of cmd.envAssignments) {
        subState.vars.set(assign.name, evalWord(assign.value, subState));
      }
      continue;
    }
    const unwrapped = unwrapCommand(cmd, subState);
    if (!unwrapped) continue;
    const out = computeCommandStdout(cmd, unwrapped.argv, subState);
    if (out !== undefined) {
      subState.stdoutByCmd.set(cmd, out);
      const hasStdoutRedir = cmd.redirs.some((r) => r.kind === "stdout");
      if (hasStdoutRedir) {
        recordStdoutRedirs(cmd, out, subState);
      } else {
        outputs.push(out);
      }
    } else {
      sawOpaque = true;
    }
  }

  if (outputs.length === 0 && sawOpaque) return undefined;
  return outputs.join("").replace(/\n+$/, "");
}

function parseBashCommands(src: string): SimpleCommand[] {
  const commands: SimpleCommand[] = [];
  let current = createEmptyCommand();
  let lastPiped: SimpleCommand | undefined;
  const pendingHeredocs: HeredocRef[] = [];
  let i = 0;

  const flushCommand = (pipeNext: boolean) => {
    const hasContent =
      current.args.length > 0 ||
      current.envAssignments.length > 0 ||
      current.heredocs.length > 0 ||
      current.redirs.length > 0;
    if (hasContent) {
      if (lastPiped) {
        current.pipedFrom = lastPiped;
      }
      commands.push(current);
      lastPiped = pipeNext ? current : undefined;
      current = createEmptyCommand();
    } else if (!pipeNext) {
      lastPiped = undefined;
    }
  };

  while (i < src.length) {
    const ch = src[i]!;

    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }

    if (ch === "#") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }

    if (ch === "\n") {
      flushCommand(false);
      i++;
      if (pendingHeredocs.length > 0) {
        i = consumeHeredocs(src, i, pendingHeredocs);
      }
      continue;
    }

    if (ch === ";" || ch === "(" || ch === ")") {
      flushCommand(false);
      i++;
      continue;
    }

    if (ch === "&") {
      flushCommand(false);
      i += src[i + 1] === "&" ? 2 : 1;
      continue;
    }

    if (ch === "|") {
      if (src[i + 1] === "|") {
        flushCommand(false);
        i += 2;
      } else {
        flushCommand(true);
        i++;
      }
      continue;
    }

    // Check optional numeric fd prefix before redirection (e.g. 2>/dev/null, 1>file, 2>&1).
    const fdMatch = /^([0-9]+)(<<-|<<<|<<|>>|>|<)/.exec(src.slice(i));
    if (fdMatch && fdMatch[1] !== undefined && fdMatch[2] !== undefined) {
      const fd = Number(fdMatch[1]);
      const op = fdMatch[2];
      i += fdMatch[1].length + op.length;
      i = parseRedirOperator(src, i, op, fd, current, pendingHeredocs);
      continue;
    }

    if (ch === "<" || ch === ">") {
      let op = ch;
      if (src.startsWith("<<-", i)) op = "<<-";
      else if (src.startsWith("<<<", i)) op = "<<<";
      else if (src.startsWith("<<", i)) op = "<<";
      else if (src.startsWith(">>", i)) op = ">>";
      i += op.length;
      const defaultFd = ch === "<" ? 0 : 1;
      i = parseRedirOperator(src, i, op, defaultFd, current, pendingHeredocs);
      continue;
    }

    const scanned = scanWord(src, i);
    i = scanned.nextIndex;
    addWordToCommand(current, scanned.word);
  }

  flushCommand(false);
  return commands;
}

function createEmptyCommand(): SimpleCommand {
  return {
    envAssignments: [],
    args: [],
    heredocs: [],
    redirs: [],
  };
}

function addWordToCommand(cmd: SimpleCommand, word: Word): void {
  if (cmd.args.length === 0 && word.parts.length > 0) {
    const first = word.parts[0]!;
    if (first.kind === "unquoted") {
      const match = ENV_ASSIGNMENT_RE.exec(first.text);
      if (match && match[1] !== undefined && match[2] !== undefined) {
        const valueParts: WordPart[] = [];
        if (match[2].length > 0) {
          valueParts.push({ kind: "unquoted", text: match[2] });
        }
        valueParts.push(...word.parts.slice(1));
        cmd.envAssignments.push({
          name: match[1],
          value: { parts: valueParts, hasQuotes: word.hasQuotes },
        });
        return;
      }
    }
  }
  cmd.args.push(word);
}

function parseRedirOperator(
  src: string,
  start: number,
  op: string,
  fd: number,
  current: SimpleCommand,
  pendingHeredocs: HeredocRef[],
): number {
  let i = start;
  // Handle fd duplication like >&1 or 2>&1 by skipping target.
  if ((op === ">" || op === "<") && src[i] === "&") {
    i++;
    while (i < src.length && !/[\s;|&<>()\n]/.test(src[i]!)) i++;
    return i;
  }

  while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
  if (i >= src.length || src[i] === "\n") return i;

  const target = scanWord(src, i);
  i = target.nextIndex;

  if (op === "<<" || op === "<<-") {
    const delimiter = target.word.parts
      .map((part) => (part.kind === "cmdsub" ? "" : part.text))
      .join("");
    if (delimiter.length > 0) {
      const ref: HeredocRef = {
        delimiter,
        stripTabs: op === "<<-",
        quoted: target.word.hasQuotes,
        body: "",
      };
      current.heredocs.push(ref);
      pendingHeredocs.push(ref);
    }
    return i;
  }

  if (op === "<<<") {
    current.redirs.push({ kind: "herestring", append: false, target: target.word });
    return i;
  }

  if (op === "<") {
    current.redirs.push({ kind: "stdin", append: false, target: target.word });
    return i;
  }

  if ((op === ">" || op === ">>") && fd === 1) {
    current.redirs.push({ kind: "stdout", append: op === ">>", target: target.word });
  }

  return i;
}

function consumeHeredocs(src: string, start: number, pending: HeredocRef[]): number {
  let i = start;
  while (pending.length > 0 && i < src.length) {
    const ref = pending.shift()!;
    const lines: string[] = [];
    while (i < src.length) {
      let lineEnd = src.indexOf("\n", i);
      const hasNewline = lineEnd !== -1;
      if (!hasNewline) lineEnd = src.length;
      let line = src.slice(i, lineEnd);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      i = hasNewline ? lineEnd + 1 : src.length;

      const candidate = ref.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === ref.delimiter) {
        break;
      }
      lines.push(candidate);
    }
    ref.body = lines.join("\n");
  }
  return i;
}

function scanWord(src: string, start: number): { word: Word; nextIndex: number } {
  const parts: WordPart[] = [];
  let hasQuotes = false;
  let i = start;
  let buf = "";

  const flushUnquoted = () => {
    if (buf.length > 0) {
      parts.push({ kind: "unquoted", text: buf });
      buf = "";
    }
  };

  while (i < src.length) {
    const ch = src[i]!;

    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\r" ||
      ch === "\n" ||
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "<" ||
      ch === ">" ||
      ch === "(" ||
      ch === ")"
    ) {
      break;
    }

    if (ch === "\\" && i + 1 < src.length) {
      const next = src[i + 1]!;
      if (next === "\n") {
        i += 2;
        continue;
      }
      flushUnquoted();
      hasQuotes = true;
      parts.push({ kind: "literal", text: next });
      i += 2;
      continue;
    }

    if (ch === "$" && src[i + 1] === "'") {
      flushUnquoted();
      hasQuotes = true;
      i += 2;
      let text = "";
      while (i < src.length && src[i] !== "'") {
        if (src[i] === "\\" && i + 1 < src.length) {
          text += decodeEscape(src[i + 1]!);
          i += 2;
        } else {
          text += src[i]!;
          i++;
        }
      }
      if (i < src.length && src[i] === "'") i++;
      parts.push({ kind: "literal", text });
      continue;
    }

    if (ch === "'") {
      flushUnquoted();
      hasQuotes = true;
      i++;
      const close = src.indexOf("'", i);
      if (close === -1) {
        parts.push({ kind: "literal", text: src.slice(i) });
        i = src.length;
      } else {
        parts.push({ kind: "literal", text: src.slice(i, close) });
        i = close + 1;
      }
      continue;
    }

    if (ch === '"') {
      flushUnquoted();
      hasQuotes = true;
      i++;
      let dBuf = "";
      const flushDouble = () => {
        if (dBuf.length > 0) {
          parts.push({ kind: "double", text: dBuf });
          dBuf = "";
        }
      };
      while (i < src.length && src[i] !== '"') {
        const dc = src[i]!;
        if (dc === "\\" && i + 1 < src.length) {
          const next = src[i + 1]!;
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            flushDouble();
            parts.push({ kind: "literal", text: next });
            i += 2;
            continue;
          }
          dBuf += dc + next;
          i += 2;
          continue;
        }
        if (dc === "$" && src[i + 1] === "(") {
          flushDouble();
          const sub = scanCommandSubstitution(src, i + 2);
          parts.push({ kind: "cmdsub", command: sub.command });
          i = sub.nextIndex;
          continue;
        }
        dBuf += dc;
        i++;
      }
      flushDouble();
      if (i < src.length && src[i] === '"') i++;
      continue;
    }

    if (ch === "$" && src[i + 1] === "(") {
      flushUnquoted();
      const sub = scanCommandSubstitution(src, i + 2);
      parts.push({ kind: "cmdsub", command: sub.command });
      i = sub.nextIndex;
      continue;
    }

    buf += ch;
    i++;
  }

  flushUnquoted();
  return { word: { parts, hasQuotes }, nextIndex: i };
}

function scanCommandSubstitution(
  src: string,
  start: number,
): { command: string; nextIndex: number } {
  let i = start;
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];

  while (i < src.length && depth > 0) {
    const ch = src[i]!;

    if (inSingle) {
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }

    if (inDouble) {
      if (ch === "\\" && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        i++;
        continue;
      }
      if (ch === "$" && src[i + 1] === "(") {
        const nested = scanCommandSubstitution(src, i + 2);
        i = nested.nextIndex;
        continue;
      }
      i++;
      continue;
    }

    if (ch === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }

    if (ch === "#") {
      const prev = i > start ? src[i - 1] : " ";
      if (prev !== undefined && /[\s;|&(\n]/.test(prev)) {
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
    }

    if (ch === "<" && src[i + 1] === "<" && src[i + 2] !== "<") {
      const stripTabs = src[i + 2] === "-";
      i += stripTabs ? 3 : 2;
      while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
      let delimiter = "";
      while (i < src.length && !/[\s;|&<>()\n]/.test(src[i]!)) {
        const dc = src[i]!;
        if (dc === "'" || dc === '"') {
          const quote = dc;
          i++;
          while (i < src.length && src[i] !== quote) {
            delimiter += src[i]!;
            i++;
          }
          if (i < src.length && src[i] === quote) i++;
        } else if (dc === "\\" && i + 1 < src.length) {
          delimiter += src[i + 1]!;
          i += 2;
        } else {
          delimiter += dc;
          i++;
        }
      }
      if (delimiter.length > 0) {
        pendingHeredocs.push({ delimiter, stripTabs });
      }
      continue;
    }

    if (ch === "\n") {
      i++;
      while (pendingHeredocs.length > 0 && i < src.length) {
        const hd = pendingHeredocs.shift()!;
        while (i < src.length) {
          let lineEnd = src.indexOf("\n", i);
          const hasNewline = lineEnd !== -1;
          if (!hasNewline) lineEnd = src.length;
          let line = src.slice(i, lineEnd);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          i = hasNewline ? lineEnd + 1 : src.length;
          const candidate = hd.stripTabs ? line.replace(/^\t+/, "") : line;
          if (candidate === hd.delimiter) break;
        }
      }
      continue;
    }

    if (ch === "(") {
      depth++;
      i++;
      continue;
    }

    if (ch === ")") {
      depth--;
      if (depth === 0) {
        return { command: src.slice(start, i), nextIndex: i + 1 };
      }
      i++;
      continue;
    }

    i++;
  }

  return { command: src.slice(start, i), nextIndex: i };
}
