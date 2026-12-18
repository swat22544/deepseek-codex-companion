import {mkdir,writeFile,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {MODEL,REQUESTED_EFFORT} from './helper-policy.mjs';
import {resolveCodexHome} from './runtime-paths.mjs';

function safeTiming(value,local) {
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const out={};
  for(const key of ['totalTimeoutMs','idleTimeoutMs','inputBytes','fileCount','snapshotBytes','totalElapsedMs','idleElapsedMs','totalRemainingMs','idleRemainingMs'])
    if(typeof value[key]==='number'&&Number.isFinite(value[key])&&value[key]>=0)out[key]=value[key];
  if(local&&['reminder','hard'].includes(value.totalMode))out.totalMode=value.totalMode;
  if(['small','medium','large'].includes(value.taskSize))out.taskSize=value.taskSize;
  for(const key of ['sizeSource','totalSource','idleSource'])if(['auto','explicit'].includes(value[key]))out[key]=value[key];
  if(value.lastProgressKind===null||['start','model_start','model_output','tool_start','tool_completed','final'].includes(value.lastProgressKind))out.lastProgressKind=value.lastProgressKind;
  return Object.keys(out).length?out:null;
}
function safeTimeout(value) {
  if(!value||typeof value!=='object'||!['total','idle'].includes(value.kind))return null;
  const out={kind:value.kind};
  for(const key of ['limitMs','elapsedMs','totalElapsedMs','idleElapsedMs'])
    if(typeof value[key]==='number'&&Number.isFinite(value[key])&&value[key]>=0)out[key]=value[key];
  return out;
}
const errorTypes=new Set(['unknown','aborted','permission.rejected','tool.execution','provider.rate-limit','provider.auth','provider.quota','provider.content-filter','provider.transport','provider.internal','provider.invalid-output','provider.invalid-request','provider.unsupported-operation','provider.no-route','provider.unknown','provider.timeout','supervisor.output-limit','supervisor.invalid-stream']);
const errorReasons=new Set(['connection_reset','connection_refused','dns_failure','tls_failure','stream_interrupted','request_timeout','rate_limited','quota_exceeded','context_length_exceeded','missing_reasoning_content','invalid_tool_call','invalid_api_key','permission_denied','cancelled','provider_unavailable','stream_size_limit','stream_line_limit','public_output_limit','protocol_size_limit','invalid_stream','invalid_stream_utf8','stream_processing_failed']);
const recoveryStatuses=new Set(['not_needed','skipped','recovered','unavailable','failed','timed_out']);
function safeErrorDetails(value) {
  if(!value||typeof value!=='object'||Array.isArray(value)||!['cli','http','session','guard'].includes(value.source))return null;
  return {type:errorTypes.has(value.type)?value.type:'unknown',httpStatus:Number.isInteger(value.httpStatus)&&value.httpStatus>=100&&value.httpStatus<=599?value.httpStatus:null,source:value.source,reason:errorReasons.has(value.reason)?value.reason:null};
}
function safeErrorEvidence(value) {
  if(!Array.isArray(value))return [];
  const out=[];for(const item of value){const detail=safeErrorDetails(item);if(detail)out.push(detail);if(out.length===3)break;}return out;
}
function safeDiagnosticRecovery(value) {
  if(!value||typeof value!=='object'||Array.isArray(value)||!recoveryStatuses.has(value.status)||!Number.isSafeInteger(value.checkedMessages)||value.checkedMessages<0)return null;
  return {status:value.status,checkedMessages:value.checkedMessages};
}

// Only public answer text and allowlisted activity metadata are persisted.
export async function createMonitor(request, {directory,io={},sleep=delay,heartbeat={setInterval,clearInterval}}={}) {
  const dir=directory??join(resolveCodexHome(),'deepseek-monitor','runs');
  const id=randomUUID(),start=Date.now(),path=join(dir,id+'.json');
  const title=String(request?.title??request?.instruction??'DeepSeek task').split(/[\n。]/,1)[0].replace(/\s+/g,' ').slice(0,100);
  // Backend is a display discriminator, never an installation path or config.
  const backend=request?.backend===undefined?'harness':request.backend;
  if(!['harness','zcode','qwen-a','qwen-b'].includes(backend))throw new Error('Unsupported monitor backend');
  const local=backend==='qwen-a'||backend==='qwen-b';
  const backendLabel=local?(backend==='qwen-a'?'Qwen A':'Qwen B'):backend==='zcode'?'ZCode':'Harness';
  const model=local?'qwen3.8-27b':backend==='zcode'?'GLM-5.3-Flash':'deepseek-flash';
  const modelLabel=local?'Qwen3.8-27B':backend==='zcode'?'GLM-5.3-Flash':'DeepSeek-V4.1-Flash-1214';
  if(backend!=='zcode'&&request?.reasoningEffort!==undefined&&request.reasoningEffort!==REQUESTED_EFFORT)throw new Error('Expected xhigh reasoningEffort');
  const reasoningEffort=local?REQUESTED_EFFORT:backend==='zcode'?'high':MODEL.reasoningEffort;
  const effortLabel=local?'XHigh':backend==='zcode'?'High':'XHigh → High';
  const state={version:1,id,title,backend,taskType:request?.taskType,mode:request?.mode??'text',status:'preparing',startedAt:new Date(start).toISOString(),updatedAt:new Date(start).toISOString(),elapsedMs:0,model:{model,reasoningEffort},policyActive:false,modelSelectionVerified:false,reply:'',draft:'',events:[],artifacts:[],error:null,errorDetails:null,errorEvidence:[],diagnosticRecovery:null,timing:null,timeout:null,done:false};
  if(backend==='harness')Object.assign(state.model,{release:'1214',requestedEffort:REQUESTED_EFFORT});
  const fileIO={mkdir,writeFile,rename,...io};
  const retryDelays=[40,120,300];
  const transientCodes=new Set(['EACCES','EPERM','EBUSY','EMFILE','ENFILE','EINTR','ETXTBSY','ENOENT']);
  const safeCodes=new Set([...transientCodes,'ENOSPC','EIO','EROFS','EEXIST','ENOTDIR']);
  const writeDiagnostics={errorCount:0,failedFlushCount:0,recoveryCount:0,lastErrorCode:null,lastErrorPhase:null};
  let dirty=true,seq=0,attempt=null,blocks=new Map(),timer,finalSeen=false,finished=false,finishPromise;
  let pending=null,writerPromise=null,requestedVersion=0,persistedVersion=0,outage=false;
  const cap=1024*1024;
  function activity(kind,label,fields={}) {if(finished)return;state.events.push({seq:++seq,at:new Date().toISOString(),kind,label,...fields});if(state.events.length>400)state.events.shift();dirty=true;}
  function timing(value) {
    if(finished)return;
    const next=safeTiming(value,local);if(!next)return;
    const first=state.timing===null;state.timing=next;dirty=true;
    if(first)activity('budget','任务时间预算已分配');
  }
  function generation(value){
    if(!local||finished||!value||!Number.isSafeInteger(value.maxTokens)||value.maxTokens<=0)return;
    const g={maxTokens:value.maxTokens};
    for(const k of ['promptTokens','completionTokens'])if(Number.isSafeInteger(value[k])&&value[k]>=0)g[k]=value[k];
    if(['stop','length'].includes(value.finish))g.finish=value.finish;
    state.generation=g;dirty=true;
  }
  async function writeSnapshot(snapshot) {
    // Only the rename replaces the last valid record. A failed write or rename
    // leaves that record intact, and the next attempt overwrites the temp file.
    for(let retry=0;;retry++) {
      let phase='mkdir';
      const persistedDiagnostics={...writeDiagnostics,recoveryCount:writeDiagnostics.recoveryCount+(outage?1:0)};
      try {
        await fileIO.mkdir(dir,{recursive:true});
        phase='write';
        await fileIO.writeFile(path+'.tmp',JSON.stringify({...snapshot.state,monitorWrite:persistedDiagnostics}));
        phase='rename';
        await fileIO.rename(path+'.tmp',path);
        writeDiagnostics.recoveryCount=persistedDiagnostics.recoveryCount;outage=false;
        return true;
      } catch(error) {
        // Do not retain error.message, error.path, or other arbitrary properties.
        const code=safeCodes.has(error?.code)?error.code:'IO_ERROR';
        writeDiagnostics.errorCount++;writeDiagnostics.lastErrorCode=code;writeDiagnostics.lastErrorPhase=phase;outage=true;
        if(!transientCodes.has(code)||retry>=retryDelays.length) {
          writeDiagnostics.failedFlushCount++;return false;
        }
        await sleep(retryDelays[retry]);
      }
    }
  }
  function flush() {
    if(!dirty)return writerPromise??Promise.resolve();
    dirty=false;state.updatedAt=new Date().toISOString();state.elapsedMs=Date.now()-start;
    // One active immutable snapshot and at most one pending latest snapshot:
    // slow storage must not grow an unbounded promise queue of old records.
    pending={version:++requestedVersion,state:structuredClone(state)};
    if(!writerPromise)writerPromise=(async()=>{
      try {
        while(pending) {
          const snapshot=pending;pending=null;
          if(await writeSnapshot(snapshot))persistedVersion=snapshot.version;
          else dirty=true; // A later heartbeat may recover; never disable monitoring.
        }
      } finally {writerPromise=null;}
    })();
    return writerPromise;
  }
  activity('start','任务已分派');await flush();
  timer=heartbeat.setInterval(()=>{if(finished)return;dirty=true;return flush();},750);timer.unref?.();
  return {
    id,path,
    activity,timing,generation,
    harness(event){
      if(finished)return;
      if(event.type==='session'){state.status='running';activity('session',`${modelLabel} 已启动 · ${backendLabel}`);}
      if(event.type==='status'&&event.phase==='step_start')activity('step','开始处理步骤',{step:event.step});
      if(event.type==='tool_call')activity('tool','调用工具',{tool:event.tool,status:'running'});
      if(event.type==='tool_result')activity('tool-result','工具返回',{status:event.status});
      // stdout committed text is intentionally ignored: the two pipes can arrive in either order.
      if(event.type==='final'&&typeof event.text==='string'){finalSeen=true;state.reply=event.text.slice(0,cap);state.draft='';dirty=true;}
    },
    control(data){
      if(finished)return;
      if(data.event==='active'){state.policyActive=true;activity('policy','调用权限已确认');}
      if(data.event==='model'){state.modelSelectionVerified=true;activity('model',local?`${modelLabel} 已核对 · ${backendLabel} · 请求 ${effortLabel}`:`${modelLabel} / ${effortLabel} 已确认 · ${backendLabel}`);}
      if(data.event==='reply_stream'&&!finalSeen){
        if(data.type==='start'){attempt=data.attemptId;blocks=new Map();state.draft='';activity('response','正在生成回复');}
        if(data.type==='text_delta'&&data.attemptId===attempt&&typeof data.text==='string'){
          const index=Number.isInteger(data.blockIndex)?data.blockIndex:0;blocks.set(index,((blocks.get(index)??'')+data.text).slice(0,cap));
          state.draft=[...blocks].sort((a,b)=>a[0]-b[0]).map(x=>x[1]).join('\n').slice(0,cap);dirty=true;
        }
        if(data.type==='end'&&data.attemptId===attempt){
          if(data.outcome?.kind==='committed'&&data.outcome?.eventType==='assistant/message')state.reply=(state.reply+(state.reply&&state.draft?'\n\n':'')+state.draft).slice(0,cap);
          else activity('retry','本次草稿未提交，等待后续回复');
          state.draft='';attempt=null;blocks.clear();dirty=true;
        }
      }
    },
    finish(result){
      if(finishPromise)return finishPromise;
      heartbeat.clearInterval(timer);state.done=true;state.status=result.ok?'completed':'failed';state.error=typeof result.error==='string'?result.error:null;
      state.errorDetails=safeErrorDetails(result.errorDetails);state.errorEvidence=safeErrorEvidence(result.errorEvidence);state.diagnosticRecovery=safeDiagnosticRecovery(result.diagnosticRecovery);
      timing(result.timing);generation(result.generation);state.timeout=safeTimeout(result.timeout);
      state.policyActive=!!result.policyActive;state.modelSelectionVerified=!!result.modelSelectionVerified;
      if(typeof result.final?.text==='string'){
        state.reply=result.final.text.slice(0,cap);
        if(local&&result.final.text.length>cap)activity('progress','面板仅显示公开回复前段，完整答复保留在结果文件中');
      }
      state.draft='';state.artifacts=(result.artifacts??[]).map(({name,bytes,sha256})=>({name,bytes,sha256}));
      activity('finish',result.ok?'回复完成，待主代理复核':state.timeout?.kind==='total'?'已达到总任务时限':state.timeout?.kind==='idle'?'已达到无进展时限':'调用未完成');finished=true;dirty=true;
      finishPromise=(async()=>{
        await flush();
        return {runId:id,path,available:persistedVersion===requestedVersion,writeDiagnostics:{...writeDiagnostics}};
      })();
      return finishPromise;
    }
  };
}
