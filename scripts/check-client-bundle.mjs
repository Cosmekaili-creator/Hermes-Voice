/**
 * Regression for a public-bundle leak: the server-only memory condenser prompt must live only
 * in the server build (`src/lib/server/memory/spec.js`), never in `build/client`, which is
 * served to anyone, signed in or not. Run after `npm run build`.
 *
 * Each phrase is distinctive text from a server-only prompt. It must be absent from
 * build/client and (so the check cannot pass vacuously) present in build/server.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const PHRASES = [
	// Voice-only memory condenser prompt (server-only).
	'You maintain a compact long-term memory file'
];

function* walk(dir) {
	for (const entry of readdirSync(dir)) {
		const full = path.join(dir, entry);
		if (statSync(full).isDirectory()) yield* walk(full);
		else if (/\.(js|mjs|css|html|json|map|txt)$/.test(entry)) yield full;
	}
}

function find(dir, phrase) {
	const hits = [];
	for (const file of walk(dir)) {
		if (readFileSync(file, 'utf8').includes(phrase)) hits.push(file);
	}
	return hits;
}

for (const phrase of PHRASES) {
	assert.deepEqual(find('build/client', phrase), [], `"${phrase}" leaked into build/client`);
	assert.notEqual(find('build/server', phrase).length, 0, `"${phrase}" missing from build/server`);
}
console.log('check-client-bundle: ok');
