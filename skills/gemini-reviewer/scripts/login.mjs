// Optional interactive setup. Never invoked by the installer, review runner, or hooks.
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {rmdirSync} from 'node:fs';
import {prepare,cli} from './profile.mjs';
import {localCheck,preflight} from './cli.mjs';

if(process.argv.length!==2||!process.stdin.isTTY||!process.stdout.isTTY){
  console.error('Run login.mjs manually in an interactive Windows terminal without arguments.');
  process.exitCode=1;
}else{
  localCheck();
  const opts=prepare(randomUUID());
  try{
    // Only the pinned CLI handles authorization. Never capture its login prompts.
    const login=spawnSync(cli,['login'],{...opts,windowsHide:false,stdio:'inherit'});
    if(login.status!==0)throw Error('Interactive Google OAuth login did not complete.');
    console.log(JSON.stringify(preflight(opts,true)));
  }finally{
    try{rmdirSync(opts.cwd)}catch{} // Only remove an empty session directory.
  }
}
