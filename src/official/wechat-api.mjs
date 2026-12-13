import { createDecipheriv, randomBytes } from 'node:crypto';
import QRCode from 'qrcode';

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
  constructor(status) {
    super('wechat-api-error');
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
      if (!response.ok) throw new WechatApiError(response.status);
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
    send(binding, { clientId, text, contextToken, signal }) {
      return request(binding.origin, 'sendmessage', { signal, token: binding.token, allowEmpty: true,
        body: { base_info, msg: { from_user_id: '', to_user_id: binding.userId, client_id: clientId,
          message_type: 2, message_state: 2, item_list: [{ type: 1, text_item: { text } }],
          ...(contextToken && { context_token: contextToken }) } } });
    },
  };
}
