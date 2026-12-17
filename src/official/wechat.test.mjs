import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { createWechatApi, trustedWechatOrigin, WechatApiError } from './wechat-api.mjs';
import { createWechatBridge } from './wechat.mjs';
import { decodeWechatAudio } from './wechat-audio.mjs';

async function until(read) {
  for (let i = 0; i < 250; i++) {
    const result = await read();
    if (result) return result;
    await wait(10);
  }
  assert.fail('Timed out waiting for the WeChat bridge');
}

test('encodes the WeChat login and message protocol without following external redirects', async () => {
  const calls = [];
  const api = createWechatApi(async (url, options) => {
    calls.push({ url, options });
    if (url.includes('get_bot_qrcode')) return Response.json({ qrcode: 'scan-id', qrcode_img_content: 'https://example.test/scan' });
    if (url.endsWith('getupdates')) return new Response('{"msgs":[{"message_id":9007199254740993123}]}');
    return Response.json({ ret: 0 });
  });
  const origin = 'https://ilinkai.weixin.qq.com';
  const qr = await api.startQr();
  assert.equal(qr.code, 'scan-id');
  assert.match(qr.image, /^data:image\/png;base64,/u);
  assert.equal((await api.updates({ origin, token: 'test-token', cursor: '' })).msgs[0].message_id, '9007199254740993123');
  await api.send({ origin, token: 'test-token', userId: 'owner' }, { clientId: 'reply-1', contextToken: 'context', text: 'Marina' });
  assert.equal(calls[2].options.redirect, 'error');
  assert.equal(calls[2].options.headers.Authorization, 'Bearer test-token');
  assert.equal(JSON.parse(calls[2].options.body).msg.context_token, 'context');
  assert.throws(() => trustedWechatOrigin('https://weixin.qq.com.example.test'));
  assert.throws(() => trustedWechatOrigin('http://ilinkai.weixin.qq.com'));
});

test('uploads encrypted WeChat media and sends image, video, and file message items', async () => {
  const calls = [];
  const uploads = [];
  let expectedData;
  const api = createWechatApi(async (url, options) => {
    const target = new URL(url);
    calls.push({ target, options });
    if (target.pathname.endsWith('/getuploadurl')) {
      const body = JSON.parse(options.body);
      uploads.push(body);
      return Response.json({ upload_param: 'upload-param' });
    }
    if (target.pathname.endsWith('/c2c/upload')) {
      const request = uploads.at(-1);
      assert.equal(target.searchParams.get('encrypted_query_param'), 'upload-param');
      assert.equal(target.searchParams.get('filekey'), request.filekey);
      const decipher = createDecipheriv('aes-128-ecb', Buffer.from(request.aeskey, 'hex'), null);
      assert.equal(Buffer.concat([decipher.update(options.body), decipher.final()]).toString(), expectedData.toString());
      return new Response(null, { headers: { 'x-encrypted-param': 'download-param' } });
    }
    return new Response(null);
  });
  const binding = { origin: 'https://ilinkai.weixin.qq.com', token: 'token', userId: 'owner' };
  for (const [name, expectedType, mediaType, mediaKey] of [
    ['photo.PNG', 2, 1, 'image_item'], ['clip.mp4', 5, 2, 'video_item'], ['notes.pdf', 4, 3, 'file_item'],
  ]) {
    const data = Buffer.from('fixture ' + name);
    uploads.length = 0;
    expectedData = data;
    const stages = [];
    await api.sendMedia(binding, { clientId: 'send-' + name, name, data, contextToken: 'context-token',
      onStage: stage => stages.push(stage) });
    assert.deepEqual(stages, ['get-upload-url', 'cdn-upload', 'send-message']);
    const upload = uploads[0];
    assert.equal(upload.media_type, mediaType);
    assert.equal(upload.rawsize, data.length);
    assert.equal(upload.filesize, Math.ceil((data.length + 1) / 16) * 16);
    const message = JSON.parse(calls.at(-1).options.body).msg;
    assert.equal(message.context_token, 'context-token');
    assert.equal(message.item_list[0].type, expectedType);
    assert.ok(message.item_list[0][mediaKey]);
    assert.equal(message.item_list[0][mediaKey].media.encrypt_query_param, 'download-param');
    if (mediaKey === 'file_item') assert.equal(message.item_list[0].file_item.file_name, name);
  }
  const callCount = calls.length;
  await assert.rejects(api.sendMedia(binding, { clientId: 'too-large', name: 'large.zip', data: Buffer.alloc(24 * 1024 * 1024 + 1) }), /too-large/u);
  assert.equal(calls.length, callCount, 'oversize files are rejected before requesting upload');
});

