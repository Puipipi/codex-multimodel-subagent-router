#!/usr/bin/env node
// Single, bounded recovery call for the board only. Never accept a server,
// actor, thread, request metadata or transport credentials from the input.
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {fileURLToPath} from 'node:url';
import {ROUTER_ID,ROUTER_VERSION} from './router-identity.mjs';
import {readTransportConfig} from './router-settings-http.mjs';
import {sanitizeError} from './plugin-mcp.mjs';

export async function recoverBoard(args) {
  const thread = process.env.CODEX_THREAD_ID;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(thread ?? '')
      || (process.env.CODEX_SESSION_ID && process.env.CODEX_SESSION_ID !== thread)) {
    throw new Error('Missing or conflicting current Codex thread. Do not supply an identity.');
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || ['_meta','threadId','thread_id','actor','owner','url','headers'].some(key=>Object.hasOwn(args,key))) {
    throw new Error('Pass only board arguments');
  }
  if (args.action !== 'read' && !args.request_id) {
    throw new Error('Read the current task before recovery. A write requires the original request_id.');
  }
  const home = process.env.CODEX_HOME || path.join(os.homedir(),'.codex');
  const pkg = path.join(home,'plugins','cache',ROUTER_ID,ROUTER_ID,ROUTER_VERSION);
  const config = await readFile(path.join(pkg,'.mcp.json'),'utf8');
  const {port,authorization} = readTransportConfig(JSON.parse(config));
  const body = JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{
    name:'router_swarm_board',_meta:{threadId:thread},arguments:args,
  }});
  const result = await new Promise((resolve,reject)=>{
    const req = http.request({hostname:'127.0.0.1',port,path:'/mcp',method:'POST',
      signal:AbortSignal.timeout(8000),agent:false,
      headers:{Authorization:authorization,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},
    async res=>{
      try {
        if (res.statusCode !== 200) throw new Error('Board service unavailable');
        const chunks = [];
        let bytes = 0;
        for await (const chunk of res) {
          bytes += chunk.length;
          if (bytes > 4*1024*1024) throw new Error('Board response too large');
          chunks.push(chunk);
        }
        const rpc = JSON.parse(Buffer.concat(chunks));
        if (rpc.jsonrpc !== '2.0' || rpc.id !== 1 || !rpc.result) throw new Error('Missing board response');
        resolve(rpc.result);
      } catch (error) {res.destroy(); reject(error);}
    });
    req.on('error',reject);
    req.end(body);
  }).catch(()=>{throw new Error('Board connection unavailable. Outcome unknown. Keep the same task and request_id. Read after service recovery.');});
  if (result.isError) throw new Error(sanitizeError(result.content?.[0]?.text || 'Board operation rejected'));
  if (!result.structuredContent?.actor && !result.structuredContent?.revision) throw new Error('Board outcome unconfirmed');
  return result.structuredContent;
}

async function main() {
  if (process.argv.length !== 2 || process.stdin.isTTY) throw new Error('Pipe one board arguments object on stdin');
  let raw = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    if (raw.length+chunk.length>65536) throw new Error('Board request too large');
    raw += chunk;
  }
  let args;
  try { args=JSON.parse(raw); } catch { throw new Error('Invalid board arguments JSON'); }
  console.log(JSON.stringify(await recoverBoard(args)));
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  main().catch(error=>{
    console.error(error.code || error instanceof SyntaxError ? 'No matching private router service configuration.' : sanitizeError(error.message));
    process.exitCode=1;
  });
}
