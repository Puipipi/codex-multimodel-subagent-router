import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {NativeTasks,NativeWriterLease,fenceChildAuthorities,clearAuthorityFence} from '../scripts/native-state.mjs';
import {inspectSlotPool,inspectWorkstreamRoster,resolveSlotAllocation,compareHostTurn} from '../scripts/native-slot-pool.mjs';
import {swarmBoard} from '../scripts/swarm-board.mjs';
import {createDefaultRouterSettings,saveRouterSettings,loadRouterSettings} from '../scripts/native-api-settings.mjs';
import {decideRoute} from '../scripts/route.mjs';
import {handleHook} from '../scripts/route-hook.mjs';

// Anonymized host shapes. No copying production state, transcript text or real IDs.
const root = mkdtempSync(path.join(os.tmpdir(),'router-paginated-'));
const stateDir = path.join(root,'state');
const settingsPath = path.join(root,'sol-luna-deepseek-router','native-api','router.json');
const before = {...process.env};
process.env.CODEX_HOME = root;
process.env.SOL_LUNA_PLUGIN_STATE = stateDir;
const db = new DatabaseSync(path.join(root,'state_5.sqlite'));
const hist = new DatabaseSync(path.join(root,'thread_history_1.sqlite'));
const registry = new NativeTasks({stateDir});
const leases = new NativeWriterLease({stateDir});
const groups = [];
const now = Math.floor(Date.now()/1000);
const model = 'gpt-6-luna';
const read = file => readFileSync(file,'utf8');
const save = (file,obj) => writeFileSync(file,JSON.stringify(obj));
const cli = (name,parent,args,input) => spawnSync(process.execPath,
  [fileURLToPath(new URL('../scripts/'+name+'.mjs',import.meta.url)),...args],{
    env:{...process.env,CODEX_THREAD_ID:parent,LOCALAPPDATA:root},input,encoding:'utf8',windowsHide:true});
const options = ({workspace,parentThreadId}) => ({workspace,parentThreadId,stateDir});
const plan = (child,requested=model) => resolveSlotAllocation({...options(child),executor:'native',
  model:requested,slot:child.slot,workstream:child.taskName});
