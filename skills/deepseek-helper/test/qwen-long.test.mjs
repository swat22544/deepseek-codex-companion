import './fixtures/local-route.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import http from 'node:http';
import dgram from 'node:dgram';
import {syncBuiltinESMExports} from 'node:module';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join,relative,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {delegate} from '../scripts/qwen-runner.mjs';
import {readStream} from '../scripts/qwen-wire.mjs';
import {verifyResult} from '../scripts/verify-result.mjs';

const frame=(delta,finish_reason=null)=>'data: '+JSON.stringify({model:'qwen3.8-27b',id:'fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n';
const usage=n=>'data: '+JSON.stringify({model:'qwen3.8-27b',id:'fixture',choices:[],usage:{prompt_tokens:22,completion_tokens:n,total_tokens:n+22,extra:'PRIVATE'}})+'\n\n';
const end='data: [DONE]\n\n';
const headers={'content-type':'text/event-stream'};
test('a full context of deltas exceeds the old wire limit without concatenating reasoning',async()=>{
  const hidden=frame({reasoning_content:'NONPUBLIC'});
  async function* chunks(){
    for(let i=0;i<255;i++)yield Buffer.from(hidden.repeat(1024));
    yield Buffer.from(frame({content:'complete'})+frame({},'stop')+usage(261121)+end);
  }
  const reply=await readStream(Object.assign(Readable.from(chunks()),{headers}),()=>{});
  assert.equal(reply.text,'complete');assert.equal(reply.events,261121);
  assert.equal(reply.usage.completion_tokens,261121);
  assert.doesNotMatch(JSON.stringify(reply),/NONPUBLIC|PRIVATE/);
});
async function simulate(t,{lane='qwen-a',plan={},scenario='long'}={}){
  const orig=process.cwd(),home=process.env.CODEX_HOME;
  const dir=await mkdtemp(join(tmpdir(),'qwen-time-test-'));
  let ticks=0,submissions=0,releases=0;
  const controller=new AbortController();
  const origin=Date.now();
  const tick=n=>{ticks+=n};
  if(scenario!=='stall'){
    t.mock.method(performance,'now',()=>ticks);
    t.mock.method(Date,'now',()=>origin+ticks);
  }
  t.mock.method(dgram,'createSocket',()=>Object.assign(new EventEmitter(),{
    bind(){this.emit('listening')},unref(){},close(cb){releases++;cb()}
  }));
  async function* parts(){
    yield Buffer.from(frame({role:'assistant'}));
    if(scenario==='hard'){
      tick(1600);yield Buffer.from(frame({content:'too late'}));return
    }
    for(let i=0;i<50;i++){
      tick(60000);yield Buffer.from(frame({reasoning_content:'PRIVATE'}));
    }
    if(scenario==='idle'){
      for(let i=0;i<4;i++){tick(60000);yield Buffer.from(': keepalive\n\n'+frame({}));}
      yield Buffer.from(frame({content:'late'})+frame({},'stop')+end);return
    }
    if(scenario==='cancel'){
      controller.abort();yield Buffer.from(frame({content:'late'}));return
    }
    if(scenario.startsWith('length')){
      yield Buffer.from(frame({content:'UNFINISHED'})+frame({},'length'));
      if(scenario!=='length-missing')yield Buffer.from(usage(235000));
      yield Buffer.from(end);return
    }
    if(plan.mode==='propose'){
      const answer={summary:'OK',artifacts:[{name:'proof.txt',content:'complete'}]};
      yield Buffer.from(frame({content:JSON.stringify(answer)}));
    }else{
      for(let i=0;i<8;i++)yield Buffer.from(frame({content:'A'.repeat(150000)}));
    }
    yield Buffer.from(frame({},'stop')+usage(200000)+end);
  }
  t.mock.method(http,'request',(opts,respond)=>({
    on(){},end(body){
      const get=opts.path==='/v1/models';
      if(!get){
        submissions++;
        assert.equal(opts.path,'/v1/chat/completions');
        const req=JSON.parse(body);
        assert.equal(req.max_tokens,262144);assert.equal(req.reasoning_effort,'xhigh');
      }
      const data=get?[Buffer.from('{"data":[{"id":"qwen3.8-27b","owned_by":"ninfer"}]}')]:parts();
      const stall=!get&&scenario==='stall';
      const stream=stall?new Readable({read(){}}):Readable.from(data);
      if(stall){
        stream.push(Buffer.from(frame({role:'assistant'})));
        const ping=setInterval(()=>stream.push(Buffer.from(': keepalive\n\n')),60);
        const limit=setTimeout(()=>stream.destroy(Error('fixture guard')),5000);
        stream.once('close',()=>{clearInterval(ping);clearTimeout(limit)});
        opts.signal.addEventListener('abort',()=>stream.destroy(opts.signal.reason),{once:true});
      }
      respond(Object.assign(stream,{headers,statusCode:200,socket:{localAddress:opts.localAddress,remoteAddress:opts.hostname}}));
    }
  }));
  syncBuiltinESMExports();
  try{
    process.chdir(dir);process.env.CODEX_HOME=dir;
    const result=await delegate({backend:lane,mode:'text',taskType:'review',instruction:'test',input:'',...plan},{signal:controller.signal});
    assert.equal(submissions,1);assert.equal(releases,1);
    const record=JSON.parse(await readFile(result.monitor.path,'utf8'));
    assert.doesNotMatch(JSON.stringify([record,result]),/PRIVATE|UNFINISHED/);
    assert.deepEqual(record.generation,result.generation);
    assert.equal(record.timing.totalMode,result.timing.totalMode);
    assert.equal(record.events.filter(e=>e.label.includes('提醒点')).length,['hard','stall'].includes(scenario)?0:1);
    if(result.ok&&plan.mode==='propose')assert.equal(await readFile(result.artifacts[0].path,'utf8'),'complete');
    return {result,record};
  }finally{
    process.chdir(orig);if(home===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=home;
    t.mock.restoreAll();syncBuiltinESMExports();
    assert.match(relative(resolve(tmpdir()),resolve(dir)),/^qwen-time-test-[^\\/]+$/);
    await rm(dir,{recursive:true,force:true});
  }
}
test('Qwen A continues past reminder, preserving the full public result beyond preview',async t=>{
  const {result:r,record}=await simulate(t);
  assert.equal(r.ok,true);assert.equal(r.final.text.length,1200000);
  assert.equal(r.timing.totalMode,'reminder');assert.equal(r.timeout,null);
  assert.equal(r.generation.completionTokens,200000);
  assert.equal(record.reply.length,1024*1024);
  assert.equal(verifyResult(r).mechanicalOk,true);
  for(const patch of [{finish:'length'},{completionTokens:1},{maxTokens:16384}])
    assert.equal(verifyResult({...r,generation:{...r.generation,...patch}}).mechanicalOk,false);
});
test('Qwen B can stage an isolated candidate after the large task reminder',async t=>{
  const {result:r}=await simulate(t,{lane:'qwen-b',plan:{mode:'propose',taskSize:'large',artifactNames:['proof.txt']}});
  assert.equal(r.ok,true);assert.equal(r.timing.totalRemainingMs,0);assert.equal(r.timeout,null);
  assert.equal(verifyResult(r).mechanicalOk,true);
});
for(const scenario of ['length','length-missing']){
  test('incomplete output keeps only safe metadata: '+scenario,async t=>{
    const {result:r,record}=await simulate(t,{scenario});
    assert.equal(r.ok,false);assert.equal(r.stopReason.kind,'length');assert.equal(r.final,null);
    assert.equal(r.timeout,null);assert.equal(r.generation.finish,'length');
    assert.equal(r.generation.completionTokens,scenario==='length'?235000:undefined);
    assert.equal(record.reply,'');assert.equal(verifyResult(r).mechanicalOk,false);
  });
}
test('a stalled HTTP body with SSE heartbeats aborts on idle without waiting for a new token',async t=>{
  const {result:r}=await simulate(t,{scenario:'stall',plan:{idleTimeoutMs:1000}});
  assert.equal(r.ok,false);assert.equal(r.timeout.kind,'idle');assert.equal(r.timeout.limitMs,1000);
  assert.equal(r.timeout.lastProgressKind,'model_start');assert.equal(r.cleanup.incomplete,false);
});
for(const scenario of ['idle','cancel','hard']){
  test('retain '+scenario+' protection during a long stream',async t=>{
    const {result:r}=await simulate(t,{scenario,plan:scenario==='hard'?{totalTimeoutMs:1500}:{}});
    assert.equal(r.ok,false);assert.equal(r.final,null);
    if(scenario==='cancel')assert.equal(r.stopReason.kind,'cancelled');
    else assert.equal(r.timeout.kind,scenario==='hard'?'total':'idle');
  });
}
