#!/usr/bin/env node
// Prepare a new private deployment directory beside, never inside, a release.
// The portable archive contains no local endpoint, token or machine-specific paths.
import {createHash,randomBytes} from 'node:crypto';
import {createServer} from 'node:net';
import {lstat,readFile,writeFile,mkdir,readdir,realpath} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {ROUTER_ID,ROUTER_VERSION} from './router-identity.mjs';

const digest = b=>createHash('sha256').update(b).digest('hex');
const manifestFile = 'package-manifest.json';
const hookPath = 'hooks/hooks.json';
const localFile = '.mcp.json';
const json = data => Buffer.from(JSON.stringify(data,null,2)+'\n');

async function unusedPort() {
  const probe = createServer();
  await new Promise((ok,fail)=>probe.once('error',fail).listen(0,'127.0.0.1',ok));
  const {port} = probe.address();
  await new Promise((ok,fail)=>probe.close(e=>e ? fail(e) : ok()));
  return port;
}

function httpHooks(raw) {
  const spec = JSON.parse(raw);
  const input = Object.fromEntries(['session_id','turn_id','cwd','model','hook_event_name']
    .map(key=>[key,'${'+key+'}']));
  // Dispatch gates must work even if the shared HTTP service is unavailable.
  spec.hooks.UserPromptSubmit = [{hooks:[{
    type:'mcp_tool',server:ROUTER_ID,tool:'router_prompt_hook',input,timeout:10,additionalContextLimit:2000,
  }]}];
  return json(spec);
}

async function files(dir) {
  const result = new Map();
  async function collect(base) {
    for (const f of await readdir(base,{withFileTypes:true})) {
      const full = path.join(base,f.name);
      if (f.isDirectory()) await collect(full);
      else if (f.isFile()) result.set(path.relative(dir,full).split(path.sep).join('/'),await readFile(full));
      else throw new Error('Unexpected link or special file in deployment');
    }
  }
  if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a regular directory');
  await collect(dir);
  return result;
}

// Validate against the verified release, including the entire fixed skill tree.
// Never update a live skill by copying a short list of individual files.
async function expected(source, transport) {
  const manifest = JSON.parse(await readFile(path.join(source,manifestFile),'utf8'));
  if (manifest.version !== ROUTER_VERSION || manifest.pluginName !== ROUTER_ID
      || !Array.isArray(manifest.files)) throw new Error('Release identity mismatch');
  const hashes = new Map(manifest.files.map(f=>[f.path,f.sha256]));
  const plugin = await files(path.join(source,'codex-plugin'));
  const out = new Map();
  const marketplace = '.agents/plugins/marketplace.json';
  const index = await readFile(path.join(source,marketplace));
  if (digest(index) !== hashes.get(marketplace) || JSON.parse(index).plugins?.[0]?.source?.path !== './codex-plugin') {
    throw new Error('Unexpected marketplace source');
  }
  out.set(marketplace,index);
  if (plugin.size !== [...hashes.keys()].filter(f=>f.startsWith('codex-plugin/')).length
      || !plugin.has(localFile) || !plugin.has(hookPath) || !plugin.has('SKILL.md')) throw new Error('Incomplete plugin tree');
  for (const [name,bytes] of plugin) {
    const full = 'codex-plugin/'+name;
    if (digest(bytes) !== hashes.get(full) || digest(bytes) !== hashes.get(name)) throw new Error('Release mismatch at '+name);
    out.set(full,name===localFile ? transport : name===hookPath ? httpHooks(bytes) : bytes);
    if (!['hooks/','.codex-plugin/'].some(prefix=>name.startsWith(prefix)) && name!==localFile) {
      out.set('standalone-skill/'+name,bytes);
    }
  }
  return out;
}

export async function prepareLocalRouter(source, dest, {verify=false,auditHome}={}) {
  if (auditHome && !verify) throw new Error('Installation audit is read only');
  const from = await realpath(source);
  const target = path.resolve(await realpath(path.dirname(dest)),path.basename(dest));
  const rel = path.relative(from,target);
  if (!rel || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..')) throw new Error('Use a separate destination');
  const existing = verify ? await files(target) : null;
  const config = verify ? existing.get('codex-plugin/'+localFile) : json({mcpServers:{[ROUTER_ID]:{
    type:'http',url:'http://127.0.0.1:'+await unusedPort()+'/mcp',
    http_headers:{Authorization:'Bearer '+randomBytes(32).toString('hex')},tool_timeout_sec:86400,
  }}});
  const {readTransportConfig} = await import('./router-settings-http.mjs');
  const {port} = readTransportConfig(JSON.parse(config));
  const entry = JSON.parse(config).mcpServers[ROUTER_ID];
  if (Object.keys(entry).sort().join(',')!=='http_headers,tool_timeout_sec,type,url' || entry.tool_timeout_sec!==86400) throw new Error('Invalid local transport');
  const entries = await expected(from,config);
  if (!verify) {
    await mkdir(target,{mode:0o700});
    for (const [relative,bytes] of entries) {
      const out = path.join(target,relative);
      await mkdir(path.dirname(out),{recursive:true,mode:0o700});
      await writeFile(out,bytes,{flag:'wx',mode:0o600});
    }
  }
  const actual = existing ?? await files(target);
  if (actual.size!==entries.size) throw new Error('Missing or stale deployment files');
  for (const [name,bytes] of entries) if (!actual.get(name)?.equals(bytes)) throw new Error('Deployment drift at '+name);
  if (auditHome) {
    for (const [folder,location] of [
      ['codex-plugin',path.join(auditHome,'plugins','cache',ROUTER_ID,ROUTER_ID,ROUTER_VERSION)],
      ['standalone-skill',path.join(auditHome,'skills',ROUTER_ID)],
    ]) {
      const installed = await files(location);
      const wanted = [...entries].filter(([file])=>file.startsWith(folder+'/'));
      if (installed.size!==wanted.length) throw new Error('Unexpected installed files in '+folder);
      for (const [name,bytes] of wanted) {
        if (!installed.get(name.slice(folder.length+1))?.equals(bytes)) throw new Error('Installed release drift at '+name);
      }
    }
  }
  return {version:ROUTER_VERSION,transport:'http',port,files:actual.size,installedChecked:Boolean(auditHome)};
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [arg,dest,...rest] = process.argv.slice(2);
  if (!['--prepare','--verify','--audit-installed'].includes(arg) || !dest || rest.length) throw new Error('Use --prepare, --verify or --audit-installed with a private deployment directory');
  const auditHome = arg==='--audit-installed' ? process.env.CODEX_HOME || path.join(os.homedir(),'.codex') : undefined;
  prepareLocalRouter(fileURLToPath(new URL('../',import.meta.url)),dest,{verify:arg!=='--prepare',auditHome})
    .then(result=>console.log(JSON.stringify(result))).catch(()=>{console.error('Local router staging or verification failed. Use a verified release and a separate new directory.');process.exitCode=1;});
}
