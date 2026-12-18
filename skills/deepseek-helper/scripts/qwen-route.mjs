import {isIPv4} from 'node:net';

// Read operator settings once. The two HTTP requests and verification must
// agree even when other asynchronous code later mutates process.env.
const {QWEN_LOCAL_HOST, QWEN_LOCAL_ADDRESS, QWEN_LOCAL_PORT} = process.env;

function privateV4(value) {
  if (typeof value !== 'string' || !isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function parseQwenRoute(host, source, rawPort = '8080') {
  if (!privateV4(host) || !privateV4(source) || source === host) {
    throw new Error('Set QWEN_LOCAL_HOST and QWEN_LOCAL_ADDRESS to distinct private IPv4 addresses on your trusted network.');
  }
  if (typeof rawPort !== 'string' || !/^[1-9][0-9]{0,4}$/.test(rawPort) || Number(rawPort) > 65535) {
    throw new Error('QWEN_LOCAL_PORT must be a decimal port from 1 to 65535.');
  }
  const port = Number(rawPort);
  return Object.freeze({host, source, port, endpoint: 'http://' + host + ':' + port + '/v1'});
}

export function qwenRoute() {
  return parseQwenRoute(QWEN_LOCAL_HOST, QWEN_LOCAL_ADDRESS, QWEN_LOCAL_PORT);
}

export function matchesQwenEndpoint(endpoint) {
  try { return endpoint === qwenRoute().endpoint; }
  catch { return false; }
}
