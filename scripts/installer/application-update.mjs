import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { runtimeDigest, runtimeName, sha256, updateName } from '../../src/official/updates.mjs';

const engine = join(import.meta.dirname, 'update');

function compile(root, icon, name, source, extra = []) {
  const compiler = join(process.env.WINDIR, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
  execFileSync(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001',
    '/win32icon:' + icon, '/out:' + join(root, name), join(engine, source), ...extra],
    { windowsHide: true, stdio: 'inherit' });
}

export function buildUpdater(root, icon) {
  compile(root, icon, 'WorkPaiUpdater.exe', 'Updater.cs');
}

async function fingerprint(assets) {
  const hash = createHash('sha256');
  for (const path of assets) {
    const files = (await stat(path)).isDirectory() ? (await readdir(path, { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort() : [path];
    hash.update(basename(path));
    for (const file of files) {
      hash.update(relative(path, file)).update('\0').update(await sha256(file));
    }
  }
  return hash.digest('hex');
}

export async function stageApplicationUpdate({ resources, temporary, version, icon, nodeArchiveHash, office }) {
  const root = join(resources, 'app');
  const payload = join(root, 'v', version);
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  await mkdir(payload, { recursive: true });
  for (const file of await readdir(root)) {
    if (!['node_modules', 'update-public.pem', 'v'].includes(file)) await rename(join(root, file), join(payload, file));
  }
  const modules = ['boot.mjs', 'restart.mjs', 'apply.mjs'];
  for (const file of modules) await copyFile(join(engine, file), join(root, file));
  await copyFile(join(payload, 'src/official/updates.mjs'), join(root, 'updates.mjs'));
  buildUpdater(root, icon);
  // Include immutable runtime inputs, not the app version or the C# compiler's random build ID.
  const lock = JSON.parse(await readFile(join(payload, 'package-lock.json'), 'utf8'));
  delete lock.version;
  delete lock.packages[''].version;
  const components = await fingerprint([
    join(root, 'node_modules/voice'), ...modules.map(file => join(root, file)), join(root, 'updates.mjs'),
    join(engine, 'Updater.cs'), join(engine, 'Launcher.cs'), icon, ...(office ? [join(resources, 'primary-runtime')] : []),
  ]);
  const runtime = createHash('sha256').update(JSON.stringify({ lock, nodeArchiveHash, components })).digest('hex');
  const update = await archivePayload(payload, temporary, updateName(version), version, runtime);
  const slot = join(resources, '..');
  const install = join(slot, '../..');
  const attributes = join(temporary, 'LauncherVersion.cs');
  await writeFile(attributes, '[assembly: System.Reflection.AssemblyVersion("' + version + '.0")]\n');
  compile(install, icon, 'WorkPai.exe', 'Launcher.cs', [attributes]);
  // Ship the exact installer launcher inside the signed runtime tree as well.
  const launcher = join(root, 'WorkPaiLauncher.exe');
  await copyFile(join(install, 'WorkPai.exe'), launcher);
  const entry = { name: pkg.name, productName: pkg.productName, version, type: 'module', main: 'boot.mjs',
    runtime, launcher: 1, launcherHash: await sha256(launcher) };
  await writeFile(join(root, 'package.json'), JSON.stringify(entry) + '\n');
  await writeFile(join(install, 'current'), version + '\n');
  const bundle = await archivePayload(slot, temporary, runtimeName(version), version, runtime, 'runtime');
  bundle.treeHash = runtimeDigest(slot);
  return { update, bundle };
}

async function archivePayload(payload, temporary, file, version, runtime, kind) {
  const raw = join(temporary, file.slice(0, -3));
  const archive = join(temporary, file);
  execFileSync('tar.exe', ['-cf', raw, '-C', payload, '.'], { windowsHide: true });
  const rawSize = (await stat(raw)).size;
  const limit = kind === 'runtime' ? 8 * 1024 ** 3 : 256 * 1024 ** 2;
  if (rawSize > limit) throw new Error('Update exceeds the supported size');
  await pipeline(createReadStream(raw), createGzip({ level: kind === 'runtime' ? 6 : 9 }), createWriteStream(archive));
  return { kind, version, runtime, size: (await stat(archive)).size, hash: await sha256(archive), rawSize, rawHash: await sha256(raw) };
}

export async function publishBuildFiles(output, temporary, setup, { update, bundle }) {
  for (const item of [update, bundle]) {
    const file = item.kind === 'runtime' ? runtimeName(item.version) : updateName(item.version);
    await copyFile(join(temporary, file), join(output, file));
    console.log(file + ' (' + (item.size / 1024 ** 2).toFixed(1) + ' MiB)');
  }
  const installerHash = await sha256(setup);
  await writeFile(join(output, updateName(update.version) + '.json'), JSON.stringify({ installerHash, update, bundle }));
}
