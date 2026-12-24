import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { KeyLike } from 'node:crypto';

type Source = 'github' | 'gitcode';
type Mirror = { source: Source; tag: string };
interface Update {
  kind?: 'runtime';
  version: string;
  runtime: string;
  size: number;
  hash: string;
  rawSize: number;
  rawHash: string;
}
interface Release {
  version: string;
  source: Source;
  notes: string;
  mirrors: Mirror[];
  hash?: string;
  size?: number;
  update?: Update;
  bundle?: Update;
}
interface UpdateService {
  sourceOrder(language: string): Source[];
  sources: Record<Source, { web: string }>;
  checkRelease(options: {
    order: Source[]; version: string; signal: AbortSignal; request?: typeof fetch; key?: KeyLike;
  }): Promise<Release | undefined>;
  cleanDownloads(directory: string, version: string): Promise<void>;
  checkUpdateSpace(directory: string, root: string, application: Update): Promise<void>;
  unpackApplication(file: string, application: Update, signal: AbortSignal): Promise<string>;
  prepareRuntime(root: string, archive: string, application: Update, signal: AbortSignal): Promise<unknown>;
  sha256(file: string): Promise<string>;
  downloadRelease(options: {
    release: Release | (Update & { application: true; mirrors: Mirror[] });
    directory: string; request?: typeof fetch; signal: AbortSignal;
    progress(bytes: number, source: Source): void;
  }): Promise<string>;
}

export interface SettingsOptions {
  dataRoot: string;
  app: Pick<Electron.App, 'isPackaged' | 'getLoginItemSettings' | 'setLoginItemSettings' | 'getVersion'
    | 'getPreferredSystemLanguages' | 'getSystemLocale'>;
  key?: KeyLike;
  onUpdateChange?(available: boolean): void;
  confirmInstall(language: string): Promise<boolean>;
  install(file: string): Promise<string>;
  open(item: string, web: string): Promise<string | void>;
  request?: typeof fetch;
  version?: string;
  runtime?: string;
  installRoot?: string;
  metered?(): boolean | Promise<boolean>;
  restart?(archive: string, application: Update): Promise<string>;
  prepare?: UpdateService['prepareRuntime'];
  windows?: boolean;
}

const defaults = { quiet: true, tray: true };

function validOption(name: unknown, value: unknown): name is keyof typeof defaults {
  if (typeof name !== 'string') return false;
  return Object.hasOwn(defaults, name) && typeof value === 'boolean';
}

export function bindDesktopSettings({
  checkUpdateSpace, cleanDownloads, prepareRuntime, unpackApplication,
  checkRelease, downloadRelease, sha256, sourceOrder, sources,
}: UpdateService) {
  return function desktopSettings({ app, dataRoot, key, onUpdateChange, confirmInstall, install, open, request,
    version = app.getVersion(), runtime, installRoot, metered = async () => false, restart, prepare = prepareRuntime, windows = process.platform === 'win32' }: SettingsOptions) {
    const directory = join(dataRoot, 'updates');
    const loginOptions = { name: 'WorkPai', path: installRoot ? join(installRoot, 'WorkPai.exe') : process.execPath,
      args: ['--workpai-login'] };
    const packaged = windows && app.isPackaged;
    const file = join(dataRoot, 'desktop-settings.json');
    const preferences = { ...defaults };
    if (existsSync(file)) {
      try {
        for (const [name, value] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) {
          if (validOption(name, value)) preferences[name] = value === true;
        }
      } catch { console.warn('WorkPai desktop preferences could not be read.'); }
    }
    let language = 'en';
    let release: Release | undefined;
    let updateAvailable = false;
    let downloaded: string | undefined;
    let application: Update | undefined;
    let pausedVersion: string | undefined;
    let phase = 'idle';
    let received = 0;
    let mirror: Source | undefined;
    let active: AbortController | undefined;
    let timer: NodeJS.Timeout | undefined;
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
    function schedule(delay: number) {
      clearTimeout(timer);
      if (packaged && !closed) {
        timer = setTimeout(() => {
          if (!active) void run('check', true);
          schedule(6 * 3_600_000);
        }, delay);
      }
    }
    function save(name: unknown, value: unknown) {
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
    function setUpdateAvailable(value: boolean, refresh = false) {
      if (updateAvailable === value && !refresh) return;
      updateAvailable = value;
      onUpdateChange?.(value);
    }
    async function download(candidate: Parameters<UpdateService['downloadRelease']>[0]['release'], signal: AbortSignal) {
      phase = 'downloading';
      mirror = undefined;
      received = 0;
      return downloadRelease({ release: candidate, directory, signal, request,
        progress(bytes, source) { received = bytes; mirror = source; } });
    }
    async function run(action: 'check' | 'install' | 'download' | 'full', automatic = false) {
      if (active || closed) return;
      const controller = new AbortController();
      const { signal } = controller;
      active = controller;
      try {
        if (action === 'check') {
          phase = 'checking';
          const next = await checkRelease({ order: order(), version, key: canDownload ? key : undefined, request, signal });
          if (downloaded && next && release && next.hash === release.hash && next.update?.hash === release.update?.hash &&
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
          if (application && restart) {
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
            if (application.kind === 'runtime' && installRoot) await prepare(installRoot, archive, application, signal);
            downloaded = archive;
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof Error && 'code' in error && error.code === 'ENOSPC') throw error;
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
          phase = error instanceof Error && 'code' in error && error.code === 'ENOSPC' ? 'spaceError' : 'downloadError';
        }
        if (release) setUpdateAvailable(true);
      } finally { active = undefined; }
    }
    if (canDownload) void cleanDownloads(directory, version).catch(() => {});
    schedule(30000);
    return {
      preferences,
      get updateAvailable() { return updateAvailable; },
      async command(action: unknown, arg?: unknown, value?: unknown) {
        if (action === 'locale' && typeof arg === 'string') {
          language = arg;
        } else if (action === 'set') save(arg, value);
        else if (action === 'open' && typeof arg === 'string') return open(arg, sources[release?.source ?? order()[0]].web);
        else if (action === 'cancel') {
          if (phase === 'downloading' || phase === 'preparing') {
            pausedVersion = release?.version;
            active?.abort();
          }
        } else if (action === 'check' || action === 'download' || action === 'full' || action === 'install') void run(action);
        else if (action !== 'read') throw new Error('Unknown desktop command');
        return snapshot();
      },
      close() { closed = true; clearTimeout(timer); active?.abort(); },
    };
  };
}
