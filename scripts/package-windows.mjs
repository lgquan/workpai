import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { copyPrimaryRuntime, readPrimaryRuntime, resolvePrimaryRuntime } from '@deepseek-ai/dsh-tool-workspace-dependencies';
import { Arch, build, Platform } from 'electron-builder';
import { build as bundle } from 'esbuild';
import { stampExecutable } from './installer/brand.mjs';
import electron from 'electron';
import { installerName } from '../src/official/updates.mjs';
import { publicKeyPem } from './release-windows.mjs';
import { stageApplicationUpdate, publishBuildFiles } from './installer/application-update.mjs';
import { withInstallerProgress } from './windows-installer-progress.mjs';
import { verifyStagedModules } from './build-typescript.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { productName, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const branding = 'assets/branding/workpai';
const icon = join(root, branding, 'WorkPai-App.ico');
const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const thin = process.argv.includes('--thin');
const output = thin ? resolve(root, 'dist', 'installer', 'online') : resolve(root, 'dist', 'installer');
const appPackageUrl = process.env.WORKPAI_INSTALL_PACKAGE_URL;
const officeRuntimeSource = process.env.DSH_PRIMARY_RUNTIME;
const upstream = thin && !appPackageUrl;
const cache = join(process.env.LOCALAPPDATA || homedir(), 'workpai', 'build-cache');
const nodeVersion = 'v24.22.3';
const nodeRelease = `node-${nodeVersion}-win-x64`;
const nodeArchiveHash = 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f';
const harnessRevision = '22a53e17f6b4c38096bfa655da76c46f2f9887b3';
const noticesUrl = `https://api.github.com/repos/deepseek-ai/deepseek-harness/contents/THIRD_PARTY_NOTICES.md?ref=${harnessRevision}`;
const noticesHash = 'bfec7ef19267a374b551bdc66cdc8797d3eb8f887a1d75b91c4887657d55ed50';
const runtimeFiles = [
  'scripts/installer/licenses/GPL-3.0-LICENSE.txt', 'scripts/installer/licenses/LGPL-3.0-LICENSE.txt',
  'package.json', 'package-lock.json', 'LICENSE', 'TRADEMARKS.md', 'THIRD_PARTY_NOTICES.md',
  ...['WorkPai-App.png', 'WorkPai-App.ico', 'WorkPai-Light.svg', 'WorkPai-Dark.svg', 'WorkPai-Small.svg'].map(file => join(branding, file)),
  'src/main.mjs', 'src/official', 'config/harness/official.patch.yml', 'plugins', 'skill-market',
];

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${basename(command)} exited with code ${result.status}`);
}

async function download(url, headers) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

async function verifiedDownload(file, url, sha256, headers) {
  const cached = await readFile(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const bytes = cached ?? await download(url, headers);
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error(`The downloaded resource failed SHA-256 verification: ${file}`);
  }
  if (!cached) await writeFile(file, bytes);
  return bytes;
}

async function stageNode(directory, temporary) {
  const archive = join(cache, `${nodeRelease}.zip`);
  await verifiedDownload(archive, `https://nodejs.org/dist/${nodeVersion}/${nodeRelease}.zip`, nodeArchiveHash);
  run('tar.exe', ['-xf', archive, '-C', temporary, `${nodeRelease}/node.exe`, `${nodeRelease}/LICENSE`], root);
  await rename(join(temporary, nodeRelease), directory);
}

function copyRuntimeItem(source) {
  return !/(?:^|[\\/])(?:node_modules|test|lib-test|typed|\.build-[^\\/]+)(?:[\\/]|$)/.test(source.slice(root.length))
    && !/^tsconfig(?:\..+)?\.json$/.test(basename(source))
    && !/\.test\.[cm]?js$/.test(source) && !source.endsWith('.map');
}

async function pruneDevelopmentFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (directory.endsWith(join('node-pty', 'prebuilds')) && entry.name !== 'win32-x64') {
        await rm(path, { recursive: true });
      } else {
        await pruneDevelopmentFiles(path);
      }
    } else if (/(?:\.d\.[cm]?ts|\.pdb|\.(?:[cm]?js|css|[cm]?ts)\.map)$/i.test(entry.name)) {
      await rm(path);
    }
  }
}

