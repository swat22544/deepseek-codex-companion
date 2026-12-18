import {join} from 'node:path';
import {homedir} from 'node:os';
import {mkdirSync,renameSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {model,base} from './profile.mjs';
import {requireThat,sha} from './material.mjs';
const root=join(process.env.CODEX_HOME||join(homedir(),'.codex'),'deepseek-monitor','runs');
export const location=id=>{requireThat(/^[0-9a-f-]{36}$/.test(id),'run id');return join(root,id+'.json')};
export function save(r){
  const target=location(r.id),tmp=target+'.'+randomUUID()+'.tmp';
  try{
    mkdirSync(root,{recursive:true});writeFileSync(tmp,JSON.stringify(r),{flag:'wx'});
    for(let n=0;;n++){
      try{renameSync(tmp,target);return true}
      catch(e){if(n===4||!['EBUSY','EPERM','EACCES'].includes(e.code))throw e;Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30*(n+1))}
    }
  }catch{try{rmSync(tmp,{force:true})}catch{}return false}
}
export const getRecord=id=>JSON.parse(readFileSync(location(id),'utf8'));
const receipt=id=>{requireThat(/^[a-f0-9-]{36}$/.test(id),'invalid run id');return join(base,'sessions',id,'decisions.json')};
export function recordReceipt(r,decisions){
  const path=receipt(r.id);
  const text=JSON.stringify({id:r.id,round:r.round,requirementsSha256:r.requirementsSha256,responseSha256:r.responseSha256,
    accepted:decisions.filter(x=>x.action==='accepted').length,decisionsSha256:sha(JSON.stringify(decisions)),snapshots:r.snapshots.map(s=>s.sha256)});
  try{writeFileSync(path,text,{flag:'wx'})}
  catch(e){requireThat(e.code==='EEXIST'&&readFileSync(path,'utf8')===text,'decision receipt conflict')}
}
export function checkParent(data){
  if(!data.round)return;
  const last=JSON.parse(readFileSync(receipt(data.parent),'utf8'));
  requireThat(last.id===data.parent&&last.round===data.round-1&&last.accepted>0,'review requires verified prior findings and decisions');
  requireThat(last.requirementsSha256===data.requirementsSha256,'review requirements changed');
  requireThat(last.snapshots.length!==data.snapshots.length||data.snapshots.some((s,i)=>s.sha256!==last.snapshots[i]),'unchanged review materials');
}
export function observer(id,data){
  const start=Date.now(),iso=()=>new Date().toISOString();
  const r={version:1,id,backend:'gemini',model:{model,reasoningEffort:'xhigh'},startedAt:iso(),status:'preparing',done:false,
    title:data.title,mode:'review',taskType:'review',policyActive:false,modelSelectionVerified:false,
    review:{round:data.round},events:[],reply:'',artifacts:[]};
  function flush(){r.updatedAt=iso();r.elapsedMs=Date.now()-start;return save(r)}
  function event(label,kind='progress'){r.events.push({at:iso(),kind,label,status:r.status});return flush()}
  event('正在核对 Google 账号、CLI 及审核权限');
  const timer=setInterval(flush,4000);timer.unref();
  return {r,event,finish(out){
    clearInterval(timer);r.done=true;r.status=out.ok?'completed':'failed';
    r.modelSelectionVerified=out.modelSelectionVerified===true;
    if(out.ok){
      const {report,usage,counts}=out;
      Object.assign(r.review,{verdict:report.verdict,counts,...usage});
      r.reply=[report.summary,...report.findings.map((f,i)=>'['+(i+1)+'] '+f.severity+' · '+f.file+' L'+f.line+'\n'+f.problem+'\n证据　'+f.evidence+'\n建议　'+f.fix)].join('\n\n');
    }else r.error=out.error;
    return event(out.ok?'返回报告已通过格式检查，结论待独立核实':'本次审核未通过调用或格式核验',out.ok?'completed':'failed');
  }};
}
