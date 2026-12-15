import { resolveVoiceTools } from '#lib/voice/tools.ts';
import { systemTextItem, userTextItem } from '../items';
import { PCM_RATE } from '../pcm';
import {
	RealtimeConnectError,
	type InputTranscription,
	type RealtimeClient,
	type RealtimeClientHandlers,
	type RealtimeClientOptions,
	type RealtimeServerEvent,
	type SystemContextResult,
	type WireTurnDetection
} from '../types';
import {
	DEFAULT_INPUT_TRANSCRIPTION_MODEL,
	DEFAULT_MODEL,
	DEFAULT_VOICE,
	realtimeUrl
} from './constants';

export type {
	RealtimeClient,
	RealtimeClientHandlers,
	RealtimeClientOptions,
	RealtimeServerEvent,
	WireTurnDetection
};

export type XaiSessionUpdateConfig = {
	model: string;
	voice: string;
	inputTranscription: InputTranscription | null;
	asyncTasksEnabled: boolean;
	hermesEnabled: boolean;
	outputSpeed?: number | null;
};

/**
 * Pure builder of the xAI `session.update` message. Every optional feature is a conditional
 * spread, so a configuration without it produces the byte-identical payload it always did
 * (pinned by xai/sessionPayload.test.ts).
 */
export function buildXaiSessionUpdate(
	state: { instructions: string; turnDetection: WireTurnDetection },
	config: XaiSessionUpdateConfig
) {
	const { inputTranscription, outputSpeed } = config;
	return {
		type: 'session.update',
		session: {
			model: config.model,
			voice: config.voice,
			instructions: state.instructions,
			turn_detection: state.turnDetection,
			tools: [...resolveVoiceTools(config.asyncTasksEnabled, config.hermesEnabled)],
			audio: {
				input: {
					format: { type: 'audio/pcm', rate: PCM_RATE },
					// Conditional: flag off (inputTranscription null) must produce a byte-identical
					// payload to before this feature existed — see VoicePersona.reviewConversationForMemory.
					...(inputTranscription
						? {
								transcription: {
									model: inputTranscription.model || DEFAULT_INPUT_TRANSCRIPTION_MODEL,
									...(inputTranscription.languageHint
										? { language_hint: inputTranscription.languageHint }
										: {})
								}
							}
						: {})
				},
				output: {
					format: { type: 'audio/pcm', rate: PCM_RATE },
					// Conditional: unset speed leaves the output block byte-identical.
					...(typeof outputSpeed === 'number' && Number.isFinite(outputSpeed)
						? { speed: outputSpeed }
						: {})
				}
			}
		}
	};
}

/**
 * Browser WebSocket client for xAI realtime.
 * Auth via subprotocol `xai-client-secret.<ephemeral>` (browsers cannot set Authorization).
 * Waits for `session.updated` before resolving connect (append only after ready).
 *
 * Caches last instructions + turn_detection so locale refresh / partial updates
 * never reset VAD back to null.
 */
