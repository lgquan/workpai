import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const retentionMs = 7 * 24 * 60 * 60_000;
const retainedFiles = 20;

export async function saveFailedMemoryOutput(dataRoot, output, metadata) {
  const directory = join(dataRoot, 'memory', 'failed-outputs');
  const artifactId = `${Date.now()}-${randomUUID()}.json`;
  const path = join(directory, artifactId);
  const temporaryPath = `${path}.tmp`;
  await mkdir(directory, { recursive: true });
  await writeFile(temporaryPath, JSON.stringify({ formatVersion: 1, capturedAt: new Date().toISOString(),
    ...metadata, output }, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  await rename(temporaryPath, path);

  const artifacts = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const filePath = join(directory, entry.name);
    const details = await stat(filePath).catch(() => undefined);
    if (details?.isFile()) artifacts.push({ path: filePath, mtime: details.mtimeMs });
  }
  artifacts.sort((left, right) => right.mtime - left.mtime);
  const keep = artifacts.filter((file, index) => index < retainedFiles && Date.now() - file.mtime <= retentionMs);
  const retained = new Set(keep.map(file => file.path));
  await Promise.all(artifacts.filter(file => !retained.has(file.path)).map(file => unlink(file.path).catch(() => {})));
  return artifactId;
}
