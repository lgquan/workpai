import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { createWechatApi, trustedWechatOrigin, WechatApiError, wechatOrigin } from './wechat-api.mjs';
import { decodeWechatAudio } from './wechat-audio.mjs';
import { wechatRequestPrefix } from './wechat-request.mjs';
import { maxFileBytes } from './worker/attachments.mjs';

const route = '/api/workpai-wechat/';
const seenLimit = 1024;
const typingInterval = 5000;
const identifier = z.string().trim().min(1).max(256);
const storedBinding = z.object({
  accountId: identifier, userId: identifier, origin: z.string().transform(trustedWechatOrigin),
  followupContext: z.string().optional(),
  unattended: z.boolean().default(false),
  secret: z.string().min(1), enabled: z.boolean(), cursor: z.string(),
  seen: z.array(z.string()).max(seenLimit), lastReceived: z.number().optional(),
});
const reason = {
  record: '微信绑定暂时无法读取，请重新扫码。',
  login: '无法完成微信绑定，请重新扫码。',
  expired: '微信授权已过期，请重新扫码。',
  network: '暂时无法连接微信，正在重试。',
  reply: '有一条回复未能发回微信。',
};
const voiceReply = {
  unconfigured: '这条语音没有附带微信转写。你可以先转成文字再发，或在 WorkPai 的语音设置里配置百炼。',
  failed: '这条语音暂时没能转成文字，你可以转成文字再发给 Marina。',
};
const mediaDownloadNotice = '有微信附件未能接收，可能已过期、超过大小限制或暂时无法下载。请重新发送。';
const maxAttachments = 8;

function incoming(message, binding) {
  if (!message || (message.message_type !== undefined && message.message_type !== 1)
    || message.from_user_id !== binding.userId || message.group_id) return;
  const id = typeof message.message_id === 'number' && !Number.isSafeInteger(message.message_id)
    ? '' : String(message.message_id ?? '');
  if (!id || id.length > 256 || !Array.isArray(message.item_list)) return;
  const voice = message.item_list.find(item => item?.type === 3)?.voice_item;
  const transcript = typeof voice?.text === 'string' ? voice.text.trim() : '';
  const text = message.item_list.flatMap(item => {
    if (item?.type === 1 && typeof item.text_item?.text === 'string') return [item.text_item.text];
    if (item?.type === 3 && typeof item.voice_item?.text === 'string') return [item.voice_item.text];
    return [];
  }).join('\n').trim().slice(0, 20_000);
  const media = message.item_list.filter(item => item?.type === 2 || item?.type === 4);
  if (text || voice || media.length) return { id, text, voice, media, hasVoiceTranscript: Boolean(transcript),
    contextToken: typeof message.context_token === 'string' ? message.context_token : undefined };
}

