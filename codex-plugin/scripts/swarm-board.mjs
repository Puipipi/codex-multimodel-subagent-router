// Local coordination only. No dispatch, provider calls, grants, wake-ups or lease changes.
import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {hashThread, normalizePathForMatch, resolveStateDir, withFileLock, writeJsonAtomic} from './plugin-state.mjs';
import {NativeTasks, readAuthorityFence} from './native-state.mjs';
import {loadRouterSettings} from './native-api-settings.mjs';
import {inferSlot, inspectSlotPool} from './native-slot-pool.mjs';

const actions = ['read','assign','start','note','block','submit','request_changes','verify','cancel'];
const label = {type:'string', pattern:'^[a-z][a-z0-9_-]{0,63}$'};
const line = {type:'string', minLength:1, maxLength:640};
export const SWARM_TOOL = {
  name:'router_swarm_board', title:'协作看板',
  description:'Shared project board for registered siblings. Read first. Parent assigns an id, brief, scope, acceptance and assignee (registered workstream), verifier (explorer workstream or parent). Owner starts, blocks or submits with evidence. Only verifier requests changes or verifies with evidence. Use current revision and a unique request_id per write. On lost acknowledgement read the task before replaying the identical request_id and arguments. On Transport closed use board-recovery.mjs in this same thread. Notes may @mention members. No dispatch, permissions or wake-ups. English, no secrets.',
  inputSchema:{type:'object', required:['action','workspace'], additionalProperties:false, properties:{
    action:{type:'string',enum:actions}, workspace:{type:'string',description:'Absolute project workspace'},
    id:label, revision:{type:'integer',minimum:1}, assignee:{type:'string'}, verifier:{type:'string'},
    request_id:{...label,description:'Stable unique ID per task mutation. Reuse the same ID and arguments only to recover a lost acknowledgement.'},
    offset:{type:'integer',minimum:0,description:'For read without id, pass next_offset to list the next page of open tasks.'},
    brief:line, scope:line, acceptance:line, note:line,
    writes:{type:'array',maxItems:24,items:{type:'string'},description:'Owned relative paths for worker edits. Omit for read-only work.'},
    depends_on:{type:'array',maxItems:16,items:label},
  }},
  _meta:{ui:{visibility:['model','app']}},
};
const terminal = task => ['verified','cancelled'].includes(task.state);
const isEvidence = event => ['submit','request_changes','verify'].includes(event.action);
const evidenceFor = task => [...(task.archivedEvidence ?? []), ...task.history.filter(isEvidence)];
const current = task => terminal(task) ? null : task.state === 'blocked' ? 'parent'
  : task.state === 'in_review' ? task.verifier : task.assignee;

