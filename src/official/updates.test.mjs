import { strict as assert } from 'node:assert';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { desktopSettings } from './desktop-settings.mjs';
import { checkRelease, compareVersions, downloadRelease, installerName, manifestName, runtimeName, signedContent, sourceOrder, updateContent, updateName } from './updates.mjs';
import { prepareRelease, publishRelease, publicKeyPem } from '../../scripts/release-windows.mjs';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const bytes = Buffer.from('sample installer content');
const version = '0.10.0';
const digest = data => createHash('sha256').update(data).digest('hex');
const signal = new AbortController().signal;
const check = { version: '0.9.9', order: ['gitcode', 'github'], key: publicKey, signal };
const release = { version, size: bytes.length, hash: digest(bytes), mirrors: check.order.map(source => ({ source, tag: `v${version}` })) };

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'workpai-release-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  return directory;
}

function manifest(data = release) {
  return { ...data, signature: sign(null, signedContent(data), privateKey).toString('base64') };
}

function response(url) {
  if (url === siteManifest) return new Response(null, { status: 404 });
  if (url.endsWith('latest')) return Response.json({ tag_name: `v${version}`, body: 'Test' });
  if (url.endsWith(manifestName)) return Response.json(manifest());
  return new Response(bytes);
}

const siteManifest = 'https://workpai.space/workpai-win-x64.json';

test('Signed website metadata works independently, with fixed download hosts and strict versions', async () => {
  const urls = [];
  const request = url => {
    urls.push(url);
    if (url !== siteManifest) throw new Error('offline');
    return Response.json({ ...manifest(), url: 'https://example.invalid/other.exe' });
  };
  const result = await checkRelease({ ...check, request });
  assert.deepEqual(urls, [siteManifest]);
  assert.deepEqual(result.mirrors, release.mirrors);
  assert.equal(result.hash, release.hash);
  assert.equal(await checkRelease({ ...check, version, request: response }), null);
  await assert.rejects(checkRelease({ ...check, request, key: undefined }));
});

test('Missing, invalid and lagging website metadata fall back to verified platform releases', async () => {
  for (const site of [new Response(null, { status: 404 }), Response.json({ ...manifest(), hash: digest('tampered') }),
    Response.json(manifest({ ...release, version: check.version }))]) {
    const urls = [];
    const result = await checkRelease({ ...check, request(url) {
      urls.push(url);
      return url === siteManifest ? site : response(url);
    } });
    assert.equal(urls[0], siteManifest);
    assert.ok(urls.some(url => url.endsWith('/latest')));
    assert.equal(result.version, version);
  }
});

test('Rate limited latest API backs off while a tag from the other API enables direct manifest lookup', async () => {
  let limited = 0;
  const request = url => {
    if (url === siteManifest) return new Response(null, { status: 404 });
    if (url.includes('gitcode') && url.endsWith('/latest')) {
      limited++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
    }
    if (url.includes('github') && url.endsWith(manifestName)) throw new DOMException('Slow', 'TimeoutError');
    return response(url);
  };
  for (let i = 0; i < 2; i++) {
    const result = await checkRelease({ ...check, request });
    assert.equal(result.source, 'gitcode');
    assert.equal(result.hash, release.hash);
  }
  assert.equal(limited, 1);
});

test('Retry a transient manifest failure once, preserve cancellation and reject an unverifiable newer release', async () => {
  let attempts = 0;
  const request = url => {
    if (url === siteManifest) return new Response(null, { status: 404 });
    if (url.endsWith(manifestName) && ++attempts === 1) throw new DOMException('Slow', 'TimeoutError');
    return response(url);
  };
  assert.equal((await checkRelease({ ...check, order: ['github'], request })).version, version);
  assert.equal(attempts, 2);
  await assert.rejects(checkRelease({ ...check, signal: AbortSignal.abort(), request }), { name: 'AbortError' });
  await assert.rejects(checkRelease({ ...check, request: url => {
    if (url === siteManifest || url.endsWith(manifestName)) return Response.json({ ...manifest(), size: 1 });
    if (url.includes('gitcode')) return Response.json({ tag_name: 'v' + check.version });
    return response(url);
  } }));
});

