import test from 'node:test';
import assert from 'node:assert/strict';
import {delegate} from '../scripts/zcode-runner.mjs';


test('retired ZCode entry rejects even a direct legacy call before creating a session',async()=>{
  await assert.rejects(delegate({backend:'zcode',taskType:'debug',mode:'text',instruction:'Check',input:''}),/ZCode is retired/);
});
