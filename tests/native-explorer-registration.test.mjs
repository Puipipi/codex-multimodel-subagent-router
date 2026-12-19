import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { classifyTaskDelegation } from "../scripts/delegation-policy.mjs";

const root = mkdtempSync(path.join(tmpdir(), "router-native-explorer-"));
const home = path.join(root, "codex");
const workspace = path.join(root, "project");
const state = path.join(root, "state");
mkdirSync(home);
mkdirSync(workspace);
const database = new DatabaseSync(path.join(home, "state_5.sqlite"));
const script = fileURLToPath(new URL("../scripts/native-state.mjs", import.meta.url));
const model = "gpt-6-luna";
const taskName = "workstream_test";
const taskNonce = "test-native-explorer";
const registerArgs = ["--child", "child-explorer", "--workspace", workspace, "--task-name", taskName,
  "--task-nonce", taskNonce, "--model", model];
const env = { ...process.env, CODEX_HOME: home, SOL_LUNA_PLUGIN_STATE: state, LOCALAPPDATA: root,
  CODEX_THREAD_ID: "parent-thread", CODEX_SESSION_ID: "parent-thread" };
const run = (command, args, override = {}) => spawnSync(process.execPath, [script, command, ...args],
  { env: { ...env, ...override }, encoding: "utf8", windowsHide: true });
const ok = (output) => {
  assert.equal(output.status, 0, output.stderr);
  return JSON.parse(output.stdout);
};

