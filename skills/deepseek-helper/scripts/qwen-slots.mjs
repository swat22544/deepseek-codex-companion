import {createSocket} from 'node:dgram';
import {once} from 'node:events';

// All helper installations on this host must use the same two ports.
// The OS owns the binding for the life of the socket. No packets are sent
// or handled, and a crashed process leaves no lock file to reclaim.
const ports = new Map([['qwen-a', 42671], ['qwen-b', 42672]]);

export async function acquireSlot(backend) {
  const port = ports.get(backend);
  if (port === undefined) throw new TypeError('Expected qwen-a or qwen-b.');

  const socket = createSocket({type: 'udp4', reuseAddr: false, reusePort: false});
  let closing;
  async function release() {
    closing ??= new Promise(resolve => socket.close(resolve));
    await closing;
  }

  try {
    const listening = once(socket, 'listening');
    socket.bind({address: '127.0.0.1', port, exclusive: true});
    await listening;
    socket.unref();
    return release;
  } catch (error) {
    await release();
    if (error.code !== 'EADDRINUSE') throw error;
    throw Object.assign(new Error(backend + ' slot is busy.'), {code: 'QWEN_SLOT_BUSY'});
  }
}
