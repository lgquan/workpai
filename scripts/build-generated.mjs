import fs from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

// Windows can briefly deny a directory rename while a newly written file is open.
async function move(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(from, to);
    } catch (error) {
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await wait(50 * 2 ** attempt);
    }
  }
}

// Replace the whole tree so deleted or renamed modules never survive a successful build.
export async function buildGenerated(source, build) {
  const staging = await fs.mkdtemp(join(source, '.build-'));
  const output = join(source, 'generated');
  const next = join(staging, 'next');
  const previous = join(staging, 'previous');
  let keepBackup = false;
  try {
    await build(next);
    let hasPrevious = false;
    try {
      await move(output, previous);
      hasPrevious = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await move(next, output);
    } catch (error) {
      if (!hasPrevious) throw error;
      try {
        await move(previous, output);
      } catch (restore) {
        keepBackup = true;
        throw new AggregateError([error, restore], `无法替换或恢复 ${output}，上一次构建的备份保留在 ${previous}`);
      }
      throw error;
    }
  } finally {
    if (!keepBackup) {
      // Staging is private to this build. A cleanup error must not mask a failed install.
      await fs.rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        .catch(error => console.warn(`无法清理构建临时目录 ${staging}`, error));
    }
  }
}
