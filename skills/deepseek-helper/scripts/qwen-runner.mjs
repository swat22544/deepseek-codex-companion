import {qwenRoute} from './qwen-route.mjs';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rename} from 'node:fs/promises';
import {validateRequest,isLocal,LOCAL_MODEL,snapshotFiles,createToolRuntime} from './helper-policy.mjs';
import {createMonitor} from './live-monitor.mjs';
import {createProgressClock,resolveTimeoutPolicy} from './timeout-policy.mjs';
import {acquireSlot} from './qwen-slots.mjs';
import {messagesFor,checkPublic,parseProposal} from './qwen-material.mjs';
import {discover,openCompletion,readStream} from './qwen-wire.mjs';

function generation(maxTokens,usage,finish){
  const g={maxTokens};
  if(finish==='stop'||finish==='length')g.finish=finish;
  if(Number.isSafeInteger(usage?.prompt_tokens)&&usage.prompt_tokens>=0)g.promptTokens=usage.prompt_tokens;
  if(Number.isSafeInteger(usage?.completion_tokens)&&usage.completion_tokens>=0)g.completionTokens=usage.completion_tokens;
  return g;
}
export async function delegate(raw,{signal}={}){
  const r=validateRequest(raw);
  if(!isLocal(r.backend))throw Error('Local route required.');
  signal?.throwIfAborted();
  const {endpoint}=qwenRoute();
  const files=await snapshotFiles(r.files),messages=messagesFor(r,files);
  const policy=resolveTimeoutPolicy(r,files);
  const root=resolve(process.cwd(),'work','deepseek-runs');
  await mkdir(root,{recursive:true});
  const dir=await mkdtemp(join(root,r.backend+'-')),artifactDir=join(dir,'artifacts');
  const monitor=await createMonitor({...r,title:r.title||'本地 '+r.taskType+' · '+r.backend.toUpperCase()});
  const clock=createProgressClock(policy),timing=()=>({...policy,...clock.snapshot()});
  const abort=new AbortController(),cancel=()=>abort.abort(),start=Date.now();
  const result={
    backend:r.backend,ok:false,exitCode:1,taskType:r.taskType,mode:r.mode,sessionId:randomUUID(),
    trust:'unverified_candidate',verificationRequired:true,modelRequests:0,policyActive:false,
    modelSelection:{provider:'ninfer-v100',model:LOCAL_MODEL,reasoningEffort:r.reasoningEffort},
    modelSelectionVerified:false,runtimeEvidenceVerified:false,stopReason:null,final:null,toolCalls:[],toolResults:[],toolAudit:[],
    runDirectory:dir,snapshots:files.map(({content,...m})=>m),artifacts:[],error:null,timeout:null,
    cleanup:{requested:false,treeKillConfirmed:false,incomplete:false}
  };
  let reminded=false;
  function inspectClock(){
    if(abort.signal.aborted)return;
    const expired=clock.expired();
    if(expired){result.timeout=expired;cancel();return}
    if(!reminded&&policy.totalMode==='reminder'&&clock.snapshot().totalRemainingMs===0){
      reminded=true;
      monitor.activity('progress','已到 '+(policy.totalTimeoutMs/60000)+' 分钟提醒点，继续等待本轮完成，无进展保护仍生效');
    }
  }
  function check(){inspectClock();abort.signal.throwIfAborted()}
  const timer=setInterval(()=>{inspectClock();monitor.timing(timing())},250);
  process.once('SIGTERM',cancel);process.once('SIGINT',cancel);signal?.addEventListener('abort',cancel,{once:true});
  let release,stage='获取本地通道';
  try{
    if(signal?.aborted)cancel();check();release=await acquireSlot(r.backend);check();
    result.policyActive=true;monitor.control({event:'active'});monitor.timing(timing());
    stage='核对双 V100 模型';await discover(abort.signal);check();
    stage='请求双 V100 服务';result.modelRequests=1;
    const {res,requestedEffort,maxTokens}=await openCompletion(abort.signal,messages,r.reasoningEffort);
    result.generation=generation(maxTokens);
    monitor.generation(result.generation);
    stage='校验本地响应流';
    let seen=false;
    const {text,id,usage,...stream}=await readStream(res,kind=>{
      check();clock.markProgress(kind);
      if(kind==='model_start'){monitor.harness({type:'session'});monitor.control({event:'model'});result.modelSelectionVerified=true}
      else if(!seen){seen=true;monitor.activity('response','收到生成活动，等待完整公开结果')}
    });
    check();
    result.generation=generation(maxTokens,usage,stream.finish);
    result.localEvidence={lane:r.backend,endpoint,requestedEffort,maxTokens,...stream};
    result.runtimeEvidenceVerified=true;result.usage=usage;
    stage='检查本地公开输出';checkPublic(text);
    let answer=text;
    if(r.mode==='propose'){
      stage='校验候选文件';
      const proposal=parseProposal(text,r.maxToolCalls,r.artifactNames);
      const staging=join(dir,'pending');
      // A reminder is not a tool deadline. A valid long reply may begin
      // staging after it. Re-evaluate the live idle budget for each write.
      const rt=createToolRuntime({mode:r.mode,files,maxToolCalls:r.maxToolCalls,artifactDir:staging,
        get deadline(){
          check();
          const left=clock.snapshot();
          return Date.now()+(policy.totalMode==='reminder'?left.idleRemainingMs:Math.min(left.idleRemainingMs,left.totalRemainingMs));
        }
      },e=>result.toolAudit.push(e));
      const prepared=[];
      for(const item of proposal.artifacts){
        check();const callId=randomUUID(),tool='helper_write_artifact';
        result.toolCalls.push({callId,tool});clock.markProgress('tool_start');monitor.harness({type:'tool_call',tool});
        try{
          const {name,bytes,sha256}=await rt.execute(tool,item);
          prepared.push({name,bytes,sha256,path:join(artifactDir,name),trust:'unverified_candidate'});
          result.toolResults.push({callId,status:'completed'});clock.markProgress('tool_completed');
          monitor.harness({type:'tool_result',status:'completed'});
        }catch(e){result.toolResults.push({callId,status:'error'});throw e}
      }
      check();await rename(staging,artifactDir);result.artifacts=prepared;answer=proposal.summary;
    }
    check();clock.markProgress('final');
    result.final={type:'final',text:answer};result.stopReason={kind:'completed'};result.exitCode=0;result.ok=true;
  }catch(e){
    inspectClock();
    const length=e.code==='QWEN_LENGTH'&&result.generation;
    if(length){
      result.generation=generation(length.maxTokens,e.usage,'length');
      if(e.usage)result.usage=e.usage;
    }
    const details=['Stream limit.','Frame limit.','Response too large.','Invalid local proposal JSON.','Invalid local proposal shape.','Model discovery mismatch.','Incomplete local reply.','Unsafe or empty public output.','Model or stream mismatch.'];
    result.error=result.timeout?'本地任务超时 · '+result.timeout.kind:abort.signal.aborted?'本地任务已取消':
      length?'服务端返回长度限制（finish_reason=length），本轮无完整答复。生成 '+(result.generation.completionTokens??'未回报')+'，请求上限 '+length.maxTokens+' token。':
      e.code==='QWEN_SLOT_BUSY'?'本地通道正忙，未转派':stage+'失败'+(details.includes(e.message)?' · '+e.message:'');
    if(e.status)result.errorDetails={type:'provider.invalid-request',source:'http',httpStatus:e.status};
    else if(['ECONNREFUSED','ECONNRESET','ETIMEDOUT','EADDRNOTAVAIL','EHOSTUNREACH','ENETUNREACH'].includes(e.code))
      result.errorDetails={type:'provider.transport',source:'http',reason:e.code==='ECONNREFUSED'?'connection_refused':'provider_unavailable'};
    result.stopReason={kind:result.timeout?'timeout':abort.signal.aborted?'cancelled':length?'length':'failed'};
  }finally{
    clearInterval(timer);cancel();process.off('SIGTERM',cancel);process.off('SIGINT',cancel);signal?.removeEventListener('abort',cancel);
    try{await release?.()}catch{result.ok=false;result.exitCode=1;result.cleanup.incomplete=true;result.error='本地通道释放失败'}
    result.elapsedMs=Date.now()-start;result.timing=timing();result.monitor=await monitor.finish(result);
  }
  return result;
}
