/**
 * Experimental / Opt-In Runtime Gateway Guards (P2):
 * Repetition-Loop Circuit Breaker, Child Spawn Runaway Budget Tracker, and
 * Old Tool-Result Aging.
 *
 * NOTE: None of these guards are active by default in the production gateway
 * (`native-api-serve.mjs` / `createNativeApiGateway`); callers must opt in
 * explicitly, and `ChildSpawnRunawayTracker` is currently an unwired library
 * primitive.
 *
 * Adapted from upstream references:
 * 1. HernanJiang/CodexRouter (`src/logic/repetition_guard.rs`):
 *    Detects 3 adjacent identical assistant + tool-call + tool-output cycles in
 *    `/v1/responses` `input` history (hardened so normal polling with changing
 *    tool results does not false-positive).
 * 2. duolahypercho/codex-router (`src/subagent-turns.mjs`):
 *    Experimental per-spawn cumulative `newInputTokens` tracker (`2 * max(autoCompact, peakInputTokens)`).
 * 3. duolahypercho/codex-router (`docs/zh-CN/CODEX.md` Token maxxing):
 *    Opt-in aging for consumed tool results > 32 KiB (preserving AGENTS.md,
 *    SKILL.md, and the 4 most recent tool outputs), storing full originals on
 *    disk with a signed readback handle and failing open if retention fails.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export const REPETITION_LOOP_TURNS = 3;
export const SPAWN_BUDGET_MULTIPLE = 2;
export const MAX_TRACKED_SPAWNS = 256;
export const IDLE_SPAWN_MS = 15 * 60_000;
export const DEFAULT_TOOL_AGING_THRESHOLD_BYTES = 32 * 1024;
export const DEFAULT_TOOL_AGING_KEEP_RECENT = 4;

const SECTION_MARK_MESSAGE = "\u0001";
const SECTION_MARK_CALL = "\u0002";
const SECTION_MARK_OUTPUT = "\u0003";
const PRESERVED_DOC_RE = /\b(?:AGENTS\.md|SKILL\.md|CLAUDE\.md)\b/i;

function normalizeSignatureText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function extractMessageText(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.content === "string") return item.content;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

/**
 * Detect a tail of `REPETITION_LOOP_TURNS` adjacent near-identical assistant
 * cycles in a Responses API request body (`body.input`).
 *
 * Tool outputs (`function_call_output` / `custom_tool_call_output`) are folded
 * into each cycle signature so legitimate polling calls whose tool results
 * progress (e.g. `queued` -> `running` -> `completed`) are never misclassified
 * as a stuck repetition loop.
 */
export function detectRepetitionLoop(body, { threshold = REPETITION_LOOP_TURNS } = {}) {
  const input = body?.input;
  if (!Array.isArray(input) || input.length === 0) return null;

  const cycles = [];
  let current = "";
  let currentOpen = false;
  let sawOutput = false;
  let lastMessageRaw = "";

  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const type = item.type;
    if (type === "message") {
      const role = typeof item.role === "string" ? item.role : "";
      if (role === "assistant") {
        if (currentOpen) cycles.push(current);
        const text = extractMessageText(item);
        if (text.trim()) lastMessageRaw = text;
        current = `${SECTION_MARK_MESSAGE}${normalizeSignatureText(text)}`;
        currentOpen = true;
        sawOutput = false;
      } else {
        // User/system turn separates assistant cycles.
        if (currentOpen) {
          cycles.push(current);
          current = "";
          currentOpen = false;
          sawOutput = false;
        }
        cycles.push("");
      }
    } else if (type === "function_call" || type === "custom_tool_call") {
      if (currentOpen && sawOutput) {
        cycles.push(current);
        current = "";
        sawOutput = false;
      }
      const name = typeof item.name === "string" ? item.name : "";
      const args = type === "function_call" ? item.arguments : item.input;
      current += SECTION_MARK_CALL + JSON.stringify([type, name, args]);
      currentOpen = true;
    } else if (type === "function_call_output" || type === "custom_tool_call_output") {
      // Only assistant prose tolerates punctuation and case differences. Those
      // characters, content part boundaries and metadata can be the entire result.
      current += SECTION_MARK_OUTPUT + JSON.stringify([type, item.output]);
      currentOpen = true;
      sawOutput = true;
    }
  }
  if (currentOpen) cycles.push(current);

  const count = Math.max(2, Number(threshold) || REPETITION_LOOP_TURNS);
  if (cycles.length < count) return null;
  const last = cycles[cycles.length - 1];
  if (!last) return null;
  for (let offset = 2; offset <= count; offset += 1) {
    if (cycles[cycles.length - offset] !== last) return null;
  }
  return {
    turns: count,
    sample: lastMessageRaw.slice(0, 80),
  };
}

/**
 * Per-spawn child turn token runaway tracker (LRU bounded, idle-expiring).
 */
export class ChildSpawnRunawayTracker {
  constructor({
    maxTrackedSpawns = MAX_TRACKED_SPAWNS,
    idleSpawnMs = IDLE_SPAWN_MS,
    budgetMultiple = SPAWN_BUDGET_MULTIPLE,
  } = {}) {
    this.maxTrackedSpawns = maxTrackedSpawns;
    this.idleSpawnMs = idleSpawnMs;
    this.budgetMultiple = budgetMultiple;
    this.spawns = new Map();
  }