test('System language preference, numeric version ordering and stable-only checks', async () => {
  for (const language of ['zh-CN', 'zh-Hans-CN', 'zh-SG', 'zh']) assert.deepEqual(sourceOrder(language), check.order);
  for (const language of ['en-US', 'zh-Hant-TW', 'ja-JP']) assert.deepEqual(sourceOrder(language), ['github', 'gitcode']);
  assert.ok(compareVersions(version, check.version) > 0);
  assert.equal((await checkRelease({ ...check, request: response })).source, 'gitcode');
  assert.equal(await checkRelease({ ...check, version, request: response }), null);
  for (const tag_name of ['v0.11.0-beta.1', 'v0.11.0/path']) {
    await assert.rejects(checkRelease({ ...check, request: () => Response.json({ tag_name }) }));
  }
  for (const reply of [new Response(null, { status: 503 }), Response.json({ tag_name: 'v0.9.0' }),
    Response.json({ tag_name: 'v0.11.0', prerelease: true })]) {
    const result = await checkRelease({ ...check, request: url => url.includes('gitcode') ? reply : response(url) });
    assert.equal(result.source, 'github');
    assert.equal(result.mirrors.length, 1);
  }
});

test('Confirm empty release lists on both mirrors without hiding outages or missing manifests', async () => {
  const empty = url => url.endsWith('/latest')
    ? new Response(null, { status: url.includes('gitcode') ? 400 : 404 }) : Response.json([]);
  assert.equal(await checkRelease({ ...check, request: empty }), null);
  await assert.rejects(checkRelease({ ...check, request: url => url.includes('github') ? new Response(null, { status: 503 }) : empty(url) }));
  await assert.rejects(checkRelease({ ...check, request: url => url.endsWith('/latest') ? response(url) : new Response(null, { status: 404 }) }));
  assert.equal((await checkRelease({ ...check, request: url => url.includes('github') ? response(url) : empty(url) })).source, 'github');
});

test('Reject altered signatures and two different signed builds for one version', async () => {
  const other = { ...release, hash: digest('other') };
  await assert.rejects(checkRelease({ ...check, request: url => url.endsWith(manifestName)
    ? Response.json({ ...manifest(), hash: other.hash }) : response(url) }));
  await assert.rejects(checkRelease({ ...check, request: url => url.includes('github') && url.endsWith(manifestName)
    ? Response.json(manifest(other)) : response(url) }), /mismatch/);
});

test('Resume a partial transfer on the second mirror and handle servers that ignore Range', async t => {
  for (const range of [true, false]) {
    const directory = await temporary(t);
    const progress = [];
    const file = await downloadRelease({ directory, signal, release, progress: (...args) => progress.push(args), request(url, options) {
      const asset = 'releases/download/v' + version + '/' + installerName(version);
      if (url.includes('gitcode')) {
        assert.equal(url, `https://gitcode.com/flowing-spring/workpai/${asset}`);
        return new Response(bytes.subarray(0, 4));
      }
      assert.equal(url, `https://github.com/lgquan/workpai/${asset}`);
      assert.equal(options.headers.Range, 'bytes=4-');
      if (!range) return new Response(bytes);
      return new Response(bytes.subarray(4), { status: 206, headers: { 'content-range': `bytes 4-${bytes.length - 1}/${bytes.length}` } });
    } });
    assert.deepEqual(await readFile(file), bytes);
    assert.deepEqual(progress.at(-1), [bytes.length, 'github']);
  }
});

test('Cancel, retry and reject corrupt installer bytes', async t => {
  const directory = await temporary(t);
  const controller = new AbortController();
  const options = { directory, release, signal, progress() {} };
  await assert.rejects(downloadRelease({ ...options, signal: controller.signal, request: response,
    progress() { controller.abort(); } }), { name: 'AbortError' });
  await assert.rejects(downloadRelease({ ...options, request: () => new Response(Buffer.alloc(bytes.length)) }), /hash/);
  const file = join(directory, installerName(version));
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  await assert.rejects(readFile(file + '.part'), { code: 'ENOENT' });
  assert.equal(await downloadRelease({ ...options, request: response }), file);
});

