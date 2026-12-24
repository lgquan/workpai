import { startMediaWatch } from './media-playback.mjs';
import { createDesktopIdleWatch as watch } from './generated/desktop-idle.js';

export function createDesktopIdleWatch(power, report, watchMedia = startMediaWatch) {
  return watch(power, report, watchMedia);
}
