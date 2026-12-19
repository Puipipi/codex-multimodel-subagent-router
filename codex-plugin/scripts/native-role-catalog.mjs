/**
 * Experimental Managed Native Role Catalog for Codex (`<codexHome>/agents/router_*.toml`) (P1).
 *
 * STATUS: Experimental / not wired into the Settings Apply production path yet.
 *
 * Combines authoritative patterns from:
 * - Yeachan-Heo/oh-my-codex (`src/agents/native-config.ts`):
 *   - Model-class tiers (`frontier` / `standard` / `fast` + dedicated `computer-use`)
 *   - `<native_subagent_leaf_guard>` forbidding nested `spawn_agent`
 *   - Deliberately omitting `model_provider` for native OpenAI roles to avoid
 *     provider-switch staleness; pinning `model_provider` only for external roles
 *   - SHA-256 user-edit preservation
 * - donvito/codex-astra-luna-orchestrator & VoltAgent/awesome-codex-subagents:
 *   - Explicit `sandbox_mode` separation (`read-only` for explorer/reviewer vs
 *     `workspace-write` for worker/tester/computer-use)
 *   - Independent frontier-tier read-only reviewer
 * - duolahypercho/codex-router (`src/codex-agent-catalog.mjs`):
 *   - Per-role `model_reasoning_effort` pinning and stale managed file pruning
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LEAF_SUBAGENT_GUARD_BLOCK } from "./native-patchless-provider.mjs";
import { withFileLock } from "./plugin-state.mjs";

export const MANAGED_ROLE_PREFIX = "router_";
export const MANAGED_ROLE_FILE_RE = /^router_[a-z0-9_]+\.toml$/;
export const ROLE_MANIFEST_VERSION = 1;

const VALID_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const VALID_SANDBOX_MODES = new Set(["read-only", "workspace-write", "danger-full-access"]);

function sha256Text(text) {
  return createHash("sha256").update(String(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n"), "utf8").digest("hex");
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

async function atomicWrite(filePath, content, mode = 0o644) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf8", mode, flag: "wx" });
    await rename(temp, filePath);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function readIfExists(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function defaultRoleTopology({
  workerModel = "gpt-6-luna",
  explorerModel = workerModel,
  testerModel = workerModel,
  reviewerModel = "gpt-6.1-sol",
  computerUseModel = "gpt-6.1-terra",
  workerProvider = null,
  explorerProvider = workerProvider,
  testerProvider = workerProvider,
  reviewerProvider = null,
  computerUseProvider = null,
  workerEffort = "high",
  explorerEffort = "medium",
  testerEffort = "high",
  reviewerEffort = "high",
  computerUseEffort = "medium",
} = {}) {
  return [
    {
      name: "router_explorer",
      slot: "explorer",
      description: "Read-only exploration subagent for mapping files, call paths, symbols, and ownership boundaries.",
      model: explorerModel,
      modelProvider: explorerProvider,
      reasoningEffort: explorerEffort,
      sandboxMode: "read-only",
      instructions: [
        "Stay in read-only exploration mode. Map exact files, line numbers, symbols, and call chains.",
        "Do not edit files or propose speculative refactors unless explicitly requested.",
        "Before claiming something is absent, search the relevant paths and names.",
      ].join("\n"),
    },
    {
      name: "router_worker",
      slot: "worker",
      description: "Bounded implementation subagent for scoped code edits and targeted fixes.",
      model: workerModel,
      modelProvider: workerProvider,
      reasoningEffort: workerEffort,
      sandboxMode: "workspace-write",
      instructions: [
        "Implement only the bounded task assigned by the parent agent.",
        "Prefer the smallest defensible diff, follow existing repository conventions, and run focused validation.",
        "If the task expands into a broader architectural decision, stop expanding scope and report the blocker.",
      ].join("\n"),
    },
    {
      name: "router_tester",
      slot: "worker",
      description: "Verification subagent for writing targeted tests, running test suites, and capturing concrete pass/fail evidence.",
      model: testerModel,
      modelProvider: testerProvider,
      reasoningEffort: testerEffort,
      sandboxMode: "workspace-write",
      instructions: [
        "Focus on reproducible tests, regression checks, and concrete command output.",
        "Never claim a test passed without running it and reporting exact counts and failure details.",
      ].join("\n"),
    },
    {
      name: "router_reviewer",
      slot: "explorer",
      description: "Independent read-only review subagent for auditing diffs, invariants, concurrency, security, and edge cases.",
      model: reviewerModel,
      modelProvider: reviewerProvider,
      reasoningEffort: reviewerEffort,
      sandboxMode: "read-only",
      instructions: [
        "Perform an independent, adversarial read-only review against requirements and safety invariants.",
        "Cite exact file paths and line ranges for every finding; reopen cited locations before finalizing.",
        "Do not modify workspace files.",
      ].join("\n"),
    },
    {
      name: "router_computer_use",
      slot: "computer-use",
      description: "Dedicated computer-use subagent for GUI, browser, and desktop automation tasks.",
      model: computerUseModel,
      modelProvider: computerUseProvider,
      reasoningEffort: computerUseEffort,
      sandboxMode: "workspace-write",
      instructions: [
        "Execute only the bounded desktop/GUI automation steps delegated by the parent.",
        "Verify visible UI state after each action and stop immediately if an unexpected dialog, auth prompt, or destructive confirmation appears.",
      ].join("\n"),
    },
  ];
}

export function renderManagedRoleToml(role) {
  if (!role || typeof role.name !== "string" || !/^router_[a-z0-9_]+$/.test(role.name)) {
    throw new Error(`Managed role name must match /^router_[a-z0-9_]+$/: ${role?.name || "(empty)"}`);
  }
  if (!role.model || typeof role.model !== "string") {
    throw new Error(`Role ${role.name} requires a model`);
  }
  const effort = role.reasoningEffort || "high";
  const sandboxMode = role.sandboxMode || "workspace-write";
  if (!VALID_EFFORTS.has(effort)) throw new Error(`Invalid reasoningEffort for ${role.name}: ${effort}`);
  if (!VALID_SANDBOX_MODES.has(sandboxMode)) throw new Error(`Invalid sandboxMode for ${role.name}: ${sandboxMode}`);

  const lines = [
    "# Managed by codex-multimodel-subagent-router. Do not hand-edit unless you intend to take ownership.",
    `name = ${tomlString(role.name)}`,
    `description = ${tomlString(role.description || role.name)}`,
    `model = ${tomlString(role.model)}`,
  ];
  // Omit model_provider for native OpenAI roles (prevents provider-switch staleness).
  // Pin model_provider only for explicitly routed third-party / gateway roles.
  if (typeof role.modelProvider === "string" && role.modelProvider.trim()) {
    lines.push(`model_provider = ${tomlString(role.modelProvider.trim())}`);
  }
  lines.push(
    `model_reasoning_effort = ${tomlString(effort)}`,
    `sandbox_mode = ${tomlString(sandboxMode)}`,
    `developer_instructions = ${tomlString([String(role.instructions || "Complete the bounded task assigned by the parent agent.").trim(), LEAF_SUBAGENT_GUARD_BLOCK].join("\n\n"))}`,
    "",
  );
  return lines.join("\n");
}

export function roleCatalogPaths(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")) {
  const home = path.resolve(codexHome);
  const stateDir = path.join(home, "sol-luna-role-catalog");
  return {
    home,
    agentsDir: path.join(home, "agents"),
    stateDir,
    manifest: path.join(stateDir, "manifest.json"),
    lock: path.join(stateDir, "catalog.lock"),
  };
}

export async function syncManagedRoleCatalog({
  codexHome,
  roles = defaultRoleTopology(),
  now = () => new Date().toISOString(),
} = {}) {
  const paths = roleCatalogPaths(codexHome);
  await mkdir(paths.stateDir, { recursive: true });
  await mkdir(paths.agentsDir, { recursive: true });

  return withFileLock(paths.lock, async () => {
    const prevRaw = await readIfExists(paths.manifest);
    const prevManifest = prevRaw ? JSON.parse(prevRaw) : { version: ROLE_MANIFEST_VERSION, files: {} };
    const prevFiles = prevManifest.files || {};

    const written = [];
    const skippedUserModified = [];
    const removed = [];
    const nextFiles = {};
    const expectedNames = new Set();

    for (const role of roles) {
      const content = renderManagedRoleToml(role);
      const fileName = `${role.name}.toml`;
      const target = path.join(paths.agentsDir, fileName);
      expectedNames.add(fileName);

      const existing = await readIfExists(target);
      const nextHash = sha256Text(content);
      if (existing !== null) {
        const existingHash = sha256Text(existing);
        if (existingHash === nextHash) {
          nextFiles[fileName] = { sha256: nextHash, model: role.model, provider: role.modelProvider || null };
          continue;
        }
        const recordedHash = prevFiles[fileName]?.sha256;
        if (!recordedHash || existingHash !== recordedHash) {
          skippedUserModified.push({ fileName, path: target, reason: "user_modified" });
          if (recordedHash) nextFiles[fileName] = prevFiles[fileName];
          continue;
        }
      }

      await atomicWrite(target, content, 0o644);
      written.push({ name: role.name, fileName, path: target, model: role.model });
      nextFiles[fileName] = { sha256: nextHash, model: role.model, provider: role.modelProvider || null };
    }

    // Prune stale managed files that we own and that were not modified by the user
    for (const entry of readdirSync(paths.agentsDir)) {
      if (!MANAGED_ROLE_FILE_RE.test(entry) || expectedNames.has(entry)) continue;
      const recordedHash = prevFiles[entry]?.sha256;
      if (!recordedHash) continue;
      const target = path.join(paths.agentsDir, entry);
      const existing = await readIfExists(target);
      if (existing !== null && sha256Text(existing) === recordedHash) {
        await unlink(target).catch(() => {});
        removed.push(entry);
      } else if (existing !== null) {
        skippedUserModified.push({ fileName: entry, path: target, reason: "user_modified_stale" });
      }
    }

    const manifest = {
      version: ROLE_MANIFEST_VERSION,
      updated_at: now(),
      files: nextFiles,
    };
    await atomicWrite(paths.manifest, `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
    return {
      ok: skippedUserModified.length === 0,
      written,
      removed,
      skippedUserModified,
      manifestPath: paths.manifest,
    };
  });
}

export async function inspectManagedRoleCatalog({
  codexHome,
  roles = defaultRoleTopology(),
} = {}) {
  const paths = roleCatalogPaths(codexHome);
  const prevRaw = await readIfExists(paths.manifest);
  const prevFiles = prevRaw ? (JSON.parse(prevRaw).files || {}) : {};
  const missing = [];
  const stale = [];
  const userModified = [];
  const current = [];
  const expectedNames = new Set();

  for (const role of roles) {
    const fileName = `${role.name}.toml`;
    expectedNames.add(fileName);
    const target = path.join(paths.agentsDir, fileName);
    const expectedText = renderManagedRoleToml(role);
    const expectedHash = sha256Text(expectedText);
    const actual = await readIfExists(target);
    if (actual === null) {
      missing.push(fileName);
      continue;
    }
    const actualHash = sha256Text(actual);
    if (actualHash === expectedHash) {
      current.push(fileName);
      continue;
    }
    if (prevFiles[fileName]?.sha256 && actualHash === prevFiles[fileName].sha256) {
      stale.push(fileName);
    } else {
      userModified.push(fileName);
    }
  }

  const extra = existsSync(paths.agentsDir)
    ? readdirSync(paths.agentsDir).filter((entry) => MANAGED_ROLE_FILE_RE.test(entry) && !expectedNames.has(entry))
    : [];

  return {
    ok: missing.length === 0 && stale.length === 0 && userModified.length === 0 && extra.length === 0,
    current,
    missing,
    stale,
    userModified,
    extra,
  };
}