async function stageApp(directory) {
  await mkdir(directory, { recursive: true });
  const key = process.env.WORKPAI_UPDATE_PUBLIC_KEY;
  if (key) await writeFile(join(directory, 'update-public.pem'), await publicKeyPem(key));
  for (const item of runtimeFiles) {
    const target = join(directory, item);
    await mkdir(dirname(target), { recursive: true });
    await cp(join(root, item), target, { recursive: true, filter: copyRuntimeItem });
  }
  await verifyStagedModules(root, directory);
  console.log('Installing the locked production dependency tree in the staging directory.');
  // npm 11 serializes the parent allow-scripts option even though npm ci rejects it locally.
  const npmEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'npm_config_allow_scripts'));
  run(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], directory, npmEnv);
  const modules = join(directory, 'node_modules');
  const voice = join(modules, 'voice');
  // npm creates an absolute workspace junction on Windows. The installer must relocate it.
  await rm(voice);
  await cp(join(directory, 'plugins', 'voice'), voice, { recursive: true });
  await rm(join(directory, 'plugins', 'voice'), { recursive: true });
  const onnx = join(modules, 'onnxruntime-node', 'bin', 'napi-v6');
  // These fixed paths belong to npm ci's disposable staging directory.
  for (const path of ['linux', 'darwin', 'win32/arm64']) await rm(join(onnx, path), { recursive: true, force: true });
  await pruneDevelopmentFiles(modules);
  const notices = await verifiedDownload(join(cache, `DeepSeek-Harness-${harnessRevision}-THIRD_PARTY_NOTICES.md`),
    noticesUrl, noticesHash, { Accept: 'application/vnd.github.raw+json' });
  await writeFile(join(directory, 'DeepSeek-Harness-THIRD_PARTY_NOTICES.md'), notices);
}

async function checkZodLayout() {
  const { packages } = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  const shared = packages['node_modules/zod'];
  const duplicate = shared?.integrity && Object.entries(packages).find(([path, entry]) =>
    path.endsWith('/node_modules/zod') && entry.integrity === shared.integrity && !entry.dev);
  if (duplicate) throw new Error(`Duplicate production Zod in package-lock.json: ${duplicate[0]}. Deduplicate before packaging.`);
  return packages;
}

async function matchesArchiveHash(path, dependency) {
  const hash = createHash(dependency.algorithm === 'SHA2-256' ? 'sha256' : 'sha512');
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex') === dependency.hash;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function verifyMirror(dependency, temporary) {
  const verified = join(cache, `mirror-${dependency.hash}`);
  if (await matchesArchiveHash(verified, dependency)) return true;
  const candidate = join(temporary, dependency.file);
  try {
    await execFileAsync('curl.exe', ['--fail', '--location', '--silent', '--show-error',
      '--connect-timeout', '15', '--max-time', '180', '--output', candidate, dependency.url]);
  } catch (error) {
    if (typeof error.code === 'number') return false;
    throw error;
  }
  if (!await matchesArchiveHash(candidate, dependency)) return false;
  await rename(candidate, verified);
  return true;
}

async function stageElectron(directory) {
  await cp(dirname(electron), directory, {
    recursive: true,
    filter: path => basename(dirname(path)) !== 'locales' || /^(?:en-US|en-GB|zh-CN|zh-TW)\.pak$/.test(basename(path)),
  });
  const executable = join(directory, `${productName}.exe`);
  await rename(join(directory, basename(electron)), executable);
  await rm(join(directory, 'resources', 'default_app.asar'), { force: true });
  return executable;
}

async function treeSize(directory) {
  let size = 0;
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) size += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return size;
}

