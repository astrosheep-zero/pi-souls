import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildSessionProjection, type BuildSystemPromptOptions, type ExtensionAPI, type ExtensionContext, type ProjectedSessionEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { applyNakedSoul, applySoul, applyToolsMode, replaceForcedPreamble } from "./prompt.ts";
import { footerText, resolvePresence, resolvePerception, selectionPresence, type Presence } from "./presence.ts";
import { ENTRY_TYPE, NAKED_ENTRY_TYPE, TOOLS_ENTRY_TYPE, effectiveSoul, isSoulName, isToolsMode, lastTimeNoteTimestamp, lastUserMessageTimestamp, listSouls, readConfig, readSoul, resolveNaked, resolveSoul, sessionNaked, sessionSoul, sessionTools, unmatchableModelKeys, type Selection, type SoulVariables, type ToolsMode } from "./souls.ts";
import { timePerception } from "./time.ts";
import { TRANSITION_ENTRY_TYPE, TRANSITION_MESSAGE_TYPE, readTransition, sameTransition, type Transition } from "./transitions.ts";
import { appendDivider, registerPresenceUI, setFooter } from "./ui.ts";
import { humanPerception, loadPerception, PERCEPTION_MESSAGE_TYPE, toolCategory, toolFilePath, toolText, worldFor, type Moment, type Perception } from "./perception.ts";
import { isUtteranceKind, wrapReminder, type EphemeralUtterance, type UtteranceKind } from "./utterance.ts";

const home = homedir();
const tilde = (path: string) => (path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path);
const soulVariables = (ctx: ExtensionContext): SoulVariables => ({
  model: { provider: ctx.model?.provider ?? "", id: ctx.model?.id ?? "" },
  cwd: ctx.cwd,
});
/** `new` starts a fresh session (a clear); `reload` re-loads the extension, not the session. */
const wakeSource = (reason: string): Extract<Moment, { kind: "wake" }>["source"] | undefined => {
  if (reason === "new") return "clear";
  if (reason === "startup" || reason === "resume" || reason === "fork") return reason;
  return undefined;
};

function describe(selection: Selection | undefined, model: ExtensionContext["model"], suppressed = false, soulless = false, naked = false, tools?: ToolsMode): string {
  const suffix = (detail?: string) => {
    const parts = [detail, naked ? "naked" : undefined, tools ? `tools: ${tools}` : undefined].filter(Boolean);
    return parts.length ? ` (${parts.join(", ")})` : "";
  };
  if (!selection) return `none${suffix(soulless ? "soulless" : suppressed ? "custom prompt" : undefined)}`;
  const source = selection.source === "model" ? `${model?.provider}/${model?.id}` : selection.source;
  return `${selection.name}${suffix(source)}`;
}

type Ephemeral = {
  sessionId: string; soul: string; kind: UtteranceKind; text: string; at: number; previousLeaf: string | null;
  anchor: "next-user" | "visible-at-or-before"; priorVisibleIds: string[]; anchorId?: string | null;
  linger: number; sink: number;
};
const visibleMessage = (entry: ProjectedSessionEntry) => entry.messages.findLast((message) => message.role !== "system");
const sunkAnchor = (ids: readonly string[], sink: number): string | null =>
  sink < 0 ? null : (ids[ids.length - 1 - sink] ?? null);
const contentKey = (message: AgentMessage) => JSON.stringify("content" in message ? message.content : undefined);

