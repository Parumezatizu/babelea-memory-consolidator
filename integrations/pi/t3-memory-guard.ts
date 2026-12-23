import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENTRY_TYPE = "t3-memory-guard";
const OPT_OUT_SECTION_KEY = "t3_memory_opt_out";
const DIGEST_SECTION_KEY = "t3_memory_ssot_digest";
const DEFAULT_STORE_DIR = path.join(os.homedir(), ".local", "share", "babelea-consolidated", "default");
const DEFAULT_DAEMON_URL = "http://127.0.0.1:18796";

const OPT_OUT_INSTRUCTION =
  "このスレッドではユーザーの指示により長期記憶（MCPツールおよび t3-mem / babelea CLI）の利用が禁止されています。";
const BLOCK_REASON =
  "このスレッドでは長期記憶の利用が無効化されています (#no-memory)。";

const OPT_OUT_MARKERS = [
  "#no-memory",
  "/no-memory",
  "長期記憶は利用しないで",
  "長期記憶を使わないで",
  "長期記憶は使わないで",
  "長期記憶なし",
  "記憶は利用しないで",
  "記憶は使わないで",
  "記憶を参照しないで",
] as const;

const OPT_IN_MARKERS = [
  "#use-memory",
  "/use-memory",
  "長期記憶を有効にして",
  "長期記憶を使って",
] as const;

const MEMORY_TOOL_NAMES = new Set([
  "memory_sleep_search",
  "memory_recall",
  "memory_record_decision",
  "memory_supersede",
  "memory_thread_context",
]);

const MEMORY_TOOL_PREFIXES = [
  "mcp__babelea_consolidated__",
  "mcp__babelea-consolidated__",
  "mcp__babelea_memory__",
  "mcp__babelea-memory__",
] as const;

