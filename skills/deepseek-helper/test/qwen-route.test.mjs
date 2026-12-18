import './fixtures/local-route.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseQwenRoute, qwenRoute, matchesQwenEndpoint} from '../scripts/qwen-route.mjs';

test('only supported private IPv4 ranges and decimal ports are accepted', () => {
  const source = '10.255.254.1';
  for (const host of ['10.255.254.2', '172.16.0.2', '172.31.255.1', '192.168.250.2']) {
    assert.equal(parseQwenRoute(host,source).endpoint, 'http://' + host + ':8080/v1');
    assert.equal(parseQwenRoute(host,source,'65535').port, 65535);
  }
  for (const host of [undefined, '', 'host.test', '127.0.0.1', '::1', '0.0.0.0', '10.0.0.01', '172.15.0.1', '172.32.0.1', '192.0.2.1', '169.254.169.254', source]) {
    assert.throws(() => parseQwenRoute(host, source));
    assert.throws(() => parseQwenRoute(source, host));
  }
  for (const port of ['','0','08','-1',' 8080','8000/path','65536','1e3',{},null]) {
    assert.throws(() => parseQwenRoute('10.255.254.2', source, port));
  }
});

test('the operator route stays fixed during one process and result validation', () => {
  const original = qwenRoute();
  process.env.QWEN_LOCAL_HOST = '10.255.254.9';
  assert.deepEqual(qwenRoute(),original);
  assert.ok(matchesQwenEndpoint(original.endpoint));
  assert.ok(!matchesQwenEndpoint('http://10.255.254.9:8080/v1'));
});

test('missing local configuration rejects mixed batches before launching any task', async () => {
  const {spawnSync} = await import('node:child_process');
  const env = {...process.env};
  delete env.QWEN_LOCAL_HOST;
  delete env.QWEN_LOCAL_ADDRESS;
  const batch = new URL('../scripts/delegate-batch.mjs', import.meta.url);
  const route = new URL('../scripts/qwen-route.mjs', import.meta.url);
  const code = `
    import {runBatch} from '${batch}';
    import {matchesQwenEndpoint} from '${route}';
    import assert from 'node:assert/strict';
    const tasks = ['qwen-a','harness'].map(backend=>({id:backend,request:{backend,mode:'text',taskType:'draft',instruction:'test',input:''}}));
    let calls = 0;
    await assert.rejects(runBatch({version:1,independent:true,tasks},{outputDir:process.cwd(),invoke:()=>calls++}), /QWEN_LOCAL_HOST/);
    assert.equal(calls,0);
    assert.equal(matchesQwenEndpoint(undefined),false);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module','-e',code], {env,encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);
});