function desktop(t, dataRoot, overrides = {}) {
  let launchItems = [];
  const settings = desktopSettings({ dataRoot, windows: true, key: publicKey, request: response, notify() {},
    app: { getVersion: () => check.version, getPreferredSystemLanguages: () => ['en-US'], isPackaged: true,
      getLoginItemSettings: ({ path }) => {
        assert.equal(path, overrides.installRoot ? join(overrides.installRoot, 'WorkPai.exe') : process.execPath);
        return { openAtLogin: false, launchItems };
      },
      setLoginItemSettings(options) {
        assert.deepEqual(options.args, ['--workpai-login']);
        assert.equal(options.name, 'WorkPai');
        assert.equal(options.path, overrides.installRoot ? join(overrides.installRoot, 'WorkPai.exe') : process.execPath);
        launchItems = options.openAtLogin
          ? [{ name: options.name, scope: 'user', path: options.path, args: [], enabled: true }]
          : [];
      } }, ...overrides });
  t.after(() => settings.close());
  return settings;
}

async function settle(settings, action) {
  let state = await settings.command(action);
  for (let i = 0; i < 250 && ['checking', 'downloading', 'preparing', 'verifying'].includes(state.phase); i++) {
    await wait(10);
    state = await settings.command('read');
  }
  return state.phase;
}

test('Windows checks after 30s and every 6h, defers metered downloads and ignores obsolete switches', async t => {
  const directory = await temporary(t);
  await writeFile(join(directory, 'desktop-settings.json'), JSON.stringify({ autoCheck: false, autoDownload: false }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let checks = 0;
  const settings = desktop(t, directory, { metered: async () => { checks++; return true; } });
  const initial = await settings.command('locale', 'zh-CN');
  assert.equal('autoCheck' in initial || 'autoDownload' in initial, false);
  t.mock.timers.tick(29_999);
  assert.equal((await settings.command('read')).phase, 'idle');
  t.mock.timers.tick(1);
  assert.equal(await settle(settings, 'read'), 'metered');
  assert.equal(settings.updateAvailable, true);
  t.mock.timers.tick(6 * 3_600_000 - 1);
  assert.equal((await settings.command('read')).phase, 'metered');
  assert.equal(checks, 1);
  t.mock.timers.tick(1);
  assert.equal(await settle(settings, 'read'), 'metered');
  assert.equal(checks, 2);
  assert.equal(await settle(settings, 'download'), 'ready');
});

test('Manual update checks retain availability across retries until the current version is confirmed', async t => {
  const directory = await temporary(t);
  const changes = [];
  let request = response;
  const settings = desktop(t, directory, {
    key: undefined, request: url => request(url),
    onUpdateChange: available => changes.push(available),
  });
  assert.equal(settings.updateAvailable, false);
  assert.equal(await settle(settings, 'check'), 'available');
  assert.equal(settings.updateAvailable, true);
  request = () => new Response(null, { status: 503 });
  assert.equal((await settings.command('check')).phase, 'checking');
  assert.equal(settings.updateAvailable, true);
  assert.equal(await settle(settings, 'read'), 'checkError');
  assert.equal(settings.updateAvailable, true);
  assert.deepEqual(changes, [true]);
  request = () => Response.json({ tag_name: 'v' + check.version });
  assert.equal(await settle(settings, 'check'), 'current');
  assert.equal(settings.updateAvailable, false);
  assert.deepEqual(changes, [true, false]);
});

test('Update checks follow the OS language even with an opposite UI language and a saved legacy source', async t => {
  const directory = await temporary(t);
  const file = join(directory, 'desktop-settings.json');
  await writeFile(file, JSON.stringify({ source: 'github', tray: false }));
  let languages = ['zh-CN', 'en-US'];
  const settings = desktop(t, directory, {
    app: { getVersion: () => check.version, isPackaged: false,
      getPreferredSystemLanguages: () => languages, getSystemLocale: () => 'zh-CN' },
    open: (item, url) => url,
  });
  const state = await settings.command('locale', 'en');
  assert.equal(state.tray, false);
  assert.equal(await settle(settings, 'check'), 'available');
  assert.equal(await settings.command('open', 'releases'), 'https://gitcode.com/flowing-spring/workpai');
  languages = ['en-US', 'zh-CN'];
  await settings.command('locale', 'zh');
  assert.equal(await settle(settings, 'check'), 'available');
  assert.equal(await settings.command('open', 'releases'), 'https://github.com/lgquan/workpai');
  languages = [];
  assert.equal(await settle(settings, 'check'), 'available');
  assert.equal(await settings.command('open', 'releases'), 'https://gitcode.com/flowing-spring/workpai');
  await settings.command('set', 'quiet', false);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'source'), false);
});

