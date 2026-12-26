#!/usr/bin/env node
import {timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInstalledPluginMcp} from './plugin-mcp.mjs';
import {createPromptRunner} from './prompt-runner.mjs';

const router = 'codex-multimodel-subagent-router';
const maxBodyBytes = 1024 * 1024;

// The host invokes this hook directly. Do not advertise a fourth model tool.
// Never forward a prompt, path to a config, tool arguments or an override.
async function promptHook(msg, prompts) {
  const args = msg.params.arguments;
  const thread = msg.params._meta?.threadId;
  if (typeof thread !== 'string' || !thread.trim() || args?.session_id !== thread
      || args.hook_event_name !== 'UserPromptSubmit' || typeof args.turn_id !== 'string'
      || !args.turn_id || typeof args.cwd !== 'string' || !path.isAbsolute(args.cwd)) {
    return {jsonrpc:'2.0',id:msg.id,error:{code:-32602,message:'Unconfirmed router hook context'}};
  }
  const output = await prompts.run({
    hook_event_name:'UserPromptSubmit', session_id:thread, turn_id:args.turn_id,
    cwd:args.cwd, model:args.model, agent_id:args.agent_id, agent_type:args.agent_type,
  });
  return {jsonrpc:'2.0',id:msg.id,result:{structuredContent:output ?? {},
    content:[{type:'text',text:JSON.stringify(output ?? {})}]}};
}

export function readTransportConfig(config) {
  const servers = config?.mcpServers;
  const entry = servers?.[router];
  const match = typeof entry?.url === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/.exec(entry.url);
  const port = match && Number(match[1]);
  const authorization = entry?.http_headers?.Authorization;
  if (Object.keys(servers ?? {}).length !== 1 || entry?.type !== 'http'
      || !port || port > 65535 || port === 80
      || Object.keys(entry.http_headers ?? {}).length !== 1
      || typeof authorization !== 'string' || !/^Bearer [0-9a-f]{64}$/.test(authorization)) {
    throw new Error('Expected a provisioned router HTTP entry in the adjacent .mcp.json.');
  }
  return {port, authorization};
}

function reply(res, status, message) {
  if (message === undefined) { res.writeHead(status).end(); return; }
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
  res.end(JSON.stringify(message));
}

function rpcError(res, status, code, message) {
  reply(res, status, {jsonrpc: '2.0', id: null, error: {code, message}});
}

async function readMessage(req, res) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) {
      res.setHeader('Connection', 'close');
      reply(res, 413);
      return undefined;
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { rpcError(res, 400, -32700, 'Parse error'); return undefined; }
}

export async function startSettingsHttp(config, mcp = createInstalledPluginMcp()) {
  const {port, authorization} = readTransportConfig(config);
  const expected = Buffer.from(authorization);
  const host = '127.0.0.1:' + port;
  const prompts = createPromptRunner();
  const server = http.createServer({requestTimeout: 30_000, headersTimeout: 15_000}, async (req, res) => {
    try {
      if (req.headersDistinct.host?.length !== 1 || req.headers.host !== host
          || req.headers.origin !== undefined) return reply(res, 403);
      if (req.url !== '/mcp') return reply(res, 404);
      const supplied = Buffer.from(req.headers.authorization ?? '');
      if (req.headersDistinct.authorization?.length !== 1 || supplied.length !== expected.length
          || !timingSafeEqual(supplied, expected)) return reply(res, 401);
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return reply(res, 405);
      }
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json'
          || (req.headers['content-encoding'] ?? 'identity') !== 'identity') return reply(res, 415);
      if (Number(req.headers['content-length']) > maxBodyBytes) {
        res.setHeader('Connection', 'close');
        return reply(res, 413);
      }
      const msg = await readMessage(req, res);
      if (msg === undefined) return;
      if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string'
          || (Object.hasOwn(msg, 'id') && !['string', 'number'].includes(typeof msg.id))) {
        return rpcError(res, 400, -32600, 'Invalid request');
      }
      if (!Object.hasOwn(msg, 'id')) return reply(res, 202);
      const result = msg.method === 'tools/call' && msg.params?.name === 'router_prompt_hook'
        ? await promptHook(msg, prompts) : await mcp.handle(msg);
      return result ? reply(res, 200, result) : rpcError(res, 400, -32600, 'Invalid notification');
    } catch {
      if (!res.headersSent && !res.destroyed) rpcError(res, 500, -32603, 'Internal error');
    }
  });
  server.once('close', () => { void prompts.close(); });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({host: '127.0.0.1', port, exclusive: true}, resolve);
  });
  return server;
}

async function main() {
  const config = JSON.parse(await readFile(new URL('../.mcp.json', import.meta.url), 'utf8'));
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--check') {
    const manifest = JSON.parse(await readFile(new URL('../.codex-plugin/plugin.json', import.meta.url), 'utf8'));
    await verifySettingsHttp(config, manifest.version);
    process.stdout.write(`Router settings HTTP is ready (${manifest.version}).\n`);
    return;
  }
  if (args.length) throw new Error('Usage: node scripts/router-settings-http.mjs [--check]');
  await startSettingsHttp(config);
}

async function verifySettingsHttp(config, version) {
  const {port, authorization} = readTransportConfig(config);
  const payload = JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'router-settings-check', version: '1'},
  }});
  const response = await new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port, path: '/mcp', method: 'POST',
      signal: AbortSignal.timeout(2000),
      headers: {Authorization: authorization, 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)},
    }, async res => {
      try {
        if (res.statusCode !== 200) throw new Error('Router settings HTTP authentication or handshake failed.');
        const chunks = [];
        let bytes = 0;
        for await (const chunk of res) {
          bytes += chunk.length;
          if (bytes > maxBodyBytes) throw new Error('Router settings HTTP handshake exceeded its size limit.');
          chunks.push(chunk);
        }
        resolve(JSON.parse(Buffer.concat(chunks)));
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    request.on('error', reject);
    request.end(payload);
  });
  const server = response?.result;
  if (response?.jsonrpc !== '2.0' || response.id !== 1 ||
      server?.serverInfo?.name !== router || server.serverInfo.version !== version ||
      !Object.hasOwn(server.capabilities?.experimental ?? {}, 'openai/settings')) {
    throw new Error('The listener did not identify itself as this router settings release.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(process.argv[2] === '--check'
      ? 'Router settings HTTP is not ready. Check the running version and local transport configuration.\n'
      : error.code === 'EADDRINUSE'
      ? 'The configured router settings port is already in use.\n'
      : 'Router settings HTTP service could not start. Check the adjacent .mcp.json and loopback bind.\n');
    process.exitCode = 1;
  });
}
