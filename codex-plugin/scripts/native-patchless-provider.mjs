/**
 * Experimental Patchless External Provider & Native Subagent Configuration Engine (P0).
 *
 * STATUS: Experimental / not wired into the Settings Apply production path yet.
 * Stock desktop 0.171.0-alpha.13.2 applies the role's model and effort but
 * sends its requests to the parent's provider. See references/capabilities.md.
 * A configured role alone cannot establish cross-provider execution.
 *
 * Replaces fragile Codex binary patching with standard Codex configuration
 * primitives proven across the Codex ecosystem (oil-oil/codex-deepseek-subagent,
 * duolahypercho/codex-router, HernanJiang/CodexRouter):
 *
 * 1. Base catalog discovery via `codex debug models` (or explicit catalog snapshot),
 *    merged with external provider models while preserving the host's native
 *    collaboration tools. The upstream v1 arrangement is opt-in for isolated
 *    compatibility experiments only.
 * 2. Two patchless transport modes:
 *    - Direct Responses API (`mode: "direct"`): connects straight to Responses-capable
 *      vendors (e.g. DeepSeek) using `[model_providers.<id>.auth]` -> `credential-get.mjs`
 *      with zero plaintext keys in `config.toml` and zero background daemon.
 *    - Patchless Local Gateway (`mode: "gateway"`): connects protocol-converting
 *      third-party APIs through our loopback gateway (`127.0.0.1`) with
 *      `requires_openai_auth = false` (preventing Codex Desktop concurrent ChatGPT
 *      refresh-token races).
 * 3. Managed standalone role TOML under `<codexHome>/agents/<role>.toml` with
 *    explicit `model_reasoning_effort`, text-only modality guard, leaf anti-recursion
 *    guard, and SHA-256 user-edit protection.
 * 4. Transactional install / uninstall with file lock, timestamped backup, atomic
 *    writes, and automatic rollback on failure.
 * 5. Ground-truth SQLite verification against `<codexHome>/state_*.sqlite` `threads`
 *    table (`model_provider`, `model`, `reasoning_effort`, `agent_role`) + sentinel token.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { withFileLock } from "./plugin-state.mjs";

export const PATCHLESS_PROVIDER_BEGIN = "# BEGIN SOL-LUNA-PATCHLESS-PROVIDER";
export const PATCHLESS_PROVIDER_END = "# END SOL-LUNA-PATCHLESS-PROVIDER";
export const PARENT_MULTI_AGENT_VERSION = "v1";
export const PATCHLESS_SCHEMA_VERSION = 1;
const VALID_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const VALID_SANDBOX_MODES = new Set(["read-only", "workspace-write", "danger-full-access"]);
const OPENAI_MODEL_PREFIX_RE = /^(?:gpt-|o[1-9]|codex-)/i;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CREDENTIAL_GET_SCRIPT = path.join(SCRIPT_DIR, "credential-get.mjs");

export const LEAF_SUBAGENT_GUARD_BLOCK = [
  "<native_subagent_leaf_guard>",
  "You are a leaf subagent executing a bounded delegated task.",
  "Do not call spawn_agent or launch nested subagents unless the parent explicitly authorizes nested delegation.",
  "Use native messages for the English handoff to the parent. Once delivered, end without repeating the handoff in a final reply.",
  "</native_subagent_leaf_guard>",
].join("\n");

function sha256Text(text) {
  return createHash("sha256").update(String(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n"), "utf8").digest("hex");
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function tomlStringArray(values) {
  return `[${values.map((item) => tomlString(item)).join(", ")}]`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function atomicWriteFile(filePath, content, mode = 0o600) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf8", mode, flag: "wx" });
    await rename(temp, filePath);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function readTextIfExists(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function isOpenAiFamilyModel(model) {
  return typeof model === "string" && OPENAI_MODEL_PREFIX_RE.test(model.trim());
}

export function resolvePatchlessPaths(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")) {
  const home = path.resolve(codexHome);
  const stateDir = path.join(home, "sol-luna-patchless");
  return {
    home,
    config: path.join(home, "config.toml"),
    catalog: path.join(home, "models-patchless-router.json"),
    agentsDir: path.join(home, "agents"),
    stateDir,
    backupsDir: path.join(stateDir, "backups"),
    manifest: path.join(stateDir, "manifest.json"),
    lock: path.join(stateDir, "manager.lock"),
  };
}

export function parseTopLevelTomlString(configText, key) {
  const lines = String(configText || "").replace(/\r\n/g, "\n").split("\n");
  const pattern = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*(.+?)\\s*(?:#.*)?$`);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) break;
    const match = pattern.exec(line);
    if (!match) continue;
    try {
      const parsed = JSON.parse(match[1]);
      if (typeof parsed === "string") return parsed;
    } catch {
      const single = /^'(.*)'$/.exec(match[1]);
      if (single) return single[1];
    }
  }
  return null;
}

export function parseTableBool(configText, table, key) {
  const lines = String(configText || "").replace(/\r\n/g, "\n").split("\n");
  const headerRe = new RegExp(`^\\[\\s*${table.split(".").map(escapeRegExp).join("\\s*\\.\\s*")}\\s*\\]\\s*(?:#.*)?$`);
  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*(true|false)\\s*(?:#.*)?$`);
  let inTable = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inTable = headerRe.test(trimmed);
      continue;
    }
    if (!inTable) continue;
    const match = keyRe.exec(line);
    if (match) return match[1] === "true";
  }
  return null;
}

export function parseTableString(configText, table, key) {
  const lines = String(configText || "").replace(/\r\n/g, "\n").split("\n");
  const headerRe = new RegExp(`^\\[\\s*${table.split(".").map(escapeRegExp).join("\\s*\\.\\s*")}\\s*\\]\\s*(?:#.*)?$`);
  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*(.+?)\\s*(?:#.*)?$`);
  let inTable = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inTable = headerRe.test(trimmed);
      continue;
    }
    if (!inTable) continue;
    const match = keyRe.exec(line);
    if (!match) continue;
    try {
      const parsed = JSON.parse(match[1]);
      if (typeof parsed === "string") return parsed;
    } catch {
      const single = /^'(.*)'$/.exec(match[1]);
      if (single) return single[1];
    }
  }
  return null;
}

function setTableString(configText, table, key, value) {
  const lines = String(configText || "").replace(/\r\n/g, "\n").split("\n");
  const assignment = `${key} = ${tomlString(value)}`;
  const headerRe = new RegExp(`^\\[\\s*${table.split(".").map(escapeRegExp).join("\\s*\\.\\s*")}\\s*\\]\\s*(?:#.*)?$`);
  const start = lines.findIndex((line) => headerRe.test(line.trim()));
  if (start < 0) {
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (lines.length) lines.push("");
    lines.push(`[${table}]`, assignment);
    return `${lines.join("\n").trimEnd()}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim().startsWith("[")) {
      end = i;
      break;
    }
  }
  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`);
  for (let i = start + 1; i < end; i += 1) {
    if (keyRe.test(lines[i])) {
      lines[i] = assignment;
      return `${lines.join("\n").trimEnd()}\n`;
    }
  }
  lines.splice(end, 0, assignment);
  return `${lines.join("\n").trimEnd()}\n`;
}

function setTopLevelKey(configText, key, value) {
  const lines = String(configText || "").replace(/\r\n/g, "\n").split("\n");
  const assignment = `${key} = ${tomlString(value)}`;
  const firstTable = lines.findIndex((line) => line.trim().startsWith("["));
  const limit = firstTable >= 0 ? firstTable : lines.length;
  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`);
  for (let i = 0; i < limit; i += 1) {
    if (keyRe.test(lines[i])) {
      lines[i] = assignment;
      return `${lines.join("\n").trimEnd()}\n`;
    }
  }
  lines.splice(limit, 0, assignment);
  if (limit > 0 && lines[limit - 1].trim()) {
    lines.splice(limit + 1, 0, "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function removeTopLevelKeyIfValue(configText, key, expectedValue) {
  const current = parseTopLevelTomlString(configText, key);
  if (current !== expectedValue) return configText;
  const lines = String(configText || "").replace(/\r\n/g, "\n").split("\n");
  const firstTable = lines.findIndex((line) => line.trim().startsWith("["));
  const limit = firstTable >= 0 ? firstTable : lines.length;
  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`);
  const kept = lines.filter((line, idx) => !(idx < limit && keyRe.test(line)));
  return kept.join("\n").trimEnd() ? `${kept.join("\n").trimEnd()}\n` : "";
}

function setTableBool(configText, table, key, value) {
  const lines = String(configText || "").replace(/\r\n/g, "\n").split("\n");
  const assignment = `${key} = ${value ? "true" : "false"}`;
  const headerRe = new RegExp(`^\\[\\s*${table.split(".").map(escapeRegExp).join("\\s*\\.\\s*")}\\s*\\]\\s*(?:#.*)?$`);
  const start = lines.findIndex((line) => headerRe.test(line.trim()));
  if (start < 0) {
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (lines.length) lines.push("");
    lines.push(`[${table}]`, assignment);
    return `${lines.join("\n").trimEnd()}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim().startsWith("[")) {
      end = i;
      break;
    }
  }
  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`);
  for (let i = start + 1; i < end; i += 1) {
    if (keyRe.test(lines[i])) {
      lines[i] = assignment;
      return `${lines.join("\n").trimEnd()}\n`;
    }
  }
  lines.splice(end, 0, assignment);
  return `${lines.join("\n").trimEnd()}\n`;
}

function multiAgentFlag(config) {
  // The desktop also accepts a feature table with an enabled flag and options.
  if (/^\s*\[\s*features\s*\.\s*multi_agent_v2\s*\]\s*(?:#.*)?$/m.test(config)) {
    return { table: "features.multi_agent_v2", key: "enabled" };
  }
  return { table: "features", key: "multi_agent_v2" };
}

function removeTableKey(configText, table, key, expectedValue = null) {
  const lines = String(configText || "").replace(/\r\n/g, "\n").split("\n");
  const headerRe = new RegExp(`^\\[\\s*${table.split(".").map(escapeRegExp).join("\\s*\\.\\s*")}\\s*\\]\\s*(?:#.*)?$`);
  const start = lines.findIndex((line) => headerRe.test(line.trim()));
  if (start < 0) return configText;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim().startsWith("[")) {
      end = i;
      break;
    }
  }
  const valuePattern = expectedValue === null ? ".*" : `${escapeRegExp(String(expectedValue))}`;
  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*${valuePattern}\\s*(?:#.*)?$`);
  const kept = lines.filter((line, idx) => !(idx > start && idx < end && keyRe.test(line)));
  return kept.join("\n").trimEnd() ? `${kept.join("\n").trimEnd()}\n` : "";
}

function providerBlock(configText) {
  const lines = String(configText || "").replace(/\r\n/g, "\n").split("\n");
  const start = lines.indexOf(PATCHLESS_PROVIDER_BEGIN);
  const end = lines.indexOf(PATCHLESS_PROVIDER_END);
  if (start === -1 && end === -1) return "";
  if (start < 0 || end <= start || lines.lastIndexOf(PATCHLESS_PROVIDER_BEGIN) !== start || lines.lastIndexOf(PATCHLESS_PROVIDER_END) !== end) {
    throw new Error("Invalid patchless provider block markers");
  }
  return lines.slice(start, end + 1).join("\n");
}

export function stripPatchlessBlock(configText) {
  const text = String(configText || "").replace(/\r\n/g, "\n");
  const block = providerBlock(text);
  const lines = text.split("\n");
  if (block) lines.splice(lines.indexOf(PATCHLESS_PROVIDER_BEGIN), block.split("\n").length);
  const cleaned = lines.join("\n").trimEnd();
  return cleaned ? `${cleaned}\n` : "";
}

export function hasForeignProviderTable(configText, providerId) {
  const stripped = stripPatchlessBlock(configText);
  const esc = escapeRegExp(providerId);
  const key = `(?:${esc}|"${esc}"|'${esc}')`;
  const re = new RegExp(`^\\s*\\[\\s*(?:model_providers|"model_providers"|'model_providers')\\s*\\.\\s*${key}(?:\\s*\\]|\\s*\\.)`, "m");
  return re.test(stripped);
}

export function buildPatchlessProviderBlock(provider) {
  const {
    providerId,
    displayName,
    baseUrl,
    mode = "direct",
    credentialTarget = null,
    nodeExecutable = process.execPath,
    credentialScript = CREDENTIAL_GET_SCRIPT,
  } = provider || {};

  if (!providerId || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(providerId)) {
    throw new Error(`Invalid providerId: ${providerId || "(empty)"}`);
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid provider baseUrl: ${baseUrl}`);
  }
  const isLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsedUrl.hostname);
  if (!["gateway", "direct"].includes(mode)) throw new Error("Unsupported provider transport mode");
  if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    throw new Error("Provider base URL cannot include credentials, a query, or a fragment");
  }
  if (mode === "direct" && ["dsh", "deepseek"].includes(credentialTarget) && parsedUrl.origin !== "https://api.deepseek.com") {
    throw new Error("DSH credentials require the official DeepSeek origin");
  }
  if (mode === "gateway") {
    if (parsedUrl.protocol !== "http:" || !isLoopback) {
      throw new Error("Gateway mode provider baseUrl must be loopback HTTP");
    }
  } else if (parsedUrl.protocol !== "https:" && !(parsedUrl.protocol === "http:" && isLoopback)) {
    throw new Error("Direct mode provider baseUrl must be HTTPS or loopback HTTP");
  }

  const lines = [
    `[model_providers.${providerId}]`,
    `name = ${tomlString(displayName || providerId)}`,
    `base_url = ${tomlString(baseUrl)}`,
    'wire_api = "responses"',
  ];

  if (mode === "gateway") {
    // HernanJiang/CodexRouter 3.0.2 fix: prevent Codex Desktop concurrent
    // ChatGPT OAuth refresh-token race loops on local loopback providers.
    lines.push(
      "requires_openai_auth = false",
      "supports_websockets = false",
      "request_max_retries = 0",
      "stream_max_retries = 0",
    );
  } else {
    if (!credentialTarget) {
      throw new Error(`Direct provider ${providerId} requires credentialTarget for zero-plaintext auth`);
    }
    lines.push(
      "",
      `[model_providers.${providerId}.auth]`,
      `command = ${tomlString(nodeExecutable)}`,
      `args = ${tomlStringArray([credentialScript, "--target", credentialTarget])}`,
      "timeout_ms = 5000",
      "refresh_interval_ms = 0",
    );
  }
  return lines.join("\n");
}

export function buildPatchlessAgentToml({
  roleName,
  description,
  model,
  providerId,
  reasoningEffort = "high",
  sandboxMode = "workspace-write",
  supportsVision = false,
  extraInstructions = "",
} = {}) {
  if (!roleName || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(roleName)) {
    throw new Error(`Invalid roleName: ${roleName || "(empty)"}`);
  }
  if (!model || typeof model !== "string") throw new Error("model is required");
  if (!providerId || typeof providerId !== "string") throw new Error("providerId is required");
  if (!VALID_EFFORTS.has(reasoningEffort)) throw new Error(`Unsupported reasoningEffort: ${reasoningEffort}`);
  if (!VALID_SANDBOX_MODES.has(sandboxMode)) throw new Error(`Unsupported sandboxMode: ${sandboxMode}`);

  const modalityNote = supportsVision
    ? "Visual inputs are supported when provided by the parent."
    : "You are text-only. Do not claim to inspect images, videos, or screenshots; if visual evidence is missing, ask the parent for textual facts.";

  const instructions = [
    `You are a focused ${roleName} subagent running inside Codex.`,
    "Complete the bounded task assigned by the parent agent, use available tools when needed, and cite exact files and verification results.",
    modalityNote,
    ...(extraInstructions ? [String(extraInstructions).trim()] : []),
    "",
    LEAF_SUBAGENT_GUARD_BLOCK,
  ].join("\n");

  const desc = description || `${roleName} subagent routed via patchless provider ${providerId} (${model}).`;
  return [
    "# Managed by codex-multimodel-subagent-router (patchless provider).",
    `name = ${tomlString(roleName)}`,
    `description = ${tomlString(desc)}`,
    `model = ${tomlString(model)}`,
    `model_provider = ${tomlString(providerId)}`,
    `model_reasoning_effort = ${tomlString(reasoningEffort)}`,
    `sandbox_mode = ${tomlString(sandboxMode)}`,
    `developer_instructions = ${tomlString(instructions)}`,
    "",
  ].join("\n");
}

export function mergeProviderCatalog({
  baseCatalog,
  externalModels = [],
  parentModel,
  legacyV1 = false,
} = {}) {
  if (!baseCatalog || !Array.isArray(baseCatalog.models)) {
    throw new Error("baseCatalog must contain a models array");
  }
  if (!parentModel || typeof parentModel !== "string") {
    throw new Error("parentModel is required for catalog verification");
  }
  if (!Array.isArray(externalModels) || externalModels.length === 0) {
    throw new Error("At least one external model definition is required");
  }

  const merged = structuredClone(baseCatalog.models);
  const slugs = new Set(merged.map(item => item.slug));

  let parentEntry = null;
  let parentOriginalVersion = null;
  for (const item of merged) {
    if (item.slug === parentModel) {
      parentEntry = item;
      parentOriginalVersion = item.multi_agent_version ?? null;
      if (legacyV1) item.multi_agent_version = PARENT_MULTI_AGENT_VERSION;
      break;
    }
  }
  if (!parentEntry) {
    throw new Error(`Parent model ${parentModel} was not found in base catalog`);
  }

  for (const ext of externalModels) {
    if (!ext?.slug || typeof ext.slug !== "string") {
      throw new Error("Each external model must have a string slug");
    }
    if (slugs.has(ext.slug)) throw new Error(`External model slug conflicts with another catalog entry: ${ext.slug}`);
    slugs.add(ext.slug);
    merged.push(structuredClone(ext));
  }

  merged.sort((left, right) => String(left.slug || "").localeCompare(String(right.slug || "")));
  return {
    catalog: { ...baseCatalog, models: merged },
    parentOriginalVersion,
  };
}

export function loadBaseCatalogFromCodex({
  codexBin,
  codexHome,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (!codexBin) throw new Error("codexBin is required to run `codex debug models`");
  const env = { ...process.env };
  if (codexHome) env.CODEX_HOME = path.resolve(codexHome);
  const stdout = execFileSyncImpl(codexBin, ["debug", "models", "--bundled"], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 45_000,
  });
  const parsed = JSON.parse(stdout);
  if (!parsed || !Array.isArray(parsed.models)) {
    throw new Error("`codex debug models` returned invalid catalog JSON");
  }
  return parsed;
}

export function composePatchlessConfig(configText, {
  providers = [],
  catalogPath,
  disableMultiAgentV2 = false,
  topLevelModel = null,
  clearExternalSubagentDefaults = false,
} = {}) {
  const base = stripPatchlessBlock(configText);
  const seenProviderIds = new Set();
  for (const provider of providers) {
    const pid = typeof provider?.providerId === "string" ? provider.providerId.trim() : "";
    if (!pid || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(pid)) {
      throw new Error(`Invalid providerId: ${provider?.providerId || "(empty)"}`);
    }
    const normalizedPid = pid.toLowerCase();
    if (seenProviderIds.has(normalizedPid)) {
      throw new Error(`Duplicate providerId in patchless router config: ${pid}`);
    }
    seenProviderIds.add(normalizedPid);
    if (hasForeignProviderTable(base, pid)) {
      throw new Error(`User-owned [model_providers.${pid}] conflicts with patchless router config`);
    }
  }

  let next = base;
  if (catalogPath) {
    next = setTopLevelKey(next, "model_catalog_json", catalogPath);
  }
  if (disableMultiAgentV2) {
    const flag = multiAgentFlag(next);
    next = setTableBool(next, flag.table, flag.key, false);
  }

  const effectiveMainModel = topLevelModel || parseTopLevelTomlString(next, "model");
  if (clearExternalSubagentDefaults && effectiveMainModel && !isOpenAiFamilyModel(effectiveMainModel)) {
    // Opt-in only (per HernanJiang/CodexRouter): clear OpenAI v2 subagent defaults when root model is external.
    // Callers using installPatchlessProviders record & restore these keys on uninstall.
    next = removeTableKey(next, "agents", "default_subagent_model");
    next = removeTableKey(next, "agents", "default_subagent_reasoning_effort");
  }

  if (providers.length > 0) {
    const blocks = providers.map((provider) => buildPatchlessProviderBlock(provider));
    const managed = [PATCHLESS_PROVIDER_BEGIN, ...blocks, PATCHLESS_PROVIDER_END].join("\n");
    next = `${next.trimEnd()}${next.trimEnd() ? "\n\n" : ""}${managed}\n`;
  }
  return next;
}

async function createBackup(paths, roleFiles = []) {
  const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const backupDir = path.join(paths.backupsDir, stamp);
  await mkdir(backupDir, { recursive: true });
  const targets = [paths.config, paths.catalog, paths.manifest, ...roleFiles];
  for (const file of targets) {
    if (existsSync(file)) {
      const rel = path.relative(paths.home, file).replace(/[\\/]/g, "__");
      await copyFile(file, path.join(backupDir, rel));
    }
  }
  return backupDir;
}

function parseManifest(raw) {
  if (raw === null) return null;
  const manifest = JSON.parse(raw);
  if (manifest?.schema_version !== PATCHLESS_SCHEMA_VERSION || !Array.isArray(manifest.managed_roles)
      || !manifest.managed_roles.every(name => typeof name === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name)
        && /^[a-f0-9]{64}$/.test(manifest.role_sha256?.[name]))) {
    throw new Error("Invalid patchless ownership manifest");
  }
  return manifest;
}

function checkBlockOwnership(config, manifest) {
  const block = providerBlock(config);
  if (manifest?.provider_block_sha256 !== undefined) {
    if (sha256Text(block) !== manifest.provider_block_sha256) throw new Error("Managed provider block changed since installation");
  } else if (block && !manifest) {
    throw new Error("Existing provider block has no ownership manifest");
  }
}

// Only compensate writes completed by this transaction. An editor can change
// unrelated files while the installer holds its own cross-process lock.
function configTransaction() {
  const changes = [];
  async function write(file, value, mode) {
    if (value === null) await unlink(file);
    else await atomicWriteFile(file, value, mode);
  }
  return {
    async replace(file, before, after, mode = 0o600) {
      if (await readTextIfExists(file) !== before) throw new Error(`File changed during configuration: ${file}`);
      if (before === after) return;
      await write(file, after, mode);
      changes.push({ file, before, after, mode });
    },
    async rollback(cause) {
      const errors = [];
      for (const { file, before, after, mode } of changes.reverse()) {
        try {
          if (await readTextIfExists(file) !== after) throw new Error(`Later edit preserved: ${file}`);
          await write(file, before, mode);
        } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError([cause, ...errors], "Patchless configuration recovery needs review");
      throw cause;
    },
  };
}

export async function installPatchlessProviders({
  codexHome,
  baseCatalog,
  parentModel = null,
  providers = [],
  roles = [],
  externalModels = [],
  clearExternalSubagentDefaults = false,
  now = () => new Date().toISOString(),
  legacyV1 = false,
} = {}) {
  const paths = resolvePatchlessPaths(codexHome);
  await mkdir(paths.stateDir, { recursive: true });

  return withFileLock(paths.lock, async () => {
    const configBefore = await readTextIfExists(paths.config);
    const existingConfig = configBefore ?? "";
    const existingManifestRaw = await readTextIfExists(paths.manifest);
    const previousManifest = parseManifest(existingManifestRaw);
    checkBlockOwnership(existingConfig, previousManifest);
    const flag = multiAgentFlag(existingConfig);
    if (previousManifest && Boolean(previousManifest.managed_multi_agent_v2) !== legacyV1) {
      throw new Error("Uninstall the previous patchless configuration before switching collaboration modes");
    }
    if (previousManifest && (parseTopLevelTomlString(existingConfig, "model_catalog_json") !== paths.catalog
        || (previousManifest.managed_multi_agent_v2 && (parseTableBool(existingConfig, flag.table, flag.key) !== false
        || (previousManifest.managed_multi_agent_v2_table || "features") !== flag.table)))) {
      throw new Error("Managed catalog selection or feature flag changed since installation");
    }
    if (previousManifest?.managed_subagent_defaults && clearExternalSubagentDefaults &&
        ["default_subagent_model", "default_subagent_reasoning_effort"].some(key => parseTableString(existingConfig, "agents", key) !== null)) {
      throw new Error("Subagent defaults changed since installation");
    }
    const previousCatalog = await readTextIfExists(paths.catalog);
    if (previousCatalog !== null && (!previousManifest || sha256Text(previousCatalog) !== previousManifest.catalog_sha256)) {
      throw new Error("Refusing to replace an unowned or user-modified catalog");
    }

    const effectiveParentModel = parentModel || parseTopLevelTomlString(existingConfig, "model");
    if (!effectiveParentModel) {
      throw new Error("parentModel is required (not found in config.toml or arguments)");
    }

    // Reject duplicate role names before touching disk (case-insensitive for Windows safety)
    const seenRoleNames = new Set();
    for (const role of roles) {
      const normalizedRole = typeof role?.roleName === "string" ? role.roleName.trim().toLowerCase() : "";
      if (normalizedRole && seenRoleNames.has(normalizedRole)) {
        throw new Error(`Duplicate roleName in patchless router config: ${role.roleName}`);
      }
      if (normalizedRole) seenRoleNames.add(normalizedRole);
    }

    // Protect user-modified managed role files
    const roleTargets = roles.map((role) => ({
      role,
      filePath: path.join(paths.agentsDir, `${role.roleName}.toml`),
      content: buildPatchlessAgentToml(role),
    }));
    const prevHashes = previousManifest?.role_sha256 || {};
    for (const target of roleTargets) {
      const current = await readTextIfExists(target.filePath);
      target.before = current;
      if (current !== null) {
        const expectedPrev = prevHashes[target.role.roleName];
        if (!expectedPrev || sha256Text(current) !== expectedPrev) {
          throw new Error(`Refusing to overwrite user-modified agent file: ${target.filePath}`);
        }
      }
    }

    const trackedRoleFiles = [
      ...new Set([
        ...roleTargets.map((item) => item.filePath),
        ...(previousManifest?.managed_roles || []).map((name) => path.join(paths.agentsDir, `${name}.toml`)),
      ]),
    ];
    const backupDir = await createBackup(paths, trackedRoleFiles);
    const transaction = configTransaction();

    try {
      const { catalog, parentOriginalVersion } = mergeProviderCatalog({
        baseCatalog,
        externalModels,
        parentModel: effectiveParentModel,
        legacyV1,
      });
      const catalogText = `${JSON.stringify(catalog, null, 2)}\n`;
      const previousCatalogValue = previousManifest?.managed_catalog_selection
        ? previousManifest.previous_model_catalog_json
        : parseTopLevelTomlString(existingConfig, "model_catalog_json");
      const previousMultiAgentV2 = previousManifest?.managed_multi_agent_v2
        ? previousManifest.previous_multi_agent_v2
        : parseTableBool(existingConfig, flag.table, flag.key);
      const previousDefaultSubagentModel = previousManifest?.managed_subagent_defaults
        ? previousManifest.previous_default_subagent_model ?? null
        : parseTableString(existingConfig, "agents", "default_subagent_model");
      const previousDefaultSubagentEffort = previousManifest?.managed_subagent_defaults
        ? previousManifest.previous_default_subagent_reasoning_effort ?? null
        : parseTableString(existingConfig, "agents", "default_subagent_reasoning_effort");
      const willClearSubagentDefaults = Boolean(
        clearExternalSubagentDefaults
        && effectiveParentModel
        && !isOpenAiFamilyModel(effectiveParentModel)
        && (previousDefaultSubagentModel !== null || previousDefaultSubagentEffort !== null),
      );

      const nextConfig = composePatchlessConfig(existingConfig, {
        providers,
        catalogPath: paths.catalog,
        disableMultiAgentV2: legacyV1,
        topLevelModel: effectiveParentModel,
        clearExternalSubagentDefaults,
      });

      await mkdir(paths.agentsDir, { recursive: true });
      await transaction.replace(paths.catalog, previousCatalog, catalogText);
      for (const target of roleTargets) {
        await transaction.replace(target.filePath, target.before, target.content, 0o644);
      }
      // Remove previously managed roles no longer present
      const currentRoleNames = new Set(roleTargets.map((item) => item.role.roleName));
      for (const prevName of previousManifest?.managed_roles || []) {
        if (!currentRoleNames.has(prevName)) {
          const stalePath = path.join(paths.agentsDir, `${prevName}.toml`);
          const staleText = await readTextIfExists(stalePath);
          if (staleText !== null && prevHashes[prevName] && sha256Text(staleText) === prevHashes[prevName]) {
            await transaction.replace(stalePath, staleText, null, 0o644);
          }
        }
      }
      await transaction.replace(paths.config, configBefore, nextConfig);

      const roleSha256 = Object.fromEntries(
        roleTargets.map((item) => [item.role.roleName, sha256Text(item.content)]),
      );
      const managedSubagentDefaults = Boolean(willClearSubagentDefaults || previousManifest?.managed_subagent_defaults);
      const manifest = {
        schema_version: PATCHLESS_SCHEMA_VERSION,
        installed_at: now(),
        backup_dir: backupDir,
        parent_model: effectiveParentModel,
        parent_original_multi_agent_version: parentOriginalVersion,
        previous_model_catalog_json: previousCatalogValue,
        managed_catalog_selection: true,
        previous_multi_agent_v2: previousMultiAgentV2,
        managed_multi_agent_v2: legacyV1,
        managed_multi_agent_v2_table: flag.table,
        managed_subagent_defaults: managedSubagentDefaults,
        previous_default_subagent_model: managedSubagentDefaults ? previousDefaultSubagentModel : null,
        previous_default_subagent_reasoning_effort: managedSubagentDefaults ? previousDefaultSubagentEffort : null,
        managed_providers: providers.map((p) => p.providerId),
        provider_block_sha256: sha256Text(providerBlock(nextConfig)),
        managed_roles: roleTargets.map((item) => item.role.roleName),
        catalog_sha256: sha256Text(catalogText),
        role_sha256: roleSha256,
      };
      await transaction.replace(paths.manifest, existingManifestRaw, `${JSON.stringify(manifest, null, 2)}\n`);
      return { status: "configured", backupDir, manifest, paths };
    } catch (error) {
      return transaction.rollback(error);
    }
  });
}

export async function uninstallPatchlessProviders({ codexHome } = {}) {
  const paths = resolvePatchlessPaths(codexHome);
  await mkdir(paths.stateDir, { recursive: true });
  return withFileLock(paths.lock, async () => {
    const manifestRaw = await readTextIfExists(paths.manifest);
    if (!manifestRaw) return { status: "not_managed", changed: false };
    const manifest = parseManifest(manifestRaw);
    const configText = await readTextIfExists(paths.config);
    checkBlockOwnership(configText, manifest);

    const existingCatalog = await readTextIfExists(paths.catalog);
    if (existingCatalog !== null && manifest.catalog_sha256 && sha256Text(existingCatalog) !== manifest.catalog_sha256) {
      throw new Error(`Refusing to remove user-modified catalog: ${paths.catalog}`);
    }

    const roleFiles = (manifest.managed_roles || []).map((name) => path.join(paths.agentsDir, `${name}.toml`));
    const originals = new Map();
    for (const name of manifest.managed_roles || []) {
      const rolePath = path.join(paths.agentsDir, `${name}.toml`);
      const text = await readTextIfExists(rolePath);
      originals.set(rolePath, text);
      if (text !== null && manifest.role_sha256?.[name] && sha256Text(text) !== manifest.role_sha256[name]) {
        throw new Error(`Refusing to remove user-modified role file: ${rolePath}`);
      }
    }

    const backupDir = await createBackup(paths, roleFiles);
    const transaction = configTransaction();
    try {
      if (configText !== null) {
        let next = stripPatchlessBlock(configText);
        if (manifest.managed_catalog_selection && parseTopLevelTomlString(next, "model_catalog_json") === paths.catalog) {
          if (manifest.previous_model_catalog_json) {
            next = setTopLevelKey(next, "model_catalog_json", manifest.previous_model_catalog_json);
          } else {
            next = removeTopLevelKeyIfValue(next, "model_catalog_json", paths.catalog);
          }
        }
        const flag = multiAgentFlag(next);
        if (manifest.managed_multi_agent_v2 && (manifest.managed_multi_agent_v2_table || "features") === flag.table
            && parseTableBool(next, flag.table, flag.key) === false) {
          if (typeof manifest.previous_multi_agent_v2 === "boolean") {
            next = setTableBool(next, flag.table, flag.key, manifest.previous_multi_agent_v2);
          } else {
            next = removeTableKey(next, flag.table, flag.key, "false");
          }
        }
        if (manifest.managed_subagent_defaults) {
          if (typeof manifest.previous_default_subagent_model === "string" && parseTableString(next, "agents", "default_subagent_model") === null) {
            next = setTableString(next, "agents", "default_subagent_model", manifest.previous_default_subagent_model);
          }
          if (typeof manifest.previous_default_subagent_reasoning_effort === "string" && parseTableString(next, "agents", "default_subagent_reasoning_effort") === null) {
            next = setTableString(next, "agents", "default_subagent_reasoning_effort", manifest.previous_default_subagent_reasoning_effort);
          }
        }
        await transaction.replace(paths.config, configText, next);
      }

      for (const rolePath of roleFiles) {
        await transaction.replace(rolePath, originals.get(rolePath), null, 0o644);
      }
      await transaction.replace(paths.catalog, existingCatalog, null);
      await transaction.replace(paths.manifest, manifestRaw, null);
      return { status: "uninstalled", changed: true, backupDir };
    } catch (error) {
      return transaction.rollback(error);
    }
  });
}

function extractParentThreadIdFromSource(source) {
  try {
    const parent = JSON.parse(source)?.subagent?.thread_spawn?.parent_thread_id;
    return typeof parent === "string" && parent.trim() ? parent : null;
  } catch {
    return null;
  }
}

/**
 * Ground-truth route verification against Codex state_*.sqlite `threads` table
 * (adapted from oil-oil/codex-deepseek-subagent). Never trusts child self-report
 * and extracts `parent_thread_id` from `threads.source` for parent-ownership verification.
 */