try {
  db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,
    archived INTEGER,agent_path TEXT,agent_role TEXT,updated_at INTEGER,created_at INTEGER,
    rollout_path TEXT,history_mode TEXT,reasoning_effort TEXT);
    CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT,status TEXT);`);
  hist.exec(`CREATE TABLE thread_turns(thread_id TEXT,turn_id TEXT,rollout_ordinal INTEGER,status TEXT,
    started_at INTEGER,completed_at INTEGER,rollout_byte_offset INTEGER,rollout_end_ordinal INTEGER,
    rollout_end_byte_offset INTEGER,PRIMARY KEY(thread_id,turn_id));
    CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY,next_rollout_byte_offset INTEGER,
      next_rollout_ordinal INTEGER,items_revision TEXT,items_revision_byte_offset INTEGER);
    CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT);`);
  const sizes = [11,5,10,4];
  for (const [group,size] of sizes.entries()) {
    const parentThreadId = randomUUID(), workspace = path.join(root,'work-'+group);
    mkdirSync(workspace);
    const rows = [];
    groups.push(rows);
    for (let i=0;i<size;i++) {
      const childThreadId = randomUUID(), taskNonce = randomUUID();
      const slot = group===3 && i===3 ? 'computer-use' : i===2 ? 'explorer' : 'worker';
      const role = slot==='computer-use' ? null : slot;
      const taskName = 'workstream_project_'+group+'_'+i+'_'+slot.replace('-','_');
      const agentPath = '/root/'+taskName;
      const rollout = path.join(root,childThreadId+'.jsonl');
      const status = group===3 && i===0 ? 'inProgress' : group===1 && i===1 ? 'interrupted' : 'completed';
      const source = JSON.stringify({subagent:{thread_spawn:{parent_thread_id:parentThreadId,agent_path:agentPath,agent_role:role}}});
      const item = {parentThreadId,childThreadId,workspace,taskName,taskNonce,slot,model:slot==='computer-use'?'gpt-6.1-terra':model};
      db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,0,?,?,?,?,?,?,?)').run(childThreadId,item.model,'openai',workspace,
        source,agentPath,role,group===2 && i===1 ? now+14011 : now,now-500,rollout,'paginated','medium');
      db.prepare("INSERT INTO thread_spawn_edges VALUES (?,?,'open')").run(parentThreadId,childThreadId);
      const runs = (group===2 || group===1) && !i ? 4 : 1;
      const active = status==='inProgress';
      const trailing = group===2 && i===1 ? 1 : 0;
      let turnId;
      for (let n=1;n<=runs;n++) {
        turnId = randomUUID();
        hist.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,?,?,?,?)').run(childThreadId,turnId,n*10,
          n===runs?status:'completed',now-60,active?null:now,n*10,active?null:n*10+5,active?null:n*10+6);
        hist.prepare('INSERT INTO thread_items VALUES (?,?)').run(childThreadId,turnId);
      }
      const bytes = runs*10+6+trailing;
      hist.prepare('INSERT INTO thread_history_projection_state VALUES (?,?,?,?,?)').run(
        childThreadId,bytes,bytes,randomUUID(),bytes);
      if (group===3 && i>=2) writeFileSync(rollout,'a'.repeat(bytes));
      rows.push({...item,agentPath,rollout,turnId});
      if (i===0 || (group===3 && i>=2)) {
        const old = group===1 || group===2;
        if (group===2) { await leases.reserve(item); await leases.bind(item); }
        for (let n=0;n<(group===2?3:runs);n++) {
          await registry.begin({...item,...(old?{slot:null,taskName:null}:{})});
          await registry.finish(item);
        }
      }
    }
  }
  const [[router],[memory],[sts],[cua,,review,desktop]] = groups;
  const ledger = JSON.parse(read(registry.file));
  const prev = ledger.tasks[memory.childThreadId];
  delete ledger.tasks[memory.childThreadId];
  ledger.tasks[memory.agentPath] = {...prev,child_thread_id:memory.agentPath};
  save(registry.file,ledger);
  const original = read(registry.file);
  const pools = await Promise.all(groups.map(([first])=>inspectSlotPool(options(first))));
  assert.deepEqual(pools.map(p=>p.total),sizes);
  const all = pools.flatMap(p=>p.entries);
  assert.equal(all.filter(e=>e.turn_evidence==='paginated_index').length,27);
  assert.equal(all.filter(e=>e.turn_evidence==='rollout_file').length,2);
  assert.equal(all.filter(e=>e.host_turn_unconfirmed).length,1);
  assert.equal(all.filter(e=>e.last_turn_status==='interrupted' && !e.host_turn_unconfirmed).length,1);
  assert.equal((await plan(router)).reuse_child_thread_id,router.childThreadId);
  assert.equal((await plan(memory)).reason,'legacy_identity_unconfirmed');
  assert.equal((await plan(router,'gpt-6.3-astra')).action,'report_model_switch_unavailable');
  assert.equal((await plan(cua)).reason,'host_turn_unconfirmed');
  assert.equal((await plan(review)).reuse_child_thread_id,review.childThreadId);
  assert.equal((await plan(desktop,desktop.model)).reuse_child_thread_id,desktop.childThreadId);
  assert.equal(read(registry.file),original);
  // A fixed native selector changed between turns. Retain the exact original
  // explorer or worker only when the parent explicitly selects its ID.
  const switched = {...createDefaultRouterSettings(),enabled:true,mode:'fixed',fixedExecutor:'native:gpt-6.3-astra'};
  const catalogPath = path.join(root,'models_cache.json');
  const cache = {models:[{slug:model},{slug:'gpt-6.3-astra'}]};
  save(catalogPath,cache);
  const choose = (item,extra={})=>decideRoute({routerSettings:switched,poolStateDir:stateDir,
    currentModelThreadId:item.parentThreadId,slot:item.slot,workspace:item.workspace,
    workstream:item.taskName,continueOriginal:item.childThreadId,...extra});
  const dispatch = (item,prefix,extra={})=>handleHook({routerSettings:switched,poolStateDir:stateDir,
    hookStateDir:path.join(root,'hook'),input:{session_id:item.parentThreadId,cwd:item.workspace,
      turn_id:randomUUID(),hook_event_name:'PreToolUse',tool_name:'collaboration.followup_task',
      tool_input:{target:item.agentPath,message:prefix+'Continue the same work.',...extra}}});
  const offered = await plan(review,'gpt-6.3-astra');
  assert.equal(offered.original_binding_option?.child_thread_id,review.childThreadId);
  assert.equal(offered.reuse_child_thread_id,null);
  const retained = await choose(review,{reasoningEffort:'medium'});
  assert.equal(retained.native_spawn,null);
  assert.equal(retained.slot_allocation.requested_model,'gpt-6.3-astra');
  assert.equal(retained.slot_allocation.model,model);
  assert.equal(retained.slot_allocation.model_changed,false);
  assert.equal(retained.slot_allocation.reuse_task_nonce,review.taskNonce);
  assert.equal(retained.slot_allocation.reuse_child_thread_id,review.childThreadId);
  const marker = retained.required_message_prefix;
  assert.match(marker,/^\[required-effort=medium\] \[original-binding=[a-f0-9]{64}\] $/);
  assert.equal((await dispatch(review,marker)).output?.hookSpecificOutput?.permissionDecision,undefined);
  assert.equal((await dispatch(review,marker,{target:desktop.agentPath})).reason,'original_binding_unconfirmed');
  assert.equal((await dispatch(review,'[original-binding=broken] ')).reason,'original_binding_unconfirmed');
  await assert.rejects(choose(review,{reasoningEffort:'high'}));
  await assert.rejects(choose(review,{continueOriginal:desktop.childThreadId}));
  await assert.rejects(choose(review,{currentModelThreadId:randomUUID()}));
  await assert.rejects(choose(review,{workspace:router.workspace}));
  await assert.rejects(choose(review,{routerSettings:{...switched,fixedExecutor:'deepseek'}}));
  await assert.rejects(choose(review,{executor:'native:gpt-6.3-astra'}));
  await assert.rejects(choose(desktop));
  await assert.rejects(choose(memory));
  await assert.rejects(choose(cua));
  const cross = await choose(review,{workstream:'workstream_changed_label'});
  assert.equal(cross.slot_allocation.reuse_child_thread_id,review.childThreadId);
  save(catalogPath,{models:[cache.models[1]]});
  await assert.rejects(choose(review),/Original model unavailable/);
  assert.equal((await dispatch(review,marker)).reason,'original_binding_unconfirmed');
  save(catalogPath,cache);
  db.prepare("UPDATE threads SET model_provider='other' WHERE id=?").run(review.childThreadId);
  await assert.rejects(choose(review));
  assert.equal((await dispatch(review,marker)).reason,'original_binding_unconfirmed');
  db.prepare("UPDATE threads SET model_provider='openai' WHERE id=?").run(review.childThreadId);
  hist.prepare("UPDATE thread_turns SET turn_id='later' WHERE turn_id=?").run(review.turnId);
  assert.equal((await dispatch(review,marker)).reason,'original_binding_unconfirmed');
  hist.prepare("UPDATE thread_turns SET turn_id=? WHERE turn_id='later'").run(review.turnId);
  const switchSettings = path.join(root,'switch.json');
  await saveRouterSettings(switchSettings,switched);
  const viaCli = cli('route',router.parentThreadId,['--workspace',router.workspace,'--slot','worker',
    '--workstream',router.taskName,'--continue-original',router.childThreadId,'--settings',switchSettings,'--json']);
  assert.equal(viaCli.status,0,viaCli.stderr);
  const workerPrefix = JSON.parse(viaCli.stdout).required_message_prefix;
  assert.equal((await dispatch(router,workerPrefix)).reason,'original_binding_unconfirmed');
  await leases.reserve(router);
  const writer = await leases.bind(router,router);
  assert.equal((await dispatch(router,workerPrefix)).output?.hookSpecificOutput?.permissionDecision,undefined);
  assert.equal((await plan(router,'gpt-6.3-astra')).action,'wait_existing_child');
  await leases.finish(router,{registration:writer.writer.registration});
  assert.equal((await dispatch(router,workerPrefix)).reason,'original_binding_unconfirmed');
  assert.equal(JSON.parse(read(registry.file)).tasks[router.childThreadId].turn_count,2);
  // Restore the isolated ledger before the existing read-only recovery cases.
  save(registry.file,ledger);
  console.log('PASS native model change keeps original ID, nonce, role and lease with live revalidation');

  // A present but short file, a nonpaginated host or a partial projection never qualifies.
  writeFileSync(router.rollout,'short');
  assert.equal((await plan(router)).reason,'host_turn_unconfirmed');
  rmSync(router.rollout);
  for (const [conn,change] of [
    [db,"UPDATE threads SET history_mode='legacy' WHERE id=?"],
    [db,"UPDATE threads SET updated_at=updated_at+3600 WHERE id=?"],
    [hist,"UPDATE thread_history_projection_state SET items_revision_byte_offset=0 WHERE thread_id=?"],
    [hist,"UPDATE thread_history_projection_state SET next_rollout_ordinal=10 WHERE thread_id=?"],
    [hist,"UPDATE thread_turns SET rollout_end_byte_offset=NULL WHERE thread_id=?"],
    [hist,"UPDATE thread_turns SET completed_at=0 WHERE thread_id=?"],
    [hist,"DELETE FROM thread_items WHERE thread_id=?"],
  ]) {
    conn.prepare(change).run(router.childThreadId);
    assert.equal((await plan(router)).reason,'host_turn_unconfirmed');
    db.prepare("UPDATE threads SET history_mode='paginated',updated_at=? WHERE id=?").run(now,router.childThreadId);
    hist.prepare('UPDATE thread_history_projection_state SET items_revision_byte_offset=16,next_rollout_ordinal=16 WHERE thread_id=?').run(router.childThreadId);
    hist.prepare('UPDATE thread_turns SET rollout_end_byte_offset=16,completed_at=? WHERE thread_id=?').run(now,router.childThreadId);
    if (change.startsWith('DELETE')) hist.prepare('INSERT INTO thread_items VALUES (?,?)').run(router.childThreadId,router.turnId);
  }

  // Explicit repair accepts only a unique, completed, native worker of the original parent.
  await assert.rejects(registry.begin({...memory,childThreadId:memory.agentPath}),/thread ID/);
  await assert.rejects(leases.reconcileLegacy({...memory,parentThreadId:router.parentThreadId}));
  await assert.rejects(leases.reconcileLegacy({...memory,workspace:router.workspace}));
  db.prepare("INSERT INTO threads SELECT ?,model,model_provider,cwd,source,1,agent_path,agent_role,updated_at,created_at,rollout_path,history_mode,reasoning_effort FROM threads WHERE id=?")
    .run('archived-duplicate',memory.childThreadId);
  await assert.rejects(leases.reconcileLegacy(memory),/Unique/);
  db.exec("DELETE FROM threads WHERE id='archived-duplicate'");
  for (const target of [memory.childThreadId,memory.agentPath]) {
    await fenceChildAuthorities([target],{stateDir});
    await assert.rejects(leases.reconcileLegacy(memory),/fence/);
    await clearAuthorityFence([target],{stateDir});
  }
  assert.equal(read(registry.file),original);
  const args = ['reconcile-legacy','--workspace',memory.workspace,'--child',memory.childThreadId];
  assert.notEqual(cli('native-state',memory.parentThreadId,[...args,'--parent',memory.parentThreadId]).status,0);
  const fixed = cli('native-state',memory.parentThreadId,args);
  assert.equal(fixed.status,0,fixed.stderr);
  assert.equal(JSON.parse(fixed.stdout).registration_updated,true);
  const updated = JSON.parse(read(registry.file)).tasks;
  assert.equal(updated[memory.agentPath],undefined);
  assert.deepEqual(updated[memory.childThreadId],{...prev,slot:'worker',task_name:memory.taskName});
  assert.equal((await plan(memory)).reuse_child_thread_id,memory.childThreadId);
  assert.equal((await leases.reconcileLegacy(memory)).registration_updated,false);

  // Three router registrations and four host turns. Only the matching stale
  // unversioned lease may be retired, followed by the normal reserve and bind.
  const file = (await leases._paths(sts.workspace)).lease;
  const oldLease = JSON.parse(read(file));
  const oldState = JSON.parse(read(registry.file));
  // Model the old lease preceding the end of the last turn by nearly an hour.
  const stamp = new Date((now-3051)*1000).toISOString();
  oldLease.created_at = stamp;
  oldLease.updated_at = stamp;
  save(file,oldLease);
  await assert.rejects(leases.reserve(sts),/reconcile-legacy/);
  for (const change of [{owner:'other'},{task_nonce:'mismatch'},{registration:3},{child_thread_id:router.childThreadId},
    {updated_at:new Date((now+3600)*1000).toISOString()}]) {
    save(file,{...oldLease,...change});
    const snapshot = read(file);
    await assert.rejects(leases.reconcileLegacy(sts));
    assert.equal(read(file),snapshot);
  }
  save(file,oldLease);
  for (const change of [{model:'wrong'},{status:'running'},{writer_registration:3},{reopen_authority_revoked:true},
    {binding:{executor:'api'}},{slot:'explorer'}]) {
    const altered = structuredClone(oldState);
    Object.assign(altered.tasks[sts.childThreadId],change);
    save(registry.file,altered);
    await assert.rejects(leases.reconcileLegacy(sts));
    assert.deepEqual(JSON.parse(read(file)),oldLease);
  }
  save(registry.file,{...oldState,dispatches:{pending:{reuse_child_id:sts.childThreadId}}});
  await assert.rejects(leases.reconcileLegacy(sts),/pending dispatch/);
  save(registry.file,oldState);
  hist.prepare("UPDATE thread_turns SET status='inProgress' WHERE turn_id=?").run(sts.turnId);
  await assert.rejects(leases.reconcileLegacy(sts),/completed latest/);
  hist.prepare("UPDATE thread_turns SET status='completed' WHERE turn_id=?").run(sts.turnId);
  assert.deepEqual(JSON.parse(read(file)),oldLease);
  const results = await Promise.all([leases.reconcileLegacy(sts),leases.reconcileLegacy(sts)]);
  assert.equal(results.filter(r=>r.retired_legacy_lease).length,1);
  assert.equal(await leases.get(sts.workspace),null);
  assert.equal((await plan(sts)).reuse_child_thread_id,sts.childThreadId);
  await leases.reserve(sts);
  const bound = await leases.bind(sts,sts);
  assert.equal(bound.writer.registration,4);
  await assert.rejects(leases.reconcileLegacy(sts));
  await assert.rejects(leases.finish(sts,{registration:3}),/registration/);
  assert.equal((await leases.finish(sts,{registration:4})).released,true);

  // The registered worktree and the original host cwd differ in this project.
  const origin = path.join(root,'original');
  mkdirSync(origin);
  db.prepare('UPDATE threads SET cwd=? WHERE id=?').run(origin,cua.childThreadId);
  const receipt = {thread:{id:cua.childThreadId,status:{type:'notLoaded'},model,cwd:origin},
    turns:[{id:cua.turnId,status:'interrupted'}]};
  const unmapped = await inspectWorkstreamRoster(options(cua));
  assert.throws(()=>compareHostTurn(unmapped,receipt));
  await saveRouterSettings(settingsPath,{...createDefaultRouterSettings(),enabled:true,mode:'fixed',fixedExecutor:'luna',
    projectWorkspaces:{cua:[origin,cua.workspace]}});
  const {projectWorkspaces} = await loadRouterSettings(settingsPath);
  const roster = await inspectWorkstreamRoster({...options(cua),projectWorkspaces});
  const snapshot = read(registry.file);
  const compared = compareHostTurn(roster,receipt);
  assert.equal(compared.resolution,'host_reported_interrupted');
  assert.equal(compared.projected_status,'inProgress');
  assert.equal(compared.advisory_only,true);
  for (const bad of [{turns:[]},{turns:[...receipt.turns,...receipt.turns]},
    {turns:[{id:randomUUID(),status:'completed'}]},{turns:[{id:cua.turnId,status:'inProgress'}]},
    {thread:{...receipt.thread,cwd:memory.workspace}},{thread:{...receipt.thread,model:'another'}},
    {thread:{...receipt.thread,id:review.childThreadId}},{thread:{...receipt.thread,status:{type:'active'}}}]) {
    assert.throws(()=>compareHostTurn(roster,{...receipt,...bad}));
  }
  const check = cli('route',cua.parentThreadId,['--roster','--workspace',cua.workspace,'--host-turn-stdin','--json'],JSON.stringify(receipt));
  assert.equal(check.status,0,check.stderr);
  assert.deepEqual(JSON.parse(check.stdout).host_comparison,compared);
  assert.equal((await plan(cua)).reason,'host_turn_unconfirmed');
  assert.equal(read(registry.file),snapshot);

  // The old worker and a history-only sibling must not poison an independent review.
  const send = (actor,action,rest={}) => swarmBoard({workspace:cua.workspace,action,...rest},{threadId:actor,stateDir,settingsPath});
  const parent = cua.parentThreadId;
  await send(parent,'assign',{id:'review',assignee:review.taskName,verifier:'parent',
    brief:'Inspect receipts',scope:'Read only',acceptance:'Report signals'});
  await send(review.childThreadId,'start',{id:'review',revision:1});
  await send(review.childThreadId,'submit',{id:'review',revision:2,note:'Reviewed'});
  assert.equal((await send(parent,'read')).monitor,'quiet_with_pending_work');
  hist.prepare("UPDATE thread_turns SET status='inProgress',completed_at=NULL WHERE turn_id=?").run(desktop.turnId);
  assert.equal((await send(parent,'read')).monitor,'unconfirmed_or_active');
  hist.prepare("UPDATE thread_turns SET status='completed',completed_at=? WHERE turn_id=?").run(now,desktop.turnId);
  hist.prepare('DELETE FROM thread_turns WHERE thread_id=?').run(router.childThreadId);
  assert.equal((await plan(router)).reason,'host_turn_unconfirmed');
  await fenceChildAuthorities([review.childThreadId],{stateDir});
  assert.equal((await send(parent,'read')).monitor,'unconfirmed_or_active');
  await clearAuthorityFence([review.childThreadId],{stateDir});
  await send(parent,'verify',{id:'review',revision:3,note:'Verified'});
  assert.equal((await send(parent,'read')).monitor,'complete');
  assert.equal(read(registry.file),snapshot);
  console.log('PASS four parent shapes, 30 children, 27 paginated ends, 2 files, 1 conflict, identity, lease and board');
} finally {
  hist.close();
  db.close();
  for (const key of ['CODEX_HOME','SOL_LUNA_PLUGIN_STATE']) {
    if (before[key] === undefined) delete process.env[key];
    else process.env[key] = before[key];
  }
  rmSync(root,{recursive:true,force:true});
}
