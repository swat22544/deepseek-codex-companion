import {mkdirSync,readFileSync,writeFileSync,existsSync,readdirSync,lstatSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
export const scripts=dirname(fileURLToPath(import.meta.url));
export const base=join(process.env.LOCALAPPDATA,'agy','codex-review');
export const cli=join(process.env.LOCALAPPDATA,'agy','bin','agy.exe');
export const model='gemini-4-neon-xhigh';
const home=join(base,'profile'), config=join(home,'.gemini','config');
export function prepare(id) {
  if(!/^[a-f0-9-]{36}$/.test(id))throw Error('invalid id');
  const env={};
  for(const [k,v] of Object.entries(process.env)){
    if(/^(systemroot|windir|comspec|pathext|USERNAME|userdomain|localappdata|appdata|temp|tmp|programfiles|programfiles\(x86\)|programdata|processor_architecture|https?_proxy|no_proxy|all_proxy|LANG)$/i.test(k))env[k]=v;
  }
  Object.assign(env,{USERPROFILE:home,HOME:home,PATH:[dirname(process.execPath),join(env.SystemRoot||process.env.SystemRoot,'System32'),process.env.SystemRoot].join(';'),AGY_CLI_DISABLE_AUTO_UPDATE:'true',NO_COLOR:'1'});
  const cwd=join(base,'sessions',id);
  mkdirSync(join(config,'agents'),{recursive:true});
  mkdirSync(dirname(cwd),{recursive:true});mkdirSync(cwd);
  function managed(path,body){
    if(!existsSync(path))writeFileSync(path,body,{flag:'wx'});
    if(lstatSync(path).isSymbolicLink()||readFileSync(path,'utf8')!==body)throw Error('review profile modified');
  }
  const command={type:'command',command:'node "'+join(scripts,'invocation.mjs')+'"',timeout:10};
  const hooks={'codex-neon-review':{enabled:true,PreToolUse:[{matcher:'.*',hooks:[{type:'command',command:'echo {"decision":"deny","reason":"Review only"}',timeout:5}]}],PreInvocation:[command],PostInvocation:[command]}};
  managed(join(config,'hooks.json'),JSON.stringify(hooks,null,2));
  managed(join(config,'agents','neon-review.md'),readFileSync(join(scripts,'neon-review.md'),'utf8'));
  const prefs=join(home,'.gemini','antigravity-cli','settings.json');
  if(existsSync(prefs))throw Error('unexpected global settings');
  const mcp=join(config,'mcp_config.json');
  if(existsSync(mcp)&&Object.keys(JSON.parse(readFileSync(mcp,'utf8')||'{}').mcpServers??{}).length)throw Error('unexpected MCP server');
  for(const part of ['plugins','rules','skills'])if(existsSync(join(config,part))&&readdirSync(join(config,part)).length)throw Error('unexpected profile extension');
  return {cwd,env,windowsHide:true};
}
export const args=['--agent','neon-review','--input-format','stream-json','--output-format','stream-json','--model',model,'--effort','xhigh','--disable-slash-commands','--settings',join(scripts,'permissions.json'),'--print-timeout','0'];
