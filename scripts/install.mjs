import {cp,mkdir,mkdtemp,readFile,writeFile,access,stat,lstat,rm,readdir,unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,resolve,dirname,isAbsolute,relative,basename,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {validateConfiguredPaths} from '../skills/deepseek-helper/scripts/runtime-paths.mjs';

const repository=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const json=async path=>JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,''));
const exists=async path=>{try{await access(path);return true;}catch{return false;}};
const plugin='plugins/deepseek-monitor',helper='skills/deepseek-helper',reviewer='skills/gemini-reviewer';
const marketplaceCopy='deepseek-companion-marketplace/plugins/deepseek-monitor';
const ownedComponentPaths=new Set([plugin,helper,reviewer,marketplaceCopy]);
const privateNames=new Set(['helper.config.json','runtime.json','server.json','service-config.json','watchdog-status.json','policy.json','invocation.patch.yml','work','artifacts','runs','node_modules']);
// Local runtime state in a development checkout must not ride along during install.
function shippedFile(path){
  const name=basename(path).toLowerCase();
  return !privateNames.has(name)&&!/^\.env(?:\.|$)|\.(?:tmp|log)$/.test(name);
}

function includesPath(parent,child){
  const path=relative(parent,child);
  return !isAbsolute(path)&&path!=='..'&&!path.startsWith('..'+sep);
}

async function checkedOwnedComponent(codexHome,component){
  if(!ownedComponentPaths.has(component))throw new Error('Refusing an unknown installation component path.');
  return checkedDirectory(codexHome,component);
}

async function checkedDirectory(codexHome,component){
  const root=resolve(codexHome),target=resolve(root,...component.split('/'));
  if(!isAbsolute(root)||relative(root,target).replaceAll('\\','/')!==component)throw new Error('Installation component escaped its selected CODEX_HOME.');
  // Do not replace through a junction/symlink at the owned path or any of its
  // parents below the explicitly selected root.
  let current=root;
  for(const part of ['',...component.split('/')]){
    if(part)current=join(current,part);
    let entry;try{entry=await lstat(current);}catch(error){if(error.code==='ENOENT')continue;throw error;}
    if(entry.isSymbolicLink()||!entry.isDirectory())throw new Error('Installation component path must use real directories: '+current);
  }
  return target;
}

async function refreshOwnedComponent(codexHome,component){
  const target=await checkedOwnedComponent(codexHome,component);
  // A running host may hold this directory as cwd on Windows. Keep the checked
  // component root itself and refresh only its enumerated direct children.
  await mkdir(target,{recursive:true});
  for(const name of await readdir(target)){
    const child=resolve(target,name);
    if(dirname(child)!==target||relative(target,child)!==name)throw new Error('Installation child escaped its owned component.');
    const entry=await lstat(child);
    if(entry.isSymbolicLink())await unlink(child);
    else await rm(child,{recursive:true,force:true});
  }
}

export function makeTaskHookCommands(nodeExecutable=process.execPath,scriptPath){
  if(typeof nodeExecutable!=='string'||!isAbsolute(nodeExecutable))throw new Error('Task hook Node executable must be an absolute path.');
  if(scriptPath!==undefined&&(typeof scriptPath!=='string'||!isAbsolute(scriptPath)))throw new Error('Task hook script must be an absolute path.');
  const posixNode="'"+nodeExecutable.replaceAll("'","'\"'\"'")+"'";
  const powershellNode="'"+nodeExecutable.replaceAll("'","''")+"'";
  const posixScript=scriptPath===undefined?'"${PLUGIN_ROOT}/hooks/task-preflight.mjs"':"'"+scriptPath.replaceAll("'","'\"'\"'")+"'";
  const powershellScript=scriptPath===undefined?"(Join-Path $env:PLUGIN_ROOT 'hooks/task-preflight.mjs')":"'"+scriptPath.replaceAll("'","''")+"'";
  const windowsScript=[
    "$ProgressPreference='SilentlyContinue'",
    '[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)',
    '$OutputEncoding=[Console]::OutputEncoding',
    `& ${powershellNode} ${powershellScript}`,
    'exit $LASTEXITCODE'
  ].join('; ');
  return {
    command:`${posixNode} ${posixScript}`,
    commandWindows:'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand '+Buffer.from(windowsScript,'utf16le').toString('base64')
  };
}

function configureTaskHookCommands(config){
  if(!config?.hooks||typeof config.hooks!=='object'||Array.isArray(config.hooks))throw new Error('Task hook configuration must contain hook events.');
  const commands=makeTaskHookCommands();
  let updated=0;
  for(const groups of Object.values(config.hooks)){
    if(!Array.isArray(groups))throw new Error('Task hook events must contain hook groups.');
    for(const group of groups){
      if(!Array.isArray(group?.hooks))throw new Error('Task hook groups must contain hooks.');
      for(const hook of group.hooks)if(hook?.type==='command'){
        Object.assign(hook,commands);updated++;
      }
    }
  }
  if(!updated)throw new Error('Task hook configuration must contain command hooks.');
  return config;
}