function projectKey(dir, projects) {
  const normalized = normalizePathForMatch(dir);
  if (!normalized) throw new Error('A valid absolute workspace is required');
  const mapped = Object.entries(projects ?? {}).find(([,dirs]) => dirs.includes(normalized));
  return mapped ? 'project/' + mapped[0] : 'workspace/' + normalized;
}
function location(stateDir, owner, project) {
  return path.join(resolveStateDir(stateDir), 'swarm', hashThread(owner + '\n' + project) + '.json');
}
function clean(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 640) throw new Error('A short, non-empty brief, scope, acceptance or evidence note is required');
  if (/(?:api[_-]?key|authorization|password|bearer|token|secret)\s*(?:[:=]|\s+)\s*\S{6,}|sk-[\w-]{12,}|gh[pousr]_[\w]{20,}|AKIA[A-Z0-9]{16}/i.test(value)) throw new Error('Remove credentials from board text');
  return value.trim().replace(/\s+/g,' ');
}
const validId = id => typeof id === 'string' && new RegExp(label.pattern).test(id);
function ownedPath(value) {
  const name = clean(value).replaceAll('\\','/').toLowerCase();
  if (name.length > 240 || name.split('/').some(p => !p || /[. ]$|[:*?"<>|\x00-\x1f]/.test(p))) throw new Error('Use project-relative paths without dot segments');
  return name;
}
function list(items, max, convert) {
  if (items === undefined) return [];
  if (!Array.isArray(items) || items.length > max) throw new Error('Invalid board list');
  return [...new Set(items.map(convert))];
}
function binding(member) {
  return hashThread(JSON.stringify([member.child_thread_id,member.task_nonce,member.model,member.slot,member.binding]));
}
async function membersFor(registry, thread, project, projects) {
  const {tasks} = await registry._read();
  const fence = readAuthorityFence(registry.stateDir);
  if (!fence.ok || fence.ids.has(thread)) throw new Error('Board authority unavailable');
  const self = Object.hasOwn(tasks,thread) ? tasks[thread] : null;
  const owner = self ? self.owner : hashThread(thread);
  const members = new Map();
  for (const [id,task] of Object.entries(tasks)) {
    if (task.owner !== owner || task.child_thread_id !== id || task.reopen_authority_revoked || fence.ids.has(id)
        || task.status === 'closed' || !task.task_nonce || !task.model || !/^workstream_[a-z0-9_]{1,109}$/.test(task.task_name)
        || !normalizePathForMatch(task.workspace) || projectKey(task.workspace,projects) !== project) continue;
    const slot = inferSlot({explicitSlot:task.slot,taskName:task.task_name,model:task.model});
    // A workstream label alone must never let a second child inherit an assignment.
    members.set(task.task_name, members.has(task.task_name) ? null : {slot,key:binding(task),id,nonce:task.task_nonce});
  }
  if (self && members.get(self.task_name)?.id !== thread) throw new Error('Caller has no active registration for this project');
  return {owner,actor:self ? self.task_name : 'parent',members};
}

async function load(file) {
  let raw;
  try { raw = await readFile(file,'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return {version:1,tasks:[]};
    throw error;
  }
  let board;
  try { board = JSON.parse(raw); } catch { throw new Error('Unreadable board'); }
  if (board?.version !== 1 || !Array.isArray(board.tasks) || board.tasks.some(t => !validId(t?.id)
      || !Array.isArray(t.history) || (t.archivedEvidence !== undefined && !Array.isArray(t.archivedEvidence)))) {
    throw new Error('Invalid board');
  }
  return board;
}
function summary(tasks,actor,offset=0) {
  const counts = {};
  for (const task of tasks) counts[task.state] = (counts[task.state] ?? 0) + 1;
  const open = tasks.filter(t => !terminal(t));
  open.sort((a,b)=>Number(current(b) === actor) - Number(current(a) === actor));
  const page = open.slice(offset,offset+24);
  const mentions = [];
  if (actor) for (const task of page) {
    const latest = task.history.findLast(event => event.actor !== actor &&
      event.note?.match(/@[a-z0-9_]+/gi)?.includes('@'+actor));
    if (latest) mentions.push({id:task.id,from:latest.actor,revision:latest.revision});
  }
  return {counts,open:open.length,mentions,next_offset:offset+page.length<open.length ? offset+page.length : null,
    next:page.map(t=>({id:t.id,revision:t.revision,state:t.state,actor:current(t)}))};
}
export async function boardReminder({stateDir,parentThreadId,workspace,projectWorkspaces}) {
  if (!parentThreadId || !normalizePathForMatch(workspace)) return '';
  const {tasks} = await load(location(stateDir,hashThread(parentThreadId),projectKey(workspace,projectWorkspaces)));
  const {open,counts} = summary(tasks);
  // Never put free-form child content in hook instructions.
  return open ? '协作看板待办 ' + open + '，待验收 ' + (counts.in_review || 0) + '，待返工 ' +
    (counts.changes_requested || 0) + '，阻塞 ' + (counts.blocked || 0) + '。先读 router_swarm_board，再按原负责人续派。' : '';
}

// Observation only. Silence, wait receipts and a stale registration cannot prove idle.
export function monitorState(entries, members, tasks) {
  const pending = tasks.filter(t => !terminal(t));
  if (!pending.length) return 'complete';
  const unknown = 'unconfirmed_or_active';
  if (!entries?.length || entries.some(e => !e.child_thread_id || e.busy ||
      (e.source === 'merged' && e.turn_source === 'host_index' &&
        e.turn_evidence === 'rollout_file' && e.last_turn_status === 'inProgress'))) return unknown;
  // Only a bound participant can hold up its assignment. An old, unrelated
  // history row has no board authority. Never count the parent as a child.
  const confirmed = (name,key) => {
    const member = members.get(name);
    if (!key || !member || member.key !== key) return false;
    const matches = entries.filter(e => e.child_thread_id === member.id);
    const entry = matches[0];
    return matches.length === 1 && entry.source === 'merged' && entry.task_name === name &&
      entry.task_nonce === member.nonce && entry.slot === member.slot &&
      entry.reusable && entry.turn_source === 'host_index' && entry.host_turn_unconfirmed === false &&
      ['completed','interrupted'].includes(entry.last_turn_status);
  };
  return pending.every(t => confirmed(t.assignee,t.ownerKey) &&
    (t.verifier === 'parent' || confirmed(t.verifier,t.reviewKey))) ? 'quiet_with_pending_work' : unknown;
}

function assign(args, board, team, settings) {
  if (team.actor !== 'parent') throw new Error('Only the coordinator can assign');
  if (!settings.enabled) throw new Error('Routing is disabled');
  const owner = team.members.get(args.assignee);
  if (!owner) throw new Error('Choose a uniquely registered assignee in this project');
  if (owner.slot === 'computer-use' && settings.computerUseExecutor === 'off') throw new Error('Computer-use dispatch disabled');
  const reviewer = team.members.get(args.verifier);
  if (args.verifier !== 'parent' && (!reviewer || reviewer.slot !== 'explorer' || reviewer.id === owner.id)) {
    throw new Error('Choose an independent registered explorer or parent as verifier');
  }
  const writes = list(args.writes,24,ownedPath);
  if (writes.length && owner.slot !== 'worker') throw new Error('Only a worker may own edit paths');
  const dependencies = list(args.depends_on,16,id => {
    if (!validId(id) || !board.tasks.some(t => t.id === id && t.state !== 'cancelled')) throw new Error('Dependency is unknown or cancelled');
    return id;
  });
  for (const other of board.tasks) {
    if (terminal(other)) continue;
    if (writes.some(p => other.writes.some(q => p === q || p.startsWith(q+'/') || q.startsWith(p+'/')))) throw new Error('Overlapping edit paths with ' + other.id);
  }
  return {id:args.id,revision:0,state:'assigned',assignee:args.assignee,verifier:args.verifier,
    ownerKey:owner.key,reviewKey:reviewer?.key ?? null,brief:clean(args.brief),scope:clean(args.scope),
    acceptance:clean(args.acceptance),writes,depends_on:dependencies,history:[]};
}
function update(task, args, team, board, settings) {
  if (terminal(task) || args.revision !== task.revision) throw new Error('Closed task or stale revision. Read the board again');
  const {actor,members} = team;
  const isOwner = actor === task.assignee && members.get(actor)?.key === task.ownerKey;
  const isReviewer = actor === task.verifier && (actor === 'parent' || members.get(actor)?.key === task.reviewKey);
  const state = task.state;
  switch (args.action) {
    case 'start':
      if (!isOwner || !['assigned','changes_requested','blocked'].includes(state)) break;
      if (!settings.enabled || (members.get(actor).slot === 'computer-use' && settings.computerUseExecutor === 'off')) throw new Error('Dispatch disabled');
      if (!task.depends_on.every(id => board.tasks.some(t => t.id === id && t.state === 'verified'))) throw new Error('Dependency has not passed review');
      task.state = 'working'; return;
    case 'block':
      if (!isOwner || !['working','assigned','changes_requested'].includes(state)) break;
      task.state = 'blocked'; return;
    case 'submit':
      if (!isOwner || state !== 'working') break;
      task.state = 'in_review'; return;
    case 'verify': case 'request_changes':
      if (!isReviewer || state !== 'in_review') break;
      // Older boards may already have discarded the submission. A reviewer
      // can still return the task to the same owner for a fresh submission.
      if (args.action === 'verify') {
        const submission = evidenceFor(task).at(-1);
        if (submission?.action !== 'submit' || submission.actor !== task.assignee || !submission.note) {
          throw new Error('Submission evidence unavailable. Request changes so the owner can resubmit.');
        }
      }
      task.state = args.action === 'verify' ? 'verified' : 'changes_requested'; return;
    case 'cancel':
      if (actor !== 'parent') break;
      if (board.tasks.some(t => !terminal(t) && t.depends_on.includes(task.id))) throw new Error('Cancel dependent tasks first');
      task.state = 'cancelled'; return;
    case 'note': return;
  }
  throw new Error('Actor or task state does not permit this action');
}
function visible(task) {
  const {ownerKey,reviewKey,archivedEvidence,receipts,...view} = task;
  return {...view,evidence:evidenceFor(task),next:current(task)};
}
export async function swarmBoard(args,{threadId,stateDir,settingsPath}) {
  if (!threadId || !args || !actions.includes(args.action)) throw new Error('Missing identity or invalid action');
  const {action,id} = args;
  const allowed = ['action','workspace','id',...(action === 'assign'
    ? ['brief','scope','acceptance','assignee','verifier','writes','depends_on']
    : action === 'read' ? ['offset'] : ['revision','note'])];
  if (action !== 'read') allowed.push('request_id');
  if (args.request_id !== undefined && !validId(args.request_id)) throw new Error('Invalid board request_id');
  if (Object.keys(args).some(k => !allowed.includes(k))) throw new Error('Unexpected board argument');
  if (args.offset !== undefined && (id !== undefined || !Number.isSafeInteger(args.offset) || args.offset < 0)) {
    throw new Error('Use a nonnegative offset only when listing open tasks without an id');
  }
  if ((id !== undefined || action !== 'read') && !validId(id)) throw new Error('A short lowercase task id is required');
  const settings = await loadRouterSettings(settingsPath);
  const project = projectKey(args.workspace,settings.projectWorkspaces);
  const registry = new NativeTasks({stateDir});
  const team = await membersFor(registry,threadId,project,settings.projectWorkspaces);
  const file = location(stateDir,team.owner,project);
  if (action === 'read') {
    const {tasks} = await load(file);
    const task = id && tasks.find(t=>t.id===id);
    if (id && !task) throw new Error('Unknown board task');
    const result = {actor:team.actor,...summary(tasks,team.actor,args.offset)};
    if (task) result.task = visible(task);
    if (team.actor === 'parent') {
      result.members = [...team.members].filter(([,m])=>m).map(([name,m])=>({name,slot:m.slot}));
      const pool = result.open ? await inspectSlotPool({parentThreadId:threadId,stateDir,workspace:args.workspace,
        projectWorkspaces:settings.projectWorkspaces}).catch(()=>null) : null;
      result.monitor = monitorState(pool?.entries,team.members,tasks);
    }
    return result;
  }
  return withFileLock(file+'.lock',async()=>{
    const board = await load(file);
    const latest = await membersFor(registry,threadId,project,settings.projectWorkspaces);
    if (latest.owner !== team.owner || latest.actor !== team.actor) throw new Error('Board membership changed');
    let task = board.tasks.find(t=>t.id===id);
    // Commit the acknowledgement with the mutation while holding the board
    // lock. A dropped HTTP response must not turn a retry into a second edit.
    let request;
    if (args.request_id) {
      const member = latest.members.get(latest.actor);
      const fields = Object.keys(args).filter(key=>key !== 'workspace').sort().map(key=>[key,args[key]]);
      const digest = hashThread(JSON.stringify([threadId,latest.actor,member?.key,fields]));
      request = {key:args.request_id,digest};
      const prior = task?.receipts?.find(item=>item.key === request.key);
      if (prior) {
        if (prior.digest !== digest) throw new Error('Board request_id already used with another actor or payload');
        return {...prior.result,replayed:true,current_revision:task.revision};
      }
    }
    if (action === 'assign') {
      if (task) throw new Error('Task id already used');
      task = assign(args,board,latest,settings);
      board.tasks.push(task);
    } else {
      if (!task) throw new Error('Unknown board task');
      update(task,args,latest,board,settings);
    }
    const note = ['assign','start'].includes(action) && args.note === undefined ? null : clean(args.note);
    task.history.push({revision:++task.revision,actor:team.actor,action,note,at:new Date().toISOString()});
    // Keep the existing recent-history contract. Persist displaced review
    // events once, without copying ordinary chatter into a second log.
    if (task.history.length > 24) {
      const displaced = task.history.splice(0,task.history.length-24).filter(isEvidence);
      if (displaced.length) (task.archivedEvidence ??= []).push(...displaced);
    }
    const result = {id,state:task.state,revision:task.revision,next:current(task)};
    if (request) {
      (task.receipts ??= []).push({...request,result});
      // Older replays still fail closed via the task ID / revision checks.
      task.receipts = task.receipts.slice(-32);
    }
    await writeJsonAtomic(file,board);
    return result;
  });
}
