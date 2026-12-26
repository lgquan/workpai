import type { IpcMain, IpcMainInvokeEvent, Shell } from 'electron';
import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import type { HostRuntime } from './host-protocol.js';

export function registerSkillFile(
  ipcMain: Pick<IpcMain, 'handle'>,
  isMainWindow: (event: IpcMainInvokeEvent) => boolean,
  fetchHost: HostRuntime['fetch'],
  shell: Pick<Shell, 'openPath' | 'showItemInFolder'>,
) {
  ipcMain.handle('official:skill-file', async (event, id: unknown, action: unknown, revision: unknown) => {
    if (!isMainWindow(event) || (action !== 'open' && action !== 'reveal')
        || typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(id)
        || (revision !== undefined && (typeof revision !== 'string' || !/^[a-f0-9]{64}$/u.test(revision)))) {
      throw new Error('技能文件请求无效。');
    }

    const url = new URL('http://127.0.0.1/desktop/skill-file');
    url.searchParams.set('id', id);
    if (revision !== undefined) url.searchParams.set('revision', revision);
    const response = await fetchHost(new Request(url));
    const file: unknown = response.ok ? await response.json() : undefined;
    const unavailable = revision ? '外部技能已更改或不可用，请重新打开「已安装」。' : '找不到已安装的技能文件。';
    if (typeof file !== 'string' || !isAbsolute(file) || basename(file) !== 'SKILL.md') return unavailable;
    const entry = await lstat(file).catch(() => undefined);
    if (!entry?.isFile() || entry.nlink !== 1 || (revision && await realpath(file).catch(() => undefined) !== file)) {
      return unavailable;
    }
    if (action === 'open') return await shell.openPath(file) ? '无法打开技能文件。' : '';
    shell.showItemInFolder(file);
    return '';
  });
}
