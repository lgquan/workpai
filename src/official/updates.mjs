import { createHash, verify } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync, readdirSync } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const githubRepository = 'lgquan/workpai';
const gitcodeRepository = 'flowing-spring/workpai';
export const sources = {
  github: { web: `https://github.com/${githubRepository}`, api: `https://api.github.com/repos/${githubRepository}` },
  gitcode: { web: `https://gitcode.com/${gitcodeRepository}`, api: `https://api.gitcode.com/api/v5/repos/${gitcodeRepository}` },
};
export const manifestName = 'workpai-win-x64.json';
export const installerName = version => `WorkPai-Setup-${version}-x64.exe`;
export const updateName = version => 'WorkPai-Update-' + version + '-x64.tar.gz';
export const runtimeName = version => 'WorkPai-Runtime-' + version + '-x64.tar.gz';
const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

export function sourceOrder(language) {
  return /^zh(?:[-_](?:CN|Hans|SG)\b|$)/i.test(language) ? ['gitcode', 'github'] : ['github', 'gitcode'];
}

export function compareVersions(a, b) {
  if (!stable.test(a) || !stable.test(b)) throw new Error('Invalid release version');
  const right = b.split('.');
  for (const [index, part] of a.split('.').entries()) {
    const diff = Number(part) - Number(right[index]);
    if (diff) return diff;
  }
  return 0;
}

export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Run only in the build process or the standalone installation helper, never on the UI thread.
export function runtimeDigest(directory) {
  const hash = createHash('sha256');
  function walk(relative) {
    const entries = readdirSync(join(directory, relative), { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const path = join(relative, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const data = readFileSync(join(directory, path));
        hash.update(path).update('\0').update(String(data.length)).update('\0').update(data);
      } else throw new Error('Unexpected runtime file type');
    }
  }
  walk('');
  return hash.digest('hex');
}

export function signedContent({ version, size, hash }) {
  return Buffer.from(JSON.stringify({ file: installerName(version), version, size, hash }));
}

// The installer signature stays readable by 0.1.4 and earlier clients.
export function updateContent({ version, runtime, size, hash, rawSize, rawHash, kind, treeHash }) {
  const file = kind === 'runtime' ? runtimeName(version) : updateName(version);
  return Buffer.from(JSON.stringify({ file, version, runtime, size, hash, rawSize, rawHash, treeHash }));
}

export function verifyUpdate(update, key, version, runtime, kind = undefined) {
  const complete = kind === 'runtime';
  const limit = complete ? 8 * 1024 ** 3 : 256 * 1024 ** 2;
  if (!update || (complete && (typeof update.treeHash !== 'string' || !/^[a-f0-9]{64}$/.test(update.treeHash))) ||
      update.kind !== kind || update.version !== version || !stable.test(version) || update.runtime !== runtime ||
      ![runtime, update.hash, update.rawHash].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) ||
      ![update.size, update.rawSize].every(n => Number.isSafeInteger(n) && n > 0 && n <= limit) ||
      update.size >= 2 ** 31 || typeof update.signature !== 'string' ||
      !verify(null, updateContent(update), key, Buffer.from(update.signature, 'base64'))) {
    throw new Error('Invalid signed application update');
  }
}

function assetUrl(source, tag, file) {
  return `${sources[source].web}/releases/download/${tag}/${file}`;
}

const websiteManifest = 'https://workpai.space/' + manifestName;
const rateLimits = new WeakMap();

function retryDelay(value) {
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(1000, ms) : 60_000;
}

async function json(url, request, signal, timeout = 6000) {
  signal.throwIfAborted();
  const limits = rateLimits.get(request) ?? new Map();
  rateLimits.set(request, limits);
  if (limits.get(url) > Date.now()) throw Object.assign(new Error('Rate limited'), { status: 429 });
  limits.delete(url);
  const response = await request(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), cache: 'no-store' });
  if (!response.ok) {
    if (response.status === 429) {
      limits.set(url, Date.now() + retryDelay(response.headers.get('retry-after')));
    }
    await response.body?.cancel();
    throw Object.assign(new Error('Release lookup failed (' + response.status + ')'), { status: response.status });
  }
  return response.json();
}

function verified(manifest, key, expected) {
  const { version, size, hash, signature } = manifest;
  if (typeof version !== 'string' || !stable.test(version) || (expected && version !== expected) ||
      !Number.isSafeInteger(size) || size <= 0 || size >= 2 ** 31 || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) ||
      typeof signature !== 'string' || !verify(null, signedContent(manifest), key, Buffer.from(signature, 'base64'))) {
    throw new Error('Invalid signed release');
  }
  const result = { version, size, hash };
  if (manifest.update) {
    verifyUpdate(manifest.update, key, version, manifest.update.runtime);
    result.update = manifest.update;
  }
  if (manifest.bundle) {
    verifyUpdate(manifest.bundle, key, version, result.update?.runtime ?? manifest.bundle.runtime, 'runtime');
    result.bundle = manifest.bundle;
  }
  return result;
}

async function latest(source, request, signal) {
  const endpoint = sources[source].api + '/releases';
  let release;
  try {
    release = await json(endpoint + '/latest', request, signal);
  } catch (error) {
    // Confirm empty repositories separately from outages.
    if (error.status === (source === 'gitcode' ? 400 : 404)) {
      const releases = await json(endpoint, request, signal);
      if (Array.isArray(releases) && releases.length === 0) return null;
    }
    throw error;
  }
  const tag = release.tag_name;
  const version = tag?.replace(/^v/, '');
  if (release.draft || release.prerelease || release.release_status === 'pre' || !stable.test(version)) {
    throw new Error('Expected stable release');
  }
  return { version, source, tag, notes: String(release.body ?? '').slice(0, 3000) };
}

