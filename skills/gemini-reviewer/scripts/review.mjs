import {randomUUID} from 'node:crypto';
import {writeFileSync,existsSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {prepare} from './profile.mjs';
import {launch,preflight} from './cli.mjs';
import {readText,material,screen,requireThat,sha} from './material.mjs';
import {validateReport} from './report.mjs';
import {observer,location,checkParent} from './monitor.mjs';
const [input,output,...extra]=process.argv.slice(2);
const id=randomUUID();
let mon,out;
try{
  requireThat(input&&output&&isAbsolute(input)&&isAbsolute(output)&&!extra.length&&!existsSync(output),'expected absolute request and new result paths');
  const data=material(JSON.parse(readText(input,100000)));
  checkParent(data);
  writeFileSync(output,JSON.stringify({id,ok:false,status:'running'}),{flag:'wx'});
  mon=observer(id,data);
  const {snapshots,round,parent,requirementsSha256}=data;
  out={version:1,backend:'gemini',id,ok:false,round,parent,requirementsSha256,snapshots,modelSelectionVerified:false,verificationRequired:true};
  const opts=prepare(id);
  Object.assign(out,preflight(opts));
  const run=await launch(opts,data.prompt,mon);
  const {raw,...evidence}=run;
  Object.assign(out,evidence,{policyActive:true,modelSelectionVerified:true,responseSha256:sha(raw)});
  screen(raw);out.raw=raw;
  let report;try{report=JSON.parse(raw)}catch{throw Error('invalid JSON report')}
  const counts=validateReport(report,data.lineCounts);screen(JSON.stringify(report));
  Object.assign(out,{ok:true,report,counts});
}catch(e){
  const msg=String(e.message);
  const error=/^[A-Za-z0-9 \u2014:/.,_()-]{1,140}$/.test(msg)&&!msg.includes(':/')?msg:'review preflight, file or runtime error';
  if(out)out.error=error;else console.error(error);
  process.exitCode=1;
}finally{
  if(out){
    out.monitor={available:mon.finish(out),path:location(id)};
    writeFileSync(output,JSON.stringify(out,null,2)+'\n');
    console.log(JSON.stringify({id,ok:out.ok,monitor:out.monitor.available,verdict:out.report?.verdict,counts:out.counts,error:out.error}));
    if(out.report?.verdict==='INCOMPLETE')process.exitCode=2;
  }
}
