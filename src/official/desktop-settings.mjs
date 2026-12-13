import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkRelease, downloadRelease, sha256, sourceOrder, sources } from './updates.mjs';

const defaults = { quiet: true, tray: true, autoCheck: true, autoDownload: false };
const loginOptions = { name: 'WorkPai', path: process.execPath, args: ['--workpai-login'] };

function validOption(name, value) {
  if (typeof name !== 'string') return false;
  return Object.hasOwn(defaults, name) && typeof value === 'boolean';
}

export function desktopSettings({ app, dataRoot, key, notify, onUpdateChange, confirmInstall, install, open, request, windows = process.platform === 'win32' }) {
  const version = app.getVersion();
  const packaged = windows && app.isPackaged;
  const file = join(dataRoot, 'desktop-settings.json');
  const preferences = { ...defaults };
  if (existsSync(file)) {
    try {
      for (const [name, value] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) {
        if (validOption(name, value)) preferences[name] = value;
      }
    } catch { console.warn('WorkPai desktop preferences could not be read.'); }
  }
  let language = 'en';
  let release;
  let updateAvailable = false;
  let downloaded;
  let phase = 'idle';
  let received = 0;
  let mirror;
  let active;
  let timer;
  let closed = false;
  const canDownload = Boolean(packaged && key);
  const order = () => sourceOrder(app.getPreferredSystemLanguages()[0] || app.getSystemLocale());
  function login() {
    if (!packaged) return false;
    // Electron checks the AppUserModelId for openAtLogin. We register under a custom name.
    const { launchItems } = app.getLoginItemSettings({ path: loginOptions.path });
    return launchItems.some(item => item.scope === 'user' && item.name === loginOptions.name && item.enabled);
  }
  function snapshot() {
    return { ...preferences, version, login: login(), packaged, canDownload, phase, received, mirror,
      latest: release?.version, size: release?.size, notes: release?.notes };
  }
  function schedule(delay) {
    clearTimeout(timer);
    if (packaged && preferences.autoCheck && !closed) {
      timer = setTimeout(() => {
        if (!active && !downloaded) void run('check', true);
        schedule(12 * 3600000);
      }, delay);
    }
  }
  function save(name, value) {
    if (name === 'login' && packaged && typeof value === 'boolean') {
      app.setLoginItemSettings({ ...loginOptions, openAtLogin: value });
      if (login() !== value) throw new Error('Windows login preference could not be applied');
      return;
    }
    if (!validOption(name, value)) throw new Error('Invalid preference');
    const next = { ...preferences, [name]: value };
    writeFileSync(file + '.tmp', JSON.stringify(next));
    renameSync(file + '.tmp', file);
    Object.assign(preferences, next);
    if (name === 'autoCheck') schedule(30000);
  }
  async function run(action, automatic = false) {
    if (active || closed) return;
    const controller = new AbortController();
    const { signal } = controller;
    active = controller;
    try {
      if (action === 'check') {
        phase = 'checking';
        release = downloaded = mirror = undefined;
        release = await checkRelease({ order: order(), version, key: canDownload ? key : undefined, request, signal });
        phase = release ? 'available' : 'current';
        // Only a successful check can supersede the last confirmed update status.
        if (updateAvailable !== Boolean(release)) {
          updateAvailable = Boolean(release);
          onUpdateChange?.(updateAvailable);
        }
        if (!release) return;
        if (!canDownload || !preferences.autoDownload || !preferences.autoCheck) {
          if (automatic) notify('available', release.version, language);
          return;
        }
      }
      if (!canDownload || !release) return;
      if (action === 'install') {
        if (!downloaded) return;
        phase = 'verifying';
        if (!await confirmInstall(language)) {
          phase = 'ready';
          return;
        }
        signal.throwIfAborted();
        if (await sha256(downloaded) !== release.hash) throw new Error('Installer verification failed');
        signal.throwIfAborted();
        phase = await install(downloaded).catch(() => 'installError');
        return;
      }
      phase = 'downloading';
      mirror = undefined;
      received = 0;
      downloaded = await downloadRelease({ release, directory: join(dataRoot, 'updates'), signal, request,
        progress(bytes, source) { received = bytes; mirror = source; } });
      signal.throwIfAborted();
      phase = 'ready';
      notify('ready', release.version, language);
    } catch {
      if (signal.aborted) phase = release ? 'available' : 'idle';
      else {
        downloaded = undefined;
        phase = release ? 'downloadError' : 'checkError';
      }
    } finally { active = undefined; }
  }
  schedule(30000);
  return {
    preferences,
    get updateAvailable() { return updateAvailable; },
    async command(action, arg, value) {
      if (action === 'locale' && typeof arg === 'string') {
        language = arg;
      } else if (action === 'set') save(arg, value);
      else if (action === 'open' && typeof arg === 'string') return open(arg, sources[release?.source ?? order()[0]].web);
      else if (action === 'cancel') {
        if (phase === 'downloading') active?.abort();
      } else if (action === 'check' || action === 'download' || action === 'install') void run(action);
      else if (action !== 'read') throw new Error('Unknown desktop command');
      return snapshot();
    },
    close() { closed = true; clearTimeout(timer); active?.abort(); },
  };
}
