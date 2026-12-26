import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createPluginMcp} from '../scripts/plugin-mcp.mjs';
import {NativeTasks} from '../scripts/native-state.mjs';
import {monitorState} from '../scripts/swarm-board.mjs';
import {createDefaultRouterSettings,saveRouterSettings} from '../scripts/native-api-settings.mjs';
import {handleHook} from '../scripts/route-hook.mjs';
import {decideRoute} from '../scripts/route.mjs';

const root = await mkdtemp(path.join(os.tmpdir(),'swarm-project-'));
const stateDir = path.join(root,'registry');
const settingsPath = path.join(root,'router.json');
const settings = {...createDefaultRouterSettings(),mode:'fixed',fixedExecutor:'luna'};
const old = path.join(root,'ict-rc24'), workspace = path.join(root,'ict-rc35');
const cua = path.join(root,'cua-1'), moved = path.join(root,'cua-2');
const registry = new NativeTasks({stateDir});
const {handle} = createPluginMcp({stateDir,settingsPath});
const send = async (threadId,args) => {
  const {result} = await handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{
    name:'router_swarm_board',_meta:{threadId},arguments:{workspace,...args}}});
  if (result.isError) throw new Error(result.content[0].text);
  return result.structuredContent;
};
const read = (actor,id) => send(actor,{action:'read',...(id?{id}:{})});
const assign = {action:'assign',id:'parser',assignee:'workstream_ict_worker',verifier:'workstream_ict_explorer',
  brief:'Fix parser RC35',scope:'Only parser, exclude auth',acceptance:'Run regression suite',writes:['src/parser']};
const act = (who,action,revision,note) => send(who,{action,revision,id:assign.id,...(note?{note}:{})});
const review = {child_thread_id:'r',reusable:true,host_turn_unconfirmed:false,last_turn_status:'completed',
  source:'merged',turn_source:'host_index',task_name:'reviewer',slot:'explorer',task_nonce:'r-nonce'};
