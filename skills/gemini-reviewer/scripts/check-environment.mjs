import {randomUUID} from 'node:crypto';
import {prepare} from './profile.mjs';
import {preflight} from './cli.mjs';
import {rmdirSync} from 'node:fs';
const opts=prepare(randomUUID());
try{console.log(JSON.stringify(preflight(opts,true)))}
finally{try{rmdirSync(opts.cwd)}catch{}}