export function createRealtimeClient(
	handlers: RealtimeClientHandlers = {},
	options: RealtimeClientOptions = {}
): RealtimeClient {
	let ws: WebSocket | null = null;
	let ready = false;
	let connectGeneration = 0;
	let cachedInstructions = '';
	let cachedTurnDetection: WireTurnDetection = null;
	/** The system-context item in flight (at most one), awaiting `conversation.item.added`. */
	let pendingSystem: {
		resolve: (r: SystemContextResult) => void;
		timer: ReturnType<typeof setTimeout>;
	} | null = null;

	/** When the last system-context item was sent: an error naming it may arrive after our wait. */
	let systemSentAt = 0;
	const SYSTEM_ERROR_WINDOW_MS = 5000;
	/** Set once the provider rejected a system item on this client: later sends answer 'error'. */
	let systemRejected = false;

	function settleSystem(result: SystemContextResult) {
		const p = pendingSystem;
		if (!p) return;
		pendingSystem = null;
		clearTimeout(p.timer);
		p.resolve(result);
	}
	const model = options.model?.trim() || DEFAULT_MODEL;
	const voice = options.voice?.trim() || DEFAULT_VOICE;
	const inputTranscription: InputTranscription | null = options.inputTranscription ?? null;
	const asyncTasksEnabled = options.asyncTasksEnabled ?? true;
	const hermesEnabled = options.hermesEnabled ?? true;

	function sessionUpdatePayload() {
		return buildXaiSessionUpdate(
			{ instructions: cachedInstructions, turnDetection: cachedTurnDetection },
			{
				model,
				voice,
				inputTranscription,
				asyncTasksEnabled,
				hermesEnabled,
				outputSpeed: options.outputSpeed
			}
		);
	}

	function send(obj: Record<string, unknown>) {
		if (!ws || ws.readyState !== WebSocket.OPEN) return;
		ws.send(JSON.stringify(obj));
	}

	function close() {
		ready = false;
		settleSystem('timeout');
		const sock = ws;
		ws = null;
		if (sock) {
			try {
				sock.onopen = null;
				sock.onmessage = null;
				sock.onerror = null;
				sock.onclose = null;
				if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
					sock.close();
				}
			} catch {
				/* ignore */
			}
		}
	}

	function updateInstructions(instructions: string) {
		cachedInstructions = instructions;
		if (!ws || ws.readyState !== WebSocket.OPEN) return;
		send(sessionUpdatePayload());
	}

	function setTurnDetection(turnDetection: WireTurnDetection) {
		cachedTurnDetection = turnDetection;
		if (!ws || ws.readyState !== WebSocket.OPEN) return;
		send(sessionUpdatePayload());
	}

	async function connect(
		token: string,
		instructions: string,
		turnDetection: WireTurnDetection = null
	): Promise<void> {
		close();
		const gen = ++connectGeneration;
		ready = false;
		cachedInstructions = instructions;
		cachedTurnDetection = turnDetection;

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			/** True once `onopen` sent the session.update (a close after it differs from a refused handshake). */
			let sessionUpdateSent = false;
			/** Pending "socket error before settle" timer: the browser fires `close` (with the code)
			 * right after `error`, so we give it a moment before failing without a code. */
			let errorTimer: ReturnType<typeof setTimeout> | null = null;
			const clearErrorTimer = () => {
				if (errorTimer !== null) {
					clearTimeout(errorTimer);
					errorTimer = null;
				}
			};
			const fail = (reason: string | Error) => {
				if (settled || gen !== connectGeneration) return;
				settled = true;
				clearErrorTimer();
				clearTimeout(timeout);
				ready = false;
				close();
				reject(typeof reason === 'string' ? new Error(reason) : reason);
			};

			let sock: WebSocket;
			try {
				sock = new WebSocket(realtimeUrl(model), [`xai-client-secret.${token}`]);
			} catch (err) {
				reject(err instanceof Error ? err : new Error('websocketFailed'));
				return;
			}
			ws = sock;

			const timeout = setTimeout(() => {
				fail('sessionConnectTimeout');
			}, 20000);

			sock.onopen = () => {
				if (gen !== connectGeneration) return;
				handlers.onOpen?.();
				send(sessionUpdatePayload());
				sessionUpdateSent = true;
			};

			sock.onmessage = (ev) => {
				if (gen !== connectGeneration) return;
				let event: RealtimeServerEvent;
				try {
					event = JSON.parse(String(ev.data)) as RealtimeServerEvent;
				} catch {
					return;
				}

				// A system-context item the provider refuses answers with an `error` that names the
				// rejected event type (no client event_id is echoed). That is a harmless loss of the
				// notes, not a dead session: settle the pending item and keep it away from onEvent /
				// onError, which would fail and reconnect the whole session.
				if (
					(pendingSystem || Date.now() - systemSentAt < SYSTEM_ERROR_WINDOW_MS) &&
					event.type === 'error' &&
					typeof event.error?.message === 'string' &&
					event.error.message.includes('conversation.item.create')
				) {
					console.warn('Hermes Voice: provider rejected the cross-session notes item');
					systemRejected = true;
					systemSentAt = 0;
					settleSystem('error');
					// The per-page breaker lives outside this (per-connect) client; it must hear about a
					// rejection even when it arrives after the caller stopped waiting.
					handlers.onSystemRejected?.();
					return;
				}
				if (
					pendingSystem &&
					event.type === 'conversation.item.added' &&
					(event.item as { role?: unknown } | undefined)?.role === 'system'
				) {
					// Confirmed: an identically worded error later is a normal error again.
					systemSentAt = 0;
					settleSystem('ok');
				}

				// A server `error` event is not a transport failure (see RealtimeClientHandlers):
				// before the session is ready it rejects connect() and nothing else; afterwards it
				// reaches the caller through onEvent only, and the socket stays open.
				if (event.type === 'error' && !settled) {
					fail(
						(typeof event.error?.message === 'string' && event.error.message) ||
							'realtimeSessionError'
					);
					return;
				}

				handlers.onEvent?.(event);

				if (event.type === 'session.updated') {
					ready = true;
					if (!settled) {
						settled = true;
						clearErrorTimer();
						clearTimeout(timeout);
						resolve();
					}
				}
			};

			sock.onerror = () => {
				if (gen !== connectGeneration) return;
				if (settled) {
					handlers.onError?.('websocketError');
					return;
				}
				// Before settle: the browser fires `close` (carrying the code) right after `error`.
				// Wait briefly for it so the rejection can carry the code; else fail without one.
				if (errorTimer === null) {
					errorTimer = setTimeout(() => {
						errorTimer = null;
						fail('websocketError');
					}, 1000);
				}
			};

			sock.onclose = (closeEv) => {
				clearTimeout(timeout);
				clearErrorTimer();
				ready = false;
				if (ws === sock) ws = null;
				settleSystem('timeout');
				if (settled) {
					handlers.onClose?.(closeEv);
					return;
				}
				fail(
					new RealtimeConnectError(closeEv.reason || 'websocketClosed', {
						closeCode: closeEv.code,
						afterSessionUpdate: sessionUpdateSent
					})
				);
			};
		});
	}

	return {
		usesMediaTracks: false,
		supportsBargeIn: false,
		get ready() {
			return ready;
		},
		get open() {
			return !!ws && ws.readyState === WebSocket.OPEN;
		},
		connect,
		updateInstructions,
		setTurnDetection,
		send,
		appendAudio(base64Pcm16: string) {
			if (!ready) return;
			send({ type: 'input_audio_buffer.append', audio: base64Pcm16 });
		},
		commitAndRespond(response?: Record<string, unknown>) {
			send({ type: 'input_audio_buffer.commit' });
			send(
				response !== undefined ? { type: 'response.create', response } : { type: 'response.create' }
			);
		},
		cancelResponse() {
			send({ type: 'response.cancel' });
		},
		clearInputBuffer() {
			send({ type: 'input_audio_buffer.clear' });
		},
		sendFunctionCallOutput(callId: string, output: string) {
			send({
				type: 'conversation.item.create',
				item: {
					type: 'function_call_output',
					call_id: callId,
					output
				}
			});
		},
		sendUserText(text: string) {
			if (!ready) return;
			send({ type: 'conversation.item.create', item: userTextItem(text) });
		},
		sendSystemContext(text: string, timeoutMs = 1500) {
			if (systemRejected || !ws || ws.readyState !== WebSocket.OPEN || !ready) {
				return Promise.resolve('error');
			}
			settleSystem('timeout');
			systemSentAt = Date.now();
			return new Promise<SystemContextResult>((resolve) => {
				pendingSystem = { resolve, timer: setTimeout(() => settleSystem('timeout'), timeoutMs) };
				send({ type: 'conversation.item.create', item: systemTextItem(text) });
			});
		},
		respond(response?: Record<string, unknown>) {
			send(
				response !== undefined ? { type: 'response.create', response } : { type: 'response.create' }
			);
		},
		close
	};
}
