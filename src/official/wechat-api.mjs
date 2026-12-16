import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import QRCode from 'qrcode';
import { maxFileBytes } from './attachment-constraints.mjs';

// iLink wire protocol reference: LobsterAI weixin.mjs, commit 129c2f0e (MIT).
export const wechatOrigin = 'https://ilinkai.weixin.qq.com';
const protocolHeaders = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '132099' };
const mediaOrigin = 'https://novac2c.cdn.weixin.qq.com';
const maxVoiceBytes = 4 * 1024 * 1024;

function mediaDownloadUrl(media) {
  if (typeof media?.full_url === 'string' && media.full_url.trim()) {
    const url = new URL(media.full_url);
    if (url.origin !== mediaOrigin || url.username || url.password) throw new Error('invalid-wechat-media-origin');
    return url;
  }
  if (typeof media?.encrypt_query_param !== 'string' || !media.encrypt_query_param.trim()) {
    throw new Error('missing-wechat-media');
  }
  const url = new URL('/c2c/download', mediaOrigin);
  url.searchParams.set('encrypted_query_param', media.encrypt_query_param);
  return url;
}

function mediaKeyOf(item) {
  const hexKey = typeof item?.aeskey === 'string' ? item.aeskey.trim() : '';
  const mediaKey = typeof item?.media?.aes_key === 'string' ? item.media.aes_key.trim() : '';
  if (!hexKey && !mediaKey) return;
  const key = hexKey ? Buffer.from(hexKey, 'hex') : Buffer.from(mediaKey, 'base64');
  if (key.length === 16 && (!hexKey || /^[0-9a-f]{32}$/i.test(hexKey))) return key;
  if (!hexKey && key.length === 32 && /^[0-9a-f]{32}$/i.test(key.toString('ascii'))) {
    return Buffer.from(key.toString('ascii'), 'hex');
  }
  throw new Error('invalid-wechat-media-key');
}

export function trustedWechatOrigin(value) {
  const url = new URL(value.includes('://') ? value : 'https://' + value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password
    || !url.hostname.endsWith('.weixin.qq.com')) throw new Error('invalid-wechat-origin');
  return url.origin;
}

export class WechatApiError extends Error {
  constructor(status, { http = false } = {}) {
    super('wechat-api-error');
    this.code = `ilink_${Math.abs(status)}`;
    if (http) this.httpStatus = status;
    this.expired = status === -14 || status === 401 || status === 403;
  }
}

