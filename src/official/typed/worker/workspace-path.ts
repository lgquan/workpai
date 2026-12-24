import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export function contains(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`);
}

export function usablePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.includes('\0')) return false;
  if (process.platform !== 'win32') return true;
  if (/^[\\/]{2}/.test(value)) return false;
  const root = parse(value).root;
  if (root && !/^[a-z]:[\\/]$/i.test(root)) return false;
  return value.slice(root.length).split(/[\\/]/).every(part => {
    if (part === '.' || part === '..') return true;
    return !/[:*?"<>|]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(part);
  });
}

interface PathOptions {
  directory?: boolean;
  create?: boolean;
  writing?: boolean;
}

export async function workspacePath(
  root: string, value: unknown, { directory, create, writing }: PathOptions,
): Promise<string | undefined> {
  if (!usablePath(value)) return undefined;
  const target = resolve(root, value);
  if (!contains(root, target)) return undefined;
  const parts = relative(root, target).split(sep).filter(Boolean);
  if (writing && parts.some(part => /^(?:\.git|\.claude|\.agents|\.mcp\.json|node_modules)$/i.test(part))) return undefined;

  let current = root;
  let entry;
  for (const part of parts) {
    current = join(current, part);
    try {
      entry = await lstat(current);
    } catch (error) {
      if (create && error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return target;
      return undefined;
    }
    if (entry.isSymbolicLink() || !contains(root, await realpath(current))) return undefined;
  }

  if (!entry || entry.isDirectory()) return directory === false ? undefined : target;
  if (directory === true || !entry.isFile() || entry.nlink > 1) return undefined;
  return target;
}
