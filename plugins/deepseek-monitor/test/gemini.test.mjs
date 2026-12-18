import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {getRun,listRuns,summary} from '../server/store.mjs';
import {startServer} from '../server/http.mjs';

const model={model:'gemini-4-neon-xhigh',reasoningEffort:'xhigh'};
const review={round:0,verdict:'ISSUES',counts:{P0:0,P1:2,P2:0,P3:1},accepted:1,dismissed:2,inputTokens:2000,outputTokens:94,thinkingTokens:101};
function fixture(overrides={}){
  const now=new Date().toISOString();
  return {id:randomUUID(),version:1,backend:'gemini',startedAt:now,updatedAt:now,done:true,status:'completed',title:'审核',policyActive:true,modelSelectionVerified:true,model,review,...overrides};
}
async function temporaryStore(t){
  const root=await mkdtemp(join(tmpdir(),'gemini-monitor-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  await mkdir(join(root,'runs'));
  return {root,save:r=>writeFile(join(root,'runs',r.id+'.json'),JSON.stringify(r))};
}

test('Gemini model and effort form one strict pair; registration does not change the other backends',()=>{
  const run=fixture();
  assert.deepEqual(summary(run).model,model);
  assert.deepEqual(summary(run).review,review);
  for(const invalid of [null,{...model,model:'gemini-4-neon-high'},{...model,reasoningEffort:'max'}, {...model,reasoningEffort:'high'},'gemini-4-neon-xhigh']){
    const output=summary({...run,model:invalid});
    assert.equal(output.model,null);
    assert.equal(output.modelSelectionVerified,false);
  }
  for(const backend of ['harness','zcode',undefined]){
    const output=summary({...run,backend});
    assert.equal(output.model,null);
    assert.equal(output.review,undefined);
  }
  for(const backend of ['Gemini',['gemini'],null,'google'])assert.equal(summary({...run,backend}),null);
});

test('only validated Gemini metadata, public reply and activity are visible to clients',async t=>{
  const {root,save}=await temporaryStore(t);
  const run=fixture({model:{...model,source:'PRIVATE'},reply:'public result',events:[{label:'started',args:'PRIVATE'}],artifacts:[{path:'PRIVATE'}],review:{...review,counts:{...review.counts,other:'PRIVATE'},extra:'PRIVATE'},draft:'PRIVATE',raw:'PRIVATE',prompt:'PRIVATE'});
  await save(run);
  const record=await getRun(run.id,root);
  assert.equal(record.reply,'public result');
  assert.equal(record.events[0].label,'started');
  assert.deepEqual(record.review,review);
  assert.doesNotMatch(JSON.stringify(record),/PRIVATE/);
  const [list]=await listRuns(root);
  assert.deepEqual(list.review,review);
  assert.equal(list.reply,undefined);
  assert.doesNotMatch(JSON.stringify(list),/PRIVATE/);
  const partial=fixture({review:{counts:{P0:-3,P1:0,P2:'PRIVATE'},verdict:'constructor',accepted:0,dismissed:1.5,inputTokens:null,outputTokens:1e40,round:3}});
  await save(partial);
  assert.deepEqual((await getRun(partial.id,root)).review,{counts:{P1:0},accepted:0});
  for(const data of [{},[],null,'PASS',{verdict:'unknown'}])assert.equal(summary({...run,review:data}).review,undefined);
});

test('HTTP review detail and list keep a stale Gemini heartbeat distinct from a real failure',async t=>{
  const {root,save}=await temporaryStore(t);
  const record=fixture({status:'running',done:false,updatedAt:new Date(Date.now()-30000).toISOString(),review:{round:1}});
  await save(record);
  const service=await startServer({root});
  try{
    const read=async suffix=>(await fetch(new URL(service.url).origin+'/api/runs'+suffix,{headers:{Authorization:'Bearer '+service.token}})).json();
    const [result]=(await read('')).runs;
    assert.equal(result.status,'interrupted');
    assert.equal(result.observationStale,true);
    assert.deepEqual(result.review,{round:1});
    await save({...record,updatedAt:new Date().toISOString(),status:'completed',done:true,review:{round:1,verdict:'PASS'}});
    const {run}=await read('/'+record.id);
    assert.equal(run.status,'completed');
    assert.equal(run.backend,'gemini');
    assert.deepEqual(run.review,{round:1,verdict:'PASS'});
  }finally{await new Promise(resolve=>{service.server.close(resolve);service.server.closeAllConnections();});}
});
