import assert from 'node:assert/strict';
import { parentPort } from 'node:worker_threads';

assert.equal(process.env.SKIP_VSS_INSTALL, '1');
const channel = parentPort ?? process;
const method = parentPort ? 'postMessage' : 'send';
const send = channel[method].bind(channel);
channel[method] = (message, ...args) => {
  if (message.type === 'init-success') {
    setTimeout(() => send(message, ...args), 2100);
  } else {
    return send(message, ...args);
  }
};

await import('../../src/core/vector/store/worker/db-worker.js');
