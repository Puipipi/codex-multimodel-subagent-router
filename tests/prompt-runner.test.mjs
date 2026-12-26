import assert from 'node:assert/strict';
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {mkdtemp,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {createPromptRunner} from '../scripts/prompt-runner.mjs';
import {handleHook} from '../scripts/route-hook.mjs';

const root = await mkdtemp(path.join(os.tmpdir(),'prompt-isolation-'));
const input = {hook_event_name:'UserPromptSubmit',turn_id:randomUUID(),session_id:randomUUID(),cwd:root};
const env = {...process.env, CODEX_HOME:root,USERPROFILE:root,HOME:root,LOCALAPPDATA:root,
  SOL_LUNA_PLUGIN_STATE:path.join(root,'state'),SOL_LUNA_ROUTE_HOOK_STATE_DIR:path.join(root,'hooks')};
const workerUrl = new URL('../scripts/prompt-runner.mjs',import.meta.url);
let launches = 0;
const shared = createPromptRunner({start:()=>{
  launches++;
  return new Worker(workerUrl,{env,workerData:{routerPrompt:true}});
}});
let stalled;
const bounded = createPromptRunner({budgetMs:120,limit:2,start:()=>{
  stalled = new Worker(`
    const {parentPort} = require('node:worker_threads');
    parentPort.on('message', ({id,input})=>{
      if (id===1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,650);
      parentPort.postMessage({id,output:input.turn_id});
    });
  `,{eval:true});
  return stalled;
}});
try {
  assert.equal((await handleHook({input,promptDeadline:0})).reason,'prompt_deadline');
  assert.equal(await shared.run({...input,hook_event_name:'PreToolUse'}),null);
  assert.equal(launches,0);
  const outputs = await Promise.all(Array.from({length:6},()=>shared.run({...input,session_id:randomUUID()})));
  for (const output of outputs) assert.match(output?.hookSpecificOutput?.additionalContext,/--continue-original/);
  assert.equal(launches,1);
  const start = performance.now();
  const first = bounded.run(input);
  const exited = once(stalled,'exit');
  const second = bounded.run({...input,turn_id:'second'});
  assert.equal(await bounded.run({...input,turn_id:'overflow'}),null);
  assert.deepEqual(await Promise.all([first,second]),[null,null]);
  assert.ok(performance.now()-start < 600);
  assert.ok((await shared.run(input))?.hookSpecificOutput);
  assert.equal(await shared.run(input),null);
  await sleep(850);
  assert.equal(await bounded.run({...input,turn_id:'fresh'}),'fresh');
  await bounded.close();
  await exited;
  assert.equal(await bounded.run(input),null);
  console.log('PASS bounded prompt worker, six sessions, blocked I/O, overload, late replies and cleanup');
} finally {
  await Promise.all([shared.close(),bounded.close()]);
  await rm(root,{recursive:true,force:true});
}
