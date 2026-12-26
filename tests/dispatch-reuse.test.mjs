import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import os from 'node:os';
import path from 'node:path';
import {createApiProfile, createDefaultRouterSettings, defaultRouterSettingsPath} from '../scripts/native-api-settings.mjs';
import {NativeTasks} from '../scripts/native-state.mjs';
import {childBudgetPath} from '../scripts/native-child-budget.mjs';
import {resolveSlotAllocation} from '../scripts/native-slot-pool.mjs';
import {handleHook} from '../scripts/route-hook.mjs';
import {decideRoute} from '../scripts/route.mjs';

const parent = 'parent';
const luna = 'gpt-6-luna';
const terra = 'gpt-6.1-terra';
const fixed = {...createDefaultRouterSettings(), mode:'fixed', fixedExecutor:'luna'};
const worker = {agent_type:'worker', task_name:'workstream_sample_worker'};
const desktop = {agent_type:'worker', task_name:'workstream_sample_computer_use', model:terra};
const hook = fileURLToPath(new URL('../scripts/route-hook.mjs',import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),'router-dispatch-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const stateDir = path.join(root,'registry');
  const workspace = path.join(root,'sample');
  const env = {...process.env,HOME:root,USERPROFILE:root,LOCALAPPDATA:root,CODEX_HOME:root,
    CODEX_THREAD_ID:parent,CODEX_SESSION_ID:parent,SOL_LUNA_PLUGIN_STATE:stateDir};
  const settingsPath = defaultRouterSettingsPath(env);
  await mkdir(path.dirname(settingsPath),{recursive:true});
  await mkdir(workspace);
  const tasks = new NativeTasks({stateDir});
  const enroll = async (id,slot,model,taskName)=>{
    const identity = {parentThreadId:parent,childThreadId:id};
    await tasks.begin({...identity,workspace,slot,model,taskName,taskNonce:'fixture-'+id});
    await tasks.finish({...identity,status:'completed'});
  };
  const input = (args,tool='spawn_agent')=>({hook_event_name:'PreToolUse',session_id:parent,
    cwd:workspace,model:'gpt-6.1-sol',tool_name:'collaboration'+tool,tool_input:args,tool_use_id:'test-tool'});
  const run = (settings,args,guardStatus,tool)=>handleHook({input:input(args,tool),routerSettings:settings,
    guardStatus,includeSqlite:false,poolStateDir:stateDir,hookStateDir:path.join(root,'hook'),overrideStateDir:path.join(root,'overrides')});
  const cli = async (settings,args,tool)=>{
    await writeFile(settingsPath,JSON.stringify(settings));
    const result = spawnSync(process.execPath,[hook],{input:JSON.stringify(input(args,tool)),encoding:'utf8',env,windowsHide:true});
    assert.equal(result.status,0,result.stderr);
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : {};
  };
  const catalog = models=>writeFile(path.join(root,'models_cache.json'),JSON.stringify({models:models.map(slug=>({slug}))}));
  const plan = options=>decideRoute({slot:'worker',workspace,routerSettings:fixed,includeSqlite:false,
    poolStateDir:stateDir,currentModelThreadId:parent,mainModel:'gpt-6.1-sol',readNativeModels:async()=>[{value:luna}],...options});
  return {stateDir,workspace,tasks,enroll,run,cli,catalog,plan};
}

test('explicit child effort is never inferred from a parent or a registration without host evidence',async t=>{
  const f = await fixture(t);
  const options = {workstream:worker.task_name,reasoningEffort:'ultra'};
  const first = await f.plan(options);
  assert.equal(first.slot_allocation.action,'spawn_agent');
  assert.equal(first.native_spawn.reasoning_effort,'ultra');
  await assert.rejects(f.plan({...options,reasoningEffort:'  '}),/Invalid --reasoning-effort/);
  await f.enroll('original','worker',luna,worker.task_name);
  assert.equal((await f.plan(options)).slot_allocation.reason,'reasoning_effort_unconfirmed');
  assert.equal((await f.plan({workstream:worker.task_name})).slot_allocation.reuse_child_thread_id,'original');
  const blocked = await f.run(fixed,{...worker,model:luna,reasoning_effort:'ultra',message:'[required-effort=ultra] Inspect.'});
  assert.equal(blocked.reason,'reasoning_effort_unconfirmed');
  assert.equal(blocked.output.hookSpecificOutput.permissionDecision,'deny');
  assert.match(blocked.output.hookSpecificOutput.permissionDecisionReason,/未核实.*ultra/);
  assert.notEqual((await f.run(fixed,{target:'original'},null,'followup_task')).output?.hookSpecificOutput.permissionDecision,'deny');
});