try {
  database.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, model TEXT, model_provider TEXT, cwd TEXT,
    source TEXT, archived INTEGER, agent_path TEXT, agent_role TEXT);
    CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT);`);
  const insert = database.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run("parent-thread", model, "openai", workspace, "{}", 0, null, null);
  insert.run("other-parent", model, "openai", workspace, "{}", 0, null, null);
  const agentPath = "/root/" + taskName;
  const source = JSON.stringify({subagent:{thread_spawn:{parent_thread_id:"parent-thread",
    agent_path:agentPath,agent_role:"explorer"}}});
  insert.run("child-explorer", model, "openai", workspace, source, 0, agentPath, "explorer");
  database.exec("INSERT INTO thread_spawn_edges VALUES ('parent-thread','child-explorer','open')");
  assert.match(run("record-native", registerArgs, {CODEX_THREAD_ID:"other-parent"}).stderr, /No matching native child/);
  assert.match(run("record-native", [...registerArgs.slice(0,-1),"wrong-model"]).stderr, /No matching native child/);
  const wrongScope = [...registerArgs];
  wrongScope[wrongScope.indexOf("--workspace")+1] = home;
  assert.match(run("record-native", wrongScope).stderr, /workspace/);
  database.exec("UPDATE threads SET model_provider='api-native-other' WHERE id='child-explorer'");
  assert.match(run("record-native", registerArgs).stderr, /No matching native child/);
  database.exec("UPDATE threads SET model_provider='openai' WHERE id='child-explorer'");
  const initial = ok(run("record-native", registerArgs)).task;
  assert.equal(initial.status, "running");
  assert.equal(initial.slot, "explorer");
  assert.equal(initial.native_explorer.provider_id, "openai");
  assert.equal(initial.turn_count, 1);
  ok(run("complete", ["--child","child-explorer","--status","completed"]));
  const again = ok(run("record-native", registerArgs)).task;
  assert.equal(again.status, "completed");
  assert.equal(again.turn_count, 1);
  assert.match(run("record-native", registerArgs.map(value => value === taskNonce ? "different-nonce" : value)).stderr, /cannot be rebound/);
  const desktopTask = "workstream_project_computer_use";
  const desktopPath = "/root/" + desktopTask;
  const desktopSource = JSON.stringify({subagent:{thread_spawn:{parent_thread_id:"parent-thread",
    agent_path:desktopPath,agent_role:"worker"}}});
  insert.run("child-desktop", "gpt-6.1-terra", "openai", workspace, desktopSource, 0, desktopPath, "worker");
  database.exec("INSERT INTO thread_spawn_edges VALUES ('parent-thread','child-desktop','open')");
  const desktopArgs = ["--slot","computer-use","--child","child-desktop","--workspace",workspace,
    "--task-name",desktopTask,"--task-nonce","test-native-desktop","--model","gpt-6.1-terra"];
  assert.match(run("record-native", desktopArgs, {CODEX_THREAD_ID:"other-parent"}).stderr, /No matching native child/);
  const desktop = ok(run("record-native", desktopArgs)).task;
  assert.equal(desktop.slot, "computer-use");
  assert.equal(desktop.native_computer_use.agent_role, "worker");
  assert.equal(desktop.native_computer_use.agent_path, desktopPath);
  ok(run("complete", ["--child","child-desktop","--status","completed"]));
  assert.equal(ok(run("record-native", desktopArgs)).task.status, "completed");
  const mapped = path.join(root, "other-checkout");
  const settings = path.join(root, "sol-luna-deepseek-router", "native-api");
  mkdirSync(settings, {recursive: true});
  mkdirSync(mapped);
  writeFileSync(path.join(settings, "project-workspaces.json"), JSON.stringify({cua:[workspace, mapped], other:[home]}));
  const viaAlias = args => args.map(x => x === workspace ? mapped : x);
  for (const args of [registerArgs, desktopArgs]) {
    const prior = ok(run("record-native", args)).task;
    assert.deepEqual(ok(run("record-native", viaAlias(args))).task, prior, "same binding is idempotent across aliases");
    assert.match(run("record-native", args.map(x => x === workspace ? home : x)).stderr, /workspace/);
  }
  const alternate = desktopTask + "_new_computer_use";
  const nextPath = "/root/" + alternate;
  insert.run("child-mapped", "gpt-6.1-terra", "openai", workspace, desktopSource.replace(desktopPath,nextPath), 0, nextPath, "worker");
  database.exec("INSERT INTO thread_spawn_edges VALUES ('parent-thread','child-mapped','open')");
  const newArgs = viaAlias(desktopArgs).map(x=>x.replace("child-desktop","child-mapped").replace(desktopTask,alternate).replace("test-native-desktop","mapped-nonce"));
  assert.match(run("record-native", newArgs, {CODEX_THREAD_ID:"other-parent"}).stderr, /No matching native child/);
  assert.equal(ok(run("record-native",newArgs)).task.workspace, desktop.workspace, "persist original host cwd");
  assert.match(run("record-native",newArgs.map(x=>x==="mapped-nonce"?"other-nonce":x)).stderr, /cannot be rebound/);
  // A configured path can be a Windows short name or junction, while the
  // lease and host record contain the real directory. Preserve both spellings.
  const alias = path.join(root,"project-alias");
  symlinkSync(workspace,alias,process.platform === "win32" ? "junction" : "dir");
  const mapFile = path.join(settings,"project-workspaces.json");
  writeFileSync(mapFile,JSON.stringify({cua:[alias,mapped],other:[home]}));
  for (const args of [registerArgs,desktopArgs]) {
    const prior = ok(run("record-native",args)).task;
    assert.deepEqual(ok(run("record-native",viaAlias(args))).task,prior);
    assert.match(run("record-native",wrongScope).stderr,/workspace/);
  }
  const listed = ok(run("pool",["--workspace",alias])).pool.entries;
  assert.ok(listed.some(row=>row.child_thread_id==="child-explorer"));
  writeFileSync(mapFile,JSON.stringify({cua:[alias,mapped],other:[workspace,home]}));
  assert.match(run("record-native",viaAlias(registerArgs)).stderr,/projectWorkspaces/);
  assert.equal(classifyTaskDelegation({taskText:"run integration tests"}).role,"worker");
  assert.equal(classifyTaskDelegation({taskText:"find references"}).role,"explorer");
  assert.equal(classifyTaskDelegation({taskText:"find references"}).requires_frontier_review,false);
  assert.equal(classifyTaskDelegation({taskText:"code review"}).requires_frontier_review,true);
  assert.equal(classifyTaskDelegation({taskKind:"computer-use"}).role,null);
  assert.equal(classifyTaskDelegation({taskKind:"computer-use"}).slot,"computer-use");
  console.log("Native explorer registration and role classification tests passed");
} finally {
  database.close();
  rmSync(root, {recursive:true,force:true});
}
