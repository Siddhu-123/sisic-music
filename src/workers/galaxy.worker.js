import { createGalaxyWorkerHandler } from '../services/galaxyCompute.js';

const handleMessage = createGalaxyWorkerHandler();

self.onmessage = event => {
  const { reply, transfer } = handleMessage(event.data || {});
  if (reply) self.postMessage(reply, transfer);
};
