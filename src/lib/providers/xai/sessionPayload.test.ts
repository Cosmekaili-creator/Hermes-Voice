import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildXaiSessionUpdate, createRealtimeClient } from './client';
import { resolveVoiceTools } from '#lib/voice/tools.ts';
import {
	XAI_HANDS_FREE_TURN_DETECTION,
	type RealtimeClientOptions,
	type WireTurnDetection
} from '../types';

/**
 * Drives the REAL client through a fake WebSocket, so it pins the exact wire bytes of the
 * session.update a binding WITHOUT the newer persona fields has always produced (golden
 * captured from the code before the optional fields existed).
 */
class FakeWebSocket {
	static OPEN = 1;
	static CONNECTING = 0;
	static instances: FakeWebSocket[] = [];
	readyState = 1;
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((ev: { data: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	onclose: ((ev: unknown) => void) | null = null;
	constructor() {
		FakeWebSocket.instances.push(this);
	}
	send(data: string) {
		this.sent.push(data);
	}
	close() {
		this.readyState = 3;
	}
}

async function firstSessionUpdate(
	options: RealtimeClientOptions,
	td: WireTurnDetection = null
): Promise<string> {
	FakeWebSocket.instances = [];
	vi.stubGlobal('WebSocket', FakeWebSocket);
	const client = createRealtimeClient({}, options);
	const p = client.connect('tok', 'INSTR', td);
	const ws = FakeWebSocket.instances[0]!;
	ws.onopen?.();
	ws.onmessage?.({ data: JSON.stringify({ type: 'session.updated' }) });
	await p;
	return ws.sent[0]!;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

// Tools come from resolveVoiceTools; the surrounding bytes are pinned literally, captured from
// the code before the optional fields existed. The tool names are pinned separately below so
// a change to the tool set cannot be hidden by deriving the golden from the same function.
const TOOLS_JSON = JSON.stringify([...resolveVoiceTools(true)]);
const head = (td: string) =>
	'{"type":"session.update","session":{"model":"grok-voice-latest","voice":"eve","instructions":"INSTR","turn_detection":' +
	td +
	',"tools":' +
	TOOLS_JSON +
	',"audio":{"input":{"format":{"type":"audio/pcm","rate":24000}';
const OUT = '},"output":{"format":{"type":"audio/pcm","rate":24000}}}}}';
const GOLDEN_DEFAULT = head('null') + OUT;
const GOLDEN_VAD = head('{"type":"server_vad","silence_duration_ms":1200}') + OUT;
const GOLDEN_TRANSCRIPTION = head('null') + ',"transcription":{"model":"grok-transcribe"}' + OUT;

describe('xAI session.update wire payload (golden)', () => {
	it('registers exactly the three async tools, in order', () => {
		expect(resolveVoiceTools(true).map((t) => t.name)).toEqual([
			'start_task',
			'clear_task_queue',
			'resolve_approval'
		]);
	});

	it('default binding payload is byte-identical to the pre-feature output', async () => {
		expect(await firstSessionUpdate({})).toBe(GOLDEN_DEFAULT);
	});

	it('hands-free default VAD payload is byte-identical', async () => {
		expect(await firstSessionUpdate({}, XAI_HANDS_FREE_TURN_DETECTION)).toBe(GOLDEN_VAD);
	});

	it('transcription payload is byte-identical', async () => {
		expect(await firstSessionUpdate({ inputTranscription: { model: '' } })).toBe(
			GOLDEN_TRANSCRIPTION
		);
	});
});

describe('buildXaiSessionUpdate', () => {
	const config = {
		model: 'm',
		voice: 'v',
		inputTranscription: null,
		asyncTasksEnabled: true,
		hermesEnabled: true
	};
	const state = { instructions: 'I', turnDetection: null };
	type Out = {
		session: { audio: { input: Record<string, unknown>; output: Record<string, unknown> } };
	};
	const audio = (c: Parameters<typeof buildXaiSessionUpdate>[1]) =>
		(buildXaiSessionUpdate(state, c) as Out).session.audio;

	it('is exported and builds a session.update', () => {
		expect(buildXaiSessionUpdate(state, config).type).toBe('session.update');
	});

	it('registers no tools when the binding has no Hermes backend', () => {
		const out = buildXaiSessionUpdate(state, { ...config, hermesEnabled: false });
		expect(out.session.tools).toEqual([]);
	});

	it('speed is added to output only when set', () => {
		expect(audio(config).output).toEqual({ format: { type: 'audio/pcm', rate: 24000 } });
		expect(audio({ ...config, outputSpeed: null }).output).toEqual({
			format: { type: 'audio/pcm', rate: 24000 }
		});
		expect(audio({ ...config, outputSpeed: 1.25 }).output).toEqual({
			format: { type: 'audio/pcm', rate: 24000 },
			speed: 1.25
		});
		expect(audio({ ...config, outputSpeed: NaN }).output).not.toHaveProperty('speed');
	});

	it('language_hint is sent with transcription only when given', () => {
		expect(audio({ ...config, inputTranscription: { model: '' } }).input).toEqual({
			format: { type: 'audio/pcm', rate: 24000 },
			transcription: { model: 'grok-transcribe' }
		});
		expect(
			audio({ ...config, inputTranscription: { model: '', languageHint: 'fr' } }).input
		).toEqual({
			format: { type: 'audio/pcm', rate: 24000 },
			transcription: { model: 'grok-transcribe', language_hint: 'fr' }
		});
	});

	it('the real client sends speed on the wire when outputSpeed is set', async () => {
		const sent = JSON.parse(await firstSessionUpdate({ outputSpeed: 0.9 })) as Out;
		expect(sent.session.audio.output.speed).toBe(0.9);
	});

	it('an idle_timeout_ms turn detection is passed through verbatim', async () => {
		const td = { type: 'server_vad', silence_duration_ms: 1200, idle_timeout_ms: 30000 } as const;
		const sent = JSON.parse(await firstSessionUpdate({}, td)) as {
			session: { turn_detection: unknown };
		};
		expect(sent.session.turn_detection).toEqual(td);
	});
});
