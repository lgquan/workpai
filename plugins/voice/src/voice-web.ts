import type { VoiceSessionId, VoiceEvent, VoiceSessionInfo } from './voice-types.js';
import { VoiceOperations, type OperationFactory } from './voice-operations.js';
import type { IncomingHttpHeaders } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import { VoiceCommandCallId, VoiceTaskId } from "./voice-runtime.js";
import { randomUUID } from "node:crypto";
import z from "@deepseek-ai/schemastery";
import { SessionId } from "@deepseek-ai/dsh-session";
import WebSocket, { type RawData, WebSocketServer } from "ws";
export { readCallSettings } from './settings.js';
export { readBailianApiKey } from './voice-tts.js';
//#region packages/voice-web/src/loopback-hostname.ts
/**
* Browser-safe, zero-dependency loopback classification shared by the `/api`
* Host fence and the package's `ctx.connection` state. The predicate stays
* package-internal; client plugins consume the derived state through Cordis.
*/
/**
* Whether a normalized URL hostname names the local loopback authority.
* @param hostname - WHATWG URL hostname (IPv6 literals retain brackets).
* @returns true for localhost, IPv6 loopback, or any IPv4 address in 127/8.
*/
function isLoopbackHostname(hostname: string): boolean {
	if (hostname === "localhost" || hostname === "[::1]") return true;
	const parts = hostname.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
//#endregion
//#region packages/voice-web/src/api-request-trust.ts
function header(headers: IncomingHttpHeaders | Headers, name: string): string | undefined {
	if (headers instanceof Headers) return headers.get(name) ?? void 0;
	const value = headers[name];
	return typeof value === "string" ? value : void 0;
}
/** Normalized URL of a Host-header authority (hostname lowercased, default port stripped, IPv6 bracketed), or undefined when unparsable. */
function parseAuthority(authority: string): URL | undefined {
	try {
		return new URL(`http://${authority}`);
	} catch {
		return;
	}
}
/**
* Assert one configured `trustedHosts` entry is a bare authority (`host` or
* `host:port`) in canonical form: it must survive WHATWG parsing unchanged
* (case aside). Anything parsing would silently rewrite is refused as a typo
* that must fail the load loudly instead of being ignored until requests 403
* or quietly changing the grant: URL parts beyond the authority
* (`harness.internal/path`, `user@harness.internal` — which would authorize
* the embedded hostname), stripped whitespace, a dangling colon or
* zero-padded port (which would broaden an intended exact-port grant to every
* port), and non-canonical host spellings (`0x7f.0.0.1`, percent-encoding,
* unbracketed IPv6; IDN hosts are declared in punycode, the form the wire
* carries).
* @param entry - the configured value, verbatim.
*/
function assertTrustedAuthority(entry: string): void {
	const entryUrl = parseAuthority(entry);
	if (entryUrl !== void 0 && canonicalAuthority(entry, entryUrl) === entry.toLowerCase()) return;
	throw new Error(`client-connection: trustedHosts entry ${JSON.stringify(entry)} is not a bare host[:port] authority`);
}
/**
* Canonical form of a parsed authority: `hostname` when no port was written,
* else `hostname:port`. The port is judged from URL parses under both special
* schemes (their default ports differ, so `:80` and `:443` still count as
* explicit), never from the raw string, where WHATWG trimming would misread
* shapes like `host:port ` as port-less.
*/
function canonicalAuthority(entry: string, entryUrl: URL): string {
	const port = entryUrl.port !== "" ? entryUrl.port : new URL(`https://${entry}`).port;
	return port === "" ? entryUrl.hostname : `${entryUrl.hostname}:${port}`;
}
/**
* Whether the request authority matches a `trustedHosts` entry. An entry with
* an explicit port matches that exact authority; a port-less entry matches the
* hostname on any port (the shape the CLI derives for IP-literal LAN serving,
* where the bound port may be OS-assigned). Both sides compare through WHATWG
* normalization, so case and a redundant `:80` never decide trust.
*/
function isTrustedAuthority(hostUrl: URL, trustedHosts: readonly string[]): boolean {
	return trustedHosts.some((entry) => {
		const entryUrl = parseAuthority(entry);
		if (entryUrl === void 0) return false;
		return canonicalAuthority(entry, entryUrl) === entryUrl.hostname ? entryUrl.hostname === hostUrl.hostname : entryUrl.host === hostUrl.host;
	});
}
/**
* Decide whether one /api request may reach the RPC bridge.
* @param request - Node HTTP or Fetch request facts (headers).
* @param trustedHosts - non-loopback authorities this deployment serves: exact `host:port`, or port-less `host` matching any port.
* @returns true when the Host is ours (loopback or trusted) and any attached browser markers are same-origin.
*/
function isTrustedApiRequest(request: ApiTrustRequest, trustedHosts: readonly string[]): boolean {
	const host = header(request.headers, "host");
	if (host === void 0) return false;
	const hostUrl = parseAuthority(host);
	if (hostUrl === void 0) return false;
	if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false;
	if (header(request.headers, "sec-fetch-site") === "cross-site") return false;
	const origin = header(request.headers, "origin");
	if (origin === void 0) return true;
	try {
		return new URL(origin).host === hostUrl.host;
	} catch {
		return false;
	}
}
//#endregion
//#region packages/voice-web/src/index.ts
/** Dedicated browser WebSocket carrier for realtime voice audio and events. @module @flowingspring/voice-web */
const name = "voice-web";
const inject = ["screenVoice", "webServer"];
/** Dedicated browser voice upgrade pathname. */
const VOICE_PATH = "/screen-voice/voice";
const Config = z.object({
	trustedHosts: z.array(String).default([]),
	maxAudioFrameBytes: z.natural().min(1).default(65536)
});
/** Register the `/voice` upgrade route. @param ctx - web and voice context. @param config - trust and frame limits. */
function apply(ctx: Context, config: WebVoiceConfig = {}): void {
	const trustedHosts = config.trustedHosts ?? [];
	for (const authority of trustedHosts) assertTrustedAuthority(authority);
	const maxAudioFrameBytes = config.maxAudioFrameBytes ?? 65536;
	const server = new WebSocketServer({
		noServer: true,
		maxPayload: maxAudioFrameBytes
	});
	ctx.effect(() => ctx.webServer.registerUpgrade({
		path: VOICE_PATH,
		handler: (request, socket, head) => {
			const rejection = isTrustedApiRequest(request, trustedHosts)
				? ctx.connection?.requestRejection?.(request) : 403;
			if (rejection !== undefined) {
				const reason = rejection === 401 ? "Unauthorized" : "Forbidden";
				socket.end(`HTTP/1.1 ${rejection} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
				return;
			}
			server.handleUpgrade(request, socket, head, (websocket) => {
				/* v8 ignore next -- node:http always sets url on server upgrade requests */
				const sessionId = new URL(request.url ?? "/voice", "http://voice.local").searchParams.get("sessionId");
				void attachVoiceSocket(ctx, websocket, sessionId ?? "");
			});
		}
	}), "voice-web route");
	ctx.effect(() => async () => {
		for (const socket of server.clients) socket.terminate();
		await new Promise<void>((resolve, reject) => {
			server.close((error) => {
				if (error === void 0) resolve();
				else reject(error);
			});
		});
	}, "voice-web sockets");
}
export interface VoiceSocket {
	readonly readyState: number;
	once(event: "close", listener: () => void): void;
	on(event: "error", listener: (error: Error) => void): void;
	on(event: "message", listener: (data: RawData, isBinary: boolean) => void): void;
	send(data: string | Uint8Array): void;
	send(data: string | Uint8Array, options: { binary: boolean }): void;
	close(code?: number, reason?: string): void;
}

/** Run the existing PCM and JSON protocol over a WebSocket or trusted desktop carrier. */
export async function attachVoiceSocket(
	ctx: Pick<Context, 'screenVoice' | 'logger'>,
	socket: VoiceSocket,
	sessionId: string,
	{ closeOnDisconnect = false, allowScreenSharing = true, router, operations }: {
		operations?: OperationFactory;
		closeOnDisconnect?: boolean; allowScreenSharing?: boolean; router?: import('./voice-types.js').WorkerVoiceTarget['submit'];
	} = {},
): Promise<void> {
	const voice = ctx.screenVoice;
	const trusted = closeOnDisconnect && !router ? operations : undefined;
	let opening: AbortController | undefined;
	let session: VoiceSessionInfo | undefined;
	let unsubscribe: (() => void) | undefined;
	let releaseAudio: (() => void) | undefined;
	let controller: VoiceOperations | undefined;
	let speakerEnabled = true;
	let voiceUnavailable: string | undefined;
	const state = {
		closed: false,
		finalClose: false,
		transition: 0,
	};
	const finalClose = (id: VoiceSessionId, source?: 'frontend') => {
		voice.close(id, { source }).catch((error) => {
			ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
		});
	};
	socket.once("close", () => {
		state.closed = true;
		opening?.abort();
		controller?.close();
		releaseAudio?.();
		unsubscribe?.();
		if (!session) return;
		if (state.finalClose || closeOnDisconnect) finalClose(session.id);
		else voice.detach(session.id);
	});
	socket.on("error", (error) => {
		/* v8 ignore next -- other WebSocket errors are transport loss and retain the provider for reconnect */
		if ((error as Error & { code?: string }).code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") state.finalClose = true;
	});
	try {
		if (!sessionId) {
			state.finalClose = true;
			socket.close(1008, "sessionId is required");
			return;
		}
		const desktopUnavailable = await trusted?.unavailable?.();
		const openCall = async () => {
			if (state.closed) return;
			opening = closeOnDisconnect ? new AbortController() : undefined;
			const signal = opening?.signal;
			let next: VoiceSessionInfo;
			try {
				if (trusted?.callAvailable && !await trusted.callAvailable()) {
					throw new Error('请在语音设置中配置阿里云百炼 API Key。');
				}
				signal?.throwIfAborted();
				next = await voice.open(SessionId(sessionId), signal, router);
			} catch (error) {
				if (state.closed || signal?.aborted) return;
				if (!trusted) throw error;
				voiceUnavailable = '普通语音暂不可用，请检查百炼配置和网络。';
				return;
			}
			if (state.closed || signal?.aborted) {
				finalClose(next.id);
				return;
			}
			session = next;
			voiceUnavailable = undefined;
			unsubscribe = voice.subscribe(next.id, event => {
				if (session !== next) return;
				sendEvent(socket, event);
				if (event.type === "closed") {
					state.finalClose = true;
					socket.close(1011, "voice provider closed");
				}
			});
		};
		const suspendCall = async () => {
			state.transition++;
			opening?.abort();
			releaseAudio ??= voice.reserveAudio();
			if (!session) return;
			const { id } = session;
			speakerEnabled = voice.isSpeakerEnabled(id);
			session = undefined;
			unsubscribe?.();
			unsubscribe = undefined;
			await voice.close(id, { source: 'frontend' });
		};
		const restoreCall = async (released: Promise<void>) => {
			if (state.closed) return;
			const transition = ++state.transition;
			sendEvent(socket, { type: 'call.availability', desktopOnly: true, message: voiceUnavailable ?? '正在恢复普通语音通话…' });
			sendEvent(socket, { type: 'operation.state', active: false, mode: 'hold', message: '' });
			sendEvent(socket, { type: 'speaker.updated', enabled: speakerEnabled });
			await released;
			if (state.closed || transition !== state.transition) return;
			// A temporary outage while restoring the previous call must not
			// disable all later restores on this still-open Marina transport.
			await openCall();
			if (state.closed || transition !== state.transition) return;
			releaseAudio?.();
			releaseAudio = undefined;
			if (session && speakerEnabled !== voice.isSpeakerEnabled(session.id)) voice.setSpeakerEnabled(session.id, speakerEnabled);
			sendEvent(socket, { type: 'call.availability', desktopOnly: !session, message: voiceUnavailable });
		};
		await openCall();
		if (state.closed) return;
		speakerEnabled = session ? voice.isSpeakerEnabled(session.id) : false;
		const marina = trusted && !session?.worker ? trusted : undefined;
		if (marina && !desktopUnavailable) {
			controller = new VoiceOperations(sessionId, marina, event => sendEvent(socket, event), suspendCall, restoreCall,
				(signal, emit) => voice.openTranscription(sessionId, signal, emit));
		}
		socket.send(JSON.stringify({
			type: "ready",
			...(marina && {
				allowOperations: true, allowDesktopControl: Boolean(controller), desktopUnavailable,
				desktopOnly: !session, message: voiceUnavailable,
			}),
			voiceSessionId: session?.id ?? randomUUID(),
			speakerEnabled,
			allowScreenSharing,
			screenSharing: session ? voice.isScreenSharing(session.id) : false,
			manualSubmitEnabled: session ? voice.isManualSubmitEnabled(session.id) : false,
			activity: session && voice.currentCallActivity(session.id),
			result: session && voice.currentCallResult(session.id),
			spokenPendingTaskIds: session ? voice.pendingSpokenTaskIds(session.id) : [],
			audio: session?.audio ?? { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' },
			interactionMode: session?.interactionMode ?? 'frontend-agent',
			...(session?.worker && { worker: true })
		}));
		socket.on("message", (data, isBinary) => {
			const frame = data as Buffer;
			if (isBinary) {
				if (controller?.active) controller.appendAudio(frame);
				else if (session) voice.appendAudio(session.id, frame);
				return;
			}
			let control: Record<string, unknown>;
			const text = frame.toString("utf8");
			try {
				control = JSON.parse(text);
			} catch {
				state.finalClose = true;
				socket.close(1008, "invalid control frame");
				return;
			}
			if (control === null || typeof control !== "object") {
				state.finalClose = true;
				socket.close(1008, "invalid control frame");
				return;
			}
			const type = control.type;
			if (type === "session.close") {
				state.finalClose = true;
				if (session) {
					unsubscribe?.();
					unsubscribe = undefined;
					finalClose(session.id, 'frontend');
					session = undefined;
				}
				socket.close(1e3, "voice session closed");
				return;
			}
			if (controller?.active || type === "operation.control") {
				if (controller) controller.control(control);
				else if (marina) sendEvent(socket, { type: 'operation.state', active: false, mode: 'hold',
					message: desktopUnavailable || '请在「设置 → 模型」配置图文模型后重新打开 Marina 浮窗。' });
				else socket.close(1008, "desktop control unavailable");
				return;
			}
			if (!session) {
				if (type === "speaker.set" && typeof control.enabled === "boolean") {
					speakerEnabled = control.enabled;
					sendEvent(socket, { type: 'speaker.updated', enabled: speakerEnabled });
				}
				return;
			}
			if (type === "audio.push-to-talk.start") voice.beginManualUtterance(session.id);
			else if (type === "audio.commit") voice.commitAudio(session.id);
			else if (type === "audio.finish") voice.finishAudio(session.id);
			else if (type === "response.interrupt") voice.interruptResponse(session.id, { source: "frontend" });
			else if (type === "speaker.set") {
				if (typeof control.enabled !== "boolean") {
					state.finalClose = true;
					socket.close(1008, "speaker enabled must be boolean");
					return;
				}
				voice.setSpeakerEnabled(session.id, control.enabled);
			}
			else if (type === "screen-sharing.set") {
				if (typeof control.enabled !== "boolean") {
					state.finalClose = true;
					socket.close(1008, "screen sharing enabled must be boolean");
					return;
				}
				if (allowScreenSharing) voice.setScreenSharing(session.id, control.enabled, marina?.captureScreen);
			}
			else if (type === "playback.ended") voice.playbackEnded(session.id);
			else if (type === "task.cancel") {
				const taskId = control.taskId;
				if (typeof taskId !== "string" || taskId === "") {
					state.finalClose = true;
					socket.close(1008, "taskId is required");
					return;
				}
				voice.submitTaskCommand(session.id, {
					id: VoiceCommandCallId(`browser:${randomUUID()}`),
					command: {
						type: "cancel_task",
						taskId: VoiceTaskId(taskId)
					}
				});
			} else if (type === "text.submit") {
				const submitted = control.text;
				if (typeof submitted !== "string" || submitted.trim() === "") {
					state.finalClose = true;
					socket.close(1008, "text is required");
					return;
				}
				voice.submitText(session.id, submitted);
			} else {
				state.finalClose = true;
				socket.close(1008, "unknown control frame");
			}
		});
	} catch (error) {
		if (state.closed) return;
		state.finalClose = true;
		if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({
			type: "error",
			message: String(error)
		}));
		socket.close(1011, "voice setup failed");
	}
}
function sendEvent(socket: VoiceSocket, event: VoiceEvent): void {
	/* v8 ignore next -- the close-race guard cannot be scheduled deterministically */
	if (socket.readyState !== WebSocket.OPEN) return;
	if (event.type === "output_audio.delta") socket.send(event.audio, { binary: true });
	else socket.send(JSON.stringify(event));
}
//#endregion
export { Config, VOICE_PATH, apply, inject, name };

interface ApiTrustRequest {
  headers: IncomingHttpHeaders | Headers
}

export interface WebVoiceConfig {
  /** Extra host authorities trusted for the /voice upgrade, beyond the Web surface defaults. */
  readonly trustedHosts?: string[]
  /** Maximum accepted audio frame size in bytes. */
  readonly maxAudioFrameBytes?: number
}