export function queryChildRouteMetadata({
  codexHome,
  childThreadId,
  Database = DatabaseSync,
  maxDatabases = 32,
} = {}) {
  if (!codexHome || !childThreadId) return null;
  const home = path.resolve(codexHome);
  if (!existsSync(home)) return null;

  const candidates = [];
  for (const name of readdirSync(home)) {
    if (!/^state_.*\.sqlite$/i.test(name)) continue;
    const fullPath = path.join(home, name);
    try {
      const info = statSync(fullPath);
      if (info.isFile()) candidates.push({ mtimeMs: info.mtimeMs, fullPath });
    } catch {
      // ignore unreadable candidate
    }
  }
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);

  for (const { fullPath } of candidates.slice(0, maxDatabases)) {
    let db;
    try {
      db = new Database(fullPath, { readOnly: true, timeout: 100 });
      const cols = new Set(db.prepare("PRAGMA table_info(threads)").all().map((row) => row.name));
      if (!["id", "model_provider", "model", "reasoning_effort", "agent_role"].every((col) => cols.has(col))) {
        continue;
      }
      const selectCols = cols.has("source")
        ? "model_provider, model, reasoning_effort, agent_role, source"
        : "model_provider, model, reasoning_effort, agent_role";
      const row = db.prepare(
        `SELECT ${selectCols} FROM threads WHERE id = ?`,
      ).get(childThreadId);
      if (row) {
        return {
          dbPath: fullPath,
          parent_thread_id: cols.has("source") ? extractParentThreadIdFromSource(row.source) : null,
          model_provider: row.model_provider ?? null,
          model: row.model ?? null,
          reasoning_effort: row.reasoning_effort ?? null,
          agent_role: row.agent_role ?? null,
        };
      }
    } catch {
      // continue scanning other state DBs
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  return null;
}

export function verifyChildRouteEvidence({
  codexHome,
  childThreadId,
  expectedParentThreadId,
  childMessage,
  expectedSentinel = "NATIVE_ROUTE_OK",
  expectedProvider,
  expectedModel,
  expectedEffort,
  expectedRole,
  Database = DatabaseSync,
} = {}) {
  const metadata = queryChildRouteMetadata({ codexHome, childThreadId, Database });
  const normalizedParent = typeof expectedParentThreadId === "string" && expectedParentThreadId.trim()
    ? expectedParentThreadId.trim()
    : null;
  const expected = {
    parent_thread_id: normalizedParent,
    model_provider: expectedProvider,
    model: expectedModel,
    reasoning_effort: expectedEffort,
    agent_role: expectedRole,
  };
  const messageMatches = typeof expectedSentinel === "string" && expectedSentinel.trim().length > 0
    && typeof childMessage === "string" && childMessage.trim() === expectedSentinel;
  const parentMatches = Boolean(metadata && normalizedParent && metadata.parent_thread_id === normalizedParent);
  const metadataMatches = Boolean(metadata)
    && [expectedProvider, expectedModel, expectedEffort, expectedRole]
      .every(value => typeof value === "string" && value.trim().length > 0)
    && metadata.model_provider === expected.model_provider
    && metadata.model === expected.model
    && metadata.reasoning_effort === expected.reasoning_effort
    && metadata.agent_role === expected.agent_role;

  return {
    ok: messageMatches && metadataMatches && parentMatches,
    messageMatches,
    metadataMatches,
    parentMatches,
    metadata,
    expected,
  };
}
