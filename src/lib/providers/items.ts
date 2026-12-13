/**
 * Realtime conversation item builders — single source of truth for wire shapes
 * shared by the xAI (WebSocket) and OpenAI (WebRTC data channel) clients.
 */

/** User text turn, injected as if spoken. Provider replies with audio + transcript. */
export function userTextItem(text: string): Record<string, unknown> {
	return {
		type: 'message',
		role: 'user',
		content: [{ type: 'input_text', text }]
	};
}

/** System-role context item (e.g. cross-session notes). Not a turn: the provider does not
 * respond to it, and it stays in the conversation for the rest of the realtime session. */
export function systemTextItem(text: string): Record<string, unknown> {
	return {
		type: 'message',
		role: 'system',
		content: [{ type: 'input_text', text }]
	};
}
