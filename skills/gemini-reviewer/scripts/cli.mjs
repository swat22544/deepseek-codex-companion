import {spawn,spawnSync} from 'node:child_process';
import {readFileSync,openSync,closeSync,readSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {streamGuard,ProtocolError} from './review-stream.mjs';
import {createHash} from 'node:crypto';
import {cli,model,args,scripts} from './profile.mjs';
import {requireThat,sha} from './material.mjs';
const release='4a5492fed2cf8ee1b1fd3918c8ea321652847832eacbe7140ae5a66f168303e5b9ed3da0383789e705b58c0048dd1f164839e26219a08e61e0c6670d16e3a3e9';
export function localCheck(){
  const hash=createHash('sha512'),buf=Buffer.alloc(1024*1024),fd=openSync(cli,'r');
  try{for(let n;(n=readSync(fd,buf));)hash.update(buf.subarray(0,n))}finally{closeSync(fd)}
  requireThat(hash.digest('hex')===release,'CLI binary changed — revalidate official release');
  requireThat(sha(readFileSync(join(scripts,'permissions.json')))==='726e81729c056f27e4a4647cf885b1184c3c39b601e589ab2b801d45f1bc5c36','permission file changed');
}
export function preflight(opts,list=false){
  localCheck();
  function query(params){
    const r=spawnSync(cli,params,{...opts,encoding:'utf8',timeout:45000,maxBuffer:1024*1024,stdio:['ignore','pipe','pipe']});
    requireThat(r.status===0,params[0]==='login'?'Google OAuth unavailable':params[0]+' check failed');
    return r.stdout+'\n'+r.stderr;
  }
  const version=query(['--version']).trim();
  requireThat(version==='1.5.32','CLI version mismatch');
  requireThat(/Signed in as .+ \(Google OAuth\)/.test(query(['login','--status'])),'existing Google OAuth login required');
  if(list)requireThat(query(['models']).split(/\r?\n/).some(x=>x.trim().split(/\s/)[0]===model),'Neon Extra unavailable');
  return {cliVersion:version,auth:'Google OAuth',...(list?{available:model}:{})};
}
export function verifyInit(i,cwd){
  requireThat(i?.model===model&&i.agent==='neon-review'&&i.permission_mode==='strict'&&i.cwd===cwd,'model, agent, cwd or permission mismatch');
}
export function verifyHooks(h){
  requireThat(Array.isArray(h)&&h.length===2&&h[0]?.event==='PreInvocation'&&h[1]?.event==='PostInvocation'&&h.every(x=>x.ok===true&&x.model===model),'CLI invocation hooks missing or unexpected');
}
export function evidence(cwd){
  const h=readFileSync(join(cwd,'attestation.ndjson'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
  verifyHooks(h);return h;
}
export function launch(opts,prompt,mon){
  return new Promise((resolve,reject)=>{
    const p=spawn(cli,args,{...opts,stdio:['pipe','pipe','pipe']});
    const guard=streamGuard();
    let init,result,err,bytes=0,stderr='',forced=false;
    const abort=message=>{
      if(err)return;
      err=Error(message);
      if(p.pid&&p.exitCode===null&&p.signalCode===null){
        forced=true;
        const killed=spawnSync(join(process.env.SystemRoot,'System32','taskkill.exe'),['/PID',String(p.pid),'/T','/F'],{windowsHide:true,timeout:5000,stdio:'ignore'});
        if(killed.status!==0)p.kill();
      }
    };
    const cancel=()=>abort('cancelled');
    let reminder;
    const startup=setTimeout(()=>abort('CLI initialization timed out'),90000);
    process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
    p.on('error',()=>abort('CLI start error'));p.stdin.on('error',()=>abort('CLI input error'));
    p.stderr.setEncoding('utf8');p.stderr.on('data',s=>{stderr=(stderr+s).slice(-4096)});
    p.stdout.on('data',b=>{bytes+=b.length;if(bytes>4000000)abort('output limit')});
    const lines=createInterface({input:p.stdout,crlfDelay:Infinity});
    lines.on('line',line=>{
      if(err||!line.trim())return;
      try{
        const e=guard.read(line);
        if(e.kind==='init'){
          try{verifyInit(e.init,opts.cwd)}catch{throw new ProtocolError('CLI model agent directory or permission mismatch')}
          clearTimeout(startup);
          init={model:e.init.model,agent:e.init.agent,permission:e.init.permission_mode};
          mon.r.status='running';mon.r.policyActive=true;
          mon.event('已核对 Neon Extra 与严格权限，发送选定快照','model_start');
          reminder=setTimeout(()=>{
            if(!err&&!result)mon.event('独立审核已超过 20 分钟，继续等待本轮完整报告');
          },20*60*1000);
          reminder.unref();
          p.stdin.end(JSON.stringify({event:'user',message:{content:prompt}})+'\n');
        }else if(e.kind==='interrupted'){
          mon.event('CLI 报告本次响应中断，等待同一会话恢复或返回最终状态');
        }else if(e.kind==='started'){
          mon.event('正在接收审核报告','model_output');
        }else if(e.kind==='result'){
          result=e.result;
        }
      }catch(ex){abort(ex instanceof ProtocolError?ex.message:'CLI stream handling failed')}
    });
    p.on('close',code=>{
      clearTimeout(reminder);clearTimeout(startup);process.off('SIGINT',cancel);process.off('SIGTERM',cancel);
      if(err)return reject(err);
      if(code!==0||result?.status!=='SUCCESS'||/\b(soft.denied|permission denied|tool denied)\b/i.test(stderr)){
        const diag=stderr+' '+(result?.error||'');
        return reject(Error(/quota|exhausted|rate.limit|429/i.test(diag)?'Google quota or rate limit':/authentication required|oauth|unauthenticated/i.test(diag)?'Google OAuth unavailable':/unexpected EOF|connection reset|stream reading error|TLS handshake timeout/i.test(diag)||guard.pending?'CLI interrupted without a successful result':'CLI failure or permission denial'));
      }
      try{
        guard.complete(result);
        requireThat(!forced,'CLI forced exit');
        const hooks=evidence(opts.cwd);
        const usage={};
        for(const [src,key] of [['input_tokens','inputTokens'],['output_tokens','outputTokens'],['thinking_tokens','thinkingTokens']]){
          if(Number.isSafeInteger(result.usage?.[src])&&result.usage[src]>=0)usage[key]=result.usage[src];
        }
        resolve({exitCode:code,status:result.status,turns:result.num_turns,init,hooks,toolSteps:0,interruptions:guard.interruptions,usage,raw:result.response});
      }catch(ex){reject(ex instanceof ProtocolError?ex:Error('missing or inconsistent CLI invocation evidence'))}
    });
  });
}