export async function install({codexHome=process.env.CODEX_HOME||join(homedir(),'.codex'),dshHome,skipGemini=false,overwrite=false,allowNonWindows=false}={}){
  if(process.platform!=='win32'&&!allowNonWindows)throw new Error('The current DeepSeek Harness adapter supports Windows only.');
  if(typeof codexHome!=='string'||!codexHome.trim())throw new Error('CODEX_HOME must be a nonempty path.');
  if(typeof skipGemini!=='boolean'||typeof overwrite!=='boolean')throw new Error('Installation flags must be boolean.');
  codexHome=resolve(codexHome);
  if(dshHome!==undefined){
    if(typeof dshHome!=='string'||!dshHome.trim())throw new Error('--dsh-home must be an installation path.');
    dshHome=resolve(dshHome);
    const executable=await stat(join(dshHome,'DeepSeek Harness.exe')).catch(()=>null);
    if(!executable?.isFile())throw new Error('DeepSeek Harness.exe was not found as a file in --dsh-home.');
  }
  const components=[plugin,helper,...(skipGemini?[]:[reviewer])];
  const targets=new Map();
  for(const component of components){
    const target=await checkedOwnedComponent(codexHome,component);
    targets.set(component,target);
  }
  const pluginTarget=targets.get(plugin),skillTarget=targets.get(helper),geminiTarget=targets.get(reviewer)??null;
  const installedMarketplace=join(codexHome,'deepseek-companion-marketplace');
  const marketplacePlugin=await checkedOwnedComponent(codexHome,marketplaceCopy);
  const marketplaceIndex=join(await checkedDirectory(codexHome,'deepseek-companion-marketplace/.agents/plugins'),'marketplace.json');
  const hookConfigPath=join(pluginTarget,'hooks','hooks.json'),hookRuntimePath=join(pluginTarget,'hooks','runtime.json');
  const managed=new Map([...targets,[marketplaceCopy,marketplacePlugin]]);
  // Never refresh the checkout itself or copy its component into itself.
  for(const target of managed.values()){
    if(includesPath(target,repository)||components.some(name=>includesPath(join(repository,name),target))){
      throw new Error('Choose an installation root outside the source components.');
    }
  }
  const previousTargets=[];
  for(const [name,target] of managed)if(await exists(target)){
    if(!overwrite)throw new Error('Already installed: '+target+'. Use --overwrite to back up and replace this component.');
    previousTargets.push([name,target]);
  }
  const localConfigPath=join(skillTarget,'helper.config.json'),localConfig={};
  const configEntry=await lstat(localConfigPath).catch(error=>{if(error.code!=='ENOENT')throw error;});
  if(configEntry){
    if(!configEntry.isFile()||configEntry.isSymbolicLink())throw new Error('Installed helper.config.json must be a regular file.');
    const previous=await json(localConfigPath);
    if(!previous||typeof previous!=='object'||Array.isArray(previous))throw new Error('Installed helper.config.json must contain an object.');
    // Retired paths remain in the backup only. Even an old ZCode-only
    // installation can migrate without installing or locating that application.
    if(!dshHome&&Object.hasOwn(previous,'installation'))localConfig.installation=previous.installation;
    else if(!dshHome&&!Object.hasOwn(previous,'zcodeInstallation'))throw new Error('Installed helper.config.json must contain an absolute installation path.');
  }
  if(dshHome)localConfig.installation=dshHome;
  if(Object.hasOwn(localConfig,'installation'))validateConfiguredPaths(localConfig);
  // Validate shipped configuration before backing up or replacing components.
  const pluginManifest=await json(join(repository,'plugins','deepseek-monitor','plugin.json'));
  if(pluginManifest?.name!=='deepseek-monitor'||typeof pluginManifest.version!=='string'||!pluginManifest.version)throw new Error('Invalid shipped plugin manifest.');
  const metadata=await json(join(repository,'package.json'));
  const codexManifest=await json(join(repository,plugin,'.codex-plugin','plugin.json'));
  if(metadata.version!==pluginManifest.version||codexManifest.version!==pluginManifest.version||codexManifest.name!==pluginManifest.name)throw new Error('Inconsistent plugin release metadata.');
  const entries=['plugins/deepseek-monitor/hooks/task-preflight.mjs','skills/deepseek-helper/SKILL.md','skills/deepseek-helper/scripts/delegate.mjs'];
  if(!skipGemini)entries.push('skills/gemini-reviewer/SKILL.md','skills/gemini-reviewer/scripts/review.mjs','skills/gemini-reviewer/scripts/verify-result.mjs');
  for(const entry of entries)if(!(await lstat(join(repository,entry))).isFile())throw new Error('Missing required component file: '+entry);
  const mcpConfigs=new Map();
  for(const name of ['mcp.json','.mcp.json']){
    const config=await json(join(repository,'plugins','deepseek-monitor',name));
    if(!config?.mcpServers?.['deepseek-monitor']||typeof config.mcpServers['deepseek-monitor']!=='object'||Array.isArray(config.mcpServers['deepseek-monitor']))throw new Error('Invalid shipped MCP configuration.');
    mcpConfigs.set(name,config);
  }
  const taskHookConfig=configureTaskHookCommands(await json(join(repository,'plugins','deepseek-monitor','hooks','hooks.json')));
  const indexEntry=await lstat(marketplaceIndex).catch(error=>{if(error.code!=='ENOENT')throw error;});
  if(indexEntry&&(!indexEntry.isFile()||indexEntry.isSymbolicLink()))throw new Error('The marketplace manifest must be a regular file.');
  if(indexEntry&&!overwrite)throw new Error('Already installed: '+marketplaceIndex+'. Use --overwrite to back up and replace this component.');
  let backupDirectory=null;
  if(previousTargets.length||indexEntry){
    const backupRoot=await checkedDirectory(codexHome,'backups');
    await mkdir(backupRoot,{recursive:true});
    backupDirectory=await mkdtemp(join(backupRoot,'deepseek-companion-'));
    for(const [component,target] of previousTargets){
      const destination=component===marketplaceCopy?component:basename(component);
      await cp(target,join(backupDirectory,destination),{recursive:true});
    }
    if(indexEntry)await cp(marketplaceIndex,join(backupDirectory,'deepseek-companion-marketplace/.agents/plugins/marketplace.json'));
  }
  // Finish backing up every component before refreshing the first one.
  for(const [component,target] of targets){
    if(overwrite)await refreshOwnedComponent(codexHome,component);
    await mkdir(dirname(target),{recursive:true});
    await cp(join(repository,component),target,{recursive:true,force:true,filter:shippedFile});
  }
  for(const name of ['mcp.json','.mcp.json']){
    const path=join(pluginTarget,name),config=mcpConfigs.get(name);
    config.mcpServers['deepseek-monitor'].command=process.execPath;
    config.mcpServers['deepseek-monitor'].env={...config.mcpServers['deepseek-monitor'].env,CODEX_HOME:codexHome};
    await writeFile(path,JSON.stringify(config,null,2)+'\n');
  }
  // The plugin owns its hook files. Keep application-wide hook configuration
  // and trust decisions untouched; the runtime only needs the selected root.
  await mkdir(dirname(hookRuntimePath),{recursive:true});
  await writeFile(hookConfigPath,JSON.stringify(taskHookConfig,null,2)+'\n');
  await writeFile(hookRuntimePath,JSON.stringify({codexHome},null,2)+'\n');
  // Keep Harness location only. Qwen network settings stay outside this file.
  if(Object.keys(localConfig).length)await writeFile(localConfigPath,JSON.stringify(localConfig,null,2)+'\n');
  await mkdir(join(installedMarketplace,'.agents','plugins'),{recursive:true});
  // Keep sources inside the marketplace root without cross-directory traversal.
  await refreshOwnedComponent(codexHome,'deepseek-companion-marketplace/plugins/deepseek-monitor');
  await mkdir(dirname(marketplacePlugin),{recursive:true});await cp(pluginTarget,marketplacePlugin,{recursive:true,force:true});
  const manifest={name:'deepseek-codex-companion',interface:{displayName:'DeepSeek Codex Companion'},plugins:[{name:'deepseek-monitor',source:{source:'local',path:'./plugins/deepseek-monitor'},policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'},category:'Productivity'}]};
  await writeFile(marketplaceIndex,JSON.stringify(manifest,null,2)+'\n');
  return {version:pluginManifest.version,pluginTarget,skillTarget,geminiTarget,marketplaceRoot:installedMarketplace,backupDirectory,hookConfigPath,hookRuntimePath,hooksIncluded:true,hookTrustRequired:true,dshHome:localConfig.installation??null,nextCommands:[`codex plugin marketplace add "${installedMarketplace}" --json`,'codex plugin add deepseek-monitor@deepseek-codex-companion --json']};
}

export async function main(){
  const args=process.argv.slice(2),options={};
  for(let i=0;i<args.length;i++){
    if(args[i]==='--help'){console.log('node scripts/install.mjs [--dsh-home "D:/DeepSeek Harness"] [--skip-gemini] [--codex-home PATH] [--overwrite]\nCopies deepseek-helper, gemini-reviewer and the monitor with task hooks. --skip-gemini leaves the reviewer untouched. --overwrite backs up replaced components.\nAfter registering the plugin, review its hooks in Codex /hooks; native hook trust is still required.\nIt does not edit global hooks, AGENTS.md, configuration or trust, log in, call a model, or remove application data.');return;}
    if(args[i]==='--overwrite')options.overwrite=true;
    else if(args[i]==='--skip-gemini')options.skipGemini=true;
    else if(['--dsh-home','--codex-home'].includes(args[i])){if(!args[i+1]||args[i+1].startsWith('--'))throw new Error('Missing path argument');const key={'--dsh-home':'dshHome','--codex-home':'codexHome'}[args[i]];options[key]=args[++i];}
    else throw new Error('Unknown argument: '+args[i]);
  }
  console.log(JSON.stringify(await install(options),null,2));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(error=>{console.error(error.message);process.exitCode=1;});
