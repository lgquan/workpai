import { parentPort } from 'node:worker_threads';
import { sampleDesktop } from './marina-desktop-native.mjs';

// The host requests just one sample at a time. Transfer the buffer instead
// of retaining another copy of a desktop in the sampling thread.
parentPort.on('message', () => {
  const at = performance.now();
  const frame = sampleDesktop();
  if (frame) parentPort.postMessage({ ...frame, at }, [frame.data.buffer]);
  else parentPort.postMessage(null);
});