test('a legacy registration with no nonce needs confirmation even under a new version label',async t=>{
  const f = await fixture(t);
  const identity = {parentThreadId:parent,childThreadId:'legacy'};
  await f.tasks.begin({...identity,workspace:f.workspace,slot:'worker',model:luna,taskName:'workstream_sample_rc24_worker'});
  await f.tasks.finish(identity);
  const {slot_allocation:alloc} = await f.plan({workstream:worker.task_name});
  assert.equal(alloc.action,'report_existing_child_unconfirmed');
  assert.equal(alloc.existing_child_thread_id,'legacy');
  assert.equal(alloc.reuse_child_thread_id,null);
  assert.equal((await f.cli(fixed,{...worker,model:luna})).permissionDecision,'deny');
  await f.enroll('known','worker',luna,'workstream_sample_rc25_worker');
  assert.equal((await f.plan({workstream:worker.task_name})).slot_allocation.reuse_child_thread_id,'known');
});

test('native writer identity persists across follow-ups and cannot be reassigned',async t=>{
  const f = await fixture(t);
  const identity = {parentThreadId:parent,childThreadId:'original'};
  await f.enroll('original','worker',luna,worker.task_name);
  const again = await f.tasks.begin(identity);
  assert.equal(again.workspace,f.workspace);
  assert.equal(again.task_name,worker.task_name);
  assert.equal(again.model,luna);
  const other = path.join(f.stateDir,'other');
  await mkdir(other);
  for (const change of [{model:terra},{slot:'explorer'},{taskName:'workstream_rc25_worker'},{workspace:other}]) {
    await assert.rejects(f.tasks.begin({...identity,...change}),/cannot|immutable/);
  }
  await assert.rejects(f.tasks.begin({...identity,childThreadId:'second',taskName:worker.task_name}),/already bound/);
  await assert.rejects(f.tasks.begin({...identity,childThreadId:'second',taskNonce:again.task_nonce}),/already bound/);
  assert.equal((await f.tasks.owned(parent)).length,1);
  assert.deepEqual((await f.tasks.owned(parent))[0],again);
});

test('Luna resolves before slot matching and keeps the old workstream across versions', async t=>{
  const f = await fixture(t);
  const previous = 'workstream_sample_rc24_worker';
  await f.enroll('original','worker',luna,previous);
  for (const workstream of [undefined, previous, worker.task_name]) {
    const route = await f.plan({workstream});
    assert.equal(route.native_spawn.model,luna);
    assert.equal(route.slot_allocation.action,'followup_task');
    assert.equal(route.slot_allocation.reuse_child_thread_id,'original');
  }
  const alt = await f.plan({mainModel:'gpt-5.6-sol',readNativeModels:async()=>[{value:luna},{value:'gpt-5.6-luna'}]});
  assert.equal(alt.native_spawn.model,'gpt-5.6-luna');
  assert.equal(alt.slot_allocation.action,'report_model_switch_unavailable');
  await assert.rejects(f.plan({readNativeModels:async()=>[{value:terra}]}),/Luna/);
  await f.catalog([luna]);
  const result = await f.cli(fixed,worker);
  assert.equal(result.permissionDecision,'deny');
  assert.match(result.permissionDecisionReason,/followup_task/);
});

test('unknown model never treats an occupied lane as empty',async t=>{
  const f = await fixture(t);
  await f.enroll('original','worker',luna,'workstream_sample_rc24_worker');
  const alloc = await resolveSlotAllocation({parentThreadId:parent,workspace:f.workspace,stateDir:f.stateDir,
    workstream:worker.task_name,slot:'worker',executor:'luna',model:null,includeSqlite:false});
  assert.equal(alloc.action,'report_existing_child_unconfirmed');
  assert.equal(alloc.existing_child_thread_id,'original');
  assert.equal((await f.cli(fixed,worker)).permissionDecision,'deny');
});

test('missing model catalog cannot skip native reuse and cannot consume a creation reservation',async t=>{
  const f = await fixture(t);
  const settings = {...fixed,fixedExecutor:'native:'+luna};
  await f.enroll('original','worker',luna,'workstream_sample_rc24_worker');
  await f.enroll('desktop','computer-use',terra,'workstream_sample_rc24_computer_use');
  for (const request of [{...worker,model:luna},worker,desktop]) {
    assert.equal((await f.cli(settings,request)).permissionDecision,'deny');
  }
  assert.notEqual((await f.cli(settings,{target:'original'},'followup_task')).permissionDecision,'deny');
  assert.equal((await f.cli({...settings,newChildBudget:0},{...worker,model:luna})).permissionDecision,'deny');
  const budgeted = {...settings,newChildBudget:1};
  const explorer = {agent_type:'explorer',task_name:'workstream_sample_explorer',model:luna};
  const ledger = childBudgetPath(parent,f.stateDir);
  assert.equal((await f.cli(budgeted,explorer)).permissionDecision,'deny');
  await assert.rejects(readFile(ledger),{code:'ENOENT'});
  await f.catalog([luna]);
  assert.notEqual((await f.cli(budgeted,explorer)).permissionDecision,'deny');
  assert.equal(JSON.parse(await readFile(ledger,'utf8')).admitted.length,1);
  assert.notEqual((await f.cli({...settings,enabled:false},worker)).permissionDecision,'deny');
});

