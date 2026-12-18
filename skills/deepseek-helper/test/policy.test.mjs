import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,relative,resolve} from 'node:path';
import {validateRequest,snapshotFiles,createToolRuntime,hash} from '../scripts/helper-policy.mjs';
import {resolveTimeoutPolicy} from '../scripts/timeout-policy.mjs';
const dir=await mkdtemp(join(tmpdir(),'dsh-helper-tests-'));
after(async()=>{
 const target=resolve(dir);
 assert.match(relative(resolve(tmpdir()),target),/^dsh-helper-tests-[^\\/]+$/);
 await rm(target,{recursive:true,force:true});
});
const file=join(dir,'sample.py');await writeFile(file,'one\nneedle\nthree\n');
const snapshots=await snapshotFiles([file]);
const policy=mode=>({mode,files:snapshots,maxToolCalls:80,deadline:Date.now()+60000,artifactDir:join(dir,mode)});
test('explicit Harness mode defaults and finite budgets',()=>{
 assert.equal(validateRequest({backend:'harness',taskType:'extract',instruction:'x',input:''}).mode,'text');
 assert.equal(validateRequest({backend:'harness',taskType:'review',instruction:'x',input:'',timeoutMs:1800000}).timeoutMs,1800000);
 assert.throws(()=>validateRequest({backend:'harness',taskType:'review',instruction:'x',input:'',timeoutMs:3600001}));
 assert.throws(()=>validateRequest({backend:'harness',taskType:'review',instruction:'x',input:'',mode:'inspect',files:['../x']}));
});
test('new requests select Harness or a local lane and reject retired or unconfigured backends',()=>{
 const request={taskType:'review',instruction:'Check supplied evidence',input:''};
 assert.throws(()=>validateRequest(request),/backend must/);
 for(const backend of ['harness','qwen-a','qwen-b'])assert.equal(validateRequest({...request,backend}).backend,backend);
 assert.throws(()=>validateRequest({...request,backend:'zcode'}),/ZCode is retired/);
 assert.throws(()=>validateRequest({...request,backend:'retired-backend'}),/backend must/);
 for(const backend of ['',null,{},'ZCode','unknown','qwen','qwen-c','QWEN-A',['qwen-a']])assert.throws(()=>validateRequest({...request,backend}),/backend must/);
});
test('every local task and mode requires xhigh independently of task size',()=>{
 for(const backend of ['qwen-a','qwen-b']){
  const request={backend,taskType:'review',instruction:'Check supplied evidence',input:''};
  for(const taskType of ['implement','test-design','debug','review','extract','classify','format','draft','analyze','plan']){
   for(const mode of ['text','inspect','propose']){
    const task={...request,taskType,mode};
    assert.equal(validateRequest(task).reasoningEffort,'xhigh');
    assert.equal(validateRequest({...task,reasoningEffort:'xhigh'}).reasoningEffort,'xhigh');
    assert.throws(()=>validateRequest({...task,reasoningEffort:'medium'}),/reasoningEffort/);
   }
  }
  const sized=validateRequest({...request,taskSize:'medium'});
  assert.equal(sized.reasoningEffort,'xhigh');
  assert.equal(resolveTimeoutPolicy(sized).taskSize,'medium');
  assert.equal(resolveTimeoutPolicy(sized).totalTimeoutMs,20*60000);
  for(const reasoningEffort of [null,'','low','medium','high','max','XHIGH',true,['xhigh']])
   assert.throws(()=>validateRequest({...request,reasoningEffort}),/reasoningEffort/);
 }
});
test('local callers cannot override the model, endpoint or tools and must provide a bounded public title if set',()=>{
 for(const backend of ['qwen-a','qwen-b']){
  const request={backend,taskType:'draft',instruction:'Write a note',input:''};
  for(const option of ['provider','model','endpoint','tools','reasoning_effort','stream'])
   assert.throws(()=>validateRequest({...request,[option]:'override'}),/Unsupported local request option/);
  assert.equal(validateRequest({...request,title:'x'.repeat(100)}).title.length,100);
  for(const title of [null,42,'x'.repeat(101)])assert.throws(()=>validateRequest({...request,title}),/title/);
 }
});
test('snapshots immutable and reads/search bounded',async()=>{
 await writeFile(file,'changed');const r=createToolRuntime(policy('inspect'));
 assert.match((await r.execute('helper_read_file',{file:'f1'})).text,/2: needle/);
 assert.equal((await r.execute('helper_search_text',{query:'needle'})).matches[0].line,2);
 await assert.rejects(r.execute('helper_read_file',{file:file}));
 await assert.rejects(r.execute('helper_write_artifact',{name:'bad.txt',content:'x'}));
});
test('text denies all tools',async()=>{
 const r=createToolRuntime(policy('text'));await assert.rejects(r.execute('helper_list_files',{}));
});
test('candidate writes isolated, exclusive, traversal/device paths rejected',async()=>{
 const r=createToolRuntime(policy('propose'));
 for(const name of ['../escape.txt','C:escape.txt','sub/file.py','CON.txt','name.exe','x.']) await assert.rejects(r.execute('helper_write_artifact',{name,content:'x'}));
 const artifact=await r.execute('helper_write_artifact',{name:'candidate.py',content:'print(1)'});
 assert.equal(artifact.sha256,hash('print(1)'));
 await assert.rejects(r.execute('helper_write_artifact',{name:'candidate.py',content:'replace'}));
 assert.equal(await readFile(join(dir,'propose','candidate.py'),'utf8'),'print(1)');
 assert.equal(await readFile(file,'utf8'),'changed');
});
test('parallel writes cannot bypass total budget',async()=>{
 const r=createToolRuntime({...policy('propose'),artifactDir:join(dir,'budget')});
 const results=await Promise.allSettled(Array.from({length:6},(_,i)=>r.execute('helper_write_artifact',{name:`a${i}.txt`,content:'x'.repeat(256*1024)})));
 assert.equal(results.filter(x=>x.status==='fulfilled').length,4);
});
test('call/deadline limits and secret-like source exclusion',async()=>{
 const r=createToolRuntime({...policy('inspect'),maxToolCalls:1});await r.execute('helper_list_files',{});await assert.rejects(r.execute('helper_list_files',{}));
 const expired=createToolRuntime({...policy('inspect'),deadline:0});await assert.rejects(expired.execute('helper_list_files',{}));
 const env=join(dir,'.env');await writeFile(env,'DUMMY=1');await assert.rejects(snapshotFiles([env]));
 const binary=join(dir,'binary.dat');await writeFile(binary,Buffer.from([0,1]));await assert.rejects(snapshotFiles([binary]));
 await assert.rejects(snapshotFiles([dir]));
});
