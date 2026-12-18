import './fixtures/local-route.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, relative, resolve} from 'node:path';
import {runBatch, validateBatch} from '../scripts/delegate-batch.mjs';
import {delegate} from '../scripts/delegate.mjs';
import {delegate as harness} from '../scripts/supervised-runner.mjs';
import {delegate as local} from '../scripts/qwen-runner.mjs';
import {verifyResult} from '../scripts/verify-result.mjs';

const lanes = ['harness', 'qwen-a', 'qwen-b'];
const plan = (backends = ['harness', 'qwen-a']) => ({version: 1, independent: true, tasks: backends.map(backend => ({
  id: backend + '-work', request: {backend, taskType: 'draft', mode: 'text', instruction: 'Independent package', input: ''}
}))});
const valid = backend => ({
  backend, mode: 'text', ok: true, trust: 'unverified_candidate', verificationRequired: true,
  policyActive: true, modelSelectionVerified: true, runtimeEvidenceVerified: true,
  ...(backend === 'harness' ? {
    modelSelection: {provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high', requestedEffort: 'xhigh'}
  } : {
    modelSelection: {provider: 'ninfer-v100', model: 'qwen3.8-27b', reasoningEffort: 'xhigh'},
    localEvidence: {
      lane: backend, model: 'qwen3.8-27b', requestedEffort: 'xhigh', finish: 'stop', done: true,
      events: 2, pieces: 1, first: 1, last: 2, endpoint: 'http://10.255.254.2:8080/v1'
    }
  }),
  modelRequests: 1, exitCode: 0, sessionId: backend + '-session', stopReason: {kind: 'completed'},
  cleanup: {requested: false, treeKillConfirmed: false, incomplete: false}, error: null,
  final: {type: 'final', text: 'Candidate'}, toolCalls: [], toolResults: [], artifacts: []
});
async function output(t) {
  const root = await mkdtemp(join(tmpdir(), 'companion-batch-'));
  t.after(async () => {
    const target = resolve(root);
    assert.match(relative(resolve(tmpdir()), target), /^companion-batch-[^\\/]+$/);
    await rm(target, {recursive: true, force: true});
  });
  return join(root, 'results');
}

test('batch requires independent packages, explicit distinct routes, and portable distinct ids', () => {
  assert.throws(() => validateBatch(plan([...lanes, 'harness'])), /two or three tasks/);
  for (const change of [
    p => {delete p.independent;}, p => {p.tasks.pop();}, p => {p.tasks.push(p.tasks[0]);},
    p => {p.tasks.push({...p.tasks[1], id: 'same-lane'});},
    p => {delete p.tasks[1].request.backend;}, p => {p.tasks[1].request.backend = 'harness';},
    p => {p.tasks[1].request.backend = 'auto';}, p => {p.tasks[1].id = p.tasks[0].id;},
    p => {p.tasks[0].id = '../outside';}, p => {p.tasks[0].id = 'con';},
    p => {p.tasks[0].id = 'batch-plan';}, p => {p.tasks[1].id = 'batch-result';},
    p => {p.tasks[1].request.totalTimeoutMs = -1;}
  ]) {const p = plan(); change(p); assert.throws(() => validateBatch(p));}
  const p = plan(), normalized = validateBatch(p);
  normalized.tasks[0].request.files.push('unrelated');
  assert.equal(p.tasks[0].request.files, undefined, 'normalization does not mutate caller input');
});

test('retired ZCode cannot start new work, but previous result records still verify', async t => {
  const outputDir = await output(t);
  let calls = 0;
  await assert.rejects(runBatch(plan(['harness', 'zcode']), {
    outputDir, invoke: async () => {calls++;}
  }), /distinct explicit lanes/);
  assert.equal(calls, 0);
  const historical = {
    ...valid('harness'), backend: 'zcode', sessionId: 'historical-session',
    modelSelection: {provider: 'zai-standard-api', model: 'GLM-5.3-Flash', reasoningEffort: 'high'}
  };
  assert.equal(verifyResult(historical).mechanicalOk, true);
  assert.equal(verifyResult({...historical, runtimeEvidenceVerified: false}).mechanicalOk, false);
});

test('stored local results require a completed stream from the configured model and endpoint', () => {
  for (const backend of ['qwen-a', 'qwen-b']) {
    const result = valid(backend);
    assert.equal(verifyResult(result).mechanicalOk, true);
    for (const change of [
      {model: 'other'}, {requestedEffort: 'medium'}, {endpoint: 'http://example.invalid/v1'},
      {finish: 'length'}, {done: false}, {events: 0}, {pieces: 0}, {pieces: 3}, {first: 3}
    ]) {
      const localEvidence = {...result.localEvidence, ...change};
      assert.equal(verifyResult({...result, localEvidence}).mechanicalOk, false, JSON.stringify(change));
    }
    for (const change of [
      {localEvidence: null}, {modelRequests: 2}, {mode: 'propose'},
      {modelSelection: {...result.modelSelection, provider: 'other'}}
    ]) assert.equal(verifyResult({...result, ...change}).mechanicalOk, false, JSON.stringify(change));
  }
});

for (const backends of [['harness', 'qwen-a'], ['qwen-b', 'harness'], ['qwen-a', 'qwen-b'], lanes])
test(backends.join(' + ') + ' start before any settles and save separate untrusted results', {timeout: 3000}, async t => {
  const outputDir = await output(t), starts = [], releases = [];
  const promise = runBatch(plan(backends), {outputDir, invoke: request => {
    starts.push(request.backend);
    return new Promise(resolve => {
      releases.push(() => resolve(valid(request.backend)));
      if (releases.length === backends.length) for (const release of releases) release();
    });
  }});
  const result = await promise;
  assert.deepEqual(starts, backends);
  assert.deepEqual(result.tasks.map(task => task.backend), backends);
  assert.equal(result.ok, true);
  assert.equal(result.semanticAcceptance, false);
  assert.equal(result.verificationRequired, true);
  assert.equal(result.trust, 'unverified_candidate');
  for (const task of result.tasks) {
    const record = JSON.parse(await readFile(task.resultPath, 'utf8'));
    assert.equal(record.backend, task.backend);
    if (task.backend !== 'harness') assert.equal(record.localEvidence.lane, task.backend);
    assert.equal(task.mechanicalOk, true);
  }
  const expected = ['batch-plan.json', 'batch-result.json', ...backends.map(name => name + '-work.json')];
  assert.deepEqual((await readdir(outputDir)).sort(), expected.sort());
});

test('one backend failure is saved without retrying, rerouting, or discarding its peers', async t => {
  const outputDir = await output(t), calls = [];
  const result = await runBatch(plan(lanes), {outputDir, invoke: async request => {
    calls.push(request.backend);
    if (request.backend === 'harness') throw new Error('Synthetic unavailable backend');
    return valid(request.backend);
  }});
  assert.equal(result.ok, false);
  assert.deepEqual(calls, lanes);
  assert.deepEqual(result.tasks.map(t => t.status), ['failed', 'completed', 'completed']);
  assert.equal(JSON.parse(await readFile(result.tasks[0].resultPath, 'utf8')).error, 'Synthetic unavailable backend');
});

test('a downgrade in the last local task rejects the entire batch before any model call', async t => {
  const batch = plan(lanes), outputDir = await output(t);
  batch.tasks.at(-1).request.reasoningEffort = 'medium';
  let calls = 0;
  await assert.rejects(runBatch(batch, {outputDir, invoke: async () => {calls++;}}), /reasoningEffort/);
  assert.equal(calls, 0);
});

test('a local result must match the original mode and fixed effort even when its own evidence agrees', async t => {
  const batch = plan(['qwen-a', 'qwen-b']);
  Object.assign(batch.tasks[1].request, {mode: 'inspect', reasoningEffort: 'xhigh'});
  for (const mismatch of [null, 'mode', 'effort']) {
    const outputDir = await output(t);
    const result = await runBatch(batch, {outputDir, invoke: async ({backend}) => {
      const record = valid(backend);
      if (backend === 'qwen-b') {
        record.mode = mismatch === 'mode' ? 'text' : 'inspect';
        record.modelSelection.reasoningEffort = mismatch === 'effort' ? 'medium' : 'xhigh';
        record.localEvidence.requestedEffort = record.modelSelection.reasoningEffort;
      }
      return record;
    }});
    const saved = JSON.parse(await readFile(result.tasks[1].resultPath, 'utf8'));
    assert.equal(verifyResult(saved).mechanicalOk, mismatch !== 'effort', 'a consistent downgrade remains invalid in isolation');
    assert.equal(result.tasks[0].mechanicalOk, true);
    assert.equal(result.tasks[1].mechanicalOk, mismatch === null, mismatch);
    assert.equal(result.ok, mismatch === null, mismatch);
  }
});

test('an ok flag cannot mask a mismatched route or unverified runtime', async t => {
  for (const kind of ['route', 'sibling', 'evidence', 'lane', 'cleanup']) {
    const outputDir = await output(t);
    const result = await runBatch(plan(), {outputDir, invoke: async request => {
      const record = valid(request.backend);
      if (request.backend === 'qwen-a') {
        if (kind === 'route') return valid('harness');
        if (kind === 'sibling') return valid('qwen-b');
        if (kind === 'evidence') record.runtimeEvidenceVerified = false;
        if (kind === 'lane') record.localEvidence.lane = 'qwen-b';
        if (kind === 'cleanup') record.cleanup.incomplete = true;
      }
      return record;
    }});
    assert.equal(result.ok, false, kind);
    assert.equal(result.tasks[0].mechanicalOk, true, kind);
    assert.equal(result.tasks[1].mechanicalOk, false, kind);
  }
});

test('missing snapshots and existing result directories fail before invoking any model', async t => {
  const outputDir = await output(t);
  let calls = 0;
  const invoke = async request => {calls++; return valid(request.backend);};
  for (const id of ['batch-plan','batch-result']) {
    const collision=plan(); collision.tasks[0].id=id;
    await assert.rejects(runBatch(collision,{outputDir,invoke}));
    assert.equal(calls,0,'reserved output collision must be rejected before model calls');
  }
  const p = plan();
  p.tasks[1].request.mode = 'inspect'; p.tasks[1].request.files = [join(outputDir, 'missing.mjs')];
  await assert.rejects(runBatch(p, {outputDir, invoke}));
  assert.equal(calls, 0);
  const unsafe = plan(lanes);
  unsafe.tasks[2].request.input = 'fixture\0invalid';
  await assert.rejects(runBatch(unsafe, {outputDir, invoke}), /confidential data/);
  assert.equal(calls, 0, 'materials for the last local lane must be checked before any invocation');
  await runBatch(plan(), {outputDir, invoke});
  const before = await readFile(join(outputDir, 'batch-result.json'), 'utf8');
  await assert.rejects(runBatch(plan(), {outputDir, invoke}), {code: 'EEXIST'});
  assert.equal(calls, 2);
  assert.equal(await readFile(join(outputDir, 'batch-result.json'), 'utf8'), before);
});

for (const backends of [['qwen-a', 'qwen-b'], lanes])
test('batch cancellation reaches all running invocations on ' + backends.join(' + '), async t => {
  const outputDir = await output(t), abort = new AbortController();
  let calls = 0;
  const result = await runBatch(plan(backends), {outputDir, signal: abort.signal, invoke: (request, {signal}) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
    if (++calls === backends.length) abort.abort(new Error('Synthetic cancellation'));
  })});
  assert.equal(calls, backends.length);
  assert.equal(result.ok, false);
  assert.equal(result.tasks.length, backends.length);
  assert.ok(result.tasks.every(task => task.saved && task.status === 'failed'));
});

test('pre-cancelled batch, dispatcher and runners perform no setup or model invocation', async t => {
  const outputDir = await output(t), abort = new AbortController();
  abort.abort(new Error('Already cancelled'));
  await assert.rejects(runBatch(plan(), {outputDir, signal: abort.signal, invoke: () => assert.fail('must not run')}), /Already cancelled/);
  for (const run of [delegate, harness]) await assert.rejects(run({}, {signal: abort.signal}), /Already cancelled/);
  for (const {request} of plan(['qwen-a', 'qwen-b']).tasks) {
    // The local runner validates the request before checking cancellation.
    // A missing snapshot prevents a model call even if the abort check regresses.
    request.mode = 'inspect';
    request.files = [join(outputDir, 'missing.mjs')];
    for (const run of [delegate, local]) await assert.rejects(run(request, {signal: abort.signal}), /Already cancelled/);
  }
});