function transient(error) {
  return error.name === 'TimeoutError' || error instanceof TypeError || error.status >= 500 || error.status === 408;
}

async function lookup(sources, load, signal) {
  const results = await Promise.allSettled(sources.map(load));
  signal.throwIfAborted();
  if (results.every(r => r.status === 'rejected')) {
    const indexes = results.flatMap((r, i) => transient(r.reason) ? [i] : []);
    const retries = await Promise.allSettled(indexes.map(i => load(sources[i])));
    signal.throwIfAborted();
    for (const [n, index] of indexes.entries()) results[index] = retries[n];
  }
  return results;
}

async function platformManifests(candidates, key, request, signal) {
  const load = async release => {
    const url = assetUrl(release.source, release.tag, manifestName);
    const manifest = await json(url, request, signal, 15_000);
    return { ...release, ...verified(manifest, key, release.version) };
  };
  const results = await lookup(candidates, load, signal);
  const valid = results.filter(r => r.status === 'fulfilled').map(r => r.value);
  if (!valid.length) throw new AggregateError(results.map(r => r.reason), 'Release unavailable');
  const [best] = valid;
  if (valid.some(r => r.hash !== best.hash || r.size !== best.size ||
    r.update?.hash !== best.update?.hash || r.bundle?.hash !== best.bundle?.hash)) throw new Error('Release mismatch');
  return valid;
}

export async function checkRelease({ order, version, key, signal, request = fetch }) {
  if (key) {
    try {
      const website = verified(await json(websiteManifest, request, signal, 3500), key);
      signal.throwIfAborted();
      if (compareVersions(website.version, version) > 0) {
        const tag = 'v' + website.version;
        const mirrors = order.map(source => ({ source, tag }));
        return { ...website, ...mirrors[0], notes: '', mirrors };
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  // A missing or lagging website must not hide a new release on either platform.
  const results = await lookup(order, source => latest(source, request, signal), signal);
  if (results.every(r => r.status === 'fulfilled' && r.value === null)) return null;
  const releases = results.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
  if (!releases.length) throw new AggregateError(results.map(r => r.reason), 'Release unavailable');
  releases.sort((a, b) => compareVersions(b.version, a.version));
  const best = releases[0];
  if (compareVersions(best.version, version) <= 0) return null;
  let mirrors = releases.filter(r => r.version === best.version);
  if (key) {
    // The latest API and public release assets have separate rate limits. Only try the exact stable tag.
    const candidates = order.flatMap((source, i) => {
      if (results[i].reason?.status === 429) return [{ ...best, source }];
      return mirrors.filter(r => r.source === source);
    });
    mirrors = await platformManifests(candidates, key, request, signal);
  }
  return { ...mirrors[0], mirrors: mirrors.map(({ source, tag }) => ({ source, tag })) };
}

async function fileSize(path) {
  try { return (await stat(path)).size; }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
}

async function transfer(url, part, release, signal, progress, request, hasFallback) {
  let received = await fileSize(part);
  if (received >= release.size) received = 0;
  const timeout = new AbortController();
  const activity = AbortSignal.any([signal, timeout.signal]);
  const timer = setTimeout(() => timeout.abort(), 15000);
  let start = Date.now();
  let checkpoint;
  try {
    const headers = received ? { Range: `bytes=${received}-` } : {};
    const response = await request(url, { headers, signal: activity });
    if (response.status === 200) received = 0;
    else if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${received}-${release.size - 1}/${release.size}`) {
      await response.body?.cancel();
      throw new Error('Unexpected download response');
    }
    checkpoint = received;
    await pipeline(response.body, async function* (stream) {
      for await (const chunk of stream) {
        timer.refresh();
        received += chunk.length;
        if (received > release.size) throw new Error('Download too large');
        if (Date.now() - start > 30000) {
          if (hasFallback && received - checkpoint < 1024 * 1024) throw new Error('Slow download');
          checkpoint = received;
          start = Date.now();
        }
        progress(received);
        yield chunk;
      }
    }, createWriteStream(part, { flags: received ? 'a' : 'w' }), { signal: activity });
  } finally { clearTimeout(timer); }
}

export async function downloadRelease({ release, directory, signal, request = fetch, progress }) {
  await mkdir(directory, { recursive: true });
  const name = release.kind === 'runtime' ? runtimeName(release.version)
    : release.application ? updateName(release.version) : installerName(release.version);
  const file = join(directory, name);
  const part = `${file}.part`;
  if (await fileSize(file) === release.size && await sha256(file) === release.hash) return file;
  for (const [index, { source, tag }] of release.mirrors.entries()) {
    const hasFallback = index < release.mirrors.length - 1;
    signal.throwIfAborted();
    try {
      await transfer(assetUrl(source, tag, name), part, release, signal, n => progress(n, source), request, hasFallback);
      if (await fileSize(part) !== release.size) throw new Error('Incomplete file');
      if (await sha256(part) !== release.hash) {
        await rm(part, { force: true });
        throw new Error('Invalid hash');
      }
      signal.throwIfAborted();
      await rename(part, file);
      return file;
    } catch (error) {
      signal.throwIfAborted();
      if (!hasFallback) throw error;
    }
  }
  throw new Error('No matching release');
}