function spokenMessage(kind: UtteranceKind, text: string, timestamp: number): AgentMessage {
  if (kind !== "assistant") return { role: "user", content: kind === "reminder" ? wrapReminder(text) : text, timestamp };
  return {
    role: "assistant", content: [{ type: "text", text }], timestamp,
    api: "pi-souls", provider: "pi-souls", model: "synthetic", stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function projectUtterance(message: AgentMessage, into: AgentMessage[]): boolean {
  if (message.role !== "custom" || message.customType !== PERCEPTION_MESSAGE_TYPE) return false;
  const details = message.details as { kind?: unknown; kinds?: unknown } | undefined;
  const { content, timestamp } = message;
  if (typeof content === "string" && isUtteranceKind(details?.kind)) {
    into.push(spokenMessage(details.kind, content, timestamp));
    return true;
  }
  const kinds = details?.kinds;
  if (typeof content === "string" || !Array.isArray(kinds) || !kinds.length || kinds.length !== content.length
    || !kinds.every(isUtteranceKind) || !content.every((block) => block.type === "text")) return false;
  for (const [index, block] of content.entries()) into.push(spokenMessage(kinds[index]!, block.text, timestamp));
  return true;
}

function toolBatches(messages: readonly AgentMessage[]) {
  const batches: { start: number; end: number; closed: boolean }[] = [];
  for (const [start, message] of messages.entries()) {
    if (message.role !== "assistant") continue;
    const calls = new Set(message.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []));
    if (!calls.size) continue;
    const pending = new Set(calls);
    let end = start, index = start + 1;
    for (; index < messages.length; index++) {
      const item = messages[index]!;
      if (item.role === "user" || item.role === "assistant") break;
      if (item.role === "toolResult" && calls.has(item.toolCallId)) {
        pending.delete(item.toolCallId);
        end = index;
      }
    }
    // A new native turn ends ownership, even if a later batch reuses an ID.
    batches.push({ start, end: pending.size ? index : end, closed: pending.size === 0 });
  }
  return batches;
}

export default function soulsExtension(pi: ExtensionAPI) {
  registerPresenceUI(pi);
  pi.registerFlag("soulless", { description: "Skip default souls (session /soul still wins)", type: "boolean", default: false });
  pi.registerFlag("naked", { description: "Naked mode: system prompt contains only the soul (or empty)", type: "boolean", default: false });
  const soulless = () => pi.getFlag("soulless") === true || /^(1|true)$/i.test(process.env.SOULLESS ?? "");
  const nakedFlag = () => pi.getFlag("naked") === true;
  const isNaked = (branch: readonly SessionEntry[]) => resolveNaked(sessionNaked(branch), nakedFlag());
  const toolsMode = (branch: readonly SessionEntry[]) => sessionTools(branch);
  // Other extensions (notesoup, renderers) ask for naked/tools state without importing internals.
  pi.events?.on("pi-souls:state", (query: unknown) => {
    if (!query || typeof query !== "object") return;
    const state = query as { branch?: readonly SessionEntry[]; naked?: boolean; tools?: ToolsMode | null };
    try {
      state.naked = state.branch ? isNaked(state.branch) : nakedFlag();
    } catch {
      state.naked = nakedFlag();
    }
    try {
      state.tools = state.branch ? (toolsMode(state.branch) ?? null) : null;
    } catch {
      state.tools = null;
    }
  });
  // Argument completion has no context; remember where the session runs for relative soulsDir.
  let cwd = process.cwd();
  // A problem is reported when it appears or changes, not on every request of a tool loop.
  let reported: string | undefined;
  // Hold live options: handlers after ours can still set customPrompt or forceSystemPrompt.
  let options: BuildSystemPromptOptions | undefined;
  let running = false;
  let ephemerals: Ephemeral[] = [];
  const sendReminder = (text: string, details: { model: NonNullable<Transition["model"]> } | { soul: string }) => {
    pi.sendMessage({ customType: TRANSITION_MESSAGE_TYPE, content: wrapReminder(text), display: false, details: { version: 1, ...details } }, { triggerTurn: false });
  };
  // What the projection handler learned for this request, read by the transition handler.
  let projection: { known: boolean; soul: string | null } | undefined;
  let forceReported: string | undefined;
  // ExtensionContext has no system-prompt options before a run or command; track what the host told us.
  let promptKnown = false;
  let seenPrompt: string | undefined;
  // Cache one perception per soul directory, including which extension supplied it.
  const perceptions = new Map<string, { path: string; perception: Perception }>();
  const perceptionFor = (path: string): Perception => {
    const dir = dirname(path);
    let cached = perceptions.get(dir);
    if (!cached || cached.path !== path) {
      cached = { path, perception: loadPerception(path) };
      perceptions.set(dir, cached);
    }
    return cached.perception;
  };
  // Tool calls remember what the end event no longer carries, bounded so a long run cannot grow it.
  const toolCalls = new Map<string, { filePath?: string; input?: string }>();
  const absence = (branch: readonly SessionEntry[], now: number): number | undefined => {
    const last = lastUserMessageTimestamp(branch);
    return last === undefined ? undefined : Math.max(0, now - last);
  };
  const perceptionSelection = (ctx: ExtensionContext, customPrompt: string | undefined) => {
    const config = readConfig(pi.getSettings(), ctx.cwd);
    const branch = ctx.sessionManager.getBranch();
    const selection = effectiveSoul(resolveSoul(config, sessionSoul(branch), ctx.model, soulless()), customPrompt);
    return { config, branch, selection };
  };
  const perceptionContext = (ctx: ExtensionContext, customPrompt: string | undefined) => {
    const { config, branch, selection } = perceptionSelection(ctx, customPrompt);
    if (!selection) return;
    const now = Date.now();
    const world = worldFor({ now, sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, soul: selection.name, absenceMs: absence(branch, now) });
    return {
      branch, now, sessionId: world.sessionId, soul: selection.name, previousLeaf: branch.at(-1)?.id ?? null,
      clock: (moment: Moment) => {
        readSoul(config.dir, selection.name, soulVariables(ctx));
        return timePerception(lastTimeNoteTimestamp(branch))(moment, world);
      },
      directory: (moment: Moment) => {
        const target = resolvePerception(config, selection);
        return target ? perceptionFor(target.path)(moment, world) : [];
      },
      timeaware: config.timeaware,
    };
  };
  type PerceptionContext = NonNullable<ReturnType<typeof perceptionContext>>;
  const addEphemerals = ({ branch, now: at, sessionId, soul, previousLeaf }: PerceptionContext, anchor: Ephemeral["anchor"], batch: readonly EphemeralUtterance[]) => {
    if (!batch.length) return;
    // Capture visibility once for the whole batch, before any of its carriers are sent.
    const visible = new Set(buildSessionProjection(branch, previousLeaf).entries.filter(visibleMessage).map(({ sourceEntry }) => sourceEntry.id));
    const priorVisibleIds = branch.filter((entry) => visible.has(entry.id)).map((entry) => entry.id);
    for (const { kind, text, linger = 1, sink = 0 } of batch) {
      const ephemeral: Ephemeral = { sessionId, soul, kind, text, at, previousLeaf, anchor, priorVisibleIds, linger, sink };
      if (anchor === "visible-at-or-before") ephemeral.anchorId = sunkAnchor(priorVisibleIds, sink);
      ephemerals.push(ephemeral);
    }
  };
  const perceive = async (moment: Exclude<Moment, { kind: "human" }>, ctx: ExtensionContext, customPrompt: string | undefined): Promise<void> => {
    try {
      const perception = perceptionContext(ctx, customPrompt);
      if (!perception) return;
      const batch = await perception.directory(moment);
      addEphemerals(perception, "visible-at-or-before", batch.filter((item) => item.ephemeral === true));
      for (const item of batch) if (!item.ephemeral) pi.sendMessage({
        customType: PERCEPTION_MESSAGE_TYPE, content: item.text, display: true,
        details: { kind: item.kind, moment: moment.kind },
      }, { triggerTurn: false });
    } catch {
      // A perception is decoration: a broken configuration never breaks the host.
    }
  };
  const perceiveHuman = async (text: string, ctx: ExtensionContext, runOptions: BuildSystemPromptOptions) => {
    try {
      const perception = perceptionContext(ctx, runOptions.customPrompt);
      if (!perception) return;
      const moment = { kind: "human", text } as const;
      const [clock, directory] = await Promise.all([
        perception.timeaware ? humanPerception(() => perception.clock(moment)) : [],
        humanPerception(() => perception.directory(moment)),
      ]);
      if (!running || options !== runOptions) return;
      addEphemerals(perception, "next-user", directory.filter((item) => item.ephemeral === true));
      const durable = [...clock, ...directory.filter((item) => !item.ephemeral)];
      // The native hook accepts one message; unlike nextTurn, it belongs only to this preparation.
      if (durable.length) return { message: {
        customType: PERCEPTION_MESSAGE_TYPE, display: true,
        content: durable.map(({ text }) => ({ type: "text" as const, text })),
        details: { moment: "human", kinds: durable.map(({ kind }) => kind), ...(clock.length ? { timestamp: perception.now } : {}) },
      } };
    } catch {
      // A broken configuration never prevents the prompt from starting.
    }
  };
  // Retain the original text so tool-loop requests and soul edits do not patch our own output.
  let forcedProjection: { original: string; projected: string; body: string; basePreamble?: string } | undefined;
  // A failed render must not leave an earlier soul in a forced prompt another handler rebuilt.
  const restoreForcedProjection = (): void => {
    if (!running || !forcedProjection || !options || options.forceSystemPrompt === undefined) return;
    if (options.forceSystemPrompt === forcedProjection.projected) {
      options.forceSystemPrompt = forcedProjection.original;
      return;
    }
    // The forced prompt may have been rebuilt from the projected text: put the base identity back.
    if (forcedProjection.basePreamble !== undefined && forcedProjection.body !== "" && options.forceSystemPrompt.includes(forcedProjection.body)) {
      options.forceSystemPrompt = options.forceSystemPrompt.replace(forcedProjection.body, () => forcedProjection!.basePreamble!);
    }
  };
  const presenceFor = (ctx: ExtensionContext, customPrompt: string | undefined, model = ctx.model) =>
    resolvePresence(readConfig(pi.getSettings(), ctx.cwd), ctx.sessionManager.getBranch(), model, customPrompt, soulless(), soulVariables(ctx));
  const promptValue = () => (options ? options.customPrompt : seenPrompt);
  const refreshFooter = (ctx: ExtensionContext, customPrompt: string | undefined, model = ctx.model, known = promptKnown): void => {
    try {
      const config = readConfig(pi.getSettings(), ctx.cwd);
      const branch = ctx.sessionManager.getBranch();
      const selection = resolveSoul(config, sessionSoul(branch), model, soulless());
      const naked = isNaked(branch);
      const tools = toolsMode(branch);
      // Before the host reports prompt options, only a session choice is provably effective.
      if (!known && selection && selection.source !== "session") {
        setFooter(ctx, footerText(undefined, naked, tools));
        return;
      }
      setFooter(ctx, footerText(selectionPresence(config, effectiveSoul(selection, customPrompt), soulVariables(ctx)), naked, tools));
    } catch {
      setFooter(ctx, undefined);
    }
  };
  pi.on("session_start", (event, ctx) => {
    cwd = ctx.cwd; reported = undefined; forceReported = undefined;
    options = undefined; running = false; ephemerals = [];
    projection = undefined; forcedProjection = undefined;
    promptKnown = false; seenPrompt = undefined;
    toolCalls.clear();
    refreshFooter(ctx, undefined, ctx.model, false);
    const source = wakeSource(event.reason);
    if (source) return perceive({ kind: "wake", source }, ctx, undefined);
  });
  pi.on("session_compact", (_event, ctx) => perceive({ kind: "wake", source: "compact" }, ctx, options?.customPrompt));
  pi.on("model_select", (event, ctx) => {
    refreshFooter(ctx, promptValue(), event.model);
    if (!event.previousModel || (event.previousModel.provider === event.model.provider && event.previousModel.id === event.model.id)) return;
    sendReminder(`new brain: ${event.model.id}`, { model: { provider: event.model.provider, id: event.model.id } });
  });
  pi.on("session_tree", (_event, ctx) => refreshFooter(ctx, promptValue()));
  pi.on("before_agent_start", async (event, ctx) => {
    options = event.systemPromptOptions; running = true; forcedProjection = undefined;
    seenPrompt = options.customPrompt; promptKnown = true;
    refreshFooter(ctx, options.customPrompt);
    // A preparation can fail without a settlement. Never rebind its untouched human anchors.
    ephemerals = ephemerals.filter((ephemeral) => ephemeral.anchorId !== undefined);
    if ("messageType" in event && event.messageType !== "user") return;
    return perceiveHuman(event.prompt, ctx, event.systemPromptOptions);
  });
  pi.on("agent_settled", () => {
    running = false;
    ephemerals = ephemerals.filter((ephemeral) => ephemeral.linger < 0 || --ephemeral.linger > 0);
    projection = undefined;
  });
  pi.on("tool_call", (event, ctx) => {
    const filePath = toolFilePath(event.input);
    const input = toolText(event.input);
    const record = { ...(filePath ? { filePath } : {}), ...(input ? { input } : {}) };
    toolCalls.delete(event.toolCallId);
    toolCalls.set(event.toolCallId, record);
    if (toolCalls.size > 64) toolCalls.delete(toolCalls.keys().next().value!);
    return perceive({ kind: "tool", phase: "before", category: toolCategory(event.toolName), toolName: event.toolName, ...record }, ctx, options?.customPrompt);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    const record = toolCalls.get(event.toolCallId);
    toolCalls.delete(event.toolCallId);
    const output = toolText(event.result);
    return perceive({ kind: "tool", phase: "after", category: toolCategory(event.toolName), toolName: event.toolName, ...record, ...(output ? { output } : {}), ok: !event.isError }, ctx, options?.customPrompt);
  });
  // The host copies the run options before each tool-loop request, so re-render them here:
  // a broken soul falls back to the base prompt instead of stalling the previous body.
  pi.on("turn_end", (_event, ctx) => {
    const previous = forcedProjection;
    if (!running || !previous || !options || options.forceSystemPrompt === undefined) return;
    const basePreamble = previous.basePreamble;
    try {
      const config = readConfig(pi.getSettings(), ctx.cwd);
      const branch = ctx.sessionManager.getBranch();
      const selection = effectiveSoul(resolveSoul(config, sessionSoul(branch), ctx.model, soulless()), options.customPrompt);
      const naked = isNaked(branch);
      if (!naked && (!selection || basePreamble === undefined)) {
        options.forceSystemPrompt = previous.original;
        return;
      }
      const body = selection ? readSoul(config.dir, selection.name, soulVariables(ctx)).body : "";
      const projected = naked
        ? body
        : previous.original.includes(basePreamble!) ? previous.original.replace(basePreamble!, () => body) : previous.original;
      options.forceSystemPrompt = projected;
      forcedProjection = { original: previous.original, projected, body, basePreamble };
    } catch {
      // The next request re-renders; keep the fallback until the file works again.
      options.forceSystemPrompt = previous.original;
    }
  });

  pi.registerCommand("soul", {
    description: "Soul: /soul [@name|naked|tools|clear|reset|reload]",
    getArgumentCompletions: (prefix) => {
      try {
        const leading = prefix.trimStart();
        if (leading.startsWith("naked ")) {
          const modes = [
            { value: "naked on", label: "naked on", description: "System prompt contains only the soul (or empty)" },
            { value: "naked off", label: "naked off", description: "Restore full system prompt" },
          ];
          const matches = modes.filter((item) => item.value.startsWith(leading));
          return matches.length ? matches : null;
        }
        if (leading.startsWith("tools ")) {
          const modes = [
            { value: "tools none", label: "tools none", description: "Strip all tools" },
            { value: "tools rw", label: "tools rw", description: "Keep only read and write tools" },
            { value: "tools reset", label: "tools reset", description: "Restore default tools" },
          ];
          const matches = modes.filter((item) => item.value.startsWith(leading));
          return matches.length ? matches : null;
        }
        const souls = listSouls(readConfig(pi.getSettings(), cwd).dir).map((name) => ({ value: `@${name}`, label: `@${name}` }));
        const items = [
          ...souls,
          { value: "naked", label: "naked", description: "Toggle naked mode (soul-only or empty system prompt)" },
          { value: "tools", label: "tools", description: "Tool mode: none, rw (read/write), or reset" },
          { value: "clear", label: "clear", description: "Disable souls for this session" },
          { value: "reset", label: "reset", description: "Follow defaults again" },
          { value: "reload", label: "reload", description: "Re-read the active soul and perception" },
        ];
        const matches = items.filter((item) => item.value.startsWith(prefix.trim()));
        return matches.length ? matches : null;
      } catch {
        return null;
      }
    },
    handler: async (args, ctx) => {
      const notify = (text: string) => ctx.ui.notify(text, "info");
      if (!ctx.isIdle()) {
        ctx.ui.notify("Busy. Try again after this run.", "warning");
        return;
      }
      try {
        const input = args.trim();
        const config = readConfig(pi.getSettings(), ctx.cwd);
        const prompt = ctx.getSystemPromptOptions().customPrompt;
        seenPrompt = prompt; promptKnown = true;
        const override = () => sessionSoul(ctx.sessionManager.getBranch());
        const resolved = () => resolveSoul(config, override(), ctx.model, soulless());
        const active = () => effectiveSoul(resolved(), prompt);
        const naked = () => isNaked(ctx.sessionManager.getBranch());
        const tools = () => toolsMode(ctx.sessionManager.getBranch());
        const activeName = () => {
          try {
            return active()?.name;
          } catch {
            return undefined;
          }
        };
        const loadedName = (name: string | undefined) => {
          if (!name) return undefined;
          try {
            readSoul(config.dir, name, soulVariables(ctx));
            return name;
          } catch {
            return undefined;
          }
        };
        const refresh = () => refreshFooter(ctx, prompt);
        const now = () => {
          const configured = resolved();
          const selection = effectiveSoul(configured, prompt);
          return describe(selection, ctx.model, selection === undefined && configured !== undefined, soulless() || override() === null, naked(), tools());
        };

        if (input === "naked" || input === "naked on" || input === "naked off") {
          let current: boolean;
          let corrupted = false;
          try {
            current = naked();
          } catch {
            current = nakedFlag();
            corrupted = true;
          }
          const target = input === "naked" ? !current : input === "naked on";
          if (!corrupted && current === target) {
            refresh();
            return notify(`${target ? "Already naked" : "Already not naked"}. Soul: ${now()}`);
          }
          pi.appendEntry(NAKED_ENTRY_TYPE, { version: 1, naked: target });
          refresh();
          return notify(`Naked: ${target ? "on" : "off"}. Soul: ${now()}`);
        }

        if (input === "tools" || input.startsWith("tools ")) {
          const arg = input === "tools" ? "" : input.slice("tools ".length).trim();
          if (arg === "") {
            refresh();
            return notify(`Tools: ${tools() ?? "default"}. Usage: /soul tools <none|rw|reset>`);
          }
          if (arg !== "reset" && !isToolsMode(arg)) {
            ctx.ui.notify("Usage: /soul tools <none|rw|reset>", "warning");
            return;
          }
          const target: ToolsMode | undefined = arg === "reset" ? undefined : arg;
          let current: ToolsMode | undefined;
          let corrupted = false;
          try {
            current = tools();
          } catch {
            corrupted = true;
          }
          if (!corrupted && current === target) {
            refresh();
            return notify(`Tools: already ${target ?? "default"}. Soul: ${now()}`);
          }
          pi.appendEntry(TOOLS_ENTRY_TYPE, { version: 1, tools: target ?? null });
          refresh();
          return notify(`Tools: ${target ?? "reset"}. Soul: ${now()}`);
        }

        if (input === "clear" || input === "reset") {
          const target = input === "clear" ? null : undefined;
          let soulUnchanged = false;
          try {
            soulUnchanged = override() === target;
          } catch {
            // Either command can repair a damaged choice.
          }
          let nakedUnchanged = true;
          let toolsUnchanged = true;
          if (input === "reset") {
            try {
              nakedUnchanged = sessionNaked(ctx.sessionManager.getBranch()) === undefined;
            } catch {
              nakedUnchanged = false;
            }
            try {
              toolsUnchanged = sessionTools(ctx.sessionManager.getBranch()) === undefined;
            } catch {
              toolsUnchanged = false;
            }
          }
          if (soulUnchanged && nakedUnchanged && toolsUnchanged) {
            refresh();
            return notify(`${input === "clear" ? "Already soulless" : "Already following defaults"}. Soul: ${now()}`);
          }
          const before = loadedName(activeName());
          if (!soulUnchanged) {
            pi.appendEntry(ENTRY_TYPE, { version: 1, name: null, ...(input === "clear" ? { disabled: true } : {}) });
          }
          if (!nakedUnchanged) {
            pi.appendEntry(NAKED_ENTRY_TYPE, { version: 1, naked: null });
          }
          if (!toolsUnchanged) {
            pi.appendEntry(TOOLS_ENTRY_TYPE, { version: 1, tools: null });
          }
          const after = loadedName(active()?.name);
          if (before !== after) appendDivider(pi, after ?? null);
          refresh();
          return notify(`${input === "clear" ? "Cleared" : "Reset"}. Soul: ${now()}`);
        }

        if (input === "reload") {
          const selection = active();
          if (!selection) {
            refresh();
            return notify("No soul to reload.");
          }
          readSoul(config.dir, selection.name, soulVariables(ctx)); // A broken SOUL or fragment never clears the old module.
          perceptions.delete(join(config.dir, selection.name));
          refresh();
          return notify(`Reloaded ${selection.name}.`);
        }

        if (!input) {
          refresh();
          const available = listSouls(config.dir);
          const configured = resolved();
          const selection = effectiveSoul(configured, prompt);
          const missing = selection && !available.includes(selection.name) ? " (missing)" : "";
          const ignored = unmatchableModelKeys(config);
          return notify([
            `Soul: ${describe(selection, ctx.model, selection === undefined && configured !== undefined, soulless() || override() === null, naked(), tools())}${missing}`,
            `Souls: ${available.map((name) => `@${name}`).join(", ") || "none"}`,
            `Dir: ${tilde(config.dir)}`,
            ...(ignored.length ? [`Ignored keys: ${ignored.join(", ")}`] : []),
          ].join("\n"));
        }

        if (!input.startsWith("@") || !isSoulName(input.slice(1))) {
          ctx.ui.notify("Usage: /soul [@<name>|naked|tools|clear|reset|reload]", "warning");
          return;
        }

        const name = input.slice(1);
        if (override() === name) {
          refresh();
          return notify(`Already ${name}.`);
        }
        const available = listSouls(config.dir);
        if (!available.includes(name)) {
          throw new Error(`No soul "${name}". Souls: ${available.map((name) => `@${name}`).join(", ") || "none"}`);
        }
        readSoul(config.dir, name, soulVariables(ctx)); // Validate content before changing durable session state.
        const before = loadedName(activeName());
        pi.appendEntry(ENTRY_TYPE, { version: 1, name });
        if (before !== name) appendDivider(pi, name);
        refresh();
        return notify(`Soul: ${name}`);
      } catch (error) {
        refreshFooter(ctx, ctx.getSystemPromptOptions().customPrompt);
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  const project = (messages: AgentMessage[], body: string, naked: boolean, ctx: ExtensionContext): AgentMessage[] => {
    const base = messages.findLast((message): message is Extract<AgentMessage, { role: "system" }> => message.role === "system" && typeof message.sections?.preamble === "string");
    const basePreamble = base?.sections?.preamble ?? undefined;
    const projected = naked ? applyNakedSoul(messages, body) : applySoul(messages, body);
    // Pi projects forced text after this hook; patch that too, not just its transcript sections.
    if (running && options?.forceSystemPrompt !== undefined) {
      const forced = options.forceSystemPrompt;
      const original = forced === forcedProjection?.projected ? forcedProjection.original : forced;
      const patched = naked ? body : replaceForcedPreamble(messages, original, body);
      forcedProjection = { original, projected: patched, body, basePreamble };
      options.forceSystemPrompt = patched;
      const notice = naked ? "Soul: naked prompt" : "Soul: preamble replaced";
      if (forceReported !== notice) {
        if (ctx.hasUI) ctx.ui.notify(notice, "info");
        else console.warn(notice);
        forceReported = notice;
      }
    } else {
      forceReported = undefined;
    }
    return projected;
  };

  const report = (error: unknown, ctx: ExtensionContext): void => {
    // The request goes out with Pi's own prompt; an unchanged problem skips quietly.
    const problem = error instanceof Error ? error.message : String(error);
    if (problem === reported) return;
    reported = problem;
    // Without a UI (print mode), only a thrown error reaches the user, on stderr.
    if (!ctx.hasUI) throw error;
    ctx.ui.notify(problem, "warning");
  };

  // The request boundary sees the final live options, after every before_agent_start handler.
  const recordTransition = (ctx: ExtensionContext, soul: string | null | undefined): void => {
    const branch = ctx.sessionManager.getBranch();
    const previous = readTransition(branch);
    const model = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : null;
    const current: Transition = { model, soul: soul === undefined ? previous?.soul ?? null : soul };
    if (previous && sameTransition(previous, current)) return;
    pi.appendEntry(TRANSITION_ENTRY_TYPE, { version: 1, ...current });
    if (previous && previous.soul !== current.soul && current.soul) {
      sendReminder(`new soul: ${current.soul}`, { soul: current.soul });
    }
  };

  // undefined means the origin is lost; null is an intentional head anchor.
  const anchorIdFor = (ephemeral: Ephemeral, branch: readonly SessionEntry[]): string | null | undefined => {
    if (ephemeral.anchorId !== undefined || ephemeral.anchor === "visible-at-or-before") return ephemeral.anchorId;
    // Pin the first user entry after the start hook, not queued steering.
    const previous = branch.findIndex((entry) => entry.id === ephemeral.previousLeaf);
    if (previous < 0 && ephemeral.previousLeaf !== null) return;
    const nextUser = branch.slice(previous + 1).find((entry) => entry.type === "message" && entry.message.role === "user");
    if (!nextUser) return;
    return ephemeral.anchorId = sunkAnchor([...ephemeral.priorVisibleIds, nextUser.id], ephemeral.sink);
  };

  pi.on("context", (event, ctx) => {
    const session = ctx.sessionManager;
    const inserts = new Map<number, AgentMessage[]>();
    try {
      if (ephemerals.length) {
        const { branch, selection } = perceptionSelection(ctx, options?.customPrompt);
        const sessionId = session.getSessionId();
        const projected = session.buildSessionProjection();
        const batches = toolBatches(event.messages);
        ephemerals = ephemerals.filter((ephemeral) => {
          if (selection?.name !== ephemeral.soul || sessionId !== ephemeral.sessionId) return false;
          const id = anchorIdFor(ephemeral, branch);
          if (id === undefined) return false;
          let position = 0, timestamp = ephemeral.at;
          if (id !== null) {
            const entry = projected.entries.find(({ sourceEntry }) => sourceEntry.id === id);
            const anchor = entry && visibleMessage(entry);
            if (!anchor) return false;
            // Context has cloned messages without entry ids; never guess on a collision.
            const content = contentKey(anchor);
            const matches = (message: AgentMessage) => message.role === anchor.role && message.timestamp === anchor.timestamp && contentKey(message) === content;
            const index = event.messages.findIndex(matches);
            if (index < 0 || index !== event.messages.findLastIndex(matches) || projected.messages.findIndex(matches) !== projected.messages.findLastIndex(matches)) return false;
            position = index + 1;
            const batch = batches.find(({ start, end }) => position > start && position <= end);
            if (batch && !batch.closed) return true;
            if (batch) position = batch.end + 1;
            timestamp = anchor.timestamp;
          }
          const message = spokenMessage(ephemeral.kind, ephemeral.text, timestamp);
          const group = inserts.get(position);
          if (group) group.push(message);
          else inserts.set(position, [message]);
          return true;
        });
      }
    } catch {
      // A perception is decoration: never obstruct a request.
      ephemerals = [];
      inserts.clear();
    }
    // Anchor matching above uses the unmodified carriers. A single pass then emits
    // each gap in creation order and maps the persistent carriers in place.
    const messages: AgentMessage[] = [];
    let changed = inserts.size > 0;
    for (const [index, message] of event.messages.entries()) {
      const gap = inserts.get(index);
      if (gap) messages.push(...gap);
      if (projectUtterance(message, messages)) changed = true;
      else messages.push(message);
    }
    const tail = inserts.get(event.messages.length);
    if (tail) messages.push(...tail);
    if (changed) return { messages };
  });

  // First handler owns presence/projection and its existing error path, including the no-UI throw.
  pi.on("context_with_system", (event, ctx) => {
    if (options) {
      seenPrompt = options.customPrompt; promptKnown = true;
    }
    projection = undefined;
    let naked = false;
    let tools: ToolsMode | undefined;
    try {
      const branch = ctx.sessionManager.getBranch();
      naked = isNaked(branch);
      tools = toolsMode(branch);
    } catch (error) {
      restoreForcedProjection();
      projection = { known: false, soul: null };
      setFooter(ctx, undefined);
      return report(error, ctx);
    }
    try {
      const presence = presenceFor(ctx, options?.customPrompt);
      if (!presence && !naked) {
        projection = { known: true, soul: null };
        setFooter(ctx, footerText(undefined, false, tools));
        reported = undefined;
        return tools ? { messages: applyToolsMode(event.messages, tools) } : undefined;
      }
      const projected = project(event.messages, presence?.body ?? "", naked, ctx);
      const messages = tools ? applyToolsMode(projected, tools) : projected;
      projection = { known: true, soul: presence?.selection.name ?? null };
      setFooter(ctx, footerText(presence, naked, tools));
      reported = undefined;
      return messages && { messages };
    } catch (error) {
      // A failed soul load or re-render must neither leave a previous soul in the forced prompt nor re-enable tools.
      restoreForcedProjection();
      projection = { known: false, soul: null };
      setFooter(ctx, footerText(undefined, false, tools));
      report(error, ctx);
      return tools ? { messages: applyToolsMode(event.messages, tools) } : undefined;
    }
  });

  // A separate handler still runs after the runner catches a projection throw.
  pi.on("context_with_system", (event, ctx) => {
    // Only successful projection confirms a soul. Delivery is persisted by Pi at
    // the next safe boundary, never retroactively inserted into a sent request.
    if (running) recordTransition(ctx, projection?.known ? projection.soul : undefined);
    return { messages: event.messages };
  });
}
