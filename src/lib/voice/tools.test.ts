import { describe, expect, it } from 'vitest';
import {
	ASK_HERMES_TOOL,
	CLEAR_TASK_QUEUE_TOOL,
	RESOLVE_APPROVAL_TOOL,
	resolveVoiceTools,
	START_TASK_TOOL
} from './tools';

describe('resolveVoiceTools', () => {
	it('async on: start_task + clear_task_queue + resolve_approval, no ask_hermes', () => {
		const tools = resolveVoiceTools(true);
		expect(tools).toContain(START_TASK_TOOL);
		expect(tools).toContain(CLEAR_TASK_QUEUE_TOOL);
		expect(tools).toContain(RESOLVE_APPROVAL_TOOL);
		expect(tools).not.toContain(ASK_HERMES_TOOL);
		expect(tools).toHaveLength(3);
	});

	it('async off: only the legacy ask_hermes tool', () => {
		const tools = resolveVoiceTools(false);
		expect(tools).toContain(ASK_HERMES_TOOL);
		expect(tools).toHaveLength(1);
	});
});

describe('resolveVoiceTools — hermesEnabled=false (no Hermes backend)', () => {
	it('registers no tools, async on or off', () => {
		expect(resolveVoiceTools(true, false)).toEqual([]);
		expect(resolveVoiceTools(false, false)).toEqual([]);
	});

	it('hermesEnabled=true (explicit) matches the omitted default', () => {
		expect(resolveVoiceTools(true, true)).toEqual(resolveVoiceTools(true));
		expect(resolveVoiceTools(false, true)).toEqual(resolveVoiceTools(false));
	});
});