const MEMORY_CLI_RE =
  /(?:^|[\s;|&(`"'])(?:[^\s;|&(`"']*\/)?(?:t3-mem|babelea-memory(?:-[\w-]+)?|babelea-consolidated)(?=$|[\s;|&)`"'/])/;

interface ThreadPolicyEntry {
  disabled?: unknown;
  worktreePath?: unknown;
}

interface ThreadPolicyFile {
  disabledThreads?: Record<string, ThreadPolicyEntry>;
  disabledWorktrees?: Record<string, unknown>;
}

function getStoreDir(): string {
  return process.env.BABELEA_STORE_DIR || process.env.T3_MEMORY_STORE_DIR || DEFAULT_STORE_DIR;
}

function getDaemonUrl(): string {
  return (process.env.BABELEA_DAEMON_URL || process.env.T3_MEMORY_DAEMON_URL || DEFAULT_DAEMON_URL).replace(
    /\/+$/,
    ""
  );
}

function getThreadId(): string | undefined {
  const id = process.env.T3_THREAD_ID || process.env.PI_SESSION_ID;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function normalizeCwd(raw?: string): string {
  const base = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : process.cwd();
  const resolved = path.resolve(base);
  return resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
}

function isHomeDir(normalizedCwd: string): boolean {
  return normalizedCwd === normalizeCwd(os.homedir());
}

function readThreadPolicyDisabled(cwd: string, threadId?: string): boolean {
  try {
    const policyPath = path.join(getStoreDir(), "thread-policy.json");
    const raw = fs.readFileSync(policyPath, "utf8");
    const parsed = JSON.parse(raw) as ThreadPolicyFile;
    if (!parsed || typeof parsed !== "object") return false;

    const disabledThreads =
      parsed.disabledThreads && typeof parsed.disabledThreads === "object"
        ? parsed.disabledThreads
        : undefined;
    if (threadId && disabledThreads?.[threadId]?.disabled === true) {
      return true;
    }

    if (!isHomeDir(cwd)) {
      const disabledWorktrees =
        parsed.disabledWorktrees && typeof parsed.disabledWorktrees === "object"
          ? parsed.disabledWorktrees
          : undefined;
      if (
        disabledWorktrees &&
        Object.prototype.hasOwnProperty.call(disabledWorktrees, cwd) &&
        Boolean(disabledWorktrees[cwd])
      ) {
        return true;
      }

      if (disabledThreads) {
        for (const entry of Object.values(disabledThreads)) {
          if (
            entry &&
            typeof entry === "object" &&
            entry.disabled === true &&
            typeof entry.worktreePath === "string" &&
            entry.worktreePath.trim().length > 0 &&
            normalizeCwd(entry.worktreePath) === cwd
          ) {
            return true;
          }
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isMemoryToolName(name: string): boolean {
  if (MEMORY_TOOL_NAMES.has(name)) return true;
  if (MEMORY_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  return false;
}

function stripQuotedAndCodeSpans(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/「[^」\n]{1,40}」|『[^』\n]{1,40}』|"[^"\n]{1,40}"|'[^'\n]{1,40}'/g, " ");
}

function findLastMarkerIndex(text: string, markers: readonly string[]): number {
  let last = -1;
  for (const marker of markers) {
    if (marker.startsWith("#") || marker.startsWith("/")) {
      const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?:^|[\\s、。（(])${escaped}(?=$|[\\s、。）)!?！？.])`, "g");
      for (const m of text.matchAll(re)) {
        if (typeof m.index === "number" && m.index > last) last = m.index;
      }
    } else {
      const idx = text.lastIndexOf(marker);
      if (idx > last) last = idx;
    }
  }
  return last;
}

function detectDirective(rawText: string): "disable" | "enable" | null {
  if (!rawText) return null;
  const cleaned = stripQuotedAndCodeSpans(rawText);
  const offIdx = findLastMarkerIndex(cleaned, OPT_OUT_MARKERS);
  const onIdx = findLastMarkerIndex(cleaned, OPT_IN_MARKERS);
  if (offIdx === -1 && onIdx === -1) return null;
  return offIdx >= onIdx ? "disable" : "enable";
}

function readPersistedDisabled(ctx: ExtensionContext | undefined): boolean | undefined {
  try {
    const sm = ctx?.sessionManager;
    if (!sm) return undefined;
    const entries =
      typeof sm.getBranch === "function"
        ? sm.getBranch()
        : typeof sm.getEntries === "function"
          ? sm.getEntries()
          : undefined;
    if (!Array.isArray(entries)) return undefined;
    let found: boolean | undefined;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const customType = (entry as { customType?: unknown }).customType;
      const type = (entry as { type?: unknown }).type;
      if ((type === undefined || type === "custom") && customType === ENTRY_TYPE) {
        const data = (entry as { data?: { disabled?: unknown } }).data;
        if (typeof data?.disabled === "boolean") {
          found = data.disabled;
        }
      }
    }
    return found;
  } catch {
    return undefined;
  }
}

function syncThreadPolicyToDaemon(cwd: string, disabled: boolean, reason = "pi-extension"): void {
  try {
    void fetch(`${getDaemonUrl()}/api/thread-policy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        threadId: getThreadId(),
        cwd,
        disabled,
        reason,
      }),
      signal: AbortSignal.timeout(350),
    }).catch(() => {});
  } catch {
    // Ignore when daemon is unreachable.
  }
}

export default function t3MemoryGuardExtension(pi: ExtensionAPI) {
  let disabled = false;
  let externalPolicyDisabled = false;
  let digestFetched = false;
  let cachedDigest = "";
  const strippedTools = new Set<string>();

  const stripMemoryTools = () => {
    if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
    const current = pi.getActiveTools();
    if (!Array.isArray(current)) return;
    const filtered: string[] = [];
    for (const name of current) {
      if (isMemoryToolName(name)) {
        strippedTools.add(name);
      } else {
        filtered.push(name);
      }
    }
    if (filtered.length !== current.length) {
      pi.setActiveTools(filtered);
    }
  };

  const restoreMemoryTools = () => {
    if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
    const current = pi.getActiveTools();
    if (!Array.isArray(current)) return;

    const candidates = new Set<string>(strippedTools);
    if (typeof pi.getAllTools === "function") {
      try {
        for (const t of pi.getAllTools()) {
          if (t && typeof t.name === "string" && isMemoryToolName(t.name)) {
            candidates.add(t.name);
          }
        }
      } catch {
        // Ignore if getAllTools is unavailable.
      }
    }

    const missing = [...candidates].filter((name) => !current.includes(name));
    if (missing.length > 0) {
      pi.setActiveTools([...current, ...missing]);
    }
    strippedTools.clear();
  };

  const applyExternalPolicy = (ctx: ExtensionContext | undefined) => {
    const cwd = normalizeCwd(ctx?.cwd);
    const threadId = getThreadId();
    const policyDisabled = readThreadPolicyDisabled(cwd, threadId);
    if (policyDisabled) {
      externalPolicyDisabled = true;
      if (!disabled) {
        disabled = true;
        stripMemoryTools();
      }
    } else if (externalPolicyDisabled) {
      externalPolicyDisabled = false;
      if (disabled) {
        disabled = false;
        restoreMemoryTools();
      }
    }
  };

  const setDisabled = (next: boolean, reason: string, ctx?: ExtensionContext) => {
    const changed = disabled !== next;
    externalPolicyDisabled = false;
    disabled = next;
    if (next) stripMemoryTools();
    else restoreMemoryTools();
    if (!changed && reason !== "command") return;
    syncThreadPolicyToDaemon(normalizeCwd(ctx?.cwd), next, "pi-extension");
    try {
      pi.appendEntry(ENTRY_TYPE, { disabled: next, reason });
    } catch {
      // Optional in mock/ephemeral environments.
    }
  };

  const applyDirectiveFromText = (text: string | undefined, ctx?: ExtensionContext) => {
    if (typeof text !== "string" || text.length === 0) return;
    const directive = detectDirective(text);
    if (directive === "disable") setDisabled(true, "user-opt-out", ctx);
    else if (directive === "enable") setDisabled(false, "user-opt-in", ctx);
  };

  const restoreFromSession = (ctx: ExtensionContext | undefined) => {
    const persisted = readPersistedDisabled(ctx);
    if (typeof persisted === "boolean") {
      externalPolicyDisabled = false;
      disabled = persisted;
      if (disabled) stripMemoryTools();
      else restoreMemoryTools();
    }
  };

  pi.registerCommand("memory-off", {
    description: "Disable long-term memory tools and CLI for this session",
    handler: async (_args, ctx) => {
      setDisabled(true, "command", ctx);
      ctx?.ui?.notify?.("このセッションの長期記憶を無効化しました (#no-memory)。", "info");
    },
  });

  pi.registerCommand("memory-on", {
    description: "Re-enable long-term memory tools and CLI for this session",
    handler: async (_args, ctx) => {
      setDisabled(false, "command", ctx);
      ctx?.ui?.notify?.("このセッションの長期記憶を有効化しました (#use-memory)。", "info");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    restoreFromSession(ctx);
    applyExternalPolicy(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    restoreFromSession(ctx);
    applyExternalPolicy(ctx);
  });

  pi.on("input", (event, ctx) => {
    applyDirectiveFromText(event?.text, ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    applyExternalPolicy(ctx);

    if (event?.messageType === "user" || typeof event?.prompt === "string") {
      applyDirectiveFromText(event.prompt, ctx);
    }

    const sections = event?.systemPromptOptions?.sections;
    const canPatchSections =
      sections !== undefined &&
      sections !== null &&
      typeof sections === "object" &&
      event?.systemPromptOptions?.forceSystemPrompt === undefined;

    if (disabled) {
      stripMemoryTools();
      if (canPatchSections) {
        if (DIGEST_SECTION_KEY in sections) delete sections[DIGEST_SECTION_KEY];
        sections[OPT_OUT_SECTION_KEY] = OPT_OUT_INSTRUCTION;
        return undefined;
      }
      if (typeof event?.systemPrompt === "string" && !event.systemPrompt.includes(OPT_OUT_INSTRUCTION)) {
        return { systemPrompt: event.systemPrompt + "\n\n" + OPT_OUT_INSTRUCTION };
      }
      return undefined;
    }

    restoreMemoryTools();
    if (canPatchSections && OPT_OUT_SECTION_KEY in sections) {
      delete sections[OPT_OUT_SECTION_KEY];
    }

    if (!digestFetched) {
      digestFetched = true;
      const cwd = normalizeCwd(ctx?.cwd);
      const threadId = getThreadId();
      const prompt = typeof event?.prompt === "string" ? event.prompt.slice(0, 1200) : "";
      try {
        const res = await fetch(`${getDaemonUrl()}/api/digest`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            threadId,
            cwd,
            prompt,
            maxTokens: 300,
          }),
          signal: AbortSignal.timeout(400),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            disabled?: unknown;
            digest?: unknown;
          };
          if (data?.disabled === true) {
            externalPolicyDisabled = true;
            disabled = true;
            stripMemoryTools();
            if (canPatchSections) {
              if (DIGEST_SECTION_KEY in sections) delete sections[DIGEST_SECTION_KEY];
              sections[OPT_OUT_SECTION_KEY] = OPT_OUT_INSTRUCTION;
              return undefined;
            }
            if (typeof event?.systemPrompt === "string" && !event.systemPrompt.includes(OPT_OUT_INSTRUCTION)) {
              return { systemPrompt: event.systemPrompt + "\n\n" + OPT_OUT_INSTRUCTION };
            }
            return undefined;
          }
          if (typeof data?.digest === "string" && data.digest.trim().length > 0) {
            cachedDigest = data.digest;
          }
        }
      } catch {
        // Timeout or unreachable daemon must never delay/fail agent startup.
      }
    }

    if (canPatchSections && cachedDigest.length > 0) {
      sections[DIGEST_SECTION_KEY] = cachedDigest;
    }
    return undefined;
  });

  pi.on("tool_call", (event) => {
    if (!disabled) return undefined;
    const toolName = event?.toolName;
    if (typeof toolName === "string" && isMemoryToolName(toolName)) {
      return { block: true, reason: BLOCK_REASON };
    }
    if (toolName === "bash") {
      const command = (event?.input as { command?: unknown } | undefined)?.command;
      if (typeof command === "string" && MEMORY_CLI_RE.test(command)) {
        return { block: true, reason: BLOCK_REASON };
      }
    }
    return undefined;
  });

  pi.on("agent_settled", (_event, ctx) => {
    try {
      void fetch(`${getDaemonUrl()}/api/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          reason: "pi-agent-settled",
          threadId: getThreadId(),
          cwd: normalizeCwd(ctx?.cwd),
          wait: false,
        }),
        signal: AbortSignal.timeout(500),
      }).catch(() => {});
    } catch {
      // Ignore when daemon is unreachable.
    }
  });
}