import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {validateRequest} from '../skills/deepseek-helper/scripts/helper-policy.mjs';
import {validateBatch} from '../skills/deepseek-helper/scripts/delegate-batch.mjs';
const readExample=async name=>JSON.parse(await readFile(new URL('../examples/'+name+'.json',import.meta.url),'utf8'));

test('single task declares its cloud route and effort', async()=>{
  const request=validateRequest(await readExample('text-request'));
  assert.equal(request.backend,'harness');
  assert.equal(request.reasoningEffort,'xhigh');
});

test('the two local example tasks stay identical in the three-lane example',async()=>{
  const local=validateBatch(await readExample('local-batch'));
  const mixed=validateBatch(await readExample('parallel-batch'));
  assert.deepEqual(local.tasks.map(t=>t.request.backend),['qwen-a','qwen-b']);
  assert.deepEqual(mixed.tasks.slice(1),local.tasks);
  assert.equal(mixed.tasks[0].request.backend,'harness');
  assert.deepEqual(local.tasks[0].request.artifactNames,['format.mjs']);
});
