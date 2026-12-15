import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, installerName, manifestName, runtimeName, sha256, signedContent, sources, updateContent, updateName, verifyUpdate } from '../src/official/updates.mjs';

export async function publicKeyPem(path) {
  const pem = await readFile(path, 'utf8');
  if (!pem.trimStart().startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('Expected a public key in SPKI PEM format');
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 public key');
  return key.export({ type: 'spki', format: 'pem' });
}

export async function prepareRelease({ directory, version, publicKey, privateKey, requireUpdate = false }) {
  compareVersions(version, '0.0.0');
  if (!publicKey || !privateKey) throw new Error('Set WORKPAI_UPDATE_PUBLIC_KEY and WORKPAI_UPDATE_PRIVATE_KEY to PEM file paths');
  const key = createPrivateKey(await readFile(privateKey));
  if (!createPublicKey(key).equals(createPublicKey(await publicKeyPem(publicKey)))) throw new Error('Mismatched signing keys');
  const name = installerName(version);
  const path = join(directory, name);
  const { size } = await stat(path);
  if (!size || size >= 2 ** 31) throw new Error('Invalid installer size');
  const hash = await sha256(path);
  const metadata = { version, size, hash };
  const signature = sign(null, signedContent(metadata), key).toString('base64');
  const assets = [{ name, path, size, hash }];
  const updatePath = join(directory, updateName(version));
  const sidecar = await readFile(updatePath + '.json', 'utf8').catch(error => {
    if (requireUpdate || error.code !== 'ENOENT') throw error;
  });
  if (sidecar) {
    const { installerHash, update, bundle } = JSON.parse(sidecar);
    if (installerHash !== hash || (await stat(updatePath)).size !== update.size || await sha256(updatePath) !== update.hash) {
      throw new Error('Build the Windows installer and application update together');
    }
    update.signature = sign(null, updateContent(update), key).toString('base64');
    verifyUpdate(update, createPublicKey(key), version, update.runtime);
    metadata.update = update;
    assets.push({ name: updateName(version), path: updatePath, size: update.size, hash: update.hash });
    if (bundle || requireUpdate) {
      const name = runtimeName(version);
      const path = join(directory, name);
      if (!bundle || (await stat(path)).size !== bundle.size || await sha256(path) !== bundle.hash) {
        throw new Error('Build the Windows runtime update with the installer');
      }
      bundle.signature = sign(null, updateContent(bundle), key).toString('base64');
      verifyUpdate(bundle, createPublicKey(key), version, update.runtime, 'runtime');
      metadata.bundle = bundle;
      assets.push({ name, path, size: bundle.size, hash: bundle.hash });
    }
  }
  const manifest = join(directory, manifestName);
  await writeFile(manifest, JSON.stringify({ ...metadata, signature }, null, 2) + '\n');
  return [
    ...assets,
    { name: manifestName, path: manifest, size: (await stat(manifest)).size, hash: await sha256(manifest) },
  ];
}

function matches(release, file) {
  const asset = release.assets.find(item => item.name === file.name);
  if (!asset) return false;
  if (asset.size !== file.size || asset.digest !== `sha256:${file.hash}`) throw new Error(`Unverified existing asset: ${file.name}`);
  return true;
}

async function stage(source, token, tag, body, files, request) {
  const github = source === 'github';
  const base = sources[source].api + '/releases';
  const authorization = `Bearer ${token}`;
  async function api(endpoint, method = 'GET', data, optional = false) {
    const response = await request(base + endpoint, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    if (optional && response.status === 404) return null;
    if (!response.ok) throw new Error(`${source} ${method} ${endpoint} failed (${response.status})`);
    return response.json();
  }
  const title = { name: `WorkPai ${tag}`, body };
  let release = await api(`/tags/${tag}`, 'GET', undefined, true);
  if (!release && github) {
    // GitHub's tag endpoint only returns published releases. A previous run may have created a draft.
    const recent = await api('?per_page=100');
    release = recent.find(item => item.draft && item.tag_name === tag);
  }
  if (!release) {
    release = await api('', 'POST', { ...title, tag_name: tag, target_commitish: 'main',
      ...(github ? { draft: true } : { release_status: 'pre' }) });
  }
  if (release.tag_name !== tag) throw new Error(`Unexpected ${source} release`);
  const staged = github ? release.draft : release.release_status === 'pre';
  const endpoint = github ? `/${release.id}` : `/${tag}`;
  for (const file of files) {
    if (matches(release, file)) continue;
    if (!staged) throw new Error(`Incomplete published release on ${source}`);
    const upload = github ? {
      url: `${base.replace('api.github.com', 'uploads.github.com')}${endpoint}/assets?name=${file.name}`,
      headers: { authorization, 'content-type': 'application/octet-stream' },
    } : await api(`/${tag}/upload_url?file_name=${file.name}`);
    if (new URL(upload.url).protocol !== 'https:') throw new Error('Expected HTTPS upload');
    const result = await request(upload.url, {
      method: github ? 'POST' : 'PUT', headers: upload.headers, redirect: 'error',
      body: await openAsBlob(file.path), signal: AbortSignal.timeout(3600000),
    });
    if (!result.ok) throw new Error(`${source} upload failed (${result.status})`);
    await result.body?.cancel();
  }
  if (!staged) return;
  const verified = await api(github ? endpoint : `/tags/${tag}`);
  if (verified.tag_name !== tag || !files.every(file => matches(verified, file))) throw new Error(`Incomplete assets on ${source}`);
  return () => api(endpoint, 'PATCH', { ...title, ...(github ? { draft: false, prerelease: false } : { release_status: 'latest' }) });
}

export async function publishRelease({ version, files, notes, tokens, request = fetch }) {
  if (!notes.trim() || !tokens.github || !tokens.gitcode) throw new Error('Provide release notes and both platform tokens');
  const publish = [];
  for (const source of Object.keys(sources)) {
    const finish = await stage(source, tokens[source], `v${version}`, notes, files, request);
    if (finish) publish.push(finish);
  }
  for (const finish of publish) await finish();
}

if (import.meta.main) {
  const [, , action, notesFile] = process.argv;
  if (action && (action !== '--publish' || !notesFile)) throw new Error('Usage: npm run release:win [-- --publish <notes.md>]');
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const directory = fileURLToPath(new URL('../dist/installer/', import.meta.url));
  const files = await prepareRelease({ directory, version, requireUpdate: true, publicKey: process.env.WORKPAI_UPDATE_PUBLIC_KEY,
    privateKey: process.env.WORKPAI_UPDATE_PRIVATE_KEY });
  for (const file of files) console.log(file.name, file.hash);
  if (action === '--publish') {
    await publishRelease({ version, files, notes: await readFile(notesFile, 'utf8'),
      tokens: { github: process.env.GITHUB_TOKEN, gitcode: process.env.GITCODE_TOKEN } });
    console.log(`Published WorkPai v${version} on GitHub and GitCode.`);
  }
}
