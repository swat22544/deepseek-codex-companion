import {isDeepStrictEqual as equal} from 'node:util';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {base,model} from './profile.mjs';
import {verifyHooks,evidence} from './cli.mjs';
import {validateReport} from './report.mjs';
import {sha,screen,readText,material,requireThat} from './material.mjs';
import {getRecord,save,checkParent,recordReceipt} from './monitor.mjs';
export function verify(r,req){
  const data=material(req);
  checkParent(data);
  requireThat(r?.version===1&&r.backend==='gemini'&&r.ok===true&&r.status==='SUCCESS'&&r.exitCode===0&&r.turns===1&&r.toolSteps===0&&r.auth==='Google OAuth'&&r.cliVersion==='1.5.32','invocation contract');
  requireThat(r.policyActive===true&&r.modelSelectionVerified===true&&r.init?.permission==='strict'&&r.init?.agent==='neon-review'&&r.init?.model===model&&/^[a-f0-9-]{36}$/.test(r.id),'profile mismatch');
  verifyHooks(r.hooks);
  requireThat(equal(evidence(join(base,'sessions',r.id)),r.hooks),'missing or inconsistent source evidence');
  requireThat(data.round===r.round&&data.parent===r.parent&&equal(data.snapshots,r.snapshots)&&data.requirementsSha256===r.requirementsSha256,'stale snapshot or requirements');
  requireThat(sha(r.raw)===r.responseSha256&&equal(JSON.parse(r.raw),r.report),'response mismatch');
  screen(r.raw);screen(JSON.stringify(r.report));
  requireThat(equal(validateReport(r.report,data.lineCounts),r.counts),'counts mismatch');
}
function main(){
  const [request,result,decisionFile,...other]=process.argv.slice(2);
  requireThat(request&&result&&!other.length,'usage: request.json result.json [decisions.json]');
  const r=JSON.parse(readText(result,1200000));
  verify(r,JSON.parse(readText(request,100000)));
  let monitored=false;
  try{
    const run=getRecord(r.id);
    monitored=run.id===r.id&&run.backend==='gemini'&&run.modelSelectionVerified===true&&run.model?.model===model&&run.status==='completed'&&run.review?.verdict===r.report.verdict&&equal(run.review?.counts,r.counts);
  }catch{}
  const target=result+'.decisions.json';
  let decisionsVerified=false,decisionsWritten=false,accepted,dismissed;
  if(decisionFile||existsSync(target)){
    requireThat(r.report.verdict==='ISSUES','no completed issues');
    const d=JSON.parse(readText(decisionFile||target,120000));
    requireThat(d.runId===r.id&&d.responseSha256===r.responseSha256&&Array.isArray(d.decisions)&&d.decisions.length===r.report.findings.length,'wrong decision target');
    for(const [index,x] of d.decisions.entries()){
      requireThat(x.index===index+1&&['accepted','dismissed'].includes(x.action)&&typeof x.reason==='string'&&x.reason.trim()&&x.reason.length<=1200,'each issue requires a decision and evidence');
    }
    decisionsVerified=true;
    accepted=d.decisions.filter(x=>x.action==='accepted').length;
    dismissed=d.decisions.length-accepted;
    if(decisionFile){
      const s=JSON.stringify(d,null,2)+'\n';
      try{writeFileSync(target,s,{flag:'wx'});decisionsWritten=true}catch(e){if(e.code!=='EEXIST'||readFileSync(target,'utf8')!==s)throw Error('decision evidence already exists')}
      recordReceipt(r,d.decisions);
      if(monitored){
        const rec=getRecord(r.id);
        Object.assign(rec.review,{accepted,dismissed});
        if(!rec.events.some(e=>e.kind==='decisions'))rec.events.push({kind:'decisions',label:'主代理已核实并记录逐项处理结果',at:new Date().toISOString(),status:'completed'});
        rec.updatedAt=new Date().toISOString();monitored=save(rec);
      }
    }
    if(monitored){
      const summary=getRecord(r.id).review;
      monitored=summary.accepted===accepted&&summary.dismissed===dismissed;
    }
  }
  console.log(JSON.stringify({verified:true,monitor:monitored,verdict:r.report.verdict,counts:r.counts,decisionsVerified,decisionsWritten,accepted,dismissed,semanticCheckStillRequired:true}));
  if(r.report.verdict==='INCOMPLETE')process.exitCode=2;
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)main();