export function createWechatApi(fetcher = fetch) {
  async function request(origin, path, { signal, token, body, timeout = 15_000, poll = false, allowEmpty = false }) {
    const deadline = AbortSignal.timeout(timeout);
    const headers = { ...protocolHeaders };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers.AuthorizationType = 'ilink_bot_token';
      headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64');
    }
    if (token) headers.Authorization = 'Bearer ' + token;
    try {
      const response = await fetcher(trustedWechatOrigin(origin) + '/ilink/bot/' + path, {
        method: body === undefined ? 'GET' : 'POST', headers, redirect: 'error',
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!response.ok) throw new WechatApiError(response.status, { http: true });
      const raw = await response.text();
      if (!raw.trim() && allowEmpty) return {};
      const data = JSON.parse(raw, (key, value, context) =>
        (key === 'message_id' || key === 'msg_id') && typeof value === 'number' ? context.source : value);
      if (!data || typeof data !== 'object') throw new Error('invalid-wechat-response');
      if (data.errcode || data.ret) throw new WechatApiError(data.errcode || data.ret);
      return data;
    } catch (error) {
      if (poll && deadline.aborted && !signal?.aborted) return null;
      throw error;
    }
  }

  async function downloadMedia(item, maxBytes, signal) {
    const url = mediaDownloadUrl(item?.media);
    const key = mediaKeyOf(item);
    // AES adds up to one padding block to the plaintext.
    const maxDownloadBytes = maxBytes + (key ? 16 : 0);
    const response = await fetcher(url, { redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxDownloadBytes) {
      await response.body?.cancel();
      throw new Error('wechat-media-download-failed');
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > maxDownloadBytes) throw new Error('wechat-media-download-too-large');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, total);
    if (!key) return bytes;
    const decipher = createDecipheriv('aes-128-ecb', key, null);
    const decoded = Buffer.concat([decipher.update(bytes), decipher.final()]);
    if (decoded.length > maxBytes) throw new Error('wechat-media-download-too-large');
    return decoded;
  }

  async function uploadMedia(binding, data, mediaType, signal, onStage) {
    const filekey = randomBytes(16).toString('hex');
    const key = randomBytes(16);
    const rawfilemd5 = createHash('md5').update(data).digest('hex');
    const encryptedSize = Math.ceil((data.length + 1) / 16) * 16;
    onStage('get-upload-url');
    const upload = await request(binding.origin, 'getuploadurl', { token: binding.token, signal, timeout: 20_000,
      body: { base_info, filekey, media_type: mediaType, to_user_id: binding.userId, rawsize: data.length,
        rawfilemd5, filesize: encryptedSize, no_need_thumb: true, aeskey: key.toString('hex') } });
    const destination = upload.upload_full_url?.trim() || (() => {
      if (!upload.upload_param) throw new Error('wechat-upload-url-missing');
      const url = new URL('/c2c/upload', mediaOrigin);
      url.searchParams.set('encrypted_query_param', upload.upload_param);
      url.searchParams.set('filekey', filekey);
      return url.href;
    })();
    const uploadUrl = new URL(destination);
    if (uploadUrl.protocol !== 'https:' || uploadUrl.port || uploadUrl.username || uploadUrl.password
      || !uploadUrl.hostname.endsWith('.cdn.weixin.qq.com') || !uploadUrl.pathname.endsWith('/upload')) {
      throw new Error('invalid-wechat-upload-url');
    }
    const cipher = createCipheriv('aes-128-ecb', key, null);
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    onStage('cdn-upload');
    let downloadParam;
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      try {
        const response = await fetcher(uploadUrl, { method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/octet-stream' }, body: encrypted,
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000) });
        if (response.status >= 400 && response.status < 500) {
          await response.body?.cancel().catch(() => {});
          throw new Error('wechat-media-upload-rejected');
        }
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => {});
          throw new Error('wechat-media-upload-failed');
        }
        downloadParam = response.headers.get('x-encrypted-param')?.trim();
        if (!downloadParam) throw new Error('wechat-media-upload-response-invalid');
        break;
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error;
        if (error.message === 'wechat-media-upload-rejected') throw error;
      }
    }
    if (!downloadParam) throw lastError ?? new Error('wechat-media-upload-failed');
    return { filekey, downloadParam, aeskey: key.toString('hex'), rawsize: data.length, encryptedSize };
  }

  const base_info = { channel_version: '2.4.3', bot_agent: 'WorkPai' };
  return {
    async startQr(signal) {
      const data = await request(wechatOrigin, 'get_bot_qrcode?bot_type=3', { body: { local_token_list: [] }, signal });
      const { qrcode: code, qrcode_img_content: content } = data;
      if (typeof code !== 'string' || !code || code.length > 2048 || typeof content !== 'string' || content.length > 8192) {
        throw new Error('invalid-wechat-qr');
      }
      const image = /^data:image\/png;base64,[a-z0-9+/=]+$/i.test(content) ? content
        : await QRCode.toDataURL(content, { width: 264, margin: 4, errorCorrectionLevel: 'M' });
      return { code, image };
    },
    pollQr(origin, code, signal) {
      return request(origin, 'get_qrcode_status?qrcode=' + encodeURIComponent(code), { signal, poll: true, timeout: 35_000 });
    },
    updates(binding, signal, timeout) {
      return request(binding.origin, 'getupdates', { signal, poll: true, timeout, token: binding.token,
        body: { get_updates_buf: binding.cursor, base_info } });
    },
    notifyStart(binding, signal) {
      return request(binding.origin, 'msg/notifystart', { signal, timeout: 5000, token: binding.token,
        body: { base_info }, allowEmpty: true });
    },
    async getTypingTicket(binding, contextToken, signal) {
      const data = await request(binding.origin, 'getconfig', { signal, timeout: 5000, token: binding.token,
        body: { ilink_user_id: binding.userId, context_token: contextToken, base_info } });
      if (typeof data.typing_ticket === 'string') return data.typing_ticket.trim() || undefined;
    },
    sendTyping(binding, { ticket, typing }) {
      return request(binding.origin, 'sendtyping', { timeout: 5000, token: binding.token, allowEmpty: true,
        body: { ilink_user_id: binding.userId, typing_ticket: ticket, status: typing ? 1 : 2, base_info } });
    },
    downloadMedia,
    downloadVoice(voice, signal) {
      return downloadMedia(voice, maxVoiceBytes, signal);
    },
    async sendMedia(binding, { clientId, name, data, contextToken, signal, onStage = () => {} }) {
      if (typeof name !== 'string' || !name || !(Buffer.isBuffer(data) || data instanceof Uint8Array)) {
        throw new Error('invalid-wechat-media');
      }
      if (data.byteLength > maxFileBytes) throw new Error('wechat-media-too-large');
      data = Buffer.from(data);
      const lower = name.toLowerCase();
      const mediaType = /\.(?:png|jpe?g|gif|webp|bmp|heic|heif|tiff?)$/u.test(lower) ? 1
        : /\.(?:mp4|mov|m4v|3gp|avi|mkv|webm)$/u.test(lower) ? 2 : 3;
      let stage = 'get-upload-url';
      let uploaded;
      try {
        uploaded = await uploadMedia(binding, data, mediaType, signal, nextStage => {
          stage = nextStage;
          onStage(stage);
        });
      } catch (cause) {
        throw Object.assign(new Error('wechat-media-send-failed', { cause }), {
          stage, code: cause?.code, httpStatus: cause?.httpStatus,
        });
      }
      const media = { encrypt_query_param: uploaded.downloadParam,
        aes_key: Buffer.from(uploaded.aeskey).toString('base64'), encrypt_type: 1 };
      const item = mediaType === 1 ? { type: 2, image_item: { media, mid_size: uploaded.encryptedSize } }
        : mediaType === 2 ? { type: 5, video_item: { media, video_size: uploaded.encryptedSize } }
          : { type: 4, file_item: { media, file_name: name, len: String(uploaded.rawsize) } };
      stage = 'send-message';
      onStage(stage);
      try {
        return await request(binding.origin, 'sendmessage', { signal, token: binding.token, allowEmpty: true,
          body: { base_info, msg: { from_user_id: '', to_user_id: binding.userId, client_id: clientId,
            message_type: 2, message_state: 2, item_list: [item],
            ...(contextToken && { context_token: contextToken }) } } });
      } catch (cause) {
        throw Object.assign(new Error('wechat-media-send-failed', { cause }), {
          stage, code: cause?.code, httpStatus: cause?.httpStatus,
        });
      }
    },
    send(binding, { clientId, text, contextToken, signal }) {
      return request(binding.origin, 'sendmessage', { signal, token: binding.token, allowEmpty: true,
        body: { base_info, msg: { from_user_id: '', to_user_id: binding.userId, client_id: clientId,
          message_type: 2, message_state: 2, item_list: [{ type: 1, text_item: { text } }],
          ...(contextToken && { context_token: contextToken }) } } });
    },
  };
}
