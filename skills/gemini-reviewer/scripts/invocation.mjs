// Runs only in the dedicated CLI profile. Never save a prompt, command or response.
import {appendFileSync} from 'node:fs';
import {join,resolve,basename,dirname} from 'node:path';
const stop={terminationBehavior:'terminate',injectSteps:[{errorMessage:{userMessage:'Review policy could not verify the invocation.'}}]};
let decision=stop;
try {
  const data=JSON.parse(await (async()=>{let s='';for await(const chunk of process.stdin){s+=chunk;if(s.length>3200000)throw Error();}return s})());
  const cwd=resolve(data.cwd);
  if(dirname(cwd)!==join(process.env.LOCALAPPDATA,'agy','codex-review','sessions')||!/^[a-f0-9-]{36}$/.test(basename(cwd)))throw Error();
  const model=String(data.modelName??'').slice(0,65);
  const event=data.hookEventName;
  if(!['PreInvocation','PostInvocation'].includes(event))throw Error();
  const ok=model==='gemini-4-neon-xhigh' && (event!=='PreInvocation'||!data.invocationNum);
  appendFileSync(join(cwd,'attestation.ndjson'),JSON.stringify({event,model:/^[a-zA-Z0-9_. ()-]+$/.test(model)?model:'unknown',ok})+'\n');
  if(ok)decision={};
} catch {}
console.log(JSON.stringify(decision));
