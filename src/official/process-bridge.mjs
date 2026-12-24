import { createDesktopIdleWatch } from './desktop-idle.mjs';
import { startHostProcess as start } from './generated/process-bridge.js';

export const startHostProcess = start.bind(undefined, createDesktopIdleWatch);
