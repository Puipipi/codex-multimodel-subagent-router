import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {createPluginMcp,watchHost} from '../scripts/plugin-mcp.mjs';
import {ROUTER_ID,ROUTER_VERSION} from '../scripts/router-identity.mjs';
import {startSettingsHttp} from '../scripts/router-settings-http.mjs';
import {NativeTasks} from '../scripts/native-state.mjs';
import {createDefaultRouterSettings,saveRouterSettings} from '../scripts/native-api-settings.mjs';

const root = await mkdtemp(path.join(os.tmpdir(),'router-resume-'));
const workspace = path.join(root,'project');
const stateDir = path.join(root,'state');
const settingsPath = path.join(root,'router.json');
const cache = path.join(root,'plugins','cache',ROUTER_ID,ROUTER_ID,ROUTER_VERSION);
const parent = randomUUID(), child = randomUUID(), foreign = randomUUID();
const conf = path.join(cache,'.mcp.json');
const auth = 'Bearer '+randomBytes(32).toString('hex');
const script = fileURLToPath(new URL('../scripts/board-recovery.mjs',import.meta.url));
const task = {action:'assign',request_id:'assign-test',id:'reconnect',assignee:'workstream_ict_worker',verifier:'parent',
  brief:'Test recovery',scope:'Read only',acceptance:'Evidence'};
const start = {action:'start',id:task.id,revision:1,request_id:'start-test'};
const read = {action:'read',id:task.id};

let http;
try {
  await mkdir(cache,{recursive:true});
  await mkdir(workspace);
  await saveRouterSettings(settingsPath,createDefaultRouterSettings());
  const probe = createServer();
  await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
  const {port} = probe.address();
  await new Promise(resolve=>probe.close(resolve));
  const url = 'http://127.0.0.1:'+port+'/mcp';
  const config = {mcpServers:{[ROUTER_ID]:{type:'http',url,http_headers:{Authorization:auth}}}};
  await writeFile(conf,JSON.stringify(config));
  const registry = new NativeTasks({stateDir});
  await registry.begin({parentThreadId:parent,childThreadId:child,slot:'worker',model:'gpt-6.3-astra',
    workspace,taskNonce:'stable-test-registration',taskName:task.assignee});
  const before = await readFile(registry.file,'utf8');
  const launch = ()=>startSettingsHttp(config,createPluginMcp({stateDir,settingsPath}));
  const stop = async()=>{await new Promise(resolve=>http.close(resolve));http=null;};
  function cli(id,args,override={}) {
    const pending=promisify(execFile)(process.execPath,[script],{
      env:{...process.env,CODEX_HOME:root,CODEX_THREAD_ID:id,CODEX_SESSION_ID:id,...override},windowsHide:true,timeout:15000});
    pending.child.stdin.end(JSON.stringify({workspace,...args}));
    return pending.then(({stdout})=>JSON.parse(stdout));
  }
  const rpc = (id,args,tool='router_swarm_board')=>fetch(url,{method:'POST',headers:{Authorization:auth,'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:tool,_meta:{threadId:id},arguments:{workspace,...args}}})}).then(r=>r.json());
  http=await launch();
  await assert.rejects(launch(),e=>e.code==='EADDRINUSE');
  const spoof = await rpc(foreign,{session_id:parent,turn_id:'t',cwd:workspace,model:'test',hook_event_name:'UserPromptSubmit'},'router_prompt_hook');
  assert.equal(spoof.error.code,-32602);
  // Commit the write, deliberately discard the response, close the listener.
  await rpc(parent,task);
  await stop();
  await assert.rejects(cli(parent,read),/Outcome unknown/);
  http=await launch();
  const ack=await cli(parent,task);
  assert.equal(ack.replayed,true);
  assert.equal(ack.current_revision,1);
  assert.equal((await cli(child,read)).task.history.length,1);
  await assert.rejects(cli(foreign,read),/Unknown board task/);
  await assert.rejects(cli(child,{...read,thread_id:parent}),/only board arguments/);
  await assert.rejects(cli(child,read,{CODEX_SESSION_ID:parent}),/conflicting/);
  await assert.rejects(cli(child,{...start,request_id:undefined}),/original request_id/);
  const claims = await Promise.all([cli(child,start),cli(child,start)]);
  assert.equal(claims.filter(c=>c.replayed).length,1);
  const saved=(await rpc(parent,read)).result.structuredContent.task;
  assert.equal(saved.revision,2);
  assert.equal(saved.history.length,2);
  assert.equal(saved.receipts,undefined);
  assert.equal((await cli(parent,task)).current_revision,2);
  assert.equal(await readFile(registry.file,'utf8'),before);
  let gone=false,closed=0;
  const timer=watchHost(123,{alive:()=>{throw Object.assign(new Error(),{code:gone?'ESRCH':'EPERM'});},interval:5,shutdown:()=>closed++});
  await sleep(30);
  assert.equal(closed,0);
  gone=true;
  await sleep(50);
  clearInterval(timer);
  assert.equal(closed,1);
  console.log('Board reconnect, lost responses, concurrent repeats, owner isolation and parent exit checks passed');
} finally {
  if(http) await new Promise(resolve=>http.close(resolve));
  await rm(root,{recursive:true,force:true});
}
