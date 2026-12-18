// Accept only one user turn. An interrupted attempt is never a reply.
// Do not retain CLI error text, partial output, conversation IDs or tool arguments in diagnostics.
export class ProtocolError extends Error {}
const fail=message=>{throw new ProtocolError(message)};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const tools=['tool_name','tool_call','tool_calls','tool_input','tool_use','tool_call_id','function_call'];
function disallowTools(value){
  for(const key of tools){
    const v=value[key];
    if(v!=null&&v!==''&&!(Array.isArray(v)&&v.length===0))fail('CLI tool step rejected');
  }
}
export function streamGuard(){
  let session,initialized=false,ended=false,users=0,done=0,started=false;
  let pending=false,interruptions=0;
  function same(id){
    if(id==null||id==='')return;
    if(typeof id!=='string'||!id.trim()||id.length>256)fail('CLI invalid conversation id');
    if(session&&session!==id)fail('CLI conversation changed');
    session=id;
  }
  function interrupted(){
    if(done||users!==1)fail('CLI unexpected interruption order');
    if(pending)return 'waiting';
    pending=true;interruptions++;
    return 'interrupted';
  }
  function read(line){
    let e;
    try{e=JSON.parse(line)}catch{fail('CLI malformed stream JSON')}
    if(!object(e))fail('CLI malformed stream event');
    if(ended)fail('CLI event after result');
    disallowTools(e);
    if(e.event==='init'){
      if(initialized||!object(e.init))fail('CLI invalid or repeated init');
      same(e.conversation_id);same(e.init.conversation_id);
      initialized=true;
      return {kind:'init',init:e.init};
    }
    if(!initialized)fail('CLI event before initialization');
    same(e.conversation_id);
    if(e.event==='result'){
      if(!object(e.result))fail('CLI malformed result');
      const r=e.result;
      same(r.conversation_id);
      if(session&&r.status==='SUCCESS'&&r.conversation_id!==session)fail('CLI missing result conversation');
      disallowTools(r);
      ended=true;
      return {kind:'result',result:r};
    }
    if(e.event!=='step_update')fail('CLI unknown stream event');
    const s=e.step_update;
    if(!object(s))fail('CLI malformed step');
    same(s.conversation_id);
    disallowTools(s);
    switch(s.step_type){
      case 'user_input':
        if(s.state==='DONE'&&++users!==1)fail('CLI repeated user input');
        break;
      case 'checkpoint':break;
      case 'error':
        if(!pending)fail('CLI unapproved error step');
        // Some diagnostics follow an explicit agent_response ERROR.
        // fall through
      case 'error_message': {
        // A transport failure can produce both an ERROR response and a
        // separate message. Wait for the CLI in this same process only.
        const diagnostic=[s.error,s.error_message,s.message,s.text,s.content].filter(x=>typeof x==='string').join(' ');
        if(/permission denied|tool denied|soft.denied|unauthenticated|authentication required|access denied/i.test(diagnostic))
          fail('CLI permission or authentication error');
        return {kind:interrupted()};
      }
      case 'agent_response': {
        if(s.state==='ERROR')return {kind:interrupted()};
        if(s.state==='DONE'){
          if(++done!==1)fail('CLI repeated completed reply');
          pending=false;
        }
        if(!started){started=true;return {kind:'started'}}
        break;
      }
      default:fail('CLI unapproved step type');
    }
    return {kind:'progress'};
  }
  function complete(r){
    if(pending)fail('CLI interruption without completed reply');
    if(!ended||users!==1||done!==1||r?.num_turns!==1||r.status!=='SUCCESS'||r.error||
        typeof r.response!=='string'||!r.response.trim())fail('CLI single completed turn not verified');
  }
  return {read,complete,get interruptions(){return interruptions},get pending(){return pending}};
}
