import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {prepareLocalRouter} from '../scripts/prepare-local-router.mjs';
import {ROUTER_ID,ROUTER_VERSION} from '../scripts/router-identity.mjs';

const root = await mkdtemp(path.join(os.tmpdir(),'router-staging-'));
try {
  const src = path.join(root,'release');
  const dest = path.join(root,'private');
  const home = path.join(root,'profile');
  const cache = path.join(home,'plugins','cache',ROUTER_ID,ROUTER_ID,ROUTER_VERSION);
  const skill = path.join(home,'skills',ROUTER_ID);
  const files=[];
  async function add(relative,content) {
    const name=path.join(src,relative);
    await mkdir(path.dirname(name),{recursive:true});
    await writeFile(name,content);
    files.push({path:relative,sha256:createHash('sha256').update(content).digest('hex')});
  }
  await add('.agents/plugins/marketplace.json',JSON.stringify({plugins:[{source:{path:'./codex-plugin'}}]}));
  for(const name of ['.codex-plugin/plugin.json','.mcp.json','SKILL.md','hooks/hooks.json',
      'scripts/router-identity.mjs','scripts/native-state.mjs']) {
    const bytes=await readFile(new URL('../'+name,import.meta.url));
    await add(name,bytes);
    await add('codex-plugin/'+name,bytes);
  }
  await add('package-manifest.json',JSON.stringify({files,pluginName:ROUTER_ID,version:ROUTER_VERSION}));
  const created = await prepareLocalRouter(src,dest);
  assert.equal(created.installedChecked,false);
  await assert.rejects(prepareLocalRouter(src,dest),/EEXIST/);
  const read=(base,name)=>readFile(path.join(base,name),'utf8').then(JSON.parse);
  const pkg=path.join(dest,'codex-plugin');
  const handler=(await read(pkg,'hooks/hooks.json')).hooks;
  const portable=(await read(src,'hooks/hooks.json')).hooks;
  assert.deepEqual(handler.PreToolUse,portable.PreToolUse);
  assert.deepEqual(handler.SubagentStart,portable.SubagentStart);
  assert.equal(handler.UserPromptSubmit[0].hooks[0].type,'mcp_tool');
  assert.equal(handler.UserPromptSubmit[0].hooks[0].timeout,10);
  assert.equal((await read(pkg,'.mcp.json')).mcpServers[ROUTER_ID].type,'http');
  await cp(pkg,cache,{recursive:true});
  await cp(path.join(dest,'standalone-skill'),skill,{recursive:true});
  await assert.rejects(read(skill,'.mcp.json'),/ENOENT/);
  const check=()=>prepareLocalRouter(src,dest,{verify:true,auditHome:home});
  assert.equal((await check()).installedChecked,true);
  await writeFile(path.join(skill,'scripts/router-identity.mjs'),'stale version');
  await assert.rejects(check(),/Installed release drift/);
  await writeFile(path.join(cache,'scripts/legacy.mjs'),'unwanted');
  await assert.rejects(check(),/Unexpected installed files/);
  await writeFile(path.join(src,'codex-plugin/scripts/native-state.mjs'),'stale overlay');
  await assert.rejects(check(),/Release mismatch/);
  console.log('Local deployment, HTTP hooks, portable isolation and full installed tree checks passed');
} finally {await rm(root,{recursive:true,force:true});}
