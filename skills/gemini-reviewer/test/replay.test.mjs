// Only synthetic events are replayed. No real executable, account or monitor is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdtempSync, writeFileSync, unlinkSync, rmdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';

const model='gemini-4-neon-xhigh';
const session='offline-conversation';
const prompt='synthetic input';
const raw=JSON.stringify({verdict:'PASS',summary:'synthetic reply',findings:[]});
const saved=process.env.LOCALAPPDATA;
let launch;
try {
  process.env.LOCALAPPDATA=join(tmpdir(),'offline-review-path');
  ({launch}=await import('../scripts/cli.mjs'));
} finally {
  if(saved===undefined)delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA=saved;
}

function step(step_type,state='DONE',extra={}){
  return {event:'step_update',conversation_id:session,step_update:{conversation_id:session,step_type,state,...extra}};
}
const interrupted=step('agent_response','ERROR');
const notice=step('error_message','DONE',{text:'synthetic stream interruption'});
const done=step('agent_response');

function replay(name,steps,{reject,changes={},init={},post=true,exit=0}={}){
  test('Gemini transport: '+name,async t=>{
    const cwd=mkdtempSync(join(tmpdir(),'offline-neon-'));
    const file=join(cwd,'attestation.ndjson');
    const hooks=(post?['PreInvocation','PostInvocation']:['PreInvocation']).map(event=>({event,model,ok:true}));
    const frames=[
      {event:'init',conversation_id:session,init:{model,agent:'neon-review',permission_mode:'strict',cwd,...init}},
      step('user_input'),...steps,
      {event:'result',result:{status:'SUCCESS',conversation_id:session,num_turns:1,response:raw,...changes}},
    ];
    const events=[];
    const mon={r:{},event(label,kind='progress'){events.push({label,kind})}};
    let spawned=0,input='';
    try{
      writeFileSync(file,hooks.map(x=>JSON.stringify(x)).join('\n')+'\n',{flag:'wx'});
      t.mock.method(childProcess,'spawnSync',()=>assert.fail('unexpected command'));
      t.mock.method(childProcess,'spawn',(_exe,args,opts)=>{
        assert.equal(++spawned,1);
        assert.equal(opts.cwd,cwd);
        assert.equal(args[args.indexOf('--model')+1],model);
        assert.equal(args[args.indexOf('--effort')+1],'xhigh');
        assert.equal(args[args.indexOf('--print-timeout')+1],'0');
        const proc=new EventEmitter();
        proc.stdin=new PassThrough();
        proc.stdout=new PassThrough();
        proc.stderr=new PassThrough();
        proc.stdin.setEncoding('utf8').on('data',chunk=>{input+=chunk});
        queueMicrotask(()=>{
          for(const event of frames)proc.stdout.write(JSON.stringify(event)+'\r\n');
          proc.stdout.end();
          proc.stderr.end();
          setImmediate(()=>proc.emit('close',exit));
        });
        return proc;
      });
      syncBuiltinESMExports();
      const call=launch({cwd,env:{},windowsHide:true},prompt,mon);
      if(reject){
        await assert.rejects(call,reject);
      }else{
        const out=await call;
        assert.equal(out.status,'SUCCESS');
        assert.equal(out.exitCode,0);
        assert.equal(out.turns,1);
        assert.equal(out.toolSteps,0);
        assert.equal(out.raw,raw);
        assert.equal(out.init.model,model);
        assert.equal(out.init.permission,'strict');
        assert.deepEqual(out.hooks,hooks);
        const count=steps.includes(interrupted)?1:0;
        assert.equal(out.interruptions,count);
        assert.equal(events.filter(e=>e.kind==='model_output').length,1);
        assert.equal(events.filter(e=>e.kind==='progress').length,count);
      }
      assert.equal(spawned,1);
      assert.equal(input,Object.keys(init).length?'':JSON.stringify({event:'user',message:{content:prompt}})+'\n');
      assert.doesNotMatch(JSON.stringify(events),/synthetic/);
    }finally{
      t.mock.restoreAll();
      syncBuiltinESMExports();
      unlinkSync(file);
      rmdirSync(cwd);
    }
  });
}

replay('normal completion',[done]);
replay('recovered attempt, one input',[interrupted,notice,done]);
replay('no completed answer',[interrupted,notice],{reject:/interruption without completed reply/});
replay('cross-session notice',[interrupted,step('error_message','DONE',{conversation_id:'other'}),done],{reject:/conversation changed/});
replay('notice with tool',[interrupted,step('error_message','DONE',{tool_name:'forbidden'}),done],{reject:/tool step rejected/});
replay('duplicate answer',[done,done],{reject:/repeated completed reply/});
replay('second turn',[done],{changes:{num_turns:2},reject:/single completed turn/});
replay('terminal failure',[done],{changes:{status:'ERROR'},reject:/CLI failure/});
replay('abnormal exit',[done],{exit:1,reject:/CLI failure/});
replay('missing post invocation',[done],{post:false,reject:/invocation evidence/});
replay('different model receives no prompt',[done],{init:{model:'other'},reject:/model agent directory/});
replay('permission mismatch receives no prompt',[done],{init:{permission_mode:'auto'},reject:/model agent directory/});