test('Windows startup follows the named user entry even when openAtLogin disagrees', async t => {
  const directory = await temporary(t);
  const entry = { name: 'WorkPai', scope: 'user', path: process.execPath, enabled: false, args: [] };
  const launchItems = [entry, { ...entry, name: 'Other', enabled: true }, { ...entry, scope: 'machine', enabled: true }];
  const settings = desktop(t, directory, {
    app: { isPackaged: true, getVersion: () => check.version,
      getLoginItemSettings: () => ({ openAtLogin: true, launchItems }),
      setLoginItemSettings() {},
    },
  });
  assert.equal((await settings.command('read')).login, false);
  await assert.rejects(settings.command('set', 'login', true), /Windows login preference/);
  entry.enabled = true;
  assert.equal((await settings.command('read')).login, true);
  await assert.rejects(settings.command('set', 'login', false), /Windows login preference/);
});

test('Windows preferences and login registration, manual-only builds', async t => {
  const directory = await temporary(t);
  const settings = desktop(t, directory);
  assert.equal((await settings.command('set', 'login', true)).login, true);
  assert.equal((await settings.command('set', 'login', false)).login, false);
  await settings.command('set', 'quiet', false);
  await settings.command('set', 'tray', false);
  await assert.rejects(settings.command('set', 'source', 'github'));
  await assert.rejects(settings.command('set', 'other', true));
  settings.close();
  for (const overrides of [{ key: undefined }, { app: { getVersion: () => check.version, getPreferredSystemLanguages: () => ['en-US'], isPackaged: false } }]) {
    const manual = desktop(t, directory, overrides);
    const state = await manual.command('read');
    assert.equal(Object.hasOwn(state, 'source'), false);
    assert.equal(state.quiet || state.tray || state.canDownload, false);
    await assert.rejects(manual.command('set', 'autoDownload', true));
    assert.equal(await settle(manual, 'check'), 'available');
    assert.equal(await settle(manual, 'download'), 'available');
    assert.equal(await settle(manual, 'install'), 'available');
  }
});

test('Sign, auto-download, defer, handle busy state and recheck after confirmation', async t => {
  const directory = await temporary(t);
  const installer = join(directory, installerName(version));
  await writeFile(installer, bytes);
  const paths = { privateKey: join(directory, 'private.pem'), publicKey: join(directory, 'public.pem') };
  await writeFile(paths.privateKey, privateKey.export({ format: 'pem', type: 'pkcs8' }));
  await writeFile(paths.publicKey, publicKey.export({ format: 'pem', type: 'spki' }));
  await assert.rejects(publicKeyPem(paths.privateKey));
  const files = await prepareRelease({ version, directory, ...paths });
  assert.deepEqual(files.map(file => file.name), [`WorkPai-Setup-${version}-x64.exe`, 'workpai-win-x64.json']);
  const signed = await readFile(files[1].path);
  const downloaded = join(directory, 'updates', installerName(version));
  let confirm = false;
  let busy = true;
  let replace = false;
  let launches = 0;
  const settings = desktop(t, directory, { key: await publicKeyPem(paths.publicKey),
    request: url => url.endsWith(manifestName) ? new Response(signed) : response(url),
    async confirmInstall() {
      if (replace) await writeFile(downloaded, 'changed');
      return confirm;
    },
    async install(file) {
      assert.equal(file, downloaded);
      if (busy) return 'busy';
      launches++;
      return 'ready';
    } });
  await settings.command('locale', 'zh');
  assert.equal(await settle(settings, 'check'), 'ready');
  assert.equal(settings.updateAvailable, true);
  assert.equal(await settle(settings, 'install'), 'ready');
  assert.equal(settings.updateAvailable, true);
  confirm = true;
  assert.equal(await settle(settings, 'install'), 'busy');
  assert.equal(launches, 0);
  busy = false;
  assert.equal(await settle(settings, 'install'), 'ready');
  replace = true;
  assert.equal(await settle(settings, 'install'), 'downloadError');
  assert.equal(launches, 1);
});