  _prune(now) {
    for (const [id, state] of this.spawns) {
      if (now - state.updatedAt > this.idleSpawnMs) this.spawns.delete(id);
    }
    while (this.spawns.size > this.maxTrackedSpawns) {
      const oldest = this.spawns.keys().next();
      if (oldest.done) break;
      this.spawns.delete(oldest.value);
    }
  }

  observe({ spawnId, model, autoCompact, acceptedInputTokens, now = Date.now() } = {}) {
    const id = typeof spawnId === "string" && spawnId.trim() ? spawnId.trim().toLowerCase() : null;
    const slug = typeof model === "string" && model.trim() ? model.trim() : null;
    if (!id || !slug) return null;

    const previous = this.spawns.get(id);
    const state = previous && previous.model === slug
      ? previous
      : {
          model: slug,
          turns: 0,
          newInputTokens: 0,
          lastInputTokens: 0,
          peakInputTokens: 0,
          startedAt: now,
          updatedAt: now,
        };

    state.turns += 1;
    state.updatedAt = now;
    if (Number.isFinite(acceptedInputTokens) && acceptedInputTokens >= 0) {
      state.newInputTokens += Math.max(0, acceptedInputTokens - state.lastInputTokens);
      state.lastInputTokens = acceptedInputTokens;
      state.peakInputTokens = Math.max(state.peakInputTokens, acceptedInputTokens);
    }

    this.spawns.delete(id);
    this.spawns.set(id, state);
    this._prune(now);

    const declared = Number.isInteger(autoCompact) && autoCompact > 0 ? autoCompact : 0;
    const held = Math.max(declared, state.peakInputTokens);
    const budget = declared > 0 ? held * this.budgetMultiple : null;
    return {
      spawnId: id,
      model: slug,
      turns: state.turns,
      newInputTokens: state.newInputTokens,
      peakInputTokens: state.peakInputTokens,
      budget,
      exceeded: budget !== null && state.newInputTokens > budget,
    };
  }

  forget(spawnId) {
    const id = typeof spawnId === "string" && spawnId.trim() ? spawnId.trim().toLowerCase() : null;
    if (id) this.spawns.delete(id);
  }

  snapshot() {
    return [...this.spawns.entries()].map(([spawnId, state]) => ({ spawnId, ...state }));
  }

  reset() {
    this.spawns.clear();
  }
}

/**
 * Opt-in old tool-result aging (fail-open: never drops content if retention fails).
 * Preserves AGENTS.md / SKILL.md / CLAUDE.md outputs and the N most recent tool results.
 */
export function ageOldToolResults(body, {
  enabled = false,
  retainDir = null,
  signingSecret = randomBytes(16).toString("hex"),
  thresholdBytes = DEFAULT_TOOL_AGING_THRESHOLD_BYTES,
  keepRecent = DEFAULT_TOOL_AGING_KEEP_RECENT,
} = {}) {
  if (!enabled || !retainDir || !body || !Array.isArray(body.input)) {
    return { body, agedCount: 0, savedBytes: 0 };
  }

  const toolOutputIndices = [];
  for (let i = 0; i < body.input.length; i += 1) {
    const item = body.input[i];
    if (item && typeof item === "object" && item.type === "function_call_output" && typeof item.output === "string") {
      toolOutputIndices.push(i);
    }
  }
  if (toolOutputIndices.length <= keepRecent) {
    return { body, agedCount: 0, savedBytes: 0 };
  }

  const candidateIndices = toolOutputIndices.slice(0, toolOutputIndices.length - keepRecent);
  let cloned = null;
  let agedCount = 0;
  let savedBytes = 0;

  try {
    mkdirSync(retainDir, { recursive: true });
  } catch {
    return { body, agedCount: 0, savedBytes: 0 };
  }

  for (const idx of candidateIndices) {
    const item = body.input[idx];
    const text = item.output;
    const byteLen = Buffer.byteLength(text, "utf8");
    if (byteLen <= thresholdBytes) continue;
    if (PRESERVED_DOC_RE.test(text.slice(0, 1024))) continue;

    try {
      const digest = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
      const handle = `${digest}-${createHmac("sha256", signingSecret).update(digest).digest("hex").slice(0, 12)}`;
      const filePath = path.join(retainDir, `${handle}.txt`);
      writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });
      const preview = text.slice(0, 320).replace(/\s+/g, " ").trim();
      const replacement = [
        `[Aged tool output retained on disk (${byteLen} bytes); handle=${handle}]`,
        `Preview: ${preview}`,
        `Readback path: ${filePath}`,
      ].join("\n");
      if (!cloned) cloned = structuredClone(body);
      cloned.input[idx].output = replacement;
      agedCount += 1;
      savedBytes += Math.max(0, byteLen - Buffer.byteLength(replacement, "utf8"));
    } catch {
      // Fail open: keep original output intact on any write error.
    }
  }

  return { body: cloned || body, agedCount, savedBytes };
}