try {
  const saved = await saveRouterSettings(settingsPath,settings);
  await writeFile(path.join(root,'project-workspaces.json'),JSON.stringify({ict:[old,workspace],cua:[cua,moved]}));
  for (const [id,parent,dir,slot,name] of [
    ['w','p',old,'worker','ict_worker'],['r','p',workspace,'explorer','ict_explorer'],
    ['c','p',cua,'computer-use','cua_computer_use'],['w2','other',old,'worker','ict_worker'],
  ]) await registry.begin({parentThreadId:parent,childThreadId:id,workspace:dir,taskNonce:'nonce_for_'+id,
    slot,model:slot==='computer-use'?'gpt-6.1-terra':'gpt-6-luna',taskName:'workstream_'+name});
  const original = await readFile(registry.file,'utf8');
  const hint = await decideRoute({routerSettings:settings,taskText:'independent verification of parser'});
  assert.equal(hint.delegation.duty,'verifier');
  assert.equal(hint.delegation.slot,'explorer');
  await assert.rejects(read(null),/trusted/);
  await assert.rejects(send('p',{...assign,threadId:'w'}),/Unexpected/);
  await assert.rejects(send('w',assign),/coordinator/);
  await assert.rejects(send('p',{...assign,assignee:'workstream_cua_computer_use'}),/registered/);
  await assert.rejects(send('p',{...assign,verifier:assign.assignee}),/independent/);
  await assert.rejects(send('p',{...assign,assignee:assign.verifier}),/independent/);
  await assert.rejects(send('p',{...assign,assignee:assign.verifier,verifier:'parent'}),/Only a worker/);
  await assert.rejects(send('p',{...assign,writes:['..\\x']}),/relative/);
  await assert.rejects(send('p',{...assign,brief:'token=example-not-real'}),/credentials/);
  await assert.rejects(send('p',{...assign,depends_on:['self']}),/unknown/);
  const initial = {...assign,request_id:'parser-assign'};
  assert.equal((await send('p',initial)).revision,1);
  assert.equal((await send('p',initial)).replayed,true);
  await assert.rejects(send('w',initial),/another actor/);
  await assert.rejects(send('p',{...initial,brief:'Changed'}),/another actor/);
  assert.equal((await read('p','parser')).task.receipts,undefined);
  await assert.rejects(send('p',assign),/already/);
  for (const bad of ['src','SRC\\parser','src/parser/file.js']) {
    await assert.rejects(send('p',{...assign,id:'overlap',writes:[bad]}),/Overlapping/);
  }
  assert.equal((await send('w',{workspace:old,action:'read',id:'parser'})).task.brief,assign.brief);
  assert.equal((await read('other')).open,0);
  assert.equal((await read('w2')).open,0);
  await assert.rejects(read('c'),/no active/);
  assert.equal((await read('p')).monitor,'unconfirmed_or_active');
  assert.equal((await read('p')).members.length,2);
  assert.equal((await read('w')).members,undefined);
  const dep = {...assign,id:'tests',writes:['src/tests'],depends_on:['parser'],verifier:'parent'};
  await send('p',dep);
  await assert.rejects(send('w',{action:'start',id:'tests',revision:1}),/Dependency/);
  await assert.rejects(act('p','cancel',1,'cancel'),/dependent/);
  await assert.rejects(act('r','start',1),/Actor/);
  assert.equal((await act('w','start',1)).state,'working');
  assert.equal((await send('p',initial)).current_revision,2);
  assert.equal((await read('p','parser')).task.history.length,2);
  await assert.rejects(act('w','submit',2),/evidence/);
  assert.equal((await act('w','submit',2,'Parser diff + 3 tests')).next,assign.verifier);
  await assert.rejects(act('w','verify',3,'self'),/Actor/);
  await assert.rejects(act('p','verify',3,'substitute'),/Actor/);
  const race = await Promise.allSettled([1,2].map(()=>act('r','request_changes',3,'@workstream_ict_worker add UTF-8 test')));
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
  assert.equal((await read('w','parser')).task.next,assign.assignee);
  assert.deepEqual((await read('w')).mentions,[{id:'parser',from:assign.verifier,revision:4}]);
  await act('w','start',4);
  await act('w','submit',5,'UTF-8 fixed');
  await assert.rejects(act('r','verify',3,'late'),/stale/);
  const prompt = await handleHook({settingsPath,poolStateDir:stateDir,hookStateDir:path.join(root,'hooks'),
    input:{hook_event_name:'UserPromptSubmit',session_id:'p',turn_id:'turn1',cwd:old},includeSqlite:false});
  const text = prompt.output.hookSpecificOutput.additionalContext;
  assert.match(text,/协作看板待办 2，待验收 1/);
  assert.doesNotMatch(text,/UTF-8|Fix parser/);
  for (let n=0;n<28;n++) await act('p','note',6+n,'Review update '+n);
  const pending = (await read('r','parser')).task;
  assert.equal(pending.history.length,24);
  assert.deepEqual(pending.evidence.map(e=>[e.revision,e.action,e.actor,e.note]),[
    [3,'submit',assign.assignee,'Parser diff + 3 tests'],
    [4,'request_changes',assign.verifier,'@workstream_ict_worker add UTF-8 test'],
    [6,'submit',assign.assignee,'UTF-8 fixed'],
  ]);
  await assert.rejects(act('r','verify',6,'stale after notes'),/stale/);
  assert.equal((await act('r','verify',34,'checked diff and tests')).state,'verified');
  await assert.rejects(act('r','verify',6,'duplicate'),/stale/);
  const approved = (await read('p','parser')).task;
  assert.equal(approved.history.length,24);
  assert.equal(approved.evidence.at(-1).action,'verify');
  assert.equal(approved.evidence.at(-1).revision,35);
  const changeDep = (actor,action,revision,note) => send(actor,{action,id:'tests',revision,note});
  await changeDep('w','start',1,'Ready now');
  await changeDep('w','block',2,'Missing fixture');
  await changeDep('p','note',3,'@workstream_ict_worker use local fixture');
  await changeDep('w','start',4,'Resuming');
  await changeDep('w','submit',5,'Passed all fixtures');
  await changeDep('p','verify',6,'Rechecked');
  assert.equal((await read('p')).monitor,'complete');
  // Simulate a pre-upgrade board whose submission had already rolled out.
  await send('p',{...assign,id:'legacy'});
  const legacy = (actor,action,revision,note) => send(actor,{action,id:'legacy',revision,note});
  await legacy('w','start',1);
  await legacy('w','submit',2,'No longer in history');
  const dir = path.join(stateDir,'swarm');
  const file = path.join(dir,(await readdir(dir)).find(name=>name.endsWith('.json')));
  const board = JSON.parse(await readFile(file,'utf8'));
  const oldTask = board.tasks.find(task=>task.id==='legacy');
  oldTask.history = oldTask.history.filter(event=>event.action!=='submit');
  delete oldTask.archivedEvidence;
  await writeFile(file,JSON.stringify(board));
  await assert.rejects(legacy('r','verify',3,'no evidence'),/evidence unavailable/);
  await legacy('r','request_changes',3,'Resubmit lost evidence');
  await legacy('w','start',4);
  await legacy('w','submit',5,'Fresh evidence');
  assert.equal((await legacy('r','verify',6,'Rechecked')).state,'verified');
  const desktop = {...assign,workspace:moved,assignee:'workstream_cua_computer_use',verifier:'parent',writes:[]};
  await send('p',desktop);
  assert.equal((await send('c',{workspace:cua,action:'read'})).open,1);
  await send('c',{workspace:cua,action:'start',id:'parser',revision:1});
  await saveRouterSettings(settingsPath,{...settings,computerUseExecutor:'off'},{expectedSha256:saved.sha256});
  await assert.rejects(send('p',{...desktop,id:'new'}),/disabled/);
  await send('c',{workspace:cua,action:'submit',id:'parser',revision:2,note:'Finished existing task'});
  assert.equal((await send('p',{workspace:moved,action:'read'})).counts.in_review,1);
  assert.equal(await readFile(registry.file,'utf8'),original,'no dispatch, rebind or status changes');
  const quiet = entries=>monitorState(entries,new Map([['reviewer',{id:'r',key:'key',slot:'explorer',nonce:'r-nonce'}]]),
    [{state:'in_review',assignee:'reviewer',ownerKey:'key',verifier:'parent'}]);
  assert.equal(quiet([review]),'quiet_with_pending_work');
  assert.equal(quiet([{...review,host_turn_unconfirmed:true}]),'unconfirmed_or_active');
  assert.equal(quiet([review,{reusable:false}]),'unconfirmed_or_active');
  assert.equal(quiet([review,{child_thread_id:'historical',source:'sqlite',reusable:false}]),'quiet_with_pending_work');
  assert.equal(quiet([review,{child_thread_id:'writer',busy:true}]),'unconfirmed_or_active');
  assert.equal(quiet([{...review,turn_source:'host_snapshot'}]),'unconfirmed_or_active');
  assert.equal(quiet([{...review,last_turn_status:'interrupted'}]),'quiet_with_pending_work');
  assert.equal(quiet([{...review,task_nonce:'new-nonce'}]),'unconfirmed_or_active');
  assert.equal(quiet([review,review]),'unconfirmed_or_active');
  assert.equal(quiet([]),'unconfirmed_or_active');
  // Every open item must remain discoverable even when its id is unknown.
  const ids = Array.from({length:26},(_,i)=>'audit-'+i);
  for (const id of ids) await send('p',{...assign,id,writes:[]});
  const first = await read('w');
  assert.equal(first.open,26);
  assert.equal(first.next.length,24);
  assert.equal(first.next_offset,24);
  const last = await send('w',{action:'read',offset:first.next_offset});
  assert.equal(last.next_offset,null);
  assert.deepEqual([...first.next,...last.next].map(row=>row.id),ids);
  await assert.rejects(send('w',{action:'read',offset:-1}),/offset/);
  await assert.rejects(send('w',{action:'read',id:ids[0],offset:1}),/offset/);
  await send('p',{...assign,id:'another'});
  const changed = JSON.parse(original);
  changed.tasks.w.reopen_authority_revoked = true;
  await writeFile(registry.file,JSON.stringify(changed));
  await assert.rejects(read('w'),/registration/);
  delete changed.tasks.w.reopen_authority_revoked;
  changed.tasks.w.task_nonce='replacement';
  await writeFile(registry.file,JSON.stringify(changed));
  await assert.rejects(send('w',{id:'another',action:'start',revision:1}),/Actor/);
  await send('p',{id:'another',action:'cancel',revision:1,note:'withdrawn'});
  console.log('PASS swarm board MCP, workspace aliases, roles, review, concurrency, monitor and CU off');
} finally { await rm(root,{recursive:true,force:true}); }