test('A signed application update is unpacked before restart, verified again and can recover through the installer', async t => {
  const directory = await temporary(t);
  const raw = Buffer.from('sample application archive');
  const compressed = gzipSync(raw);
  const runtime = digest('components');
  const update = { version, runtime, hash: digest(compressed), size: compressed.length, rawSize: raw.length, rawHash: digest(raw) };
  update.signature = sign(null, updateContent(update), privateKey).toString('base64');
  const urls = [];
  const request = url => {
    urls.push(url);
    if (url.endsWith(manifestName)) return Response.json({ ...manifest(), update });
    if (url.endsWith(updateName(version))) return new Response(compressed);
    return response(url);
  };
  let staged;
  const restart = async file => { staged = file; return 'busy'; };
  const settings = desktop(t, directory, { runtime, restart, request });
  assert.equal(await settle(settings, 'check'), 'ready');
  assert.equal(urls.length, 2);
  assert.ok(urls[1].endsWith(updateName(version)));
  assert.equal((await settings.command('read')).quick, true);
  assert.equal(await settle(settings, 'install'), 'busy');
  assert.deepEqual(await readFile(staged), raw);
  await writeFile(staged, 'changed');
  assert.equal(await settle(settings, 'install'), 'downloadError');
  assert.equal(await settle(settings, 'full'), 'ready');
  assert.equal((await settings.command('read')).quick, false);
  assert.ok(urls.at(-1).endsWith(installerName(version)));
  const different = desktop(t, directory, { runtime: digest('different'), restart, request });
  assert.equal(await settle(different, 'check'), 'ready');
  assert.equal((await different.command('read')).quick, false);
  await writeFile(join(directory, 'updates', 'failed-version'), version);
  const rolledBack = desktop(t, directory, { runtime, restart, request });
  assert.equal(await settle(rolledBack, 'check'), 'rolledBack');
  assert.equal(await settle(rolledBack, 'full'), 'ready');
  update.rawHash = digest('bad archive');
  await assert.rejects(checkRelease({ ...check, request }));
});

test('Signed dual packages select the compatible path and bind the runtime tree to the release', async t => {
  const directory = await temporary(t);
  const raw = Buffer.from('sample archive');
  const compressed = gzipSync(raw);
  const runtime = digest('target');
  const update = { version, runtime, size: compressed.length, hash: digest(compressed), rawSize: raw.length, rawHash: digest(raw) };
  const bundle = { ...update, kind: 'runtime', treeHash: digest('contents') };
  const paths = { privateKey: join(directory, 'private.pem'), publicKey: join(directory, 'public.pem') };
  await writeFile(paths.privateKey, privateKey.export({ format: 'pem', type: 'pkcs8' }));
  await writeFile(paths.publicKey, publicKey.export({ format: 'pem', type: 'spki' }));
  await writeFile(join(directory, installerName(version)), bytes);
  await writeFile(join(directory, updateName(version)), compressed);
  await writeFile(join(directory, runtimeName(version)), compressed);
  await writeFile(join(directory, updateName(version) + '.json'), JSON.stringify({ installerHash: digest(bytes), update, bundle }));
  const files = await prepareRelease({ version, directory, ...paths, requireUpdate: true });
  assert.deepEqual(files.map(file => file.name), [installerName(version), updateName(version), runtimeName(version), manifestName]);
  const signed = JSON.parse(await readFile(files.at(-1).path));
  const request = url => {
    if (url.endsWith(manifestName)) return Response.json(signed);
    if (url.endsWith('.tar.gz')) return new Response(compressed);
    return response(url);
  };
  let prepared = 0;
  const options = { installRoot: directory, runtime: digest('old'), request,
    async prepare(root, archive, item) {
      assert.equal(root, directory);
      assert.equal(item.kind, 'runtime');
      assert.deepEqual(await readFile(archive), raw);
      prepared++;
    },
    async restart(file, item) { return item.kind === 'runtime' ? 'busy' : 'restarting'; } };
  const settings = desktop(t, directory, options);
  assert.equal((await settings.command('set', 'login', true)).login, true);
  assert.equal(await settle(settings, 'check'), 'ready');
  assert.equal(prepared, 1);
  assert.equal(await settle(settings, 'install'), 'busy');
  const light = desktop(t, directory, { ...options, runtime });
  assert.equal(await settle(light, 'check'), 'ready');
  assert.equal(await settle(light, 'install'), 'restarting');
  assert.equal(prepared, 1);
  const legacy = desktop(t, directory, { ...options, installRoot: undefined });
  assert.equal(await settle(legacy, 'check'), 'ready');
  assert.equal((await legacy.command('read')).quick, false);
  const fullDisk = desktop(t, directory, { ...options, prepare: async () => { throw Object.assign(new Error(), { code: 'ENOSPC' }); } });
  assert.equal(await settle(fullDisk, 'check'), 'spaceError');
  for (const change of [{ treeHash: digest('edited') }, { signature: signed.update.signature }, { kind: undefined }, { rawSize: 9 * 1024 ** 3 }]) {
    const bad = { ...signed, bundle: { ...signed.bundle, ...change } };
    await assert.rejects(checkRelease({ ...check, request: url => url.endsWith(manifestName) ? Response.json(bad) : response(url) }));
  }
  await writeFile(join(directory, runtimeName(version)), 'invalid');
  await assert.rejects(prepareRelease({ version, directory, ...paths, requireUpdate: true }), /runtime update/);
});