async function stageUpstreamPackages(directory, packages, temporary) {
  const electronVersion = packages['node_modules/electron'].version;
  const electronArchive = `electron-v${electronVersion}-win32-x64.zip`;
  const electronPackage = dirname(require.resolve('electron'));
  const checksums = JSON.parse(await readFile(join(electronPackage, 'checksums.json'), 'utf8'));
  const candidates = [
    { name: 'Electron', file: 'electron.zip', hash: checksums[electronArchive], algorithm: 'SHA2-256',
      url: `https://npmmirror.com/mirrors/electron/v${electronVersion}/${electronArchive}`,
      destination: '', requiredFile: 'electron.exe', renameTo: `${productName}.exe` },
    { name: 'Node.js', file: 'node.zip', hash: nodeArchiveHash, algorithm: 'SHA2-256',
      url: `https://npmmirror.com/mirrors/node/${nodeVersion}/${nodeRelease}.zip`, destination: 'resources/node',
      strip: 1, entries: [`${nodeRelease}/node.exe`, `${nodeRelease}/LICENSE`], requiredFile: 'node.exe' },
  ];
  for (const [name, packageName, subtree, requiredFile] of [
    ['WorkPai Worker', '@anthropic-ai/claude-agent-sdk-win32-x64', '', 'claude.exe'],
    ['LibreOffice', '@deepseek-ai/libreoffice-kit-win32-x64', '', 'package.json'],
    ['LibreOffice WASM', '@deepseek-ai/libreoffice-kit-wasm', '', 'package.json'],
    ['ONNX Runtime', 'onnxruntime-node', 'bin/napi-v6/win32/x64', 'bin/napi-v6/win32/x64/onnxruntime_binding.node'],
  ]) {
    const location = `node_modules/${packageName}`;
    const { resolved, integrity } = packages[location];
    if (!resolved.startsWith('https://registry.npmjs.org/') || !integrity.startsWith('sha512-')) {
      throw new Error(`Expected a verified npm release for ${packageName}.`);
    }
    candidates.push({ name, url: resolved.replace('https://registry.npmjs.org/', 'https://registry.npmmirror.com/'),
      file: `dependency-${candidates.length}.tgz`,
      hash: Buffer.from(integrity.slice(7), 'base64').toString('hex'), algorithm: 'SHA2-512',
      destination: `resources/app/${location}`, strip: 1, entries: subtree ? [`package/${subtree}`] : [],
      requiredFile, stagedPath: join(directory, 'resources', 'app', location, subtree) });
  }
  const available = await Promise.all(candidates.map(dependency => verifyMirror(dependency, temporary)));
  const downloads = [];
  let executable;
  for (const [index, dependency] of candidates.entries()) {
    if (available[index]) {
      if (dependency.stagedPath) {
        dependency.unpackedBytes = await treeSize(dependency.stagedPath);
        await rm(dependency.stagedPath, { recursive: true });
      } else if (dependency.renameTo) {
        dependency.unpackedBytes = await treeSize(dirname(electron));
      } else {
        dependency.unpackedBytes = (await stat(process.execPath)).size;
      }
      downloads.push(dependency);
    } else {
      console.log(`Including ${dependency.name} in the installer because its mirror could not be verified.`);
      if (dependency.renameTo) executable = await stageElectron(directory);
      if (dependency.file === 'node.zip') await stageNode(join(directory, dependency.destination), temporary);
    }
  }
  return { downloads, executable };
}

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Use Windows x64 to package WorkPai.');
if (!process.env.npm_execpath) throw new Error('Run npm run package:win.');
if (thin && appPackageUrl && !/^https?:\/\/[a-z\d][a-z\d.:-]*\/[a-z\d._/-]+\.7z$/i.test(appPackageUrl)) {
  throw new Error('Set WORKPAI_INSTALL_PACKAGE_URL to the full HTTP(S) URL of the versioned .7z archive.');
}
const packages = await checkZodLayout();
await stat(electron);
await mkdir(output, { recursive: true });
await mkdir(cache, { recursive: true });
// NSIS runs a temporary installer to produce its uninstaller on Windows.
// Keep this work on the system volume and only publish a complete artifact.
const temporary = await mkdtemp(join(cache, 'stage-'));
try {
  const prepackaged = join(temporary, 'win-unpacked');
  const runtimeDirectory = thin ? prepackaged : join(prepackaged, 'r', version);
  const resources = join(runtimeDirectory, 'resources');
  let executable;
  if (!upstream) {
    executable = await stageElectron(runtimeDirectory);
    await stageNode(join(resources, 'node'), temporary);
  }
  await stageApp(join(resources, 'app'));
  if (officeRuntimeSource) {
    const source = resolve(officeRuntimeSource);
    const runtime = await resolvePrimaryRuntime(source);
    await execFileAsync(runtime.python, ['-I', '-c', 'import docx, pptx, openpyxl, pandas'], { windowsHide: true });
    const destination = join(resources, 'primary-runtime');
    await copyPrimaryRuntime(source, destination, await readPrimaryRuntime(source));
    const staged = await resolvePrimaryRuntime(destination);
    await execFileAsync(staged.python, ['-I', '-c', 'import docx, pptx, openpyxl, pandas'], { windowsHide: true });
  }
  let downloads = [];
  if (upstream) ({ downloads, executable } = await stageUpstreamPackages(prepackaged, packages, temporary));
  if (executable) await stampExecutable(executable, icon, productName, version);
  if (downloads.some(item => item.renameTo)) {
    // The verified Node runtime applies the same resources after the mirror archives have been unpacked.
    const { outputFiles } = await bundle({
      entryPoints: [join(root, 'scripts/installer/brand-mirror.mjs')],
      alias: { resedit: require.resolve('resedit') },
      write: false, platform: 'node', bundle: true, format: 'cjs',
      banner: { js: (await Promise.all(['resedit', 'pe-library'].map(async name =>
        '/* ' + await readFile(join(root, 'node_modules', name, 'LICENSE'), 'utf8') + ' */'))).join('\n') },
    });
    await writeFile(join(resources, 'app', 'brand.cjs'), outputFiles[0].contents);
  }
  const update = !thin && await stageApplicationUpdate({ resources, temporary, version, icon, nodeArchiveHash, office: Boolean(officeRuntimeSource) });
  const hosted = thin && !upstream;
  const onlineInstaller = `${productName}-Online-Setup-${version}-x64.exe`;

  const installerOptions = {
    oneClick: false,
    // Keep both scopes for upgrades. New installs use the current user's profile.
    perMachine: false,
    selectPerMachineByDefault: false,
    allowToChangeInstallationDirectory: true,
    // Offline updates use WorkPaiUpdater in the active slot. The generic
    // electron-updater helper assumes resources/ beside the root executable.
    packElevateHelper: thin,
    differentialPackage: false,
    deleteAppDataOnUninstall: false,
    runAfterFinish: true,
    createDesktopShortcut: true,
    installerIcon: icon,
    uninstallerIcon: icon,
  };
  const artifacts = await withInstallerProgress(join(temporary, 'nsis-templates'), prepackaged, () => build({
    projectDir: root,
    prepackaged,
    targets: Platform.WINDOWS.createTarget([hosted ? 'nsis-web' : 'nsis'], Arch.x64),
    publish: 'never',
    config: {
      appId: 'com.workpai.desktop',
      productName,
      artifactName: upstream ? onlineInstaller : installerName(version),
      directories: { output: join(temporary, 'installer') },
      compression: 'maximum',
      win: { icon, signAndEditExecutable: false },
      ...(hosted ? { nsisWeb: {
        ...installerOptions,
        artifactName: onlineInstaller,
        appPackageUrl,
      } } : { nsis: installerOptions }),
    },
  }), { thin: hosted, downloads, icon });
  const setup = artifacts.find(path => path.endsWith('.exe'));
  const payload = hosted && artifacts.find(path => path.endsWith('.nsis.7z'));
  if (!setup || (hosted && !payload)) throw new Error('Windows installer artifacts are incomplete.');
  if (thin && (await stat(setup)).size >= 100_000_000) throw new Error('The online setup must be smaller than 100 MB.');
  if (update) await publishBuildFiles(output, temporary, setup, update);
  for (const artifact of hosted ? [payload, setup] : [setup]) {
    const target = join(output, basename(artifact));
    await cp(artifact, target);
    const size = (await stat(target)).size;
    console.log(`${target} (${(size / 1024 ** 2).toFixed(1)} MiB)`);
  }
} finally {
  if (dirname(temporary) !== cache || !basename(temporary).startsWith('stage-')) throw new Error(`Invalid staging directory: ${temporary}`);
  await rm(temporary, { recursive: true, force: true, maxRetries: 4 });
}
