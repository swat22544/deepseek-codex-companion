import {readdir,readFile,stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
export const dataRoot=join(process.env.CODEX_HOME||join(homedir(),'.codex'),'deepseek-monitor');
const idPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const safeBackend=value=>value===undefined?'harness':['harness','qwen-a','qwen-b','gemini','zcode'].includes(value)?value:null;
function safeModel(value,backend){
  if(backend==='gemini')return value?.model==='gemini-4-neon-xhigh'&&value.reasoningEffort==='xhigh'
    ?{model:'gemini-4-neon-xhigh',reasoningEffort:'xhigh'}:null;
  const reasoningEffort=value?.reasoningEffort;
  if(backend==='qwen-a'||backend==='qwen-b')return value?.model==='qwen3.8-27b'&&['medium','xhigh'].includes(reasoningEffort)
    ?{model:'qwen3.8-27b',reasoningEffort}:null;
  if(backend==='zcode')return value?.model==='GLM-5.3-Flash'&&['max','high'].includes(reasoningEffort)
    ?{model:'GLM-5.3-Flash',reasoningEffort}:null;
  if(value?.model!=='deepseek-flash')return null;
  const model={model:'deepseek-flash',reasoningEffort};
  if(reasoningEffort==='high'&&value.requestedEffort==='xhigh')model.requestedEffort='xhigh';
  else if(reasoningEffort!=='max'||value.requestedEffort!==undefined)return null;
  // The alias was shared by different releases. Never infer one from its name.
  if(value.release===undefined)return model;
  return ['1017','1214'].includes(value.release)?{...model,release:value.release}:null;
}
const isCount=n=>Number.isSafeInteger(n)&&n>=0;
const localQwen=backend=>backend==='qwen-a'||backend==='qwen-b';
function safeGeneration(value,backend){
  if(!localQwen(backend)||!value||typeof value!=='object'||Array.isArray(value)||
     !isCount(value.maxTokens)||value.maxTokens===0)return undefined;
  const out={maxTokens:value.maxTokens};
  for(const key of ['promptTokens','completionTokens'])if(isCount(value[key]))out[key]=value[key];
  if(['length','stop'].includes(value.finish))out.finish=value.finish;
  return out;
}
function safeReview(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return;
  const out={},counts={};
  if(['PASS','ISSUES','INCOMPLETE'].includes(value.verdict))out.verdict=value.verdict;
  if(isCount(value.round)&&value.round<=2)out.round=value.round;
  for(const key of ['accepted','dismissed','inputTokens','outputTokens','thinkingTokens']){
    if(isCount(value[key]))out[key]=value[key];
  }
  for(const key of ['P0','P1','P2','P3']){
    if(isCount(value.counts?.[key]))counts[key]=value.counts[key];
  }
  if(Object.keys(counts).length)out.counts=counts;
  if(Object.keys(out).length)return out;
}
// Gemini records have no file artifacts, tool arguments, raw CLI messages or drafts.
function reviewDetail(record){
  const r=summary(record);
  r.version=1;
  r.done=record.done===true;
  r.reply=typeof record.reply==='string'?record.reply:'';
  r.events=Array.isArray(record.events)?record.events.filter(e=>e&&typeof e.label==='string').map(e=>({
    label:e.label,at:validTimestamp(e.at)?e.at:null,
    kind:typeof e.kind==='string'?e.kind:undefined,
    status:typeof e.status==='string'?e.status:undefined
  })):[];
  r.artifacts=[];
  if(typeof record.error==='string')r.error=record.error;
  return r;
}
const validTimestamp=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value));
export async function getRun(id,root=dataRoot){
  if(!idPattern.test(id))throw new Error('Invalid run id');
  const path=join(root,'runs',id+'.json');
  if((await stat(path)).size>5*1024*1024)throw new Error('Run exceeds size limit');
  let r=JSON.parse(await readFile(path,'utf8'));
  if(!r||typeof r!=='object'||Array.isArray(r)||r.id!==id||r.version!==1)throw new Error('Invalid run record');
  // Legacy records may omit a timestamp. Corrupt starts cannot reach sorting;
  // corrupt heartbeats must never make unfinished records indefinitely live.
  if(r.startedAt===undefined&&validTimestamp(r.updatedAt))r.startedAt=r.updatedAt;
  if(!validTimestamp(r.startedAt))throw new Error('Invalid run record timestamp');
  r.startedAt=new Date(r.startedAt).toISOString();
  const validUpdate=validTimestamp(r.updatedAt);
  r.updatedAt=validUpdate?new Date(r.updatedAt).toISOString():(r.done?r.startedAt:null);
  // Legacy records came from Harness; do not expose arbitrary backend metadata.
  r.backend=safeBackend(r.backend);
  if(r.backend===null)throw new Error('Unsupported run backend');
  r.model=safeModel(r.model,r.backend);
  r.modelSelectionVerified=Boolean(r.model)&&r.modelSelectionVerified===true;
  if(r.backend==='gemini')r=reviewDetail(r);
  else delete r.review;
  // Detail and list share the same whitelist. No provider objects or partial output.
  if(Object.hasOwn(r,'generation'))r.generation=safeGeneration(r.generation,r.backend);
  if(Object.hasOwn(r,'timing')&&r.timing!==null)r.timing=safeTiming(r.timing,r.backend);
  if(Object.hasOwn(r,'timeout'))r.timeout=safeTimeout(r.timeout);
  if(Object.hasOwn(r,'error')&&typeof r.error!=='string')r.error=null;
  if(Object.hasOwn(r,'errorDetails'))r.errorDetails=safeErrorDetails(r.errorDetails);
  if(Object.hasOwn(r,'errorEvidence'))r.errorEvidence=safeErrorEvidence(r.errorEvidence);
  if(Object.hasOwn(r,'diagnosticRecovery'))r.diagnosticRecovery=safeDiagnosticRecovery(r.diagnosticRecovery);
  if(!r.done&&(!validUpdate||Date.now()-Date.parse(r.updatedAt)>15000))return {...r,status:'interrupted',observationStale:true,error:validUpdate?'超过 15 秒未收到监看记录更新；这不等于模型失败。请由主代理检查本次结果文件和进程状态。':'监看记录更新时间无效；这不等于模型失败。请由主代理检查本次结果文件和进程状态。'};
  return r;
}
// List/MCP summaries must not forward arbitrary nested data from run files.
function safeTiming(value,backend){
  if(!value||typeof value!=='object'||Array.isArray(value))return undefined;
  const out={};
  for(const key of ['totalTimeoutMs','idleTimeoutMs','inputBytes','fileCount','snapshotBytes','totalElapsedMs','idleElapsedMs','totalRemainingMs','idleRemainingMs']){
    if(typeof value[key]==='number'&&Number.isFinite(value[key])&&value[key]>=0)out[key]=value[key];
  }
  if(['small','medium','large'].includes(value.taskSize))out.taskSize=value.taskSize;
  if(localQwen(backend)&&['reminder','hard'].includes(value.totalMode))out.totalMode=value.totalMode;
  for(const key of ['sizeSource','totalSource','idleSource'])if(['auto','explicit'].includes(value[key]))out[key]=value[key];
  if(value.lastProgressKind===null||['start','model_start','model_output','tool_start','tool_completed','final'].includes(value.lastProgressKind))out.lastProgressKind=value.lastProgressKind;
  return Object.keys(out).length?out:undefined;
}
function safeTimeout(value){
  if(value===null)return null;
  if(!value||typeof value!=='object'||!['total','idle'].includes(value.kind))return undefined;
  const out={kind:value.kind};
  for(const key of ['limitMs','elapsedMs','totalElapsedMs','idleElapsedMs']){
    if(typeof value[key]==='number'&&Number.isFinite(value[key])&&value[key]>=0)out[key]=value[key];
  }
  return out;
}
const errorTypes=new Set(['unknown','aborted','permission.rejected','tool.execution','provider.rate-limit','provider.auth','provider.quota','provider.content-filter','provider.transport','provider.internal','provider.invalid-output','provider.invalid-request','provider.unsupported-operation','provider.no-route','provider.unknown','provider.timeout','supervisor.output-limit','supervisor.invalid-stream']);
const errorReasons=new Set(['connection_reset','connection_refused','dns_failure','tls_failure','stream_interrupted','request_timeout','rate_limited','quota_exceeded','context_length_exceeded','missing_reasoning_content','invalid_tool_call','invalid_api_key','permission_denied','cancelled','provider_unavailable','stream_size_limit','stream_line_limit','public_output_limit','protocol_size_limit','invalid_stream','invalid_stream_utf8','stream_processing_failed']);
const recoveryStatuses=new Set(['not_needed','skipped','recovered','unavailable','failed','timed_out']);
function safeErrorDetails(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||!['cli','http','session','guard'].includes(value.source))return null;
  return {type:errorTypes.has(value.type)?value.type:'unknown',httpStatus:Number.isInteger(value.httpStatus)&&value.httpStatus>=100&&value.httpStatus<=599?value.httpStatus:null,source:value.source,reason:errorReasons.has(value.reason)?value.reason:null};
}
function safeErrorEvidence(value){
  if(!Array.isArray(value))return [];
  const out=[];for(const item of value){const detail=safeErrorDetails(item);if(detail)out.push(detail);if(out.length===3)break;}return out;
}
function safeDiagnosticRecovery(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||!recoveryStatuses.has(value.status)||!Number.isSafeInteger(value.checkedMessages)||value.checkedMessages<0)return null;
  return {status:value.status,checkedMessages:value.checkedMessages};
}
export function summary(r){
  const {id,title,status,mode,taskType,startedAt,updatedAt,elapsedMs,policyActive,modelSelectionVerified}=r;
  const backend=safeBackend(r.backend);
  if(backend===null)return null;
  const model=safeModel(r.model,backend);
  const result={id,title,backend,status,mode,taskType,startedAt,updatedAt,elapsedMs,model,policyActive,modelSelectionVerified:Boolean(model)&&modelSelectionVerified===true};
  if(backend==='gemini'){
    const review=safeReview(r.review);
    if(review)result.review=review;
    result.title=typeof title==='string'?title:'Gemini 独立审核';
    result.status=['preparing','running','failed','completed','interrupted'].includes(status)?status:'unknown';
    result.mode='review';
    result.taskType='review';
    result.elapsedMs=isCount(elapsedMs)?elapsedMs:undefined;
    result.policyActive=policyActive===true;
  }
  const generation=safeGeneration(r.generation,backend);
  if(generation!==undefined)result.generation=generation;
  const timing=safeTiming(r.timing,backend),timeout=safeTimeout(r.timeout);
  if(timing!==undefined)result.timing=timing;
  if(timeout!==undefined)result.timeout=timeout;
  if(Object.hasOwn(r,'errorDetails'))result.errorDetails=safeErrorDetails(r.errorDetails);
  if(Object.hasOwn(r,'errorEvidence'))result.errorEvidence=safeErrorEvidence(r.errorEvidence);
  if(Object.hasOwn(r,'diagnosticRecovery'))result.diagnosticRecovery=safeDiagnosticRecovery(r.diagnosticRecovery);
  if(r.observationStale===true)result.observationStale=true;
  return result;
}
// History can be arbitrarily large and filenames/mtimes do not reflect
// startedAt, so every candidate is read, but at most listConcurrency reads run
// at once and only the best listLimit summaries are retained for sorting.
const listLimit=100,listConcurrency=8;
function compareRunEntries(a,b){
  const byStartedAt=b.record.startedAt.localeCompare(a.record.startedAt);
  return byStartedAt!==0?byStartedAt:a.index-b.index;
}
function retainNewest(retained,entry,limit){
  if(retained.length===limit){
    if(compareRunEntries(entry,retained[retained.length-1])>=0)return;
    retained.pop();
  }
  let low=0,high=retained.length;
  while(low<high){
    const middle=(low+high)>>1;
    if(compareRunEntries(entry,retained[middle])<0)high=middle;
    else low=middle+1;
  }
  retained.splice(low,0,entry);
}
async function forEachRunLimited(names,limit,visit){
  let next=0;
  const worker=async()=>{
    for(;;){
      const index=next++;
      if(index>=names.length)return;
      await visit(names[index],index);
    }
  };
  const workers=[];
  for(let count=Math.min(limit,names.length);count>0;count--)workers.push(worker());
  await Promise.all(workers);
}
export async function listRuns(root=dataRoot){
  let names;try{names=await readdir(join(root,'runs'));}catch(e){if(e.code==='ENOENT')return [];throw e;}
  const retained=[];
  await forEachRunLimited(names,listConcurrency,async(name,index)=>{
    const id=name.slice(0,-5);
    if(!idPattern.test(id)||!name.endsWith('.json'))return;
    let record;
    try{record=summary(await getRun(id,root));}catch{return;}
    if(record)retainNewest(retained,{record,index},listLimit);
  });
  return retained.map(entry=>entry.record);
}
