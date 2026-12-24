import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { extname } from 'node:path';
import { workspacePath } from './workspace-path.js';

export const browserCheckAction = 'BrowserCheck';
export const browserCheckApprovalMs = 600_000;
export const browserCheckRunMs = 45_000;
export const defaultBrowserWidths = [1440, 1024, 768, 390, 360];

export function browserRelativePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1000
    && !/[:\\?#*<>|"\p{Cc}\p{Cf}]/u.test(value)
    && value.split('/').every(part => part && !part.startsWith('.') && !/[. ]$/u.test(part));
}

export function normalizeBrowserCheck(input: unknown) {
  if (!input || typeof input !== 'object') return;
  const { path, widths = defaultBrowserWidths, recheck = false } = input as { path?: unknown; widths?: unknown; recheck?: unknown };
  if (!browserRelativePath(path) || !['.html', '.htm'].includes(extname(path).toLowerCase())
      || !Array.isArray(widths) || !widths.length || widths.length > 5
      || !widths.every((width: unknown): width is number => typeof width === 'number' && Number.isInteger(width) && width >= 320 && width <= 1920)
      || typeof recheck !== 'boolean') return undefined;
  return { path, widths: [...new Set(widths)], ...(recheck && { recheck }) };
}

export function browserFingerprint(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function readBrowserResource(directory: string, path: string, signal: AbortSignal) {
  const file = await workspacePath(directory, path, { directory: false });
  if (!file || await realpath(directory) !== directory) throw new Error('预览文件不在允许的目录内。');
  const expected = await lstat(file);
  signal.throwIfAborted();
  const handle = await open(file, 'r');
  try {
    const entry = await handle.stat();
    if (!entry.isFile() || entry.nlink !== 1 || entry.dev !== expected.dev || entry.ino !== expected.ino
        || entry.size > 12 * 1024 * 1024 || await realpath(file) !== file) throw new Error('预览文件不可读取。');
    const bytes = Buffer.alloc(entry.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    signal.throwIfAborted();
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}
