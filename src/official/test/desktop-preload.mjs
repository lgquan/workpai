import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

export async function preload(invoke, { isMainFrame = true, hash = '' } = {}) {
  const window = { location: { hash } };
  const contextBridge = { exposeInMainWorld(key, methods) { window[key] = methods; } };
  const source = await readFile(new URL('../generated/preload.cjs', import.meta.url), 'utf8');
  runInNewContext(source, {
    window, exports: {}, process: { isMainFrame }, URLSearchParams,
    require(name) {
      assert.equal(name, 'electron');
      return { contextBridge, ipcRenderer: { invoke, on() {} } };
    },
  });
  return window.officialDesktop;
}
