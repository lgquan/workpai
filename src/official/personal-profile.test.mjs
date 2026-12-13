import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPersonalProfile } from './personal-profile.mjs';

const route = '/api/personal-profile';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jp1sAAAAASUVORK5CYII=', 'base64');

test('profile edits retain prior uploads and permanently delete only historical avatars', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-profile-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  let profile = await createPersonalProfile(root);
  const call = (method = 'GET', path = route, body) =>
    profile.handle(new Request('http://localhost' + path, { method, body }), path);
  const form = (nickname, file) => {
    const body = new FormData();
    if (nickname !== undefined) body.set('nickname', nickname);
    if (file) body.set('avatar', new Blob([file], { type: 'image/png' }), 'avatar.png');
    return body;
  };
  assert.deepEqual(await (await call()).json(), { nickname: '', avatarId: null, avatars: [] });
  assert.equal(profile.prompt(), '');
  assert.equal((await call('PUT', route, form('无法保存', 'not an image'))).status, 415);
  assert.equal(profile.nickname, '');

  const first = await (await call('PUT', route, form(' 林乔 ', png))).json();
  const { id, url } = first.avatars[0];
  const second = await (await call('PUT', route, form(undefined, png))).json();
  assert.equal(second.nickname, '林乔');
  assert.notEqual(second.avatarId, id);
  assert.equal(second.avatars.length, 2);
  const other = second.avatars.find(avatar => avatar.id !== id);
  const restore = call('PUT', url);
  const deleteRestored = call('DELETE', url);
  assert.equal((await (await restore).json()).avatarId, id);
  assert.equal((await deleteRestored).status, 409);
  assert.equal((await call('DELETE', other.url)).status, 200);
  assert.equal((await call('GET', other.url)).status, 404);
  const images = join(root, 'personal-profile', 'avatars');
  assert.deepEqual(await readdir(images), [id]);
  assert.deepEqual(await readFile(join(images, id)), png);

  await profile.close();
  profile = await createPersonalProfile(root);
  assert.equal((await (await call()).json()).avatarId, id);
  assert.equal(profile.nickname, '林乔');
  assert.match(profile.prompt(), /^用户在 WorkPai 中的昵称是 "林乔"。/u);
  const avatarResponse = await call('GET', url);
  assert.equal(avatarResponse.headers.get('content-type'), 'image/png');
  assert.equal(avatarResponse.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await avatarResponse.arrayBuffer()), png);
  await call('PUT', route, form(''));
  assert.equal(profile.prompt(), '');
});