export async function createWechatBridge(ctx, { dataRoot, crypto, router, api = createWechatApi(), sleep = delay,
  prepareTranscription, diagnostics, onUnattendedReset, onUnattendedRead }) {
  const directory = join(dataRoot, 'wechat');
  const file = join(directory, 'binding.json');
  let binding;
  let state = 'unbound';
  let error;
  let attempt;
  let runner;
  let closed = false;
  let writes = Promise.resolve();
  let typingTail = Promise.resolve();
  let activeTyping;
  const jobs = new Set();
  const pending = new Map();
  const current = run => !closed && runner === run && !run.signal.aborted;
  const currentQr = qr => !closed && attempt === qr && !qr.signal.aborted;
  const canReply = entry => current(entry.run) && entry.session
    && router.acceptsInput(entry.session.id);

  function background(job) {
    jobs.add(job);
    void job.finally(() => jobs.delete(job)).catch(() => {});
  }

  function serial(write) {
    const result = writes.then(write);
    writes = result.catch(() => {});
    return result;
  }

  async function save(next) {
    await mkdir(directory, { recursive: true });
    const staged = join(directory, randomUUID() + '.tmp');
    try {
      await writeFile(staged, JSON.stringify(storedBinding.parse(next)), { flag: 'wx' });
      await rename(staged, file);
    } finally {
      await rm(staged, { force: true });
    }
  }

  function cancelQr() {
    attempt?.controller.abort();
    attempt = undefined;
  }

  function stopRunner() {
    if (runner) {
      runner.controller.abort();
      runner = undefined;
      onUnattendedReset?.();
    }
    activeTyping?.abort();
    activeTyping = undefined;
    pending.clear();
  }

  function expireBinding() {
    state = 'expired';
    error = reason.expired;
    stopRunner();
  }

  function status() {
    return { state, enabled: binding?.enabled === true, accountId: binding?.accountId,
      bindingVersion: binding?.version, unattended: binding?.unattended === true, hasPrivateChat: Boolean(binding?.followupContext),
      lastReceived: binding?.lastReceived, error,
      qr: attempt?.image ? { image: attempt.image, scanned: attempt.scanned } : undefined };
  }

  async function maintainTyping(entry, account, signal) {
    let ticket;
    let attempted = false;
    const report = (stage, outcome) => void diagnostics?.write('info', 'wechat.typing', {
      category: 'feature', stage, outcome,
    }).catch(() => {});
    try {
      if (signal.aborted || !canReply(entry)) return;
      ticket = await api.getTypingTicket(account, entry.contextToken, signal);
      if (!ticket) {
        report('ticket', 'unavailable');
        return;
      }
      while (!signal.aborted && canReply(entry)) {
        attempted = true;
        await api.sendTyping(account, { ticket, typing: true });
        await sleep(typingInterval, undefined, { signal, ref: false });
      }
    } catch {
      if (!signal.aborted) report(attempted ? 'send' : 'ticket', 'failed');
    } finally {
      if (attempted) await api.sendTyping(account, { ticket, typing: false }).catch(() => report('cancel', 'failed'));
    }
  }

  function startTyping(entry) {
    if (entry.typingController) return;
    activeTyping?.abort();
    const controller = new AbortController();
    activeTyping = entry.typingController = controller;
    const account = binding;
    // WeChat shows one indicator per chat. Finish the previous cancellation before starting another.
    typingTail = typingTail.then(() => maintainTyping(entry, account, controller.signal)).finally(() => {
      if (activeTyping === controller) activeTyping = undefined;
    }).catch(() => {});
    background(typingTail);
  }

  function discardPending(requestId) {
    pending.get(requestId)?.typingController?.abort();
    pending.delete(requestId);
  }

  async function deliver(entry) {
    if (!canReply(entry) || !entry.reply) return;
    try {
      const characters = Array.from(entry.reply.trim());
      for (let offset = 0; offset < characters.length && canReply(entry); offset += 1800) {
        await api.send(binding, { clientId: entry.requestId + '-' + offset,
          text: characters.slice(offset, offset + 1800).join(''), contextToken: entry.contextToken, signal: entry.run.signal });
      }
    } catch (failure) {
      if (!current(entry.run)) return;
      if (failure.expired) expireBinding();
      else error = reason.reply;
    }
  }

  async function resolveVoice(message, signal) {
    let stage = 'configuration';
    const report = (outcome, fields) => void diagnostics?.write('info', 'wechat.voice', {
      category: 'feature', stage, outcome, ...fields,
    }).catch(() => {});
    try {
      const transcribe = await prepareTranscription?.();
      if (!transcribe) {
        report('unconfigured');
        return { notice: voiceReply.unconfigured };
      }
      signal.throwIfAborted();
      stage = 'download';
      const audio = await api.downloadVoice(message.voice, signal);
      stage = 'decode';
      const { pcm, format } = await decodeWechatAudio(audio);
      signal.throwIfAborted();
      report('decoded', { sdkSubtype: format });
      stage = 'asr';
      const text = (await transcribe(pcm, signal)).trim().slice(0, 20_000);
      if (!text) throw new Error('wechat-transcription-empty');
      report('transcribed', { sdkSubtype: format });
      return { text };
    } catch {
      signal.throwIfAborted();
      report('failed', { ...(Number.isInteger(message.voice.encode_type)
        && { sdkErrorCode: String(message.voice.encode_type) }) });
      return { notice: voiceReply.failed };
    }
  }

  async function resolveMedia(items, signal) {
    const attachments = [];
    let failed = items.length > maxAttachments;
    for (const item of items.slice(0, maxAttachments)) {
      const type = item.type === 2 ? 'image' : 'file';
      const media = type === 'image' ? item.image_item : item.file_item;
      try {
        const data = await api.downloadMedia(media, maxFileBytes, signal);
        attachments.push({ type, data, name: typeof media.file_name === 'string' ? media.file_name : undefined });
      } catch {
        signal.throwIfAborted();
        failed = true;
        void diagnostics?.write('info', 'wechat.attachment', {
          category: 'feature', stage: 'download', outcome: 'failed', sdkSubtype: type,
        }).catch(() => {});
      }
    }
    return { attachments, notice: failed ? mediaDownloadNotice : undefined };
  }

  async function processBatch(run, batch) {
    for (const raw of Array.isArray(batch.msgs) ? batch.msgs : []) {
      if (!current(run)) return;
      const message = incoming(raw, binding);
      if (!message || binding.seen.includes(message.id)) continue;
      const hash = createHash('sha256').update(binding.accountId + '\n' + message.id).digest('hex');
      const requestId = wechatRequestPrefix + hash;
      if (message.hasVoiceTranscript) {
        void diagnostics?.write('info', 'wechat.voice', {
          category: 'feature', stage: 'wechat', outcome: 'transcribed',
        }).catch(() => {});
      }
      let prepared = { text: message.text };
      if (!message.text && message.voice) {
        if (run.preparedVoice?.id !== message.id) {
          const result = await resolveVoice(message, run.signal);
          run.preparedVoice = { id: message.id, result };
        }
        prepared = run.preparedVoice.result;
      }
      if (run.preparedInput?.id !== message.id) {
        const media = message.media.length ? await resolveMedia(message.media, run.signal) : {};
        if (!current(run)) return;
        let submission;
        if (prepared.text || media.attachments?.length) {
          if (!pending.has(requestId)) pending.set(requestId, { requestId, run, contextToken: message.contextToken });
          try {
            submission = await router.submitWechat(requestId, prepared.text, run.signal, media.attachments);
            if (submission?.accepted === false) discardPending(requestId);
          } catch (failure) {
            discardPending(requestId);
            throw failure;
          }
        }
        run.preparedInput = { id: message.id,
          notice: [prepared.notice, media.notice, ...(submission?.notices ?? [])].filter(Boolean).join('\n') };
      }
      if (!current(run)) return;
      if (run.preparedInput.notice) {
        await api.send(binding, { clientId: requestId + (message.media.length ? '-attachment' : '-voice'),
          text: run.preparedInput.notice, contextToken: message.contextToken, signal: run.signal });
      }
      await serial(async () => {
        if (!current(run)) return;
        const followupContext = message.contextToken?.trim() ? await crypto.encrypt(message.contextToken) : binding.followupContext;
        if (!current(run)) return;
        const next = { ...binding, followupContext, seen: [...binding.seen, message.id].slice(-seenLimit), lastReceived: Date.now() };
        await save(next);
        if (current(run)) binding = next;
      });
      run.preparedInput = undefined;
      if (run.preparedVoice?.id === message.id) run.preparedVoice = undefined;
    }
    if (typeof batch.get_updates_buf === 'string' && batch.get_updates_buf && batch.get_updates_buf !== binding?.cursor) {
      await serial(async () => {
        if (!current(run)) return;
        const next = { ...binding, cursor: batch.get_updates_buf };
        await save(next);
        if (current(run)) binding = next;
      });
    }
  }

  async function receive(run) {
    let timeout = 40_000;
    let failures = 0;
    await api.notifyStart?.(binding, run.signal).catch(() => {});
    while (current(run)) {
      try {
        const batch = await api.updates(binding, run.signal, timeout);
        if (!current(run)) return;
        if (!batch) continue;
        failures = 0;
        state = 'connected';
        if (error === reason.network) error = undefined;
        run.lastContact = Date.now();
        if (batch.longpolling_timeout_ms > 0) timeout = Math.min(65_000, batch.longpolling_timeout_ms + 5000);
        await processBatch(run, batch);
        await sleep(250, undefined, { signal: run.signal });
      } catch (failure) {
        if (!current(run)) return;
        if (failure.expired) return expireBinding();
        state = 'reconnecting';
        error = reason.network;
        await sleep(Math.min(30_000, 1000 * 2 ** Math.min(++failures, 5)), undefined,
          { signal: run.signal }).catch(() => {});
      }
    }
  }

  function startRunner() {
    stopRunner();
    if (!binding?.enabled || closed) return;
    state = 'connecting';
    const controller = new AbortController();
    runner = { controller, signal: controller.signal, lastContact: 0 };
    background(receive(runner));
  }

  async function finishQr(qr) {
    let origin = wechatOrigin;
    while (currentQr(qr)) {
      const result = await api.pollQr(origin, qr.code, qr.signal);
      if (!currentQr(qr)) return;
      if (result?.status === 'scaned') qr.scanned = true;
      if (result?.status === 'scaned_but_redirect') {
        origin = trustedWechatOrigin(result.redirect_host);
        qr.scanned = true;
      }
      if (result?.status === 'confirmed') {
        const accountId = identifier.parse(result.ilink_bot_id);
        const userId = identifier.parse(result.ilink_user_id);
        const token = z.string().trim().min(1).max(2048).parse(result.bot_token);
        // Keep a distinct follow-up destination even if a new scan returns the same account and token.
        const secret = await crypto.encrypt(JSON.stringify([accountId, userId, token, randomUUID()]));
        await serial(async () => {
          if (!currentQr(qr)) return;
          const sameAccount = binding?.accountId === accountId && binding.userId === userId;
          const next = { accountId, userId, secret, enabled: true, unattended: false, origin: trustedWechatOrigin(result.baseurl || origin),
            cursor: sameAccount ? binding.cursor : '', seen: sameAccount ? binding.seen : [],
            lastReceived: sameAccount ? binding.lastReceived : undefined };
          await save(next);
          if (closed) return;
          binding = { ...next, token, version: randomUUID() };
          cancelQr();
          error = undefined;
          startRunner();
        });
        return;
      }
      if (['expired', 'binded_redirect', 'need_verify_code', 'verify_code_blocked'].includes(result?.status)) {
        error = result.status === 'expired' ? reason.expired : reason.login;
        cancelQr();
        return;
      }
      await sleep(850, undefined, { signal: qr.signal });
    }
    if (attempt === qr && !closed) {
      error = reason.expired;
      cancelQr();
    }
  }

  async function startQr() {
    cancelQr();
    const controller = new AbortController();
    const qr = { controller, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(240_000)]) };
    attempt = qr;
    error = undefined;
    try {
      Object.assign(qr, await api.startQr(qr.signal));
      if (!currentQr(qr)) return;
      background(finishQr(qr).catch(() => {
        if (attempt !== qr || closed) return;
        error = qr.signal.aborted ? reason.expired : reason.login;
        cancelQr();
      }));
    } catch {
      if (attempt !== qr || closed) return;
      error = reason.login;
      cancelQr();
    }
  }

  try {
    const saved = storedBinding.parse(JSON.parse(await readFile(file, 'utf8')));
    const [accountId, userId, token] = JSON.parse(await crypto.decrypt(saved.secret));
    if (accountId !== saved.accountId || userId !== saved.userId || typeof token !== 'string' || !token) {
      throw new Error('invalid-wechat-binding');
    }
    binding = { ...saved, token, version: randomUUID() };
    state = 'disabled';
  } catch (failure) {
    if (failure.code !== 'ENOENT') error = reason.record;
  }

  const disposers = [
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      const entry = pending.get(message.source?.rpcId);
      if (!entry || !current(entry.run) || !router.acceptsInput(agent.id)) return;
      entry.session = agent.session;
      entry.turn = turn;
      startTyping(entry);
    }),
    ctx.on('agent/inbox/discarded', ({ message }) => discardPending(message.source?.rpcId)),
    ctx.on('session/disposed', session => {
      for (const entry of pending.values()) if (entry.session === session) discardPending(entry.requestId);
    }),
    ctx.on('session/event', (session, event) => {
      for (const entry of pending.values()) {
        if (entry.session !== session) continue;
        // DSH appends user/message without a turn number between claim and turn/end.
        if (event.type === 'user/message') {
          const source = event.data.source;
          if (['user', 'agent-message'].includes(source?.kind) && source.rpcId !== entry.requestId) entry.mixed = true;
          continue;
        }
        if (entry.turn !== event.data?.turn) continue;
        if (event.type === 'assistant/message' && !event.data.interrupted) {
          entry.reply = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('');
        } else if (event.type === 'turn/end') {
          discardPending(entry.requestId);
          if (entry.mixed) entry.reply = '本轮还有其他消息，请在 WorkPai 中查看完整回复。';
          if (['completed', 'max-tokens'].includes(event.data.reason.kind)) background(deliver(entry));
        }
      }
    }),
  ];
  startRunner();

  // Existing subscriptions still use the original saved binding, including older three-field records.
  function destination() {
    return binding && createHash('sha256').update(binding.secret).digest('hex');
  }

  function desktopFollowupDestination() {
    if (runner && current(runner) && binding.followupContext) return destination();
  }

  return {
    followupDestination(requestId) {
      const entry = pending.get(requestId);
      if (entry && canReply(entry)) return destination();
    },
    desktopFollowupDestination,
    get unattendedEnabled() { return Boolean(binding?.enabled && binding.unattended); },
    unattendedDestination() {
      if (binding?.unattended) return desktopFollowupDestination();
    },
    isFollowupTarget(target) { return Boolean(target) && target === destination(); },
    async sendFollowup(target, text, clientId, valid, signal) {
      if (!target || target !== destination()) return 'expired';
      const run = runner;
      if (!run || !current(run) || signal?.aborted) return 'retry';
      const contextToken = binding.followupContext && await crypto.decrypt(binding.followupContext);
      if (target !== destination()) return 'expired';
      if (!current(run) || signal?.aborted || !valid()) return 'retry';
      async function record(outcome) {
        try {
          await diagnostics?.write('info', 'wechat.follow-up', {
            category: 'feature', operationId: clientId, stage: 'send', outcome,
          });
        } catch {}
      }
      try {
        const deliverySignal = signal ? AbortSignal.any([run.signal, signal]) : run.signal;
        void record('sending');
        await api.send(binding, { clientId, text, contextToken, signal: deliverySignal });
        void record('acknowledged');
        return 'sent';
      } catch (failure) {
        void record(failure instanceof WechatApiError ? 'rejected' : 'unknown');
        if (current(run) && !signal?.aborted) {
          if (failure.expired) expireBinding();
          else error = reason.reply;
        }
        return 'retry';
      }
    },
    async sendFileFollowup(target, file, clientId, valid) {
      if (target !== 'desktop' && target !== destination()) return 'expired';
      const run = runner;
      const recordFailure = async (stage, failure) => {
        await diagnostics?.write('error', 'wechat.file-send-failed', { category: 'feature', outcome: 'failed', stage,
          errorName: failure?.cause?.name ?? failure?.name,
          errorCode: failure?.cause?.code ?? failure?.code,
          httpStatus: failure?.cause?.httpStatus ?? failure?.httpStatus,
        }).catch(() => {});
        if (current(run)) error = reason.reply;
        return 'retry';
      };
      if (!run || !current(run)) return recordFailure('runner', { code: 'wechat_runner_unavailable' });
      if (!binding.followupContext) return recordFailure('context', { code: 'wechat_context_unavailable' });
      let stage = 'prepare';
      try {
        const contextToken = await crypto.decrypt(binding.followupContext);
        if (!current(run)) return recordFailure('preflight', { code: 'wechat_send_runner_changed' });
        if (target !== 'desktop' && target !== destination()) {
          return recordFailure('preflight', { code: 'wechat_send_destination_changed' });
        }
        if (!valid()) return recordFailure('preflight', { code: 'wechat_send_request_invalidated' });
        await api.sendMedia(binding, { clientId, name: file.name, data: file.bytes, contextToken, signal: run.signal,
          onStage: nextStage => { stage = nextStage; } });
        return 'sent';
      } catch (failure) {
        return recordFailure(failure?.stage ?? stage, failure);
      }
    },
    async handle(request, pathname) {
      if (!pathname.startsWith(route)) return;
      if (request.method !== 'POST' || request.headers.get('x-workpai-wechat') !== '1'
        || request.headers.get('sec-fetch-site') === 'cross-site') return new Response(null, { status: 403 });
      const action = pathname.slice(route.length);
      let test;
      try {
        switch (action) {
          case 'status': break;
          case 'qr': await startQr(); break;
          case 'cancel': cancelQr(); break;
          case 'unattended-read': {
            const body = await request.json().catch(() => null);
            if (typeof body?.conversationId !== 'string' || !body.conversationId || body.conversationId.length > 512
              || typeof body.messageId !== 'string' || !body.messageId || body.messageId.length > 1024) {
              return new Response(null, { status: 400 });
            }
            onUnattendedRead?.(body.conversationId, body.messageId);
            return new Response(null, { status: 204 });
          }
          case 'unattended':
          case 'enabled': {
            const body = await request.json().catch(() => null);
            if (typeof body?.[action] !== 'boolean' || (action === 'unattended' && typeof body.bindingVersion !== 'string')) {
              return new Response(null, { status: 400 });
            }
            await serial(async () => {
              if (!binding || closed || binding[action] === body[action]) return;
              // A scan can finish between displaying the switch and applying the change.
              if (body.bindingVersion !== undefined && body.bindingVersion !== binding.version) return;
              const next = { ...binding, [action]: body[action] };
              await save(next);
              binding = next;
              if (action === 'unattended') {
                if (!next.unattended) onUnattendedReset?.();
                return;
              }
              error = undefined;
              state = 'disabled';
              startRunner();
            });
            break;
          }
          case 'unbind':
            cancelQr();
            await serial(async () => {
              await rm(file, { force: true });
              stopRunner();
              binding = undefined;
              state = 'unbound';
              error = undefined;
            });
            break;
          case 'test':
            test = state === 'connected' && runner?.lastContact > Date.now() - 85_000;
            break;
          default: return new Response(null, { status: 404 });
        }
        return Response.json({ ...status(), ...(test !== undefined && { test }) }, { headers: { 'cache-control': 'no-store' } });
      } catch {
        return Response.json({ error: '无法更新微信绑定，请重试。' }, { status: 500 });
      }
    },
    async close() {
      closed = true;
      cancelQr();
      stopRunner();
      disposers.forEach(dispose => dispose());
      await Promise.allSettled([...jobs, writes]);
    },
  };
}
