#!/usr/bin/env node
/**
 * Runtime credential helper invoked by Codex `[model_providers.<id>.auth]`.
 *
 * Reads credentials at request time without storing plaintext API keys in
 * `config.toml` or leaking them into command-line arguments or logs.
 *
 * Supported targets:
 *   --target dsh                     Reads DeepSeek key from DSH local store
 *   --target wincred:<targetName>    Reads generic credential from Windows Credential Manager
 *   --target keychain:<service>      Reads generic password from macOS Keychain
 *   --target env:<VAR_NAME>          Reads from an explicit environment variable
 */
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDeepSeekAuth } from "./native-credentials.mjs";

const SAFE_TARGET_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
const SAFE_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function readWindowsCredential(targetName, { execFileSyncImpl = execFileSync } = {}) {
  if (!SAFE_TARGET_RE.test(targetName)) {
    throw new Error("Invalid Windows credential target name");
  }
  if (process.platform !== "win32") {
    throw new Error("Windows Credential Manager is only available on Windows");
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$code = @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public static class CredHelper {",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
    "  public struct CREDENTIAL {",
    "    public uint Flags; public uint Type; public string TargetName; public string Comment;",
    "    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;",
    "    public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist;",
    "    public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;",
    "  }",
    "  [DllImport(\"Advapi32.dll\", EntryPoint = \"CredReadW\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credPtr);",
    "  [DllImport(\"Advapi32.dll\", SetLastError = true)]",
    "  public static extern void CredFree(IntPtr buffer);",
    "  public static string Read(string target) {",
    "    IntPtr ptr;",
    "    if (!CredRead(target, 1, 0, out ptr)) return null;",
    "    try {",
    "      var c = Marshal.PtrToStructure<CREDENTIAL>(ptr);",
    "      if (c.CredentialBlob == IntPtr.Zero || c.CredentialBlobSize == 0) return null;",
    "      var bytes = new byte[c.CredentialBlobSize];",
    "      Marshal.Copy(c.CredentialBlob, bytes, 0, (int)c.CredentialBlobSize);",
    "      return Encoding.UTF8.GetString(bytes);",
    "    } finally { CredFree(ptr); }",
    "  }",
    "}",
    "'@",
    "Add-Type -TypeDefinition $code -Language CSharp | Out-Null",
    "$val = [CredHelper]::Read($env:SOL_LUNA_CRED_TARGET)",
    "if ([string]::IsNullOrEmpty($val)) { exit 2 }",
    "[Console]::Out.Write($val)",
  ].join("\n");

  const stdout = execFileSyncImpl(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, SOL_LUNA_CRED_TARGET: targetName },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 4500,
    },
  );
  const trimmed = String(stdout || "").trim();
  if (!trimmed) throw new Error("Credential value is empty");
  return trimmed;
}

export function readMacKeychainCredential(serviceName, { execFileSyncImpl = execFileSync, account = os.userInfo().username } = {}) {
  if (!SAFE_TARGET_RE.test(serviceName)) {
    throw new Error("Invalid macOS Keychain service name");
  }
  if (process.platform !== "darwin") {
    throw new Error("macOS Keychain is only available on macOS");
  }
  const stdout = execFileSyncImpl(
    "/usr/bin/security",
    ["find-generic-password", "-a", account, "-s", serviceName, "-w"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 4500,
    },
  );
  const trimmed = String(stdout || "").trim();
  if (!trimmed) throw new Error("Keychain credential is empty");
  return trimmed;
}

export function resolveCredentialTarget(target, { env = process.env, execFileSyncImpl = execFileSync, dshFile } = {}) {
  const spec = typeof target === "string" ? target.trim() : "";
  if (!spec) throw new Error("Credential target is required");

  if (spec === "dsh" || spec === "deepseek") {
    const auth = resolveDeepSeekAuth({ env, file: dshFile });
    if (auth.mode !== "api-key") throw new Error("DSH account grants require the gateway account header");
    return auth.headers.authorization.slice("Bearer ".length);
  }
  if (spec.startsWith("wincred:")) {
    return readWindowsCredential(spec.slice("wincred:".length), { execFileSyncImpl });
  }
  if (spec.startsWith("keychain:")) {
    return readMacKeychainCredential(spec.slice("keychain:".length), { execFileSyncImpl });
  }
  if (spec.startsWith("env:")) {
    const varName = spec.slice("env:".length).trim();
    if (!SAFE_ENV_RE.test(varName)) throw new Error("Invalid environment variable name");
    const value = typeof env[varName] === "string" ? env[varName].trim() : "";
    if (!value) throw new Error(`Environment credential ${varName} is not set`);
    return value;
  }
  throw new Error(`Unsupported credential target scheme: ${spec.split(":")[0]}`);
}

function main(argv) {
  const idx = argv.indexOf("--target");
  const target = idx >= 0 ? argv[idx + 1] : argv[0];
  try {
    const secret = resolveCredentialTarget(target);
    process.stdout.write(secret);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