test('Resume staged releases after upload failure and publish only verified matching assets', async t => {
  const directory = await temporary(t);
  const files = [];
  for (const name of [installerName(version), updateName(version), runtimeName(version), manifestName]) {
    const path = join(directory, name);
    await writeFile(path, name);
    files.push({ name, path, size: name.length, hash: digest(name) });
  }
  const releases = {};
  let interrupt = true;
  const options = { version, notes: 'Example', files, tokens: { github: 'example', gitcode: 'example' },
    async request(url, { method, body, headers }) {
      const { hostname, searchParams, pathname } = new URL(url);
      const source = hostname.includes('github') ? 'github' : 'gitcode';
      const remote = releases[source];
      if (hostname.startsWith('uploads.')) {
        if (source === 'gitcode') {
          assert.equal(headers.authorization, undefined);
          if (interrupt) return new Response(null, { status: 503 });
        }
        const name = searchParams.get('name');
        remote.assets.push({ name, size: body.size, digest: `sha256:${digest(await body.text())}` });
        return new Response(null, { status: 201 });
      }
      const repository = source === 'github' ? 'lgquan/workpai' : 'flowing-spring/workpai';
      assert.ok(pathname.includes(`/repos/${repository}/releases`));
      if (searchParams.has('per_page')) return Response.json(remote ? [remote] : []);
      if (method === 'POST') {
        releases[source] = { ...JSON.parse(body), id: 1, assets: [] };
        return Response.json(releases[source]);
      }
      if (pathname.endsWith('/upload_url')) return Response.json({ url: 'https://uploads.example/?name=' + searchParams.get('file_name'), headers: {} });
      if (method === 'PATCH') Object.assign(remote, JSON.parse(body));
      if (!remote || (pathname.includes('/tags/') && remote.draft)) return new Response(null, { status: 404 });
      return Response.json(remote);
    } };
  await assert.rejects(publishRelease(options), /upload failed/);
  assert.equal(releases.github.draft, true);
  interrupt = false;
  await publishRelease(options);
  await publishRelease(options);
  assert.equal(releases.github.name, `WorkPai v${version}`);
  assert.equal(releases.gitcode.name, releases.github.name);
  assert.equal(releases.github.draft, false);
  assert.equal(releases.gitcode.release_status, 'latest');
  assert.deepEqual(releases.github.assets, releases.gitcode.assets);
  assert.equal(releases.github.assets.length, 4);
  releases.gitcode.assets[0].digest = 'changed';
  await assert.rejects(publishRelease(options), /Unverified/);
});
