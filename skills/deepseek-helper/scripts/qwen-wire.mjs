import {request} from 'node:http';
import {LOCAL_MODEL,LOCAL_EFFORT} from './helper-policy.mjs';
// Direct, interface-bound LAN request. No proxy, DNS, redirects, credentials or fallback.
import {qwenRoute} from './qwen-route.mjs';
// Request the full per-lane context. ninfer subtracts actual input and shares
// the KV pool dynamically. This is an upper bound, not a reservation.
export const LOCAL_MAX_TOKENS=262144;
const MAX_WIRE_BYTES=LOCAL_MAX_TOKENS*1024;
const MAX_PUBLIC_BYTES=LOCAL_MAX_TOKENS*128;
const MAX_FRAME_CHARS=1024*1024;

function open(path,signal,payload){
  const {source,host,port}=qwenRoute();
  return new Promise((resolve,reject)=>{
    const body=payload?Buffer.from(JSON.stringify(payload)):null;
    const req=request({hostname:host,port,localAddress:source,agent:false,method:body?'POST':'GET',path:'/v1/'+path,
      headers:{Connection:'close',...(body?{'Content-Type':'application/json','Content-Length':body.length}:{})},signal},res=>{
      if(res.socket.remoteAddress!==host||res.socket.localAddress!==source||res.statusCode!==200){
        res.destroy();return reject(Object.assign(Error('V100 HTTP error'),{status:res.statusCode}));
      }
      resolve(res);
    });
    req.on('error',reject);req.end(body);
  });
}
export async function openCompletion(signal,messages,reasoningEffort){
  if(reasoningEffort!==LOCAL_EFFORT)throw Error('Expected validated xhigh reasoningEffort.');
  const body={model:LOCAL_MODEL,messages,reasoning_effort:LOCAL_EFFORT,stream:true,
    stream_options:{include_usage:true},temperature:0.4,max_tokens:LOCAL_MAX_TOKENS};
  const res=await open('chat/completions',signal,body);
  // The backend identifies the model but does not separately attest its effort.
  return {res,requestedEffort:body.reasoning_effort,maxTokens:body.max_tokens};
}
export async function discover(signal){
  const res=await open('models',AbortSignal.any([signal,AbortSignal.timeout(7000)]));
  let size=0,chunks=[];
  for await(const c of res){if((size+=c.length)>65536)throw Error('Model list too large.');chunks.push(c)}
  const items=JSON.parse(Buffer.concat(chunks).toString('utf8')).data;
  if(!Array.isArray(items)||!items.some(x=>x.id===LOCAL_MODEL&&x.owned_by==='ninfer'))throw Error('Model discovery mismatch.');
}
export async function readStream(res,progress){
  if(!/^text\/event-stream\b/i.test(res.headers['content-type']||''))throw Error('Expected event stream.');
  let size=0,publicBytes=0,text='',finish=null,done=false,usage,first=null,last=null,id,events=0,pieces=0,windowMs=[];
  const decoder=new TextDecoder('utf-8',{fatal:true});
  function line(l){
    if(l.length>MAX_FRAME_CHARS)throw Error('Frame limit.');
    l=l.trim();if(!l||l.startsWith(':'))return;
    if(done||!l.startsWith('data:'))throw Error('Unexpected stream framing.');
    const value=l.slice(5).trim();
    if(value==='[DONE]'){done=true;return}
    const x=JSON.parse(value);
    if(x.error||x.model!==LOCAL_MODEL||!Array.isArray(x.choices)||x.choices.length>1)throw Error('Model or stream mismatch.');
    if(typeof x.id!=='string'||!x.id||x.id.length>160||(id&&id!==x.id))throw Error('Stream id mismatch.');
    if(!id){id=x.id;progress('model_start')}
    if(x.usage){
      usage??={};
      for(const k of ['prompt_tokens','completion_tokens','total_tokens'])if(Number.isSafeInteger(x.usage[k])&&x.usage[k]>=0)usage[k]=x.usage[k];
    }
    const c=x.choices[0];if(!c)return;
    const d=c.delta??{};
    if(finish||c.index!==0||d.tool_calls||d.function_call||c.message||typeof d!=='object'||Array.isArray(d)||(d.role&&d.role!=='assistant'))throw Error('Unapproved response step.');
    for(const k of ['content','reasoning_content'])if(d[k]!=null&&typeof d[k]!=='string')throw Error('Malformed response.');
    if(d.content||d.reasoning_content){
      const now=Date.now();first??=now;last=now;events++;
      // Only coarse activity timestamps survive; private text is discarded.
      if(!windowMs.length||now-windowMs.at(-1)>=50)windowMs.push(now);
      progress('model_output');
    }
    if(d.content){
      if((publicBytes+=Buffer.byteLength(d.content))>MAX_PUBLIC_BYTES)throw Error('Response too large.');
      pieces++;text+=d.content;
    }
    if(c.finish_reason!=null)finish=c.finish_reason;
  }
  let buf='';
  for await(const chunk of res){
    if((size+=chunk.length)>MAX_WIRE_BYTES)throw Error('Stream limit.');
    buf+=decoder.decode(chunk,{stream:true});
    let end;while((end=buf.indexOf('\n'))>=0){line(buf.slice(0,end));buf=buf.slice(end+1)}
    if(buf.length>MAX_FRAME_CHARS)throw Error('Frame limit.');
  }
  buf+=decoder.decode();if(buf)line(buf);
  // The usage-only frame can follow the last choice. Keep only numeric
  // accounting on length failures, never the partial reply or private deltas.
  if(finish==='length')throw Object.assign(Error('Output truncated.'),{code:'QWEN_LENGTH',usage});
  if(!done||!first||finish!=='stop'||!text.trim())throw Error('Incomplete local reply.');
  return {text,usage,finish,done,first,last,events,pieces,windowMs,model:LOCAL_MODEL,id};
}
