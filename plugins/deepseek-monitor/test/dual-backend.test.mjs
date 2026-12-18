import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createMonitor} from '../../../skills/deepseek-helper/scripts/live-monitor.mjs';
import {getRun,listRuns,summary} from '../server/store.mjs';

test('only Qwen exposes valid generation and reminder metadata in detail, list and summary',async t=>{
 const root=await mkdtemp(join(tmpdir(),'qwen-generation-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(join(root,'runs'));
 const stamp=new Date().toISOString();
 for(const backend of ['qwen-a','qwen-b','harness','gemini','zcode']){
  const id=randomUUID();
  const generation={maxTokens:262144,promptTokens:183,completionTokens:261961,finish:'length'};
  const timing={totalTimeoutMs:900000,idleTimeoutMs:180000,totalMode:'reminder'};
  const record={version:1,id,backend,startedAt:stamp,updatedAt:stamp,status:'failed',done:true,
    generation:{...generation,raw:'PRIVATE'},timing:{...timing,extra:'PRIVATE'},timeout:{kind:'idle',details:'PRIVATE'}};
  await writeFile(join(root,'runs',id+'.json'),JSON.stringify(record));
  const detail=await getRun(id,root),listed=(await listRuns(root)).find(r=>r.id===id);
  for(const view of [summary(record),detail,listed]){
    assert.equal(JSON.stringify(view).includes('PRIVATE'),false);
    assert.deepEqual(view.generation,backend.startsWith('qwen-')?generation:undefined);
    assert.equal(view.timing.totalMode,backend.startsWith('qwen-')?'reminder':undefined);
    assert.deepEqual(view.timeout,{kind:'idle'});
  }
 }
 const local={backend:'qwen-a',timing:{totalMode:'hard'}};
 for(const maxTokens of [null,-1,0,1.5,NaN,'PRIVATE',[],{},Infinity])assert.equal(summary({...local,generation:{maxTokens}}).generation,undefined);
 assert.deepEqual(summary({...local,generation:{maxTokens:100,completionTokens:'PRIVATE',promptTokens:-1,finish:'PRIVATE'}}).generation,{maxTokens:100});
 assert.equal(summary(local).timing.totalMode,'hard');
 assert.equal(summary({...local,timing:{totalMode:'PRIVATE'}}).timing,undefined);
});

test('parallel backends persist separate records and fixed source/model metadata',async()=>{
 const root=await mkdtemp(join(tmpdir(),'deepseek-backends-'));
 const monitors=[];
 try{
  const expected=[
   ['harness','Harness','DeepSeek-V4.1-Flash-1214',{model:'deepseek-flash',reasoningEffort:'high',requestedEffort:'xhigh',release:'1214'},'XHigh → High'],
   ['qwen-a','Qwen A','Qwen3.8-27B',{model:'qwen3.8-27b',reasoningEffort:'xhigh'},'XHigh'],
   ['qwen-b','Qwen B','Qwen3.8-27B',{model:'qwen3.8-27b',reasoningEffort:'xhigh'},'XHigh'],
   ['zcode','ZCode','GLM-5.3-Flash',{model:'GLM-5.3-Flash',reasoningEffort:'high'},'High']
  ];
  monitors.push(...await Promise.all(expected.map(([backend])=>createMonitor({backend,reasoningEffort:backend==='qwen-b'?'xhigh':undefined,instruction:'Same task title',mode:'propose'},{directory:join(root,'runs')}))));
  assert.equal(new Set(monitors.map(m=>m.id)).size,expected.length);
  for(const [index,monitor] of monitors.entries()){
   monitor.harness({type:'session',directory:'PRIVATE DIRECTORY'});
   monitor.control({event:'model',backend:'PRIVATE BACKEND',apiKey:'PRIVATE KEY'});
   monitor.control({event:'active'});
   await monitor.finish({ok:true,policyActive:true,modelSelectionVerified:true,final:{text:'Reply '+index}});
  }
  const records=await Promise.all(monitors.map(monitor=>getRun(monitor.id,root)));
  for(const [index,record] of records.entries()){
   const [backend,label,display,model,effort]=expected[index];
   assert.equal(record.backend,backend);
   assert.deepEqual(record.model,model);
   assert.equal(record.events.find(event=>event.kind==='session').label,`${display} 已启动 · ${label}`);
   assert.equal(record.events.find(event=>event.kind==='model').label,backend.startsWith('qwen-')
    ?`${display} 已核对 · ${label} · 请求 ${effort}`
    :`${display} / ${effort} 已确认 · ${label}`);
   assert.equal(record.reply,'Reply '+index);
   assert.equal(record.done,true);
   assert.equal(record.modelSelectionVerified,true);
   assert.equal(JSON.stringify(record).includes('PRIVATE'),false);
  }
  assert.deepEqual((await listRuns(root)).map(record=>record.backend).sort(),['harness','qwen-a','qwen-b','zcode']);
 }finally{
  await Promise.all(monitors.map(monitor=>monitor.finish({ok:false})));
  await rm(root,{recursive:true,force:true});
 }
});

test('monitor creation defaults missing backend and rejects explicit unsupported values',async()=>{
 const root=await mkdtemp(join(tmpdir(),'deepseek-backend-safe-'));
 try{
  const monitor=await createMonitor({instruction:'Source fallback'},{directory:join(root,'runs')});
  await monitor.finish({ok:true});
  assert.equal(JSON.parse(await readFile(monitor.path,'utf8')).backend,'harness');
  for(const backend of [null,'HARNESS','retired-backend','PRIVATE C:/credentials',{path:'PRIVATE PATH'},['zcode']])await assert.rejects(()=>createMonitor({backend,instruction:'Invalid source'},{directory:join(root,'runs')}),/Unsupported monitor backend/);
  assert.equal((await listRuns(root)).length,1);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('detail rejects unsupported backends and list omits them without a Harness fallback',async()=>{
 const root=await mkdtemp(join(tmpdir(),'deepseek-backend-legacy-'));
 try{
  await mkdir(join(root,'runs'));
  for(const backend of [undefined,'harness','zcode','retired-backend','PRIVATE UNKNOWN',{credential:'PRIVATE KEY'},['zcode']]){
   const id=randomUUID(),supported=backend===undefined||backend==='harness'||backend==='zcode';
   const record={version:1,id,done:true,status:'completed',startedAt:new Date().toISOString(),backend};
   await writeFile(join(root,'runs',id+'.json'),JSON.stringify(record));
   if(supported){
    assert.equal(summary(record).backend,backend??'harness');
    const detail=await getRun(id,root);
    assert.equal(detail.backend,backend??'harness');
    assert.equal(JSON.stringify(detail).includes('PRIVATE'),false);
   }else{
    assert.equal(summary(record),null);
    await assert.rejects(()=>getRun(id,root),/Unsupported run backend/);
   }
  }
  const listed=await listRuns(root);
  assert.equal(listed.length,3);
  assert.equal(listed.filter(record=>record.backend==='zcode').length,1);
  assert.equal(JSON.stringify(listed).includes('PRIVATE'),false);
 }finally{await rm(root,{recursive:true,force:true});}
});
