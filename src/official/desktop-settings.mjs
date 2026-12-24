import { checkUpdateSpace, cleanDownloads, prepareRuntime, unpackApplication } from './application-update.mjs';
import { checkRelease, downloadRelease, sha256, sourceOrder, sources } from './updates.mjs';
import { bindDesktopSettings } from './generated/desktop-settings.js';

export const desktopSettings = bindDesktopSettings({
  checkUpdateSpace, cleanDownloads, prepareRuntime, unpackApplication,
  checkRelease, downloadRelease, sha256, sourceOrder, sources,
});