test('guard-disabled gateway still protects native roles and never substitutes a provider',async t=>{
  const f = await fixture(t);
  const settings = {...fixed,fixedExecutor:'deepseek'};
  const guard = {state:'disabled'};
  await f.enroll('original','worker',luna,'workstream_sample_rc24_worker');
  await f.enroll('desktop','computer-use',terra,'workstream_sample_rc24_computer_use');
  for (const args of [{...worker,model:luna},worker,desktop]) {
    const result = await f.run(settings,args,guard);
    assert.equal(result.output?.hookSpecificOutput.permissionDecision,'deny');
    assert.ok(result.slotAllocation?.existing_child_thread_id);
  }
  const gateway = await f.run(settings,{agent_type:'native_deepseek',task_name:worker.task_name},guard);
  assert.equal(gateway.output?.hookSpecificOutput.permissionDecision,'deny');
  const fresh = await f.run(settings,{agent_type:'explorer',task_name:'workstream_sample_explorer',model:luna},guard);
  assert.notEqual(fresh.output?.hookSpecificOutput.permissionDecision,'deny');
  assert.equal(fresh.route.source,'guard_disabled');
});

test('gateway roles keep their functional slot and cannot bypass provider or desktop checks',async t=>{
  const f = await fixture(t);
  const gateway = {...fixed,fixedExecutor:'deepseek'};
  const explorer = {task_name:'workstream_sample_explorer',agent_type:'native_deepseek'};
  const healthy = {state:'healthy'};
  const profile = createApiProfile({
    protocol:'responses',baseUrl:'https://router.example/v1',model:'sample-model',
    reasoning:{supported:['medium'],default:'medium',parameter:'reasoning_effort'},
    credential:{type:'env',name:'ROUTER_TEST_CREDENTIAL'},
  },{label:'Sample'});
  const explicitApi = {...explorer,agent_type:'native_api_'+profile.profileId};
  const apiSettings = {...fixed,profiles:{[profile.profileId]:profile}};
  const api = await f.run(apiSettings,explicitApi,healthy);
  assert.equal(api.route.profileId,profile.profileId);
  assert.notEqual(api.output?.hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await f.run(apiSettings,explicitApi,{state:'disabled'})).output?.hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await f.run(fixed,explicitApi,healthy)).output?.hookSpecificOutput.permissionDecision,'deny');
  const fresh = await f.run(gateway,explorer,healthy);
  assert.notEqual(fresh.output?.hookSpecificOutput.permissionDecision,'deny');
  const wrongDesktop = await f.run(gateway,{...explorer,task_name:desktop.task_name},healthy);
  assert.equal(wrongDesktop.output?.hookSpecificOutput.permissionDecision,'deny');
  const disabled = await f.run(fixed,{...worker,agent_type:'native_deepseek',model:luna},{state:'disabled'});
  assert.equal(disabled.output?.hookSpecificOutput.permissionDecision,'deny');
  const identity = {parentThreadId:parent,childThreadId:'old-gateway'};
  const intent = {parentThreadId:parent,taskNonce:'prior-gateway-001',executor:'deepseek',model:fresh.route.native_spawn.resolved_model};
  await f.tasks.reserveDispatch(intent);
  await f.tasks.begin({...identity,workspace:f.workspace,taskNonce:intent.taskNonce,slot:'explorer',
    taskName:'workstream_sample_rc24_explorer',binding:{executor:intent.executor,model:intent.model}});
  await f.tasks.finish(identity);
  const reuse = await f.run(gateway,explorer,healthy);
  assert.equal(reuse.slotAllocation?.reuse_child_thread_id,'old-gateway');
  assert.equal(reuse.output?.hookSpecificOutput.permissionDecision,'deny');
  const switched = await f.run(fixed,{...explorer,agent_type:'explorer',model:luna},healthy);
  assert.equal(switched.slotAllocation?.action,'report_model_switch_unavailable');
  assert.equal(switched.output?.hookSpecificOutput.permissionDecision,'deny');
  assert.equal(switched.slotAllocation?.reuse_child_thread_id,null);
});

test('CU off distinguishes ordinary Terra workers from dedicated and legacy computer-use',async t=>{
  const f = await fixture(t);
  const settings = {...fixed,computerUseExecutor:'off',fixedExecutor:'native:'+terra};
  await f.catalog([terra]);
  const chosen = await f.plan({routerSettings:settings,readNativeModels:async()=>[{value:terra}]});
  assert.equal(chosen.slot_allocation.action,'spawn_agent');
  for (const args of [{...worker,model:terra},{task_name:worker.task_name,model:terra},worker]) {
    assert.notEqual((await f.cli(settings,args)).permissionDecision,'deny');
  }
  for (const args of [desktop,{...desktop,model:luna},{model:terra},{agent_type:'computer-use'},
      {agent_type:'worker',task_name:'pool_cu_legacy',model:luna}]) {
    assert.equal((await f.cli(settings,args)).permissionDecision,'deny');
  }
  await f.enroll('old','computer-use',terra,'workstream_legacy');
  await f.enroll('writer','worker',terra,worker.task_name);
  assert.equal((await f.cli(settings,{target:'old'},'followup_task')).permissionDecision,'deny');
  assert.notEqual((await f.cli(settings,{target:'writer'},'followup_task')).permissionDecision,'deny');
  assert.equal((await f.cli(settings,{...worker,model:terra})).permissionDecision,'deny');
});
