import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {NativeTasks, fenceChildAuthorities} from '../scripts/native-state.mjs';
import {handleHook} from '../scripts/route-hook.mjs';
import {decideRoute} from '../scripts/route.mjs';
import {inspectWorkstreamRoster, resolveSlotAllocation, formatPoolSummaryForHook} from '../scripts/native-slot-pool.mjs';

const root = mkdtempSync(path.join(os.tmpdir(),'router-evidence-'));
const local = path.join(root,'AppData','Local');
const stateDir = path.join(local,'sol-luna-deepseek-router','plugin');
const home = path.join(root,'codex');
mkdirSync(home);
const dbPath = path.join(home,'state_5.sqlite');
const ledger = path.join(stateDir,'native-tasks.json');
const env = {LOCALAPPDATA:path.join(local,'Packages','openai.codex_2p2nqsd0c76g0','AC','#!sandbox.{186e16f2-eb6e-4c30-b1f8-7e0c4dc9026a}'),CODEX_HOME:home};
const parentThreadId = 'test-parent';
const childThreadId = 'child-a';
const model = 'gpt-6.3-astra';
const taskName = 'workstream_ict_explorer';
const agentPath = '/root/'+taskName;
const workspace = root;
const host = {parentThreadId,workspace,stateDir,dbPath,env:{CODEX_HOME:home}};
const cli = {parentThreadId,workspace,env,dbPath:path.join(root,'inaccessible.sqlite')};
const slot = (opts,workstream=taskName) => resolveSlotAllocation({...opts,slot:'explorer',model,executor:'native',workstream});
const roster = async opts=>(await inspectWorkstreamRoster(opts)).entries[0];
const tasks = new NativeTasks({stateDir});
const db = new DatabaseSync(dbPath);
const history = new DatabaseSync(path.join(home,'thread_history_1.sqlite'));
const rollout = path.join(home,'events.jsonl');
try {
  assert.equal((await slot(cli)).reason,'registry_unavailable');
  await tasks.begin({parentThreadId,childThreadId,workspace,model,taskName,slot:'explorer',taskNonce:'stable-test-nonce'});
  await tasks.finish({parentThreadId,childThreadId});
  const before = readFileSync(ledger);
  const stateCli = args => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/native-state.mjs',import.meta.url)),...args],
    {windowsHide:true,encoding:'utf8',env:{...process.env,...env,CODEX_THREAD_ID:parentThreadId,SOL_LUNA_PLUGIN_STATE:''}});
  assert.equal(JSON.parse(stateCli(['who']).stdout).owned[0].child_thread_id,childThreadId);
  assert.match(stateCli(['reserve','--workspace',workspace]).stderr,/private sandbox registry/);
  assert.equal((await slot(cli)).reuse_child_thread_id,childThreadId,'packaged read sees host registry');
  assert.notEqual((await slot({...cli,parentThreadId:'wrong'})).action,'followup_task');
  assert.equal((await slot({...cli,env:{...env,LOCALAPPDATA:env.LOCALAPPDATA.replace('openai.codex','other')}})).reason,'registry_unavailable');
  writeFileSync(rollout,'fixture');
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,archived INTEGER,
    agent_path TEXT, agent_role TEXT,updated_at INTEGER,created_at INTEGER,rollout_path TEXT);
    CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT,status TEXT);`);
  const ins=db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,0,?,?,101,99,?)');
  ins.run(parentThreadId,model,'openai',root,'{}',null,null,null);
  ins.run(childThreadId,model,'openai',root,JSON.stringify({subagent:{thread_spawn:{parent_thread_id:parentThreadId,
    agent_path:agentPath,agent_role:'explorer'}}}),agentPath,'explorer',rollout);
  db.prepare("INSERT INTO thread_spawn_edges VALUES (?,?,'open')").run(parentThreadId,childThreadId);
  history.exec(`CREATE TABLE thread_turns(thread_id TEXT,turn_id TEXT,status TEXT,rollout_ordinal INTEGER,completed_at INTEGER,
    PRIMARY KEY(thread_id,turn_id));
    CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY,next_rollout_byte_offset INTEGER);
    INSERT INTO thread_history_projection_state VALUES ('child-a',7);`);
  const turn=history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?)');
  for(let i=1;i<=30;i++) turn.run(childThreadId,'run-'+i,'completed',i,i+100);
  turn.run('foreign','run-31','inProgress',31,null);
  assert.equal((await slot(host)).turn_count,30,'host count supersedes one registration');
  assert.equal((await roster(host)).completed_turns,30);
  assert.equal((await roster(host)).registration_count,1);
  assert.equal((await roster(host)).last_turn_status,'completed');
  const renamed = 'workstream_ict_inventory_explorer';
  const ultra = {...host,reasoningEffort:'ultra'};
  assert.equal((await slot(host)).action,'followup_task');
  assert.equal((await slot(ultra)).reason,'reasoning_effort_unconfirmed','old schemas cannot prove an effort match');
  db.exec("ALTER TABLE threads ADD COLUMN reasoning_effort TEXT; UPDATE threads SET reasoning_effort='medium' WHERE id='child-a'");
  assert.equal((await roster(host)).reasoning_effort,'medium');
  for (const name of [taskName,renamed]) {
    const mismatch = await slot(ultra,name);
    assert.equal(mismatch.action,'report_effort_switch_unavailable');
    assert.equal(mismatch.existing_reasoning_effort,'medium');
    assert.equal(mismatch.requested_reasoning_effort,'ultra');
    assert.equal(mismatch.reuse_child_thread_id,null);
    assert.equal((await slot({...host,reasoning_effort:'medium'},name)).reuse_child_thread_id,childThreadId);
  }
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const routerSettings = {schemaVersion:1,enabled:true,mode:'fixed',fixedExecutor:'same'};
    const opts = {routerSettings, poolStateDir:stateDir, hookStateDir:path.join(root,'hook'),overrideStateDir:path.join(root,'overrides')};
    const hook = (tool,args,turnId='turn-x') => handleHook({...opts,input:{
      hook_event_name:'PreToolUse',tool_name:'collaboration'+tool,session_id:parentThreadId,turn_id:turnId,
      cwd:workspace,model,tool_input:args,
    }});
    const plan = await decideRoute({...opts,slot:'explorer',workspace,workstream:renamed,currentModelThreadId:parentThreadId,
      trustedMainModel:model,reasoningEffort:'ultra',stateDir:opts.overrideStateDir});
    assert.equal(plan.native_spawn.reasoning_effort,'ultra');
    assert.equal(plan.slot_allocation.action,'report_effort_switch_unavailable');
    const cliPlan = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/route.mjs',import.meta.url)),
      '--workspace',workspace,'--slot','explorer','--workstream',renamed,'--reasoning-effort','ultra',
      '--executor','same','--main-model',model,'--state-dir',opts.overrideStateDir,'--json'],
      {windowsHide:true,encoding:'utf8',env:{...process.env,CODEX_HOME:home,LOCALAPPDATA:local,
        CODEX_THREAD_ID:parentThreadId,CODEX_SESSION_ID:parentThreadId,SOL_LUNA_PLUGIN_STATE:stateDir}});
    assert.equal(cliPlan.status,0,cliPlan.stderr);
    assert.equal(JSON.parse(cliPlan.stdout).slot_allocation.action,'report_effort_switch_unavailable');
    const input = {agent_type:'explorer',task_name:renamed,model,reasoning_effort:'ultra'};
    const preferred = await hook('spawn_agent',input);
    assert.equal(preferred.slotAllocation.reuse_child_thread_id,childThreadId);
    assert.match(preferred.output.hookSpecificOutput.permissionDecisionReason,/建议.*medium/);
    assert.notEqual((await hook('followup_task',{target:agentPath,message:'Continue.'})).output?.hookSpecificOutput.permissionDecision,'deny');
    const soft = await decideRoute({...opts,slot:'explorer',workspace,workstream:renamed,currentModelThreadId:parentThreadId,
      trustedMainModel:model,preferredEffort:'ultra',stateDir:opts.overrideStateDir});
    assert.equal(soft.slot_allocation.action,'followup_task');
    assert.equal(soft.slot_allocation.existing_reasoning_effort,'medium');
    assert.equal(soft.required_message_prefix,undefined);
    assert.equal(plan.required_message_prefix,'[required-effort=ultra] ');
    const direct = await hook('followup_task',{target:agentPath,message:plan.required_message_prefix+'Inspect.'},'strict');
    assert.equal(direct.reason,'required_followup_effort_unavailable');
    assert.notEqual((await hook('followup_task',{target:agentPath,message:'[required-effort=medium] Inspect.'},'matched')).output?.hookSpecificOutput.permissionDecision,'deny');
    const denied = await hook('spawn_agent',{...input,message:plan.required_message_prefix+'Inspect.'});
    assert.equal(denied.output.hookSpecificOutput.permissionDecision,'deny');
    assert.match(denied.output.hookSpecificOutput.permissionDecisionReason,/medium.*ultra/);
    for (const target of [agentPath,taskName,childThreadId]) {
      const result = await hook('followup_task',{target,message:'Continue.'});
      assert.equal(result.reason,'reasoning_effort_conflict_this_turn');
      assert.equal(result.output.hookSpecificOutput.permissionDecision,'deny');
    }
    assert.notEqual((await hook('followup_task',{target:'/root/another'})).reason,'reasoning_effort_conflict_this_turn');
    assert.notEqual((await hook('followup_task',{target:agentPath},'turn-y')).output?.hookSpecificOutput.permissionDecision,'deny');
  } finally {
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
  }
  await formatPoolSummaryForHook({...host,publishObservations:true});
  assert.equal((await roster(cli)).reasoning_effort,'medium');
  assert.equal((await slot({...cli,reasoningEffort:'medium'})).reason,'reasoning_effort_unconfirmed','a snapshot cannot authorize reuse');
  assert.equal((await roster(cli)).completed_turns,30,'host observation survives sandbox SQLite denial');
  assert.equal((await roster(cli)).turn_source,'host_snapshot');
  assert.ok(!JSON.stringify(await roster(cli)).includes('stable-test-nonce'));
  const change = opts=>resolveSlotAllocation({...opts,slot:'explorer',model:'gpt-6-luna',
    executor:'native',workstream:taskName,continueOriginal:childThreadId});
  const suggested = await change(cli);
  assert.equal(suggested.action,'followup_task');
  assert.equal(suggested.turn_source,'host_snapshot');
  assert.equal(suggested.requires_host_confirmation,true);
  assert.equal(suggested.binding_key,(await change(host)).binding_key);
  const newer = db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,0,?,?,205,103,?,NULL)");
  for(let i=0;i<100;i++) newer.run('newer-'+i,model,'openai',root,
    JSON.stringify({subagent:{thread_spawn:{parent_thread_id:parentThreadId}}}),'/root/newer_'+i,'worker',null);
  assert.equal((await change(host)).binding_key,suggested.binding_key);
  db.exec("DELETE FROM threads WHERE id LIKE 'newer-%'");
  db.exec("UPDATE thread_spawn_edges SET status='closed'");
  assert.equal((await change(host)).original_binding_option,undefined);
  assert.notEqual((await change(host)).action,'followup_task');
  assert.equal((await slot(ultra)).reason,'host_identity_unconfirmed');
  assert.equal((await roster(host)).turn_source,'registry','a closed relationship cannot verify a host observation');
  assert.equal((await slot(host)).reason,'host_identity_unconfirmed');
  assert.equal((await slot(host,'workstream_ict_v2')).reason,'host_identity_unconfirmed');
  db.exec("UPDATE thread_spawn_edges SET status='open'");
  assert.equal((await slot({...cli,parentThreadId:'no-such-owner'})).reason,'host_inventory_unavailable');
  turn.run(childThreadId,'run-31','inProgress',31,null);
  history.exec("UPDATE thread_turns SET completed_at=999 WHERE turn_id='run-1'");
  assert.equal((await slot(host)).reason,'host_turn_unconfirmed','late terminal cannot release latest turn');
  for (const name of [taskName,renamed]) {
    assert.equal((await slot(ultra,name)).action,'report_effort_switch_unavailable','a pending terminal cannot hide an effort mismatch');
    assert.equal((await slot({...host,reasoningEffort:'medium'},name)).reason,'host_turn_unconfirmed');
  }
  await formatPoolSummaryForHook({...host,publishObservations:true});
  assert.equal((await slot(cli)).reason,'host_turn_unconfirmed','an unfinished turn is not silently reusable in the sandbox');
  assert.equal((await slot(host,'workstream_ict_new')).reason,'host_turn_unconfirmed','cannot use a new label to replace the original');
  history.exec("UPDATE thread_turns SET status='interrupted',completed_at=145 WHERE thread_id='child-a' AND turn_id='run-31'");
  assert.equal((await slot(host)).action,'followup_task');
  assert.equal((await roster(host)).interrupted_turns,1);
  assert.equal((await roster(host)).completed_turns,30);
  assert.equal((await roster(host)).last_turn_status,'interrupted');
  await formatPoolSummaryForHook({...host,publishObservations:true});
  assert.equal((await slot(cli)).action,'followup_task','the interrupted turn is visible after the next observation');
  history.exec("UPDATE thread_history_projection_state SET next_rollout_byte_offset=6");
  assert.equal((await slot(host)).reason,'host_turn_unconfirmed','partial projection must be reconciled');
  history.exec("UPDATE thread_history_projection_state SET next_rollout_byte_offset=7");
  assert.deepEqual(readFileSync(ledger),before,'host observations must not change authority, status or leases');
  await tasks.begin({parentThreadId,childThreadId,workspace,model,taskName,slot:'explorer',taskNonce:'stable-test-nonce'});
  assert.equal((await slot(host)).action,'wait_existing_child','a previous turn cannot end a new reservation');
  for (const name of [taskName,renamed]) assert.equal((await slot(ultra,name)).action,'report_effort_switch_unavailable');
  await tasks.finish({parentThreadId,childThreadId});
  await fenceChildAuthorities([childThreadId],{stateDir});
  assert.equal((await slot(cli)).reason,'authority_fenced');
  assert.equal((await slot(host)).reason,'authority_fenced');
  assert.equal((await slot(ultra)).reason,'authority_fenced');
  renameSync(ledger,ledger+'.saved');
  assert.equal((await slot(cli)).reason,'registry_unavailable','cache cannot replace registry');
  console.log('Host turn projection and packaged read-only registry checks passed');
} finally {
  db.close();
  history.close();
  rmSync(root,{recursive:true,force:true});
}
