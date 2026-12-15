import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { checkUpdateSpace, cleanDownloads, prepareRuntime, unpackApplication } from './application-update.mjs';
import { join } from 'node:path';
import { checkRelease, downloadRelease, sha256, sourceOrder, sources } from './updates.mjs';

const defaults = { quiet: true, tray: true };

function validOption(name, value) {
  if (typeof name !== 'string') return false;
  return Object.hasOwn(defaults, name) && typeof value === 'boolean';
}

export function desktopSettings({ app, dataRoot, key, onUpdateChange, confirmInstall, install, open, request,
  version = app.getVersion(), runtime, installRoot, metered = async () => false, restart, prepare = prepareRuntime, windows = process.platform === 'win32' }) {
  const directory = join(dataRoot, 'updates');
  const loginOptions = { name: 'WorkPai', path: installRoot ? join(installRoot, 'WorkPai.exe') : process.execPath,
    args: ['--workpai-login'] };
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
  let application;
  let pausedVersion;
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
      latest: release?.version, size: application?.size ?? release?.size, notes: release?.notes,
      quick: Boolean(application) };
  }
  function schedule(delay) {
    clearTimeout(timer);
    if (packaged && !closed) {
      timer = setTimeout(() => {
        if (!active) void run('check', true);
        schedule(6 * 3_600_000);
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
  }
  function setUpdateAvailable(value, refresh = false) {
    if (updateAvailable === value && !refresh) return;
    updateAvailable = value;
    onUpdateChange?.(value);
  }
  async function download(candidate, signal) {
    phase = 'downloading';
    mirror = undefined;
    received = 0;
    return downloadRelease({ release: candidate, directory, signal, request,
      progress(bytes, source) { received = bytes; mirror = source; } });
  }
  async function run(action, automatic = false) {
    if (active || closed) return;
    const controller = new AbortController();
    const { signal } = controller;
    active = controller;
    try {
      if (action === 'check') {
        phase = 'checking';
        const next = await checkRelease({ order: order(), version, key: canDownload ? key : undefined, request, signal });
        if (downloaded && next?.hash === release.hash && next.update?.hash === release.update?.hash &&
            next.bundle?.hash === release.bundle?.hash) {
          phase = 'ready';
          return;
        }
        release = next;
        downloaded = application = mirror = undefined;
        if (!release || !canDownload) phase = release ? 'available' : 'current';
        setUpdateAvailable(Boolean(release && !canDownload));
        if (!release || !canDownload) return;
        const failed = await readFile(join(directory, 'failed-version'), 'utf8').catch(() => '');
        if (failed === release.version) {
          phase = 'rolledBack';
          setUpdateAvailable(true);
          return;
        }
        if (restart && runtime) {
          if (release.update?.runtime === runtime) application = release.update;
          else if (installRoot && release.bundle) application = release.bundle;
        }
        if (automatic && (pausedVersion === release.version || await metered())) {
          phase = pausedVersion === release.version ? 'available' : 'metered';
          setUpdateAvailable(true);
          return;
        }
      }
      if (!canDownload || !release) return;
      if (action === 'install') {
        if (!downloaded) return;
        phase = 'verifying';
        if (application) {
          if (await sha256(downloaded) !== application.rawHash) throw new Error('Application verification failed');
          signal.throwIfAborted();
          phase = await restart(downloaded, application).catch(() => 'installError');
          return;
        }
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
      if (action === 'full' || phase === 'rolledBack') application = undefined;
      pausedVersion = undefined;
      downloaded = undefined;
      if (application) {
        try {
          if (installRoot) await checkUpdateSpace(directory, installRoot, application);
          const compressed = await download({ ...application, application: true, mirrors: release.mirrors }, signal);
          phase = 'preparing';
          const archive = await unpackApplication(compressed, application, signal);
          if (application.kind === 'runtime') await prepare(installRoot, archive, application, signal);
          downloaded = archive;
        } catch (error) {
          signal.throwIfAborted();
          if (error.code === 'ENOSPC') throw error;
          application = undefined;
        }
      }
      if (!downloaded) downloaded = await download(release, signal);
      signal.throwIfAborted();
      phase = 'ready';
      setUpdateAvailable(true, true);
    } catch (error) {
      if (signal.aborted) phase = release ? 'available' : 'idle';
      else if (phase === 'checking') phase = downloaded ? 'ready' : 'checkError';
      else {
        downloaded = undefined;
        phase = error.code === 'ENOSPC' ? 'spaceError' : 'downloadError';
      }
      if (release) setUpdateAvailable(true);
    } finally { active = undefined; }
  }
  if (canDownload) void cleanDownloads(directory, version).catch(() => {});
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
        if (phase === 'downloading' || phase === 'preparing') {
          pausedVersion = release.version;
          active?.abort();
        }
      } else if (action === 'check' || action === 'download' || action === 'full' || action === 'install') void run(action);
      else if (action !== 'read') throw new Error('Unknown desktop command');
      return snapshot();
    },
    close() { closed = true; clearTimeout(timer); active?.abort(); },
  };
}
