import { createHost } from './host.mjs';
import { runHostProcess } from './generated/host-process.js';

runHostProcess(createHost);
