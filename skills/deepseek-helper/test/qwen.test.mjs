import './fixtures/local-route.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import http from 'node:http';
import {syncBuiltinESMExports} from 'node:module';
import {openCompletion,readStream} from '../scripts/qwen-wire.mjs';
import {checkPublic,messagesFor,parseProposal} from '../scripts/qwen-material.mjs';
import {parallelEvidence} from '../scripts/delegate-batch.mjs';
const chunk=(d,stop=null,model='qwen3.8-27b')=>'data: '+JSON.stringify({id:'single',model,choices:[{index:0,delta:d,finish_reason:stop}]})+'\n\n';
const answer=chunk({content:'文本'});
const done='data: [DONE]\n\n',tail=chunk({},'stop')+done;
test('Qwen sends xhigh in the serialized request and records only the requested effort',async t=>{
 const captured=[];
 const stub=t.mock.method(http,'request',(options,respond)=>({
   on(){},
   end(bytes){
     captured.push({options,body:JSON.parse(bytes.toString('utf8'))});
     respond({statusCode:200,socket:{remoteAddress:options.hostname,localAddress:options.localAddress}});
   }
 }));
 syncBuiltinESMExports();
 try{
   const messages=[{role:'user',content:'sample'}];
   for(const invalid of [undefined,null,'medium','high','max'])
     await assert.rejects(openCompletion(undefined,messages,invalid),/reasoningEffort/);
   assert.equal(captured.length,0);
   const {requestedEffort}=await openCompletion(undefined,messages,'xhigh');
   assert.equal(captured.length,1);
   const [{options,body}]=captured;
   assert.equal(options.method,'POST');assert.equal(options.path,'/v1/chat/completions');
   assert.equal(body.model,'qwen3.8-27b');assert.equal(body.reasoning_effort,'xhigh');
   assert.equal(requestedEffort,body.reasoning_effort);
   assert.equal(body.max_tokens,262144);assert.equal(body.stream,true);
   assert.deepEqual(body.messages,messages);
 }finally{stub.mock.restore();syncBuiltinESMExports()}
});
async function parse(text){
 const buf=Buffer.from(text),s=Readable.from([...buf].map(b=>Buffer.from([b])));s.headers={'content-type':'text/event-stream'};
 return readStream(s,()=>{});
}
test('UTF-8 stream with private delta retains only public output and timing',async()=>{
 const x=await parse(chunk({reasoning_content:'NONPUBLIC'})+answer+tail);assert.equal(x.text,'文本');assert.equal(x.events,2);
 assert.ok(!JSON.stringify(x).includes('NONPUBLIC'));
});
for(const [k,s] of Object.entries({truncated:answer+chunk({},'length')+done,duplicate:answer+tail+done,missing:answer+chunk({},'stop'),wrong:chunk({content:'bad'},null,'other')+tail,tool:chunk({tool_calls:[]})+tail,private:chunk({reasoning_content:'hidden'})+tail,broken:'data: {\n',mismatch:answer+tail.replace('single','other')})){
 test('reject '+k,async()=>assert.rejects(parse(s)));
}
test('explicit artifact manifest and rejected traversal',()=>{
 const make=(name)=>JSON.stringify({summary:'test',artifacts:[{name,content:'ok'}]});
 assert.equal(parseProposal(make('yes.mjs'),3,['yes.mjs']).summary,'test');
 for(const n of ['no.mjs','../test.mjs','aux.js','bad.exe','C:/bad.js'])assert.throws(()=>parseProposal(make(n),3,['yes.mjs']));
 assert.throws(()=>parseProposal(make('../test.mjs'),3));
});
test('material scope and output checks',()=>{
 const req={instruction:'Review',input:'input',feedback:'',mode:'inspect'};
 const m=JSON.stringify(messagesFor(req,[{id:'f1',source:'hidden/path',name:'short.txt',bytes:1,content:'x'}]));
 assert.ok(!m.includes('hidden/path'));assert.throws(()=>messagesFor({...req,input:'a'.repeat(80000)},[]));
 assert.throws(()=>messagesFor({...req,input:'password=FAKE-SAMPLE'},[]));
 for(const s of [' ','<think>x</think>ok','<thinking>'])assert.throws(()=>checkPublic(s));
});
test('timing labels do not mistake tiny samples or completion for concurrency',()=>{
 const w=(...t)=>({first:t[0],last:t.at(-1),windowMs:t});
 assert.equal(parallelEvidence(w(1,3),w(4,5)).status,'no_overlap_observed');
 assert.equal(parallelEvidence(w(1,5),w(2)).status,'insufficient_samples');
 assert.equal(parallelEvidence(w(1,2,4,5),w(2,3,4,6)).status,'observed');
 assert.equal(parallelEvidence(null,null).status,'not_measured');
});
