import { createRequire } from 'node:module';
import { join, win32 } from 'node:path';

const maxPathChars = 32767;

function bindWindowsPath(systemRoot: string) {
  const koffi: typeof import('koffi') = createRequire(import.meta.url)('koffi');
  const library = (name: string) => koffi.load(join(systemRoot, 'System32', name));
  const open = library('advapi32.dll').func('int32_t __stdcall OpenProcessToken(intptr_t, uint32_t, _Out_ intptr_t *)');
  const expand = library('userenv.dll').func('int32_t __stdcall ExpandEnvironmentStringsForUserW(intptr_t, str16, void *, uint32_t)');
  const close = library('kernel32.dll').func('int32_t __stdcall CloseHandle(intptr_t)');
  return () => {
    // Expand against the current user's system + user environment, not this process's startup snapshot.
    const token = [0];
    const queryDuplicateImpersonate = 0x0008 | 0x0002 | 0x0004;
    if (!open(-1, queryDuplicateImpersonate, token)) return;
    try {
      const buffer = Buffer.alloc((maxPathChars + 1) * 2);
      if (!expand(token[0], '%PATH%', buffer, buffer.length / 2)) return;
      const end = buffer.indexOf('\0', 0, 'utf16le');
      if (end > 0) return buffer.toString('utf16le', 0, end);
    } finally {
      close(token[0]);
    }
  };
}

let readWindowsPath: ReturnType<typeof bindWindowsPath> | undefined;

function directory(value: string) {
  return value.trim().replace(/^"([^"]+)"$/u, '$1');
}

function key(path: string) {
  return win32.normalize(path).replace(/\\$/u, '').toLowerCase();
}

export function mergeWindowsSearchPath(inherited: string, current: string) {
  // Preserve launcher, npm and virtual environment precedence. Never retain additions across refreshes.
  const seen = new Set(inherited.split(';').map(entry => key(directory(entry))));
  let result = inherited;
  for (const entry of current.split(';')) {
    const path = directory(entry);
    if (!/^[a-z]:[\\/]/iu.test(path) || /[<>:"|?*\p{Cc}]|%[^%]+%/u.test(path.slice(2))) continue;
    const id = key(path);
    if (seen.has(id)) continue;
    const addition = (result && !result.endsWith(';') ? ';' : '') + path;
    if (result.length + addition.length > maxPathChars) break;
    result += addition;
    seen.add(id);
  }
  return result;
}

export function workerSearchPath(): string {
  const inherited = process.env.PATH ?? '';
  const root = process.env.SystemRoot;
  if (process.platform !== 'win32' || !root || !/^[a-z]:[\\/]/iu.test(root)) return inherited;
  try {
    readWindowsPath ??= bindWindowsPath(root);
    const current = readWindowsPath();
    if (current) return mergeWindowsSearchPath(inherited, current);
  } catch { /* Windows profile or native bindings unavailable. Keep the launcher's PATH. */ }
  return inherited;
}
