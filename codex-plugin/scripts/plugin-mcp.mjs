#!/usr/bin/env node
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {
  applyApiConfiguration as applyNativeApiConfiguration,
  getExecutorStatus as getNativeApiExecutorStatus,
} from './native-api-install.mjs';
import {
  ROUTER_SETTINGS_TOOLS,
  createRouterSettingsService,
} from './router-settings-mcp.mjs';
import {resolveStateDir} from './plugin-state.mjs';
import {ROUTER_VERSION as VERSION} from './router-identity.mjs';
import {SWARM_TOOL, swarmBoard} from './swarm-board.mjs';

const PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
export const TOOLS = [...ROUTER_SETTINGS_TOOLS, SWARM_TOOL];
const TOOL_BY_NAME = new Map(TOOLS.map(tool => [tool.name, tool]));

export function sanitizeError(message) {
  return String(message || 'Plugin request failed')
    .replace(/(api[_-]?key|authorization|bearer|token|secret)(\s*[:=]\s*)\S+/ig, '$1$2<REDACTED>')
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, '<REDACTED_KEY>')
    .replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, '<REDACTED_TOKEN>')
    .replace(/AKIA[0-9A-Z]{16}/g, '<REDACTED_KEY>');
}

function trustedThreadId(params) {
  const meta = params?._meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error('Missing trusted request _meta.threadId; this plugin refuses to act without chat ownership identity.');
  }
  const threadId = meta.threadId;
  if (typeof threadId !== 'string' || threadId.trim() === '') {
    throw new Error('Missing trusted request _meta.threadId; this plugin refuses to act without chat ownership identity.');
  }
  if (threadId.length > 512) throw new Error('The trusted request _meta.threadId is too long.');
  return threadId.trim();
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorResult(message) {
  return {isError: true, content: [{type: 'text', text: sanitizeError(message)}]};
}

function settingsToolResult(payload, text) {
  return {content: text ? [{type: 'text', text}] : [], structuredContent: payload};
}

function jsonRpcError(id, code, message) {
  return {jsonrpc: '2.0', id: id ?? null, error: {code, message: sanitizeError(message)}};
}

export function createPluginMcp({
  stateDir,
  settingsPath,
  getExecutorStatus,
  applyApiConfiguration,
  guardStatus,
  stopOwnedIdleExecutions,
  readCurrentModel,
  readNativeModels,
  collectDiagnostics,
} = {}) {
  const resolvedStateDir = resolveStateDir(stateDir);
  const routerSettings = createRouterSettingsService({
    settingsPath,
    getExecutorStatus,
    applyApiConfiguration,
    guardStatus,
    onRoutingDisabled: stopOwnedIdleExecutions,
    readCurrentModel,
    readNativeModels,
    collectDiagnostics,
    stateDir: resolvedStateDir,
  });

  async function handle(message) {
    if (!plainObject(message) || message.jsonrpc !== '2.0') return jsonRpcError(message?.id, -32600, 'Invalid JSON-RPC request.');
    const {id, method, params = {}} = message;
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.has(requested) ? requested : '2025-11-25',
          capabilities: {
            tools: {listChanged: false},
            resources: {subscribe: false, listChanged: false},
            experimental: {
              'openai/settings': {
                readTool: 'router_settings_read',
                updateTool: 'router_settings_update',
              },
            },
          },
          serverInfo: {name: 'codex-multimodel-subagent-router', version: VERSION, title: 'Codex 主控 · 多模型峰谷子代理'},
          instructions: 'Router settings tools are direct, app-visible configuration calls. Turning routing off stops new automatic dispatch and requests cleanup of owned idle executors. API profile Apply, a full restart, and live provider verification are separate actions.',
        },
      };
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
    if (method === 'ping') return {jsonrpc: '2.0', id, result: {}};
    if (method === 'tools/list') return {jsonrpc: '2.0', id, result: {tools: TOOLS}};
    if (method === 'resources/list') return {jsonrpc: '2.0', id, result: {resources: routerSettings.listResources()}};
    if (method === 'resources/read') {
      try {
        return {jsonrpc: '2.0', id, result: {contents: await routerSettings.readResource(params?.uri)}};
      } catch (error) {
        return jsonRpcError(id, -32002, error.message);
      }
    }
    if (method !== 'tools/call') return method?.startsWith('notifications/') ? null : jsonRpcError(id, -32601, `Unsupported method: ${method}`);
    try {
      if (typeof params.name !== 'string' || params.name.trim() === '') throw new Error('tools/call requires a tool name.');
      const tool = TOOL_BY_NAME.get(params.name);
      if (!tool) throw new Error(`Unknown tool: ${params.name}`);
      const args = params.arguments ?? {};
      if (tool === SWARM_TOOL) {
        const payload = await swarmBoard(args, {threadId:trustedThreadId(params),stateDir:resolvedStateDir,settingsPath});
        return {jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify(payload)}],structuredContent:payload}};
      }
      let context = {};
      try { context = {threadId: trustedThreadId(params)}; } catch { /* Settings remain usable without current-chat metadata. */ }
      const {payload, text} = await routerSettings.callTool(tool.name, args, context);
      return {jsonrpc: '2.0', id, result: settingsToolResult(payload, text)};
    } catch (error) {
      return {jsonrpc: '2.0', id, result: errorResult(error.message)};
    }
  }

  return {handle, routerSettings};
}

export function createInstalledPluginMcp() {
  return createPluginMcp({
    getExecutorStatus: getNativeApiExecutorStatus,
    applyApiConfiguration: applyNativeApiConfiguration,
  });
}

export function watchHost(parent, {alive = pid=>process.kill(pid,0), shutdown, interval = 5000} = {}) {
  if (!Number.isInteger(parent) || parent <= 1) return;
  const timer = setInterval(()=>{
    try { alive(parent); }
    catch (error) {
      // Access denial is not evidence of parent death.
      if (error.code === 'ESRCH') { clearInterval(timer); shutdown(); }
    }
  },interval);
  timer.unref();
  return timer;
}

async function main() {
  const server = createInstalledPluginMcp();
  const write = value => process.stdout.write(`${JSON.stringify(value)}\n`);
  const lines = createInterface({input: process.stdin});
  lines.on('line', line => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write(jsonRpcError(null, -32700, 'Parse error'));
      return;
    }
    server.handle(message).then(response => {
      if (response) write(response);
    }).catch(error => {
      if (message?.id !== undefined) write(jsonRpcError(message.id, -32603, error.message));
    });
  });
  let closing = false;
  function shutdown() {
    if (closing) return;
    closing = true;
    clearInterval(watch);
    lines.close();
    process.stdin.destroy();
    // Bound the grace period for an in-flight settings operation.
    setTimeout(() => process.exit(0), 5000).unref();
  }
  const watch = watchHost(process.ppid,{shutdown});
  lines.on('close',shutdown);
  process.stdin.on('error',shutdown);
  process.stdout.on('error',shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${sanitizeError(error.message || 'Plugin MCP failed')}\n`);
    process.exitCode = 1;
  });
}
