import test from 'node:test';
import assert from 'node:assert/strict';
import {streamGuard,ProtocolError} from '../scripts/review-stream.mjs';
const step=(step_type,state='DONE',rest={})=>({event:'step_update',step_update:{step_type,state,conversation_id:'one',...rest}});
const init={event:'init',conversation_id:'one',init:{}};
const user=step('user_input'),done=step('agent_response'),err=step('agent_response','ERROR'),msg=step('error_message');
const end=(extra={})=>({event:'result',result:{conversation_id:'one',status:'SUCCESS',num_turns:1,response:'public',...extra}});
function run(events){
 const g=streamGuard();
 let r;
 for(const event of events){
   const e=g.read(typeof event==='string'?event:JSON.stringify(event));
   if(e.kind==='result')r=e.result;
 }
 g.complete(r);
 return g.interruptions;
}
const turn=(...events)=>[init,user,...events];
test('single reply with progress and checkpoints',()=>assert.equal(run(turn(step('agent_response','GENERATING'),step('checkpoint'),done,end())),0));
test('two internal attempts with multiple error updates',()=>assert.equal(run(turn(err,msg,msg,done,end())),1));
test('private partial not returned by stream guard',()=>{
 const g=streamGuard();
 for(const v of [init,user,step('agent_response','GENERATING',{text:'discarded'}),err,msg,done])
  assert.equal(JSON.stringify(g.read(JSON.stringify(v))).includes('discarded'),false);
});
test('late double-response error never leaks message',()=>assert.throws(()=>run(turn(err,msg,done,done,end())),/repeated completed reply/));
for(const [name,events] of [
 ['malformed NDJSON',turn('{"fake":"never-forward"')],
 ['no init',[user,done,end()]],['init twice',turn(init,done,end())],
 ['user twice',turn(user,done,end())],['missing input',[init,done,end()]],
 ['interrupted without reply',turn(err,msg,end())],['only diagnostic',turn(msg,end())],
 ['unrecognized step',turn(step('other'),done,end())],
 ['unexpected event',turn({event:'other'},done,end())],
 ['session changed',turn(err,step('error_message','DONE',{conversation_id:'two'}),done,end())],
 ['different result conversation',turn(err,msg,done,end({conversation_id:'two'}))],
 ['result dropped session',turn(done,end({conversation_id:undefined}))],
 ['unexpected tool during recover',turn(err,step('error_message','DONE',{tool_name:'a'}),done,end())],
 ['tool call on error step',turn(step('agent_response','ERROR',{tool_calls:[{}]}),msg,done,end())],
 ['permission rejection',turn(err,step('error_message','DONE',{text:'permission denied'}),done,end())],
 ['result before completion',turn(err,msg,end(),done)],
 ['result repeated',turn(err,msg,done,end(),end())],
 ['second turn',turn(err,msg,done,end({num_turns:2}))],
 ['no response',turn(done,end({response:' '}))],['no result',turn(done)],
 ['final failure',turn(err,msg,done,end({status:'ERROR'}))],
 ['terminal error despite status',turn(err,msg,done,end({error:'unexpected EOF'}))],
 ['interruption after completed answer',turn(done,err,msg,end())]
])test(name,()=>assert.throws(()=>run(events),e=>e instanceof ProtocolError&&!e.message.includes('never-forward')));