function opusVoice() {
  const header = Buffer.from('#!OPUS_RAW_V1\x02\x01\x00', 'ascii');
  const packet = Buffer.from('0600480be4611200', 'hex');
  return Buffer.concat([header, ...Array(8).fill(packet)]);
}

test('downloads WeChat photos and files with either key encoding and enforces the plaintext size limit', async () => {
  const key = Buffer.alloc(16, 11);
  const data = Buffer.from('wechat-media-fixture');
  const cipher = createCipheriv('aes-128-ecb', key, null);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const cdn = 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=fixture';
  const api = createWechatApi(async (url, options) => {
    assert.equal(url.href, cdn);
    assert.equal(options.headers, undefined);
    assert.equal(options.redirect, 'error');
    return new Response(encrypted);
  });
  const signal = AbortSignal.timeout(2000);
  const photo = { aeskey: key.toString('hex'), media: { full_url: cdn } };
  const file = { file_name: '微信文件.txt', media: { encrypt_query_param: 'fixture', aes_key: key.toString('base64') } };
  assert.deepEqual(await api.downloadMedia(photo, data.length, signal), data);
  assert.deepEqual(await api.downloadMedia(file, data.length, signal), data);
  await assert.rejects(api.downloadMedia(file, data.length - 1, signal), /too-large/u);
  await assert.rejects(api.downloadMedia(file, 8, signal), /too-large/u);
  await assert.rejects(api.downloadMedia({ ...photo, aeskey: 'invalid' }, data.length, signal), /media-key/u);
});

test('downloads and decrypts WeChat voice from the fixed CDN and decodes the observed iLink Opus framing', async () => {
  const key = Buffer.alloc(16, 5);
  const clip = opusVoice();
  const cipher = createCipheriv('aes-128-ecb', key, null);
  const encrypted = Buffer.concat([cipher.update(clip), cipher.final()]);
  const api = createWechatApi(async (url, options) => {
    assert.equal(url.origin, 'https://novac2c.cdn.weixin.qq.com');
    assert.equal(url.pathname, '/c2c/download');
    assert.equal(url.searchParams.get('encrypted_query_param'), 'fixture');
    assert.equal(options.redirect, 'error');
    return new Response(encrypted);
  });
  const signal = new AbortController().signal;
  const audio = await api.downloadVoice({ media: { encrypt_query_param: 'fixture',
    aes_key: Buffer.from(key.toString('hex')).toString('base64') } }, signal);
  assert.deepEqual(audio, clip);
  const { pcm, format } = await decodeWechatAudio(audio);
  assert.equal(format, 'opus-raw-v1');
  assert.equal(pcm.length, 5120);
  await assert.rejects(api.downloadVoice({ media: { full_url: 'https://example.test/clip' } }, signal), /origin/);
  await assert.rejects(decodeWechatAudio(clip.subarray(0, -1)), /frame/);
  const { encode } = await import('silk-wasm');
  const silk = await encode(new Int16Array(3200), 16_000);
  assert.equal((await decodeWechatAudio(Buffer.from(silk.data))).pcm.length, 6400);
  // Four silent MPEG-1 Layer III frames at 32 kbps, 44.1 kHz, mono.
  const frame = Buffer.alloc(104);
  Buffer.from('fffb10c4', 'hex').copy(frame);
  const mp3 = await decodeWechatAudio(Buffer.concat(Array(4).fill(frame)));
  assert.equal(mp3.format, 'mp3');
  assert.ok(mp3.pcm.length > 0 && mp3.pcm.length % 2 === 0);
});

