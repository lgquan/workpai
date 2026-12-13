import { createHash, verify } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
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

export function signedContent({ version, size, hash }) {
  return Buffer.from(JSON.stringify({ file: installerName(version), version, size, hash }));
}

function assetUrl(source, tag, file) {
  return `${sources[source].web}/releases/download/${tag}/${file}`;
}

async function json(url, request, signal) {
  const response = await request(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) });
  if (!response.ok) throw new Error(`Release lookup failed (${response.status})`);
  return response.json();
}

async function latest(source, current, key, request, signal) {
  const endpoint = sources[source].api + '/releases';
  const response = await request(endpoint + '/latest', { signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) });
  if (!response.ok) {
    // Empty public repositories return different statuses. Confirm an empty list before treating either as current.
    if (response.status === (source === 'gitcode' ? 400 : 404)) {
      const releases = await json(endpoint, request, signal);
      if (Array.isArray(releases) && releases.length === 0) return null;
    }
    throw new Error(`Release lookup failed (${response.status})`);
  }
  const release = await response.json();
  const tag = release.tag_name;
  const version = tag?.replace(/^v/, '');
  if (release.draft || release.prerelease || release.release_status === 'pre' || !stable.test(version)) {
    throw new Error('Expected stable release');
  }
  const result = { version, source, tag, notes: String(release.body ?? '').slice(0, 3000) };
  if (!key || compareVersions(version, current) <= 0) return result;
  const manifest = await json(assetUrl(source, tag, manifestName), request, signal);
  const { size, hash, signature } = manifest;
  if (manifest.version !== version || !Number.isSafeInteger(size) || size <= 0 || size >= 2 ** 31 || !/^[a-f0-9]{64}$/.test(hash)
      || !verify(null, signedContent(manifest), key, Buffer.from(signature, 'base64'))) throw new Error('Invalid signed release');
  return { ...result, size, hash };
}

export async function checkRelease({ order, version, key, signal, request = fetch }) {
  const results = await Promise.allSettled(order.map(source => latest(source, version, key, request, signal)));
  signal.throwIfAborted();
  if (results.every(r => r.status === 'fulfilled' && r.value === null)) return null;
  const releases = results.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
  if (!releases.length) throw new Error('Release unavailable');
  releases.sort((a, b) => compareVersions(b.version, a.version));
  const best = releases[0];
  if (compareVersions(best.version, version) <= 0) return null;
  const mirrors = releases.filter(r => r.version === best.version);
  if (mirrors.some(r => r.hash !== best.hash || r.size !== best.size)) throw new Error('Release mismatch');
  return { ...best, mirrors: mirrors.map(r => ({ source: r.source, tag: r.tag })) };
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
  const name = installerName(release.version);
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
