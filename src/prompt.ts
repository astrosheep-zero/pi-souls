import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolsMode } from "./souls.ts";

type SystemMessage = Extract<AgentMessage, { role: "system" }>;

function hasPreamble(message: AgentMessage): message is SystemMessage {
  return message.role === "system" && typeof message.sections?.preamble === "string";
}

/** Forced prompts render the latest replayed preamble; leave appended instructions intact. */
export function replaceForcedPreamble(messages: AgentMessage[], prompt: string, body: string): string {
  const preamble = messages.findLast(hasPreamble)?.sections?.preamble;
  if (!preamble || !prompt.includes(preamble)) throw new Error("Soul: replacement failed — no preamble");
  // Use a callback so $ sequences in a soul are literal, not replacement patterns.
  return prompt.replace(preamble, () => body);
}

/**
 * Request-only projection. Keep runtime sections, declaration deltas and conversation intact.
 * Pi replays every system message in order and the preamble can sit in a later one (sessions older
 * than system messages), so every preamble patch carries the soul: an old identity must not win.
 */
export function applySoul(messages: AgentMessage[], body: string): AgentMessage[] {
  if (!messages.some(hasPreamble)) throw new Error("Soul skipped: the prompt has no preamble");
  return messages.map((message) => hasPreamble(message) ? { ...message, sections: { ...message.sections, preamble: body } } : message);
}

function nakedSystemMessage(message: SystemMessage, content: string): SystemMessage {
  const { sections: _sections, ...rest } = message;
  return { ...rest, content };
}

/**
 * Naked request-only projection: strip all system prompt sections and extra system text so the
 * prompt is strictly the soul body (or empty when soulless), while preserving tool declarations
 * in place.
 */
export function applyNakedSoul(messages: AgentMessage[], body: string): AgentMessage[] {
  let placed = false;
  const result: AgentMessage[] = [];
  for (const message of messages) {
    if (message.role !== "system") {
      result.push(message);
      continue;
    }
    if (!placed) {
      placed = true;
      result.push(nakedSystemMessage(message, body));
      continue;
    }
    if (message.toolsAdded?.length || message.toolsRemoved?.length) {
      result.push(nakedSystemMessage(message, ""));
    }
  }
  if (!placed) result.unshift({ role: "system", content: body, timestamp: 0 });
  return result;
}

const RESTRICTED_TOOLS_KEPT_SECTIONS = new Set(["preamble", "addendum", "project_context", "cwd"]);
const RW_TOOLS = new Set(["read", "write"]);

function renderToolsSection(original: string, allowed: ReadonlySet<string>, keptToolNames: readonly string[]): string {
  if (allowed.size === 0) return "<tools>\n(none)\n</tools>";
  const snippetLines = original
    .split("\n")
    .filter((line) => {
      const match = /^- ([a-zA-Z0-9_-]+):/.exec(line);
      return match !== null && allowed.has(match[1]!);
    });
  if (snippetLines.length > 0) return `<tools>\n${snippetLines.join("\n")}\n</tools>`;
  const names = [...new Set(keptToolNames)].filter((name) => allowed.has(name));
  return names.length > 0 ? `<tools>\n${names.map((name) => `- ${name}`).join("\n")}\n</tools>` : "<tools>\n(none)\n</tools>";
}

/**
 * Request-only tool-mode projection:
 * - `"none"`: strip all tool declarations and tool-bound prompt sections (rules, docs, skills,
 *   extension sections), rewriting the leading `<tools>` tag to `(none)`.
 * - `"rw"`: keep only `read` and `write` tool declarations, drop all other tools and tool-bound
 *   prompt sections, and rewrite the leading `<tools>` tag to the kept read/write entries.
 */
export function applyToolsMode(messages: AgentMessage[], mode: ToolsMode): AgentMessage[] {
  const allowed = mode === "rw" ? RW_TOOLS : new Set<string>();
  const keptToolNames: string[] = [];
  if (allowed.size > 0) {
    for (const message of messages) {
      if (message.role !== "system" || !message.toolsAdded) continue;
      for (const tool of message.toolsAdded) {
        if (allowed.has(tool.name)) keptToolNames.push(tool.name);
      }
    }
  }
  let seenSystem = false;
  let seenTools = false;
  const result: AgentMessage[] = [];
  for (const message of messages) {
    if (message.role !== "system") {
      result.push(message);
      continue;
    }
    const { toolsAdded, toolsRemoved, ...rest } = message;
    const keptAdded = allowed.size > 0 ? toolsAdded?.filter((tool) => allowed.has(tool.name)) : undefined;
    const keptRemoved = allowed.size > 0 ? toolsRemoved?.filter((ref) => allowed.has(ref.name)) : undefined;
    let sections: SystemMessage["sections"] | undefined;
    if (message.sections) {
      sections = {};
      for (const [key, value] of Object.entries(message.sections)) {
        if (RESTRICTED_TOOLS_KEPT_SECTIONS.has(key)) {
          sections[key] = value;
        } else if (key === "tools" && !seenTools && typeof value === "string") {
          sections.tools = renderToolsSection(value, allowed, keptToolNames);
          seenTools = true;
        }
      }
    }
    const emptyText = rest.content === "" || (Array.isArray(rest.content) && rest.content.length === 0);
    const hasTools = Boolean(keptAdded?.length || keptRemoved?.length);
    if (seenSystem && emptyText && !hasTools && (!sections || Object.keys(sections).length === 0)) continue;
    const next: SystemMessage = {
      ...rest,
      ...(sections ? { sections } : {}),
      ...(keptAdded?.length ? { toolsAdded: keptAdded } : {}),
      ...(keptRemoved?.length ? { toolsRemoved: keptRemoved } : {}),
    };
    result.push(next);
    seenSystem = true;
  }
  return result;
}