test('only replies to accepted WeChat turns and restores the binding without storing the token in plaintext', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-wechat-test-'));
  const events = new EventEmitter();
  const ctx = { on: (name, fn) => { events.on(name, fn); return () => events.off(name, fn); } };
  const submitted = [];
  const sent = [];
  const batches = [];
  const cursors = [];
  const mediaRequests = [];
  const diagnosticEvents = [];
  let failMediaSend = false;
  let transcriptionConfigured = false;
  let downloads = 0;
  let transcriptions = 0;
  const secret = 'fixture-token';
  const crypto = { encrypt: async value => Buffer.from(value).toString('base64'),
    decrypt: async value => Buffer.from(value, 'base64').toString() };
  const first = { id: 'hua-1' };
  const second = { id: 'hua-2' };
  let active = first;
  const router = {
    acceptsInput: id => id === active.id,
    async submitWechat(requestId, text, _signal, attachments) {
      submitted.push({ requestId, text, attachments, session: active });
      if (attachments?.[0]?.type === 'image' && attachments[0].data.toString() === 'unsupported') {
        return { accepted: false, notices: ['当前模型不支持图片。'] };
      }
      events.emit('agent/inbox/claimed', { message: { source: { kind: 'user', rpcId: requestId } },
        agent: { id: active.id, session: active }, turn: submitted.length });
    },
  };
  const api = {
    startQr: async () => ({ code: 'code', image: 'data:image/png;base64,abc=' }),
    pollQr: async () => ({ status: 'confirmed', ilink_bot_id: 'bot', ilink_user_id: 'owner', bot_token: secret }),
    async updates(binding, signal) {
      cursors.push(binding.cursor);
      await wait(5, undefined, { signal });
      return batches.shift() ?? { msgs: [] };
    },
    async downloadVoice() { downloads++; return opusVoice(); },
    async getTypingTicket() {},
    async downloadMedia(item, limit) {
      mediaRequests.push({ item, limit });
      const fixture = item?.media?.encrypt_query_param;
      if (!fixture) throw new Error('test media expired');
      const size = { '13-mib': 13 * 1024 * 1024, '25-mib': 25 * 1024 * 1024 }[fixture];
      if (size > limit) throw new Error('wechat-media-download-too-large');
      return size ? Buffer.alloc(size) : Buffer.from(fixture);
    },
    async send(binding, message) { sent.push({ user: binding.userId, text: message.text, contextToken: message.contextToken }); },
    async sendMedia(binding, media) {
      media.onStage?.('cdn-upload');
      if (failMediaSend) throw Object.assign(new Error('media upload failed'), { code: 'ECONNRESET' });
      sent.push({ user: binding.userId, name: media.name, bytes: media.data.length, contextToken: media.contextToken });
    },
  };
  let resets = 0;
  const settings = { dataRoot, crypto, router, api,
    onUnattendedReset() { resets++; },
    diagnostics: { async write(...event) { diagnosticEvents.push(event); } },
    sleep: (_, value, options) => wait(5, value, options),
    async prepareTranscription() {
      if (!transcriptionConfigured) return;
      return async pcm => {
        assert.equal(pcm.length, 5120);
        transcriptions++;
        if (transcriptions > 1) throw new Error('test ASR unavailable');
        return '百炼转写的语音';
      };
    } };
  let bridge = await createWechatBridge(ctx, settings);
  async function action(name, input) {
    const path = '/api/workpai-wechat/' + name;
    const response = await bridge.handle(new Request('https://test.invalid' + path, { method: 'POST',
      headers: { 'x-workpai-wechat': '1' }, body: JSON.stringify(input ?? {}) }), path);
    assert.equal(response.status, 200);
    return response.json();
  }
  const message = (id, from = 'owner') => ({ message_type: 1, from_user_id: from, message_id: id,
    context_token: 'ctx-' + id, item_list: [{ type: 1, text_item: { text: '微信消息 ' + id } }] });
  function complete(session, turn, text) {
    events.emit('session/event', session, { type: 'assistant/message',
      data: { turn, message: { content: [{ type: 'text', text }, { type: 'tool_result', text: 'private' }] } } });
    events.emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
  }
  try {
    assert.equal((await action('status')).state, 'unbound');
    assert.equal(bridge.desktopFollowupDestination(), undefined);
    assert.equal(bridge.unattendedDestination(), undefined);
    await action('qr');
    await until(async () => (await action('status')).state === 'connected');
    assert.equal(bridge.desktopFollowupDestination(), undefined);
    const linked = await action('status');
    assert.equal(linked.unattended, false);
    assert.equal(linked.hasPrivateChat, false);
    await action('unattended', { unattended: true, bindingVersion: linked.bindingVersion });
    assert.equal(bridge.unattendedDestination(), undefined);
    assert.equal((await action('test')).test, true);
    batches.push({ msgs: [message('1', 'stranger'), message('2'), message('2')], get_updates_buf: 'next' });
    await until(async () => (await action('status')).lastReceived);
    complete(first, 9, '桌面回复');
    assert.equal(sent.length, 0);
    const target = bridge.followupDestination(submitted[0].requestId);
    assert.ok(target);
    assert.equal(bridge.desktopFollowupDestination(), target);
    assert.equal(bridge.unattendedDestination(), target);
    assert.equal((await action('status')).hasPrivateChat, true);
    complete(first, 1, '微信回复');
    await until(() => sent.length);
    assert.deepEqual(sent, [{ user: 'owner', text: '微信回复', contextToken: 'ctx-2' }]);
    await until(() => cursors.includes('next'));
    assert.equal(submitted.length, 1);
    const raw = await readFile(join(dataRoot, 'wechat', 'binding.json'), 'utf8');
    assert.ok(!raw.includes(secret));
    assert.equal(JSON.parse(raw).token, undefined);
    assert.equal(JSON.parse(raw).unattended, true);
    assert.ok(!raw.includes(linked.bindingVersion));
    assert.ok(!raw.includes('ctx-2'));
    await action('enabled', { enabled: false });
    assert.equal((await action('status')).state, 'disabled');
    assert.equal(bridge.desktopFollowupDestination(), undefined);
    assert.equal(bridge.unattendedDestination(), undefined);
    assert.equal(resets, 1);
    assert.equal(bridge.isFollowupTarget(target), true);
    assert.equal(await bridge.sendFollowup(target, '已暂停', 'paused', () => true), 'retry');
    await bridge.close();
    bridge = await createWechatBridge(ctx, settings);
    assert.equal((await action('status')).state, 'disabled');
    await action('enabled', { enabled: true });
    await until(async () => (await action('status')).state === 'connected');
    assert.equal(bridge.desktopFollowupDestination(), target);
    assert.equal(bridge.unattendedDestination(), target);
    assert.equal(bridge.isFollowupTarget(target), true);
    assert.equal(bridge.isFollowupTarget('old'), false);
    assert.equal(await bridge.sendFollowup(target, '已撤销', 'skip', () => true, AbortSignal.abort()), 'retry');
    assert.equal(sent.length, 1);
    const send = api.send;
    api.send = async () => { throw new Error('unknown receipt'); };
    assert.equal(await bridge.sendFollowup(target, '后台结果', 'test', () => true), 'retry');
    assert.equal(diagnosticEvents.at(-1)[2].outcome, 'unknown');
    api.send = send;
    assert.equal(await bridge.sendFollowup(target, '后台结果', 'test', () => true), 'sent');
    assert.equal(diagnosticEvents.at(-1)[2].outcome, 'acknowledged');
    assert.deepEqual(sent.pop(), { user: 'owner', text: '后台结果', contextToken: 'ctx-2' });
    assert.equal(await bridge.sendFileFollowup('desktop', { name: '报告.pdf', bytes: Buffer.from('file bytes') }, 'send-file', () => true), 'sent');
    assert.deepEqual(sent.pop(), { user: 'owner', name: '报告.pdf', bytes: 10, contextToken: 'ctx-2' });
    failMediaSend = true;
    assert.equal(await bridge.sendFileFollowup('desktop', { name: '失败.pdf', bytes: Buffer.from('file bytes') },
      'send-file-failed', () => true), 'retry');
    assert.deepEqual(diagnosticEvents.at(-1), ['error', 'wechat.file-send-failed', { category: 'feature',
      outcome: 'failed', stage: 'cdn-upload', errorName: 'Error', errorCode: 'ECONNRESET', httpStatus: undefined }]);
    failMediaSend = false;
    assert.equal(await bridge.sendFollowup('old', '后台结果', 'test', () => true), 'expired');
    active = second;
    batches.push({ msgs: [message('2'), message('3')] });
    await until(() => submitted.length === 2);
    assert.equal(submitted[1].session, second);
    complete(first, 2, '已退役会话');
    assert.equal(sent.length, 1);
    complete(second, 2, '新会话回复');
    await until(() => sent.length === 2);

    const voice = (id, text) => ({ ...message(id), item_list: [{ type: 3, voice_item: { text, media: {} } }] });
    batches.push({ msgs: [voice('4', ' 微信附带的转写 '), voice('5')], get_updates_buf: 'voice-1' });
    await until(() => cursors.includes('voice-1'));
    assert.equal(submitted[2].text, '微信附带的转写');
    assert.equal(downloads, 0);
    assert.equal(sent[2].contextToken, 'ctx-5');
    assert.match(sent[2].text, /配置百炼/u);

    transcriptionConfigured = true;
    batches.push({ msgs: [voice('6'), voice('6'), voice('7'), message('8')], get_updates_buf: 'voice-2' });
    await until(() => cursors.includes('voice-2'));
    assert.equal(downloads, 2);
    assert.equal(transcriptions, 2);
    assert.deepEqual(submitted.slice(3).map(entry => entry.text), ['百炼转写的语音', '微信消息 8']);
    assert.equal(sent[3].contextToken, 'ctx-7');
    assert.match(sent[3].text, /暂时没能转成文字/u);
    complete(second, 4, '语音转写回复');
    await until(() => sent.length === 5);
    assert.equal(sent[4].contextToken, 'ctx-6');

    const photo = encrypted => ({ type: 2, image_item: { media: { encrypt_query_param: encrypted } } });
    const file = encrypted => ({ type: 4, file_item: { file_name: '资料.txt', media: { encrypt_query_param: encrypted } } });
    const media = (id, ...items) => ({ ...message(id), item_list: items });
    batches.push({ msgs: [
      media('9', photo('test photo')), media('9', photo('duplicate')), media('10', file('test file')),
      media('11', file(''), photo('another photo'), ...message('11').item_list),
      media('12', photo('')), media('13', photo('unsupported')), message('14'),
    ], get_updates_buf: 'media' });
    await until(() => cursors.includes('media'));
    assert.deepEqual(submitted.slice(5).map(entry => [entry.text, entry.attachments?.map(({ type, data, name }) =>
      [type, data.toString(), name])]), [
      ['', [['image', 'test photo', undefined]]],
      ['', [['file', 'test file', '资料.txt']]],
      ['微信消息 11', [['image', 'another photo', undefined]]],
      ['', [['image', 'unsupported', undefined]]],
      ['微信消息 14', undefined],
    ]);
    assert.equal(mediaRequests.length, 6);
    assert.ok(submitted.slice(5).every(entry => entry.session === second));
    assert.deepEqual(sent.slice(5).map(entry => entry.contextToken), ['ctx-11', 'ctx-12', 'ctx-13']);
    assert.match(sent[5].text, /有微信附件未能接收/u);
    assert.match(sent[7].text, /当前模型不支持图片/u);
    complete(second, 6, '照片回复');
    complete(second, 7, '文件回复');
    await until(() => sent.length === 10);
    assert.deepEqual(sent.slice(8).map(entry => entry.contextToken), ['ctx-9', 'ctx-10']);

    batches.push({ msgs: [
      media('15', file('13-mib'), file('13-mib')),
      media('16', file('25-mib'), file('13-mib')),
    ], get_updates_buf: 'media-per-file-limit' });
    await until(() => cursors.includes('media-per-file-limit'));
    assert.deepEqual(submitted.slice(10).map(entry => entry.attachments.map(({ data }) => data.byteLength)), [
      [13 * 1024 * 1024, 13 * 1024 * 1024],
      [13 * 1024 * 1024],
    ]);
    assert.deepEqual(mediaRequests.slice(-4).map(({ limit }) => limit), Array(4).fill(24 * 1024 * 1024));
    assert.deepEqual(sent.slice(10).map(entry => entry.contextToken), ['ctx-16']);
    assert.match(sent[10].text, /超过大小限制/u);

    const beforeMix = submitted.length;
    batches.push({ msgs: [message('17')] });
    await until(() => submitted.length === beforeMix + 1);
    const request = submitted.at(-1);
    events.emit('session/event', request.session, { type: 'user/message',
      data: { source: { kind: 'user', rpcId: request.requestId } } });
    events.emit('session/event', request.session, { type: 'user/message',
      data: { source: { kind: 'user', rpcId: 'desktop-steer' } } });
    complete(request.session, submitted.length, '桌面插话的私有回复');
    await until(() => sent.at(-1)?.contextToken === 'ctx-17');
    assert.match(sent.at(-1).text, /WorkPai/u);
    assert.doesNotMatch(sent.at(-1).text, /私有回复/u);

    api.send = async () => { throw new WechatApiError(-14); };
    assert.equal(await bridge.sendFollowup(target, '授权过期', 'expired', () => true), 'retry');
    assert.equal((await action('status')).state, 'expired');
    assert.equal(bridge.desktopFollowupDestination(), undefined);
    assert.equal(bridge.unattendedDestination(), undefined);
    assert.equal(resets, 2);
    await action('unbind');
    assert.equal((await action('status')).accountId, undefined);
    assert.equal(bridge.desktopFollowupDestination(), undefined);
    assert.equal(bridge.isFollowupTarget(target), false);
    assert.equal(await bridge.sendFollowup(target, '已解绑', 'removed', () => true), 'expired');
    await assert.rejects(readFile(join(dataRoot, 'wechat', 'binding.json')), { code: 'ENOENT' });
  } finally {
    await bridge.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('unattended read receipts forward only the conversation and reply IDs from a valid local POST', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-wechat-read-'));
  const reads = [];
  const bridge = await createWechatBridge({ on: () => () => {} }, {
    dataRoot, api: {}, onUnattendedRead: (...ids) => reads.push(ids),
  });
  t.after(async () => {
    await bridge.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const path = '/api/workpai-wechat/unattended-read';
  const headers = { 'x-workpai-wechat': '1' };
  const receipt = { conversationId: 'chat', messageId: 'assistant:final' };
  async function request(body, options) {
    const response = await bridge.handle(new Request('https://test.invalid' + path,
      { method: 'POST', headers, body: JSON.stringify(body), ...options }), path);
    return response.status;
  }
  assert.equal(await request(receipt, { headers: {} }), 403);
  assert.equal(await request(receipt, { headers: { ...headers, 'sec-fetch-site': 'cross-site' } }), 403);
  assert.equal(await request(receipt, { method: 'PUT' }), 403);
  for (const invalid of [null, { conversationId: 'chat' }, { ...receipt, messageId: 1 },
    { ...receipt, conversationId: '' }, { ...receipt, conversationId: 'a'.repeat(513) },
    { ...receipt, messageId: 'b'.repeat(1025) }]) {
    assert.equal(await request(invalid), 400);
  }
  assert.deepEqual(reads, []);
  assert.equal(await request(receipt), 204);
  assert.deepEqual(reads, [['chat', 'assistant:final']]);
});

test('desktop follow-ups retain a legacy private chat on reconnect and expire during a same-account rebind', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-wechat-followup-'));
  let resume = Promise.withResolvers();
  let bridge;
  t.after(async () => {
    resume.resolve();
    await bridge?.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const directory = join(dataRoot, 'wechat');
  await mkdir(directory);
  const encode = value => Buffer.from(value).toString('base64');
  const secret = encode(JSON.stringify(['bot', 'owner', 'fixture']));
  const legacy = createHash('sha256').update(secret).digest('hex');
  await writeFile(join(directory, 'binding.json'), JSON.stringify({
    accountId: 'bot', userId: 'owner', origin: 'https://ilinkai.weixin.qq.com',
    secret, followupContext: encode('saved'), enabled: true, cursor: '', seen: [],
  }));
  const sent = [];
  let online = false;
  let decrypting = false;
  let seen = [];
  const batches = [];
  const crypto = {
    encrypt: async value => encode(value),
    async decrypt(value) {
      if (value === encode('private')) {
        decrypting = true;
        await resume.promise;
      }
      return Buffer.from(value, 'base64').toString();
    },
  };
  const api = {
    startQr: async () => ({ code: 'code', image: 'qr' }),
    pollQr: async () => ({ status: 'confirmed', ilink_bot_id: 'bot', ilink_user_id: 'owner', bot_token: 'fixture' }),
    async updates(binding) {
      if (!online) throw new Error('offline');
      seen = binding.seen;
      return { msgs: batches.splice(0) };
    },
    async send(_binding, message) { sent.push(message.contextToken); },
  };
  let resets = 0;
  bridge = await createWechatBridge({ on: () => () => {} }, {
    onUnattendedReset() { resets++; },
    dataRoot, crypto, api, router: { async submitWechat() {} }, sleep: () => wait(5),
  });
  async function action(name, body) {
    const path = '/api/workpai-wechat/' + name;
    const response = await bridge.handle(new Request('https://test.invalid' + path,
      { method: 'POST', headers: { 'x-workpai-wechat': '1' }, body: JSON.stringify(body) }), path);
    assert.equal(response.status, 200);
    return response.json();
  }
  await until(async () => (await action('status')).state === 'reconnecting');
  assert.equal(bridge.desktopFollowupDestination(), legacy);
  assert.equal(bridge.unattendedDestination(), undefined);
  online = true;
  await until(async () => (await action('status')).state === 'connected');
  assert.equal(await bridge.sendFollowup(legacy, '完成', 'first', () => true), 'sent');
  assert.deepEqual(sent, ['saved']);
  const previous = await action('status');
  assert.equal(previous.unattended, false);
  assert.ok(!JSON.stringify(previous).includes(legacy));
  const optIn = { unattended: true, bindingVersion: previous.bindingVersion };
  await action('unattended', optIn);
  assert.equal(bridge.unattendedDestination(), legacy);
  await action('qr');
  await until(() => !bridge.isFollowupTarget(legacy));
  assert.equal(bridge.desktopFollowupDestination(), undefined);
  assert.equal(resets, 1);
  const rebound = await action('unattended', optIn);
  assert.notEqual(rebound.bindingVersion, previous.bindingVersion);
  assert.equal(rebound.unattended, false);
  const message = { from_user_id: 'owner', item_list: [{ type: 1, text_item: { text: 'Hi' } }] };
  batches.push({ ...message, message_id: 1, context_token: 'private' }, { ...message, message_id: 2 });
  await until(() => seen.includes('2'));
  const target = bridge.desktopFollowupDestination();
  assert.ok(target);
  assert.equal(bridge.unattendedDestination(), undefined);
  const { bindingVersion } = rebound;
  await action('unattended', { unattended: true, bindingVersion });
  const controller = new AbortController();
  const read = bridge.sendFollowup(target, '已查看', 'read', () => true, controller.signal);
  const reminder = bridge.sendFollowup(target, '已完成', 'reminder', () => bridge.unattendedDestination() === target);
  await until(() => decrypting);
  controller.abort();
  await action('unattended', { unattended: false, bindingVersion });
  assert.equal(resets, 2);
  resume.resolve();
  assert.equal(await read, 'retry');
  assert.equal(await reminder, 'retry');
  assert.deepEqual(sent, ['saved']);
  assert.equal(bridge.desktopFollowupDestination(), target);
  decrypting = false;
  resume = Promise.withResolvers();
  const delivery = bridge.sendFollowup(target, '已换绑', 'second', () => true);
  await until(() => decrypting);
  await action('qr');
  await until(() => !bridge.isFollowupTarget(target));
  resume.resolve();
  assert.equal(await delivery, 'expired');
  assert.deepEqual(sent, ['saved']);
  await action('unbind');
  assert.equal(resets, 4);
  assert.equal(bridge.unattendedDestination(), undefined);
});

test('keeps the native WeChat typing indicator during a claimed turn and clears it before the next one', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-wechat-typing-'));
  let bridge;
  const cancelFirst = Promise.withResolvers();
  t.after(async () => {
    cancelFirst.resolve();
    try { await bridge?.close(); }
    finally { await rm(dataRoot, { recursive: true, force: true }); }
  });
  const directory = join(dataRoot, 'wechat');
  await mkdir(directory);
  await writeFile(join(directory, 'binding.json'), JSON.stringify({
    accountId: 'bot', userId: 'owner', origin: 'https://ilinkai.weixin.qq.com',
    secret: 'fixture', enabled: true, cursor: '', seen: [],
  }));
  const events = new EventEmitter();
  const ctx = { on: (name, fn) => { events.on(name, fn); return () => events.off(name, fn); } };
  const session = { id: 'hua' };
  const queue = [];
  const submitted = [];
  const calls = [];
  const refreshes = [];
  const api = createWechatApi(async (url, { body, headers, signal }) => {
    const method = new URL(url).pathname.split('/').at(-1);
    const request = JSON.parse(body);
    if (method === 'getupdates') {
      await wait(5, undefined, { signal });
      return Response.json({ msgs: queue.splice(0) });
    }
    if (method === 'notifystart') return new Response(null);
    assert.equal(headers.Authorization, 'Bearer typing-fixture-token');
    calls.push({ method, request });
    if (method === 'getconfig') {
      if (request.context_token === 'ctx-3') return Response.json({ ret: 0 });
      if (request.context_token === 'ctx-4') return Response.json({ ret: -14 });
      return Response.json({ ret: 0, typing_ticket: 'ticket-' + request.context_token });
    }
    if (method === 'sendtyping' && request.typing_ticket === 'ticket-ctx-1' && request.status === 2) {
      await cancelFirst.promise;
    }
    return new Response(null);
  });
  bridge = await createWechatBridge(ctx, {
    dataRoot, api, crypto: { encrypt: async value => Buffer.from(value).toString('base64'), decrypt: async () => JSON.stringify(['bot', 'owner', 'typing-fixture-token']) },
    router: { acceptsInput: id => id === session.id, async submitWechat(id) { submitted.push(id); } },
    sleep(ms, value, options) {
      if (ms !== 5000) return wait(5, value, options);
      const { signal } = options;
      signal.throwIfAborted();
      return new Promise((resolve, reject) => {
        const stop = () => reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
        refreshes.push(() => {
          signal.removeEventListener('abort', stop);
          resolve();
        });
      });
    },
  });
  function send(id, from = 'owner') {
    queue.push({ message_id: id, from_user_id: from, context_token: 'ctx-' + id,
      item_list: [{ type: 1, text_item: { text: '你好' } }] });
  }
  function claim(rpcId, turn) {
    events.emit('agent/inbox/claimed', { agent: { id: session.id, session }, message: { source: { rpcId } }, turn });
  }
  function end(turn, kind) {
    if (kind === 'completed') events.emit('session/event', session, { type: 'assistant/message',
      data: { turn, message: { content: [{ type: 'text', text: '回复' }] } } });
    events.emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind } } });
  }
  function typingCalls() {
    return calls.filter(({ method }) => method === 'sendtyping')
      .map(({ request }) => [request.typing_ticket, request.status]);
  }

  send('stranger', 'other-user');
  send(1);
  send(2);
  await until(() => submitted.length === 2);
  claim('desktop', 0);
  await wait(15);
  assert.deepEqual(calls, []);

  claim(submitted[0], 1);
  await until(() => refreshes.length === 1);
  assert.deepEqual(calls[0].request, { ilink_user_id: 'owner', context_token: 'ctx-1',
    base_info: { channel_version: '2.4.3', bot_agent: 'WorkPai' } });
  assert.equal(calls[1].request.ilink_user_id, 'owner');
  assert.deepEqual(typingCalls(), [['ticket-ctx-1', 1]]);
  events.emit('session/event', session, { type: 'tool/call', data: { turn: 1 } });
  refreshes[0]();
  await until(() => refreshes.length === 2);
  end(1, 'completed');
  claim(submitted[1], 2);
  await until(() => typingCalls().length === 3 && calls.some(({ method }) => method === 'sendmessage'));
  assert.deepEqual(typingCalls(), [['ticket-ctx-1', 1], ['ticket-ctx-1', 1], ['ticket-ctx-1', 2]]);
  assert.equal(calls.filter(({ method }) => method === 'getconfig').length, 1);
  cancelFirst.resolve();

  await until(() => refreshes.length === 3);
  end(2, 'interrupted');
  await until(() => typingCalls().length === 5);
  assert.deepEqual(typingCalls().slice(3), [['ticket-ctx-2', 1], ['ticket-ctx-2', 2]]);
  assert.deepEqual(calls.filter(({ method }) => method === 'sendmessage').map(({ request }) => request.msg.context_token), ['ctx-1']);

  for (const id of [3, 4]) {
    send(id);
    await until(() => submitted.length === id);
    claim(submitted[id - 1], id);
    await until(() => calls.some(({ method, request }) => method === 'getconfig' && request.context_token === 'ctx-' + id));
    end(id, 'completed');
    await until(() => calls.some(({ method, request }) => method === 'sendmessage' && request.msg.context_token === 'ctx-' + id));
  }
  assert.equal(typingCalls().length, 5);

  send(5);
  await until(() => submitted.length === 5);
  claim(submitted[4], 5);
  await until(() => refreshes.length === 4);
  const path = '/api/workpai-wechat/enabled';
  const response = await bridge.handle(new Request('https://local.test' + path, { method: 'POST',
    headers: { 'x-workpai-wechat': '1' }, body: JSON.stringify({ enabled: false }) }), path);
  assert.equal((await response.json()).state, 'disabled');
  await until(() => typingCalls().length === 7);
  assert.deepEqual(typingCalls().slice(5), [['ticket-ctx-5', 1], ['ticket-ctx-5', 2]]);
});
