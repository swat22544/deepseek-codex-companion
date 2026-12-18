import './fixtures/local-route.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {validateRequest,MODEL,REQUESTED_EFFORT} from '../scripts/helper-policy.mjs';
import {createMonitor} from '../scripts/live-monitor.mjs';
import {verifyResult} from '../scripts/verify-result.mjs';
import {runBatch} from '../scripts/delegate-batch.mjs';

const task={backend:'harness',taskType:'draft',instruction:'Classify a sample',input:''};
test('XHigh is a single policy with provider-specific wire values',async()=>{
  assert.equal(REQUESTED_EFFORT,'xhigh');
  assert.equal(MODEL.reasoningEffort,'high');
  const tpl=await readFile(new URL('../scripts/supervised.patch.template.yml',import.meta.url),'utf8');
  assert.deepEqual([...tpl.matchAll(/^\s*reasoningEffort: (\w+)/gm)].map(m=>m[1]),['high']);
  for(const backend of ['harness','qwen-a','qwen-b'])for(const mode of ['text','inspect','propose']){
    for(const taskType of ['extract','classify','format','draft','analyze','review','debug','plan','implement','test-design']){
      const r={...task,backend,taskType,mode,taskSize:'medium'};
      assert.equal(validateRequest(r).reasoningEffort,'xhigh');
      assert.equal(validateRequest({...r,reasoningEffort:'xhigh'}).taskSize,'medium');
      for(const bad of [null,'medium','high','max','low','XHIGH',true,{}])
        assert.throws(()=>validateRequest({...r,reasoningEffort:bad}),/reasoningEffort/);
    }
  }
  for(const k of ['reasoning_effort','thinking','model','provider','requestedEffort','effort','modelSelection','reasoning'])
     assert.throws(()=>validateRequest({...task,[k]:'max'}));
  assert.throws(()=>validateRequest({...task,backend:undefined}),/backend/);
});
test('live helper records the actual mapping, never invents a server acknowledgement',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'helper-effort-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  for(const backend of ['harness','qwen-a','qwen-b']){
    const mon=await createMonitor({...task,backend},{directory});
    mon.control({event:'model'});
    const meta=await mon.finish({ok:true});
    const state=JSON.parse(await readFile(meta.path,'utf8'));
    assert.equal(state.model.reasoningEffort,backend==='harness'?'high':'xhigh');
    if(backend==='harness')assert.equal(state.model.requestedEffort,'xhigh');
    assert.ok(state.events.some(e=>e.kind==='model'&&e.label.includes(backend==='harness'?'XHigh → High':'请求 XHigh')));
    await assert.rejects(createMonitor({...task,backend,reasoningEffort:'medium'},{directory}),/xhigh/);
  }
});
const valid={backend:'harness',mode:'text',ok:true,trust:'unverified_candidate',verificationRequired:true,
 policyActive:true,modelSelectionVerified:true,modelSelection:{...MODEL,requestedEffort:'xhigh'},
 modelRequests:1,exitCode:0,sessionId:'fixture',stopReason:{kind:'completed'},
 cleanup:{incomplete:false,requested:false,treeKillConfirmed:false},error:null,final:{type:'final',text:'ok'},toolCalls:[],toolResults:[],artifacts:[]};
test('DeepSeek requires the requested and native efforts, and batch checks its mode',async t=>{
  assert.equal(verifyResult(valid).mechanicalOk,true);
  for(const bad of [{requestedEffort:'max'},{requestedEffort:undefined},{reasoningEffort:'xhigh'},{reasoningEffort:'max'}])
    assert.equal(verifyResult({...valid,modelSelection:{...valid.modelSelection,...bad}}).mechanicalOk,false);
  const dir=await mkdtemp(join(tmpdir(),'helper-batch-effort-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const plan={version:1,independent:true,tasks:[{id:'cloud',request:{...task,mode:'inspect'}},{id:'local',request:{...task,backend:'qwen-b'}}]};
  const result=await runBatch(plan,{outputDir:join(dir,'out'),invoke:async r=>r.backend==='harness'?valid:{ok:false}});
  assert.equal(result.tasks[0].mechanicalOk,false);
});
