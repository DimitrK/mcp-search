import { parentPort } from 'node:worker_threads';

// Simulate a module still starting when its initialization deadline expires.
setTimeout(() => parentPort.close(), 1100);
