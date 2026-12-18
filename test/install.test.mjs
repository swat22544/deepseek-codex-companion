import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,mkdir,rm,access,symlink,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,relative,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {install,makeTaskHookCommands} from '../scripts/install.mjs';
import {spawnSync} from 'node:child_process';
import {registerTaskHooks} from '../scripts/register-task-hooks.mjs';
import {resolveRuntimePaths} from '../skills/deepseek-helper/scripts/runtime-paths.mjs';

const sourceHookPath=fileURLToPath(new URL('../plugins/deepseek-monitor/hooks/hooks.json',import.meta.url));
const withoutCommands=value=>{
  if(Array.isArray(value))return value.map(withoutCommands);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([key])=>!['command','commandWindows'].includes(key)).map(([key,item])=>[key,withoutCommands(item)]));
  return value;
};

test('installer resolves Node, preserves personal marketplace and refuses accidental overwrite',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-install-test-'));
  try{
    const codexHome=join(root,'codex'),dshHome=join(root,'Harness');
    await mkdir(dshHome,{recursive:true});await writeFile(join(dshHome,'DeepSeek Harness.exe'),'TEST FIXTURE - NEVER EXECUTED');
    await mkdir(join(codexHome,'plugins'),{recursive:true});
    await writeFile(join(codexHome,'plugins','personal-marker'),'preserve');
    const result=await install({codexHome,dshHome,allowNonWindows:true});
    const release=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
    assert.equal(result.version,release.version);
    assert.equal(result.geminiTarget,join(codexHome,'skills','gemini-reviewer'));
    for(const name of ['SKILL.md','scripts/review.mjs','scripts/verify-result.mjs','scripts/review-stream.mjs']){
      await access(join(result.geminiTarget,name));
    }
    await access(join(result.skillTarget,'scripts','qwen-runner.mjs'));
    const mcp=JSON.parse(await readFile(join(result.pluginTarget,'mcp.json'),'utf8'));
    assert.equal(mcp.mcpServers['deepseek-monitor'].command,process.execPath);
    assert.equal(mcp.mcpServers['deepseek-monitor'].env.CODEX_HOME,codexHome);
    assert.equal(JSON.parse(await readFile(join(result.skillTarget,'helper.config.json'),'utf8')).installation,dshHome);
    await access(join(result.marketplaceRoot,'plugins','deepseek-monitor','server','mcp.mjs'));
    assert.equal(await readFile(join(codexHome,'plugins','personal-marker'),'utf8'),'preserve');
    await assert.rejects(()=>install({codexHome,allowNonWindows:true}),/Already installed/);
    await writeFile(join(result.skillTarget,'local-note.txt'),'backup me');
    await writeFile(join(result.geminiTarget,'local-note.txt'),'save reviewer');
    const update=await install({codexHome,overwrite:true,allowNonWindows:true});
    assert.equal(await readFile(join(update.backupDirectory,'gemini-reviewer','local-note.txt'),'utf8'),'save reviewer');
    await assert.rejects(()=>access(join(update.geminiTarget,'local-note.txt')),{code:'ENOENT'});
    assert.equal(await readFile(join(update.backupDirectory,'deepseek-helper','local-note.txt'),'utf8'),'backup me');
    assert.equal(JSON.parse(await readFile(join(update.skillTarget,'helper.config.json'),'utf8')).installation,dshHome);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('invalid Harness path fails before installing any component',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-invalid-install-'));
  try{
    const codexHome=join(root,'codex');
    await assert.rejects(()=>install({codexHome,dshHome:root,allowNonWindows:true}),/not found/);
    await mkdir(join(root,'DeepSeek Harness.exe'));
    await assert.rejects(()=>install({codexHome,dshHome:root,allowNonWindows:true}),/not found as a file/);
    await assert.rejects(()=>access(codexHome));
  }finally{await rm(root,{recursive:true,force:true});}
});

test('upgrades preserve the Harness path and back up retired settings without requiring ZCode',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-dual-install-'));
  try{
    const codexHome=join(root,'codex'),dshHome=join(root,'Harness'),otherDshHome=join(root,'Harness new');
    for(const directory of [dshHome,otherDshHome]){await mkdir(directory);await writeFile(join(directory,'DeepSeek Harness.exe'),'TEST ONLY');}
    const result=await install({codexHome,dshHome,allowNonWindows:true});
    const configPath=join(result.skillTarget,'helper.config.json');
    const legacy={installation:dshHome,zcodeInstallation:join(root,'ZCode removed'),unknownField:'do not propagate'};
    await writeFile(configPath,JSON.stringify(legacy));
    const migrated=await install({codexHome,overwrite:true,allowNonWindows:true});
    assert.deepEqual(JSON.parse(await readFile(join(migrated.backupDirectory,'deepseek-helper','helper.config.json'),'utf8')),legacy);
    assert.deepEqual(JSON.parse(await readFile(configPath,'utf8')),{installation:dshHome});
    assert.equal(migrated.dshHome,dshHome);
    assert.equal(Object.hasOwn(migrated,'zcodeInstallation'),false);
    const update=await install({codexHome,dshHome:otherDshHome,overwrite:true,allowNonWindows:true});
    assert.equal(update.dshHome,otherDshHome);
    assert.deepEqual(JSON.parse(await readFile(configPath,'utf8')),{installation:otherDshHome});
    assert.notEqual(migrated.backupDirectory,update.backupDirectory);
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-dual-install-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('skipGemini works on new installs and leaves a separately installed reviewer untouched',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-optional-review-'));
  try{
    const codexHome=join(root,'codex'),reviewer=join(codexHome,'skills','gemini-reviewer');
    const fresh=await install({codexHome,skipGemini:true,allowNonWindows:true});
    assert.equal(fresh.geminiTarget,null);
    await assert.rejects(()=>access(reviewer),{code:'ENOENT'});
    await mkdir(reviewer);await writeFile(join(reviewer,'SKILL.md'),'Independent reviewer');
    const updated=await install({codexHome,skipGemini:true,overwrite:true,allowNonWindows:true});
    assert.equal(updated.geminiTarget,null);
    assert.equal(await readFile(join(reviewer,'SKILL.md'),'utf8'),'Independent reviewer');
    await assert.rejects(()=>access(join(updated.backupDirectory,'gemini-reviewer')),{code:'ENOENT'});
    const enabled=await install({codexHome,overwrite:true,allowNonWindows:true});
    assert.equal(await readFile(join(enabled.backupDirectory,'gemini-reviewer','SKILL.md'),'utf8'),'Independent reviewer');
    await access(join(enabled.geminiTarget,'scripts','review.mjs'));
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-optional-review-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('a pre-existing independent reviewer blocks replacement without overwrite',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-independent-review-'));
  try{
    const codexHome=join(root,'codex'),reviewer=join(codexHome,'skills','gemini-reviewer');
    await mkdir(reviewer,{recursive:true});await writeFile(join(reviewer,'SKILL.md'),'Independent reviewer');
    await assert.rejects(()=>install({codexHome,allowNonWindows:true}),/Already installed.*gemini-reviewer/);
    assert.equal(await readFile(join(reviewer,'SKILL.md'),'utf8'),'Independent reviewer');
    await assert.rejects(()=>access(join(codexHome,'plugins')),{code:'ENOENT'});
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-independent-review-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('empty or unknown-only saved helper paths fail update before touching installed files',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-empty-config-'));
  try{
    const codexHome=join(root,'codex');
    const installed=await install({codexHome,allowNonWindows:true});
    const configPath=join(installed.skillTarget,'helper.config.json');
    const pluginMarker=join(installed.pluginTarget,'mcp.json');
    await writeFile(pluginMarker,'unchanged installed marker');
    for(const config of [{},{unknownPath:'unused'}]){
      await writeFile(configPath,JSON.stringify(config));
      await assert.rejects(()=>install({codexHome,overwrite:true,allowNonWindows:true}),/helper\.config\.json must contain an absolute installation/);
      assert.equal(await readFile(pluginMarker,'utf8'),'unchanged installed marker');
      await assert.rejects(()=>access(join(codexHome,'backups')));
      assert.deepEqual(JSON.parse(await readFile(configPath,'utf8')),config);
    }
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-empty-config-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('retiring a ZCode-only configuration leaves an untouched backup and unrelated application data',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-zcode-migration-'));
  try{
    const codexHome=join(root,'codex');
    const oldApp=join(root,'UnrelatedApp'),oldExecutable=join(oldApp,'app.exe');
    await mkdir(oldApp);await writeFile(oldExecutable,'PRESERVE APPLICATION');
    await writeFile(join(oldApp,'account-data'),'PRESERVE ACCOUNT DATA');
    const installed=await install({codexHome,allowNonWindows:true});
    const configPath=join(installed.skillTarget,'helper.config.json');
    const previous={zcodeInstallation:join(root,'ZCode removed'),unrelatedExecutable:oldExecutable,unknownField:'discard'};
    await writeFile(configPath,JSON.stringify(previous));
    const migrated=await install({codexHome,overwrite:true,allowNonWindows:true});
    await assert.rejects(()=>access(configPath),{code:'ENOENT'});
    assert.equal(migrated.dshHome,null);
    assert.deepEqual(JSON.parse(await readFile(join(migrated.backupDirectory,'deepseek-helper','helper.config.json'),'utf8')),previous);
    assert.equal(await readFile(oldExecutable,'utf8'),'PRESERVE APPLICATION');
    assert.equal(await readFile(join(oldApp,'account-data'),'utf8'),'PRESERVE ACCOUNT DATA');
    assert.equal(Object.hasOwn(migrated,'unrelatedExecutable'),false);
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-zcode-migration-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('malformed current paths fail migration before changing installed files or taking backups',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-zcode-failed-migration-'));
  try{
    const codexHome=join(root,'codex');
    const installed=await install({codexHome,allowNonWindows:true});
    const configPath=join(installed.skillTarget,'helper.config.json');
    const marker=join(installed.pluginTarget,'mcp.json');await writeFile(marker,'PRESERVE INSTALLED PLUGIN');
    for(const saved of ['null','[]',JSON.stringify({installation:'relative',zcodeInstallation:root})]){
      await writeFile(configPath,saved);
      await assert.rejects(()=>install({codexHome,overwrite:true,allowNonWindows:true}),/helper\.config\.json/);
      assert.equal(await readFile(configPath,'utf8'),saved);
      assert.equal(await readFile(marker,'utf8'),'PRESERVE INSTALLED PLUGIN');
      await assert.rejects(()=>access(join(codexHome,'backups')));
    }
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-zcode-failed-migration-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('an explicit backend path repairs empty saved config and resolves after installation',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-config-repair-'));
  try{
    const codexHome=join(root,'codex'),dshHome=join(root,'Harness');
    await mkdir(dshHome);await writeFile(join(dshHome,'DeepSeek Harness.exe'),'TEST ONLY');
    const installed=await install({codexHome,allowNonWindows:true});
    const configPath=join(installed.skillTarget,'helper.config.json');
    await writeFile(configPath,'{}');
    await install({codexHome,dshHome,overwrite:true,allowNonWindows:true});
    assert.equal(resolveRuntimePaths({env:{},configPath}).installation,dshHome);
    await writeFile(configPath,JSON.stringify({unknownField:'discard'}));
    await install({codexHome,dshHome,overwrite:true,allowNonWindows:true});
    assert.deepEqual(JSON.parse(await readFile(configPath,'utf8')),{installation:dshHome});
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-config-repair-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('installer includes plugin task hooks for a custom root and leaves global hooks and trust untouched',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-hook-install-'));
  try{
    const codexHome=join(root,'Codex 自定义 root');
    const preserved=new Map([
      [join(codexHome,'hooks.json'),'{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"external-hook"}]}]}}\n'],
      [join(codexHome,'AGENTS.md'),'# Personal instructions\nPreserve this file.\n'],
      [join(codexHome,'config.toml'),'# Personal configuration and trust settings\nmodel = "personal-model"\n'],
      [join(codexHome,'plugins','other-plugin','hooks','hooks.json'),'{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"other-plugin-hook"}]}]}}\n']
    ]);
    for(const [path,contents] of preserved){await mkdir(dirname(path),{recursive:true});await writeFile(path,contents);}
    const installed=await install({codexHome,allowNonWindows:true});
    assert.equal(installed.hooksIncluded,true);
    assert.equal(installed.hookTrustRequired,true);
    assert.equal(installed.hookConfigPath,join(installed.pluginTarget,'hooks','hooks.json'));
    assert.equal(installed.hookRuntimePath,join(installed.pluginTarget,'hooks','runtime.json'));
    assert.deepEqual(JSON.parse(await readFile(installed.hookRuntimePath,'utf8')),{codexHome});
    const sourceHooks=JSON.parse(await readFile(sourceHookPath,'utf8'));
    const installedHooks=JSON.parse(await readFile(installed.hookConfigPath,'utf8'));
    assert.deepEqual(withoutCommands(installedHooks),withoutCommands(sourceHooks));
    assert.deepEqual(Object.keys(installedHooks.hooks).sort(),['SessionStart','UserPromptSubmit']);
    for(const groups of Object.values(installedHooks.hooks))for(const group of groups)for(const hook of group.hooks){
      assert.equal(hook.type,'command');
      assert.equal(hook.command,"'"+process.execPath.replaceAll("'","'\"'\"'")+"' \"${PLUGIN_ROOT}/hooks/task-preflight.mjs\"");
      assert.match(hook.commandWindows,/^powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
      const script=Buffer.from(hook.commandWindows.split(' ').at(-1),'base64').toString('utf16le');
      assert.ok(script.includes('[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false)'));
      assert.ok(script.includes('[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)'));
      assert.ok(script.includes('$OutputEncoding=[Console]::OutputEncoding'));
      assert.ok(script.includes("& '"+process.execPath.replaceAll("'","''")+"' (Join-Path $env:PLUGIN_ROOT 'hooks/task-preflight.mjs')"));
      assert.ok(script.endsWith('exit $LASTEXITCODE'));
    }
    await access(join(installed.pluginTarget,'hooks','task-preflight.mjs'));
    const marketplaceHook=join(installed.marketplaceRoot,'plugins','deepseek-monitor','hooks');
    assert.equal(await readFile(join(marketplaceHook,'hooks.json'),'utf8'),await readFile(installed.hookConfigPath,'utf8'));
    assert.deepEqual(JSON.parse(await readFile(join(marketplaceHook,'runtime.json'),'utf8')),{codexHome});
    await access(join(marketplaceHook,'task-preflight.mjs'));
    for(const [path,contents] of preserved)assert.equal(await readFile(path,'utf8'),contents);
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-hook-install-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('task hook commands quote Node paths while allowing only plugin-root expansion',()=>{
  const nodePath=join(tmpdir(),"Node it's 中文",'node.exe');
  const commands=makeTaskHookCommands(nodePath);
  assert.ok(commands.command.includes("Node it'\"'\"'s 中文"));
  assert.ok(commands.command.endsWith(' "${PLUGIN_ROOT}/hooks/task-preflight.mjs"'));
  const script=Buffer.from(commands.commandWindows.split(' ').at(-1),'base64').toString('utf16le');
  assert.ok(script.includes("Node it''s 中文"));
  assert.ok(script.includes("(Join-Path $env:PLUGIN_ROOT 'hooks/task-preflight.mjs')"));
  assert.ok(script.endsWith('exit $LASTEXITCODE'));
  assert.throws(()=>makeTaskHookCommands('relative-node'),/absolute path/);
});

test('hook update backs up prior owned files and refreshes additional plugin files',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-hook-update-'));
  try{
    const codexHome=join(root,'codex');
    const installed=await install({codexHome,allowNonWindows:true});
    const priorHook='{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"prior-install-hook"}]}]}}\n';
    const priorRuntime='{"codexHome":"prior-runtime-root"}\n';
    await writeFile(installed.hookConfigPath,priorHook);
    await writeFile(installed.hookRuntimePath,priorRuntime);
    await writeFile(join(installed.pluginTarget,'hooks','local-note.txt'),'keep this local note');
    const updated=await install({codexHome,overwrite:true,allowNonWindows:true});
    const backupHooks=join(updated.backupDirectory,'deepseek-monitor','hooks');
    assert.equal(await readFile(join(backupHooks,'hooks.json'),'utf8'),priorHook);
    assert.equal(await readFile(join(backupHooks,'runtime.json'),'utf8'),priorRuntime);
    assert.equal(await readFile(join(backupHooks,'local-note.txt'),'utf8'),'keep this local note');
    await assert.rejects(()=>access(join(updated.pluginTarget,'hooks','local-note.txt')));
    await assert.rejects(()=>access(join(updated.marketplaceRoot,'plugins','deepseek-monitor','hooks','local-note.txt')));
    assert.notEqual(await readFile(updated.hookConfigPath,'utf8'),priorHook);
    assert.deepEqual(JSON.parse(await readFile(updated.hookRuntimePath,'utf8')),{codexHome});
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-hook-update-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('overwrite removes retired adapters from owned components and marketplace while retaining config, backup and global data',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-refresh-install-'));
  try{
    const codexHome=join(root,'codex'),dshHome=join(root,'Harness');
    await mkdir(dshHome);await writeFile(join(dshHome,'DeepSeek Harness.exe'),'TEST ONLY');
    const installed=await install({codexHome,dshHome,allowNonWindows:true});
    const retiredSkill=join(installed.skillTarget,'scripts','retired-adapter.mjs');
    const retiredPlugin=join(installed.pluginTarget,'server','retired-adapter.mjs');
    const retiredMarketplace=join(installed.marketplaceRoot,'plugins','deepseek-monitor','server','retired-adapter.mjs');
    const componentRoots=[installed.pluginTarget,installed.skillTarget,installed.geminiTarget,join(installed.marketplaceRoot,'plugins','deepseek-monitor')];
    const rootIdentities=await Promise.all(componentRoots.map(async path=>{const info=await stat(path);return {ino:info.ino,dev:info.dev};}));
    for(const path of [retiredSkill,retiredPlugin,retiredMarketplace])await writeFile(path,'RETIRED FIXTURE - NEVER EXECUTED');
    const globalHook=join(codexHome,'hooks.json'),userData=join(codexHome,'deepseek-monitor','user-record.json');
    await writeFile(globalHook,'PRESERVE GLOBAL HOOK');await mkdir(dirname(userData),{recursive:true});await writeFile(userData,'PRESERVE USER DATA');
    const updated=await install({codexHome,overwrite:true,allowNonWindows:true});
    for(const [index,path] of componentRoots.entries()){
      const info=await stat(path);assert.equal(info.isDirectory(),true);
      assert.deepEqual({ino:info.ino,dev:info.dev},rootIdentities[index],'The component root remains the same directory after refresh');
    }
    for(const path of [retiredSkill,retiredPlugin,retiredMarketplace])await assert.rejects(()=>access(path));
    for(const path of [join(updated.backupDirectory,'deepseek-helper','scripts','retired-adapter.mjs'),join(updated.backupDirectory,'deepseek-monitor','server','retired-adapter.mjs')])assert.equal(await readFile(path,'utf8'),'RETIRED FIXTURE - NEVER EXECUTED');
    assert.equal(await readFile(join(updated.backupDirectory,'deepseek-companion-marketplace','plugins','deepseek-monitor','server','retired-adapter.mjs'),'utf8'),'RETIRED FIXTURE - NEVER EXECUTED');
    await access(join(updated.backupDirectory,'deepseek-companion-marketplace','.agents','plugins','marketplace.json'));
    assert.deepEqual(JSON.parse(await readFile(join(updated.skillTarget,'helper.config.json'),'utf8')),{installation:dshHome});
    assert.equal(await readFile(globalHook,'utf8'),'PRESERVE GLOBAL HOOK');assert.equal(await readFile(userData,'utf8'),'PRESERVE USER DATA');
    await access(join(updated.skillTarget,'scripts','delegate.mjs'));await access(join(updated.pluginTarget,'hooks','task-preflight.mjs'));
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-refresh-install-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('installer refuses replacement through a redirected component parent before touching external files',async t=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-redirected-install-'));
  try{
    const codexHome=join(root,'codex'),outside=join(root,'outside');
    await mkdir(codexHome);await mkdir(outside);await writeFile(join(outside,'preserved.txt'),'PRESERVE OUTSIDE');
    try{await symlink(outside,join(codexHome,'plugins'),process.platform==='win32'?'junction':'dir');}
    catch(error){if(['EPERM','EACCES','ENOSYS'].includes(error.code))return t.skip('This host does not permit directory links');throw error;}
    await assert.rejects(()=>install({codexHome,overwrite:true,allowNonWindows:true}),/real directories/);
    assert.equal(await readFile(join(outside,'preserved.txt'),'utf8'),'PRESERVE OUTSIDE');
    await assert.rejects(()=>access(join(codexHome,'backups')));
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-redirected-install-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('actual global task hooks use the installed helper and do not start the reviewer',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-integrated-hook-'));
  try{
    const codexHome=join(root,'Codex 自定义 root');
    const installed=await install({codexHome,allowNonWindows:true});
    const expected=await readFile(join(installed.skillTarget,'SKILL.md'),'utf8');
    const {scriptPath,hookConfigPath}=await registerTaskHooks({codexHome});
    const config=JSON.parse(await readFile(hookConfigPath,'utf8'));
    for(const [event,source] of [['UserPromptSubmit','submit'],['SessionStart','resume'],['SessionStart','compact'],['SessionStart','fork']]){
      const [group]=config.hooks[event];
      if(event==='SessionStart')assert.ok(new RegExp(group.matcher).test(source));
      assert.match(group.hooks[0].statusMessage,/DeepSeek.*Qwen/);
      assert.equal(group.hooks[0].command,makeTaskHookCommands(process.execPath,scriptPath).command);
      const child=spawnSync(process.execPath,[scriptPath],{cwd:root,env:{...process.env,CODEX_HOME:codexHome,LOCALAPPDATA:root},
        input:JSON.stringify({hook_event_name:event,source,prompt:'NEVER_ECHO_TASK_INPUT'}),encoding:'utf8',windowsHide:true,timeout:5000});
      assert.equal(child.status,0,child.stderr);
      const {hookSpecificOutput}=JSON.parse(child.stdout);
      assert.equal(hookSpecificOutput.hookEventName,event);
      assert.ok(hookSpecificOutput.additionalContext.endsWith(expected));
      assert.ok(!child.stdout.includes('NEVER_ECHO_TASK_INPUT'));
    }
    await assert.rejects(()=>access(join(root,'agy')),{code:'ENOENT'});
    await assert.rejects(()=>access(join(codexHome,'deepseek-monitor','runs')),{code:'ENOENT'});
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-integrated-hook-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});

test('the installer rejects source and destination overlap before any backup or refresh',async()=>{
  const root=await mkdtemp(join(tmpdir(),'deepseek-install-overlap-'));
  try{
    const checkout=join(root,'checkout');
    for(const part of ['scripts/install.mjs','skills/deepseek-helper/scripts/runtime-paths.mjs']){
      const path=join(checkout,part);
      await mkdir(dirname(path),{recursive:true});
      await writeFile(path,await readFile(new URL('../'+part,import.meta.url)));
    }
    const local=await import(pathToFileURL(join(checkout,'scripts','install.mjs')).href);
    for(const codexHome of [checkout,join(checkout,'skills','deepseek-helper','sandbox')]){
      await assert.rejects(()=>local.install({codexHome,allowNonWindows:true,overwrite:true}),/outside the source components/);
      await assert.rejects(()=>access(join(codexHome,'backups')),{code:'ENOENT'});
    }
    await access(join(checkout,'skills','deepseek-helper','scripts','runtime-paths.mjs'));
  }finally{
    assert.match(relative(resolve(tmpdir()),resolve(root)),/^deepseek-install-overlap-[^\\/]+$/);
    await rm(root,{recursive:true,force:true});
  }
});
