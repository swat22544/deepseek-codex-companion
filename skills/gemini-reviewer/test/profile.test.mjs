import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {spawnSync} from 'node:child_process';

// Set the profile root before importing any module that resolves it.
const temp=mkdtempSync(join(tmpdir(),'neon-review-offline-'));
const saved={LOCALAPPDATA:process.env.LOCALAPPDATA,SystemRoot:process.env.SystemRoot};
process.env.LOCALAPPDATA=temp;
process.env.SystemRoot??=temp;
test.after(()=>{
  for(const [key,value] of Object.entries(saved)){
    if(value===undefined)delete process.env[key];
    else process.env[key]=value;
  }
  if(dirname(temp)!==tmpdir())throw Error('Unexpected fixture location');
  rmSync(temp,{recursive:true,force:true});
});
const {prepare,base,scripts,cli,model}=await import('../scripts/profile.mjs');
const {localCheck,verifyHooks,verifyInit}=await import('../scripts/cli.mjs');
const {material}=await import('../scripts/material.mjs');
const {validateReport}=await import('../scripts/report.mjs');
const get=name=>readFileSync(join(scripts,name),'utf8');
const config=join(temp,'agy','codex-review','profile','.gemini','config');
assert.equal(base,join(temp,'agy','codex-review'));
assert.equal(cli,join(temp,'agy','bin','agy.exe'));

test('review profile is isolated, with one tool-denial rule and two invocation hooks',()=>{
  const {cwd,env}=prepare(randomUUID());
  assert.equal(dirname(cwd),join(base,'sessions'));
  assert.equal(env.HOME,join(base,'profile'));
  assert.equal(env.HOME,env.USERPROFILE);
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE,'true');
  assert.ok(!Object.keys(env).some(k=>/API_KEY|^GOOGLE_|^GEMINI_/i.test(k)));
  const policy=JSON.parse(readFileSync(join(config,'hooks.json'),'utf8'))['codex-neon-review'];
  assert.equal(policy.enabled,true);
  assert.equal(policy.PreToolUse[0].matcher,'.*');
  assert.match(policy.PreToolUse[0].hooks[0].command,/"decision":"deny"/);
  assert.equal(policy.PreInvocation[0].command,'node "'+join(scripts,'invocation.mjs')+'"');
  assert.deepEqual(policy.PostInvocation,policy.PreInvocation);
  assert.equal(readFileSync(join(config,'agents','neon-review.md'),'utf8'),get('neon-review.md'));
});

test('shipped permissions have the pinned digest, strict defaults and no tool grants',()=>{
  const raw=get('permissions.json');
  const digest=createHash('sha256').update(raw).digest('hex');
  assert.equal(digest,'726e81729c056f27e4a4647cf885b1184c3c39b601e589ab2b801d45f1bc5c36');
  const p=JSON.parse(raw);
  assert.equal(p.toolPermission,'strict');
  assert.equal(p.allowNonWorkspaceAccess,false);
  assert.deepEqual(p.permissions.allow,[]);
  assert.deepEqual(p.permissions.ask,[]);
  for(const action of ['read_file','write_file','read_url','execute_url','command','mcp'])
    assert.ok(p.permissions.deny.includes(action+'(*)'));
  assert.match(get('neon-review.md'),/^tools: \[\]$/m);
  assert.match(get('neon-review.md'),/^excludeDefaultComponents: true$/m);
});

test('an extra MCP server and a modified hook both block profile reuse',()=>{
  prepare(randomUUID());
  const mcp=join(config,'mcp_config.json');
  writeFileSync(mcp,JSON.stringify({mcpServers:{unexpected:{}}}));
  try{assert.throws(()=>prepare(randomUUID()),/unexpected MCP/)}
  finally{unlinkSync(mcp)}
  const hook=join(config,'hooks.json'),original=readFileSync(hook);
  writeFileSync(hook,'{}');
  try{
    assert.throws(()=>prepare(randomUUID()),/review profile modified/);
    assert.equal(readFileSync(hook,'utf8'),'{}');
  }finally{writeFileSync(hook,original)}
});

test('non-interactive login is rejected before launching a CLI',()=>{
  const result=spawnSync(process.execPath,[join(scripts,'login.mjs')],{
    env:{LOCALAPPDATA:temp,SystemRoot:process.env.SystemRoot},encoding:'utf8',windowsHide:true,
    timeout:10000,stdio:['ignore','pipe','pipe']
  });
  assert.equal(result.status,1);
  assert.match(result.stderr,/interactive Windows terminal/);
  assert.equal(result.stdout,'');
});

test('unrecognized binary fails digest verification without execution',()=>{
  const stub=join(temp,'agy','bin');
  // This fixture uses a plain-text file and only calls the byte-level hash check.
  assert.equal(dirname(cli),stub);
  mkdirSync(stub,{recursive:true});
  writeFileSync(cli,'offline sample',{flag:'wx'});
  assert.throws(localCheck,/CLI binary changed/);
});

test('model and permission checks require matching evidence in both directions',()=>{
  const init={model,agent:'neon-review',permission_mode:'strict',cwd:temp};
  verifyInit(init,temp);
  for(const patch of [{model:'other'},{permission_mode:'auto'},{cwd:'other'},{agent:'other'}])
    assert.throws(()=>verifyInit({...init,...patch},temp));
  const pair=['PreInvocation','PostInvocation'].map(event=>({event,model,ok:true}));
  verifyHooks(pair);
  for(const hooks of [[pair[0]],[pair[1],pair[0]],[pair[0],{...pair[1],ok:false}],[pair[0],{...pair[1],model:'other'}]])
    assert.throws(()=>verifyHooks(hooks));
});

test('inputs cannot override the model, and reports must cite existing evidence',()=>{
  assert.throws(()=>material({model:'other'}),/unexpected request option/);
  const finding={severity:'P2',file:'F1',line:1,problem:'example',evidence:'sample',fix:'proposal'};
  const report={verdict:'ISSUES',summary:'example',findings:[finding]};
  assert.deepEqual(validateReport(report,{F1:1}),{P0:0,P1:0,P2:1,P3:0});
  for(const change of [{line:2},{file:'F2'},{severity:'P4'},{fix:''}])
    assert.throws(()=>validateReport({...report,findings:[{...finding,...change}]},{F1:1}));
  assert.throws(()=>validateReport({...report,verdict:'PASS'},{F1:1}));
});
