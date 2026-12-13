#!/usr/bin/env node
/**
 * Offline eval harness for the voice-only memory condenser (src/lib/server/memory/spec.js).
 *
 *   XAI_API_KEY=… node scripts/memory-eval.mjs [options] [fixture.json …]
 *
 * With no fixture arguments it runs every file in scripts/fixtures/memory/. For each fixture
 * it builds the exact request the server would send, POSTs it to the xAI Responses API, then
 * runs the real output extraction, validator and cost accounting, prints the raw model
 * output, the verdict, the resulting memory and tokens/cost, and softly checks the fixture's
 * `expect` block. Exit code 1 when any expectation fails (or a call errors).
 *
 * Options:
 *   --runs N     repeat every fixture N times (measures drift between runs)
 *   --dry-run    print the request for each fixture and exit; no key, no network
 *   --help       this text
 *
 * Environment: XAI_API_KEY (required unless --dry-run), MEMORY_MODEL (default grok-4.7),
 * MEMORY_REASONING_EFFORT (low|medium|high|xhigh, default low).
 *
 * Use YOUR OWN key here, never the key of a binding that belongs to someone else: the eval
 * spends real money (a few cents per fixture). The key is never printed.
 *
 * Fixture shape: { description?, mode?, persona:{assistantName,addressName,spokenLocale},
 * today, memory, transcript:[{role,text}],
 * expect?:{ unchanged?, mustContain?[], mustNotContain?[], maxChars? } }. Fictional people only.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	buildCondenserUserMessage,
	buildResponsesRequest,
	condenserSystemPrompt,
	extractOutputText,
	extractUsage,
	normalizeModelOutput,
	pruneExpired,
	validateMemory
} from '../src/lib/server/memory/spec.js';

const XAI_RESPONSES_URL = 'https://api.x.ai/v1/responses';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(HERE, 'fixtures', 'memory');
const LOCALE_NAME = { en: 'English', fr: 'French', es: 'Spanish' };

const HELP = `Usage: XAI_API_KEY=... node scripts/memory-eval.mjs [--runs N] [--dry-run] [fixture.json ...]

Runs the memory condenser fixtures (default: every file in scripts/fixtures/memory/) against
the xAI Responses API and checks each fixture's expectations. Exit 1 on any failure.

  --runs N     repeat every fixture N times (drift measurement)
  --dry-run    print the request of each fixture; no key needed, no network
  --help       show this text

Env: XAI_API_KEY (your own key, never a client's), MEMORY_MODEL (default grok-4.7),
     MEMORY_REASONING_EFFORT (low|medium|high|xhigh, default low)`;

function parseArgs(argv) {
	const opts = { runs: 1, dryRun: false, help: false, files: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--help' || a === '-h') opts.help = true;
		else if (a === '--dry-run') opts.dryRun = true;
		else if (a === '--runs') {
			const n = Number(argv[++i]);
			if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error('--runs needs an integer 1-20');
			opts.runs = n;
		} else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
		else opts.files.push(a);
	}
	return opts;
}

function loadFixtures(files) {
	const paths = files.length
		? files.map((f) => path.resolve(f))
		: readdirSync(FIXTURE_DIR)
				.filter((f) => f.endsWith('.json'))
				.sort()
				.map((f) => path.join(FIXTURE_DIR, f));
	return paths.map((p) => {
		const fx = { name: path.basename(p, '.json'), ...JSON.parse(readFileSync(p, 'utf8')) };
		// The only mode is 'companion'; a missing mode means that.
		fx.mode = fx.mode ?? 'companion';
		if (fx.mode !== 'companion') throw new Error(`${fx.name}: unknown mode "${fx.mode}"`);
		return fx;
	});
}

function effortFromEnv() {
	const raw = (process.env.MEMORY_REASONING_EFFORT ?? '').trim().toLowerCase();
	return ['low', 'medium', 'high', 'xhigh'].includes(raw) ? raw : 'low';
}

function requestFor(fx) {
	const p = fx.persona ?? {};
	const user = buildCondenserUserMessage({
		mode: fx.mode,
		today: fx.today,
		assistantName: p.assistantName,
		addressName: p.addressName,
		spokenLanguage: p.spokenLocale ? LOCALE_NAME[p.spokenLocale] : undefined,
		memory: pruneExpired(fx.memory ?? '', fx.today),
		turns: fx.transcript
	});
	return buildResponsesRequest({
		model: (process.env.MEMORY_MODEL ?? '').trim() || 'grok-4.7',
		effort: effortFromEnv(),
		system: condenserSystemPrompt(),
		user
	});
}

function userChars(fx) {
	return fx.transcript.filter((t) => t.role === 'user').reduce((n, t) => n + t.text.length, 0);
}

async function callModel(key, body) {
	const res = await fetch(XAI_RESPONSES_URL, {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(120_000)
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.replace(key, '[key]').slice(0, 300)}`);
	return JSON.parse(text);
}

function check(fx, verdict, finalMemory) {
	const problems = [];
	const expect = fx.expect ?? {};
	if (expect.unchanged && verdict.kind !== 'unchanged') {
		problems.push(
			`expected unchanged, got ${verdict.kind}${verdict.code ? `:${verdict.code}` : ''}`
		);
	}
	if (!expect.unchanged && verdict.kind === 'reject') problems.push(`rejected: ${verdict.code}`);
	const hay = finalMemory.toLowerCase();
	for (const s of expect.mustContain ?? []) {
		if (!hay.includes(s.toLowerCase())) problems.push(`missing "${s}"`);
	}
	for (const s of expect.mustNotContain ?? []) {
		if (hay.includes(s.toLowerCase())) problems.push(`must not contain "${s}"`);
	}
	if (typeof expect.maxChars === 'number' && finalMemory.length > expect.maxChars) {
		problems.push(`${finalMemory.length} chars > ${expect.maxChars}`);
	}
	return problems;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (opts.help) {
		console.log(HELP);
		return 0;
	}
	const fixtures = loadFixtures(opts.files);
	if (opts.dryRun) {
		for (const fx of fixtures) {
			console.log(`=== ${fx.name} (${fx.mode}) — request, not sent ===`);
			console.log(JSON.stringify(requestFor(fx), null, 2));
		}
		return 0;
	}
	const key = (process.env.XAI_API_KEY ?? '').trim();
	if (!key) {
		console.error(
			'XAI_API_KEY is not set (use your own key; see --help). Use --dry-run to inspect requests.'
		);
		return 2;
	}

	let failures = 0;
	let totalUsd = 0;
	for (const fx of fixtures) {
		for (let run = 1; run <= opts.runs; run++) {
			const label = `${fx.name}${opts.runs > 1 ? ` #${run}` : ''}`;
			console.log(`\n=== ${label} (${fx.mode}) ===`);
			if (fx.description) console.log(fx.description);
			let json;
			try {
				json = await callModel(key, requestFor(fx));
			} catch (err) {
				console.log(`ERROR ${err instanceof Error ? err.message : String(err)}`);
				failures += 1;
				continue;
			}
			const text = extractOutputText(json);
			const usage = extractUsage(json);
			totalUsd += usage.cost_usd;
			if (text === null) {
				console.log(`ERROR no usable output (status ${json?.status ?? 'unknown'})`);
				failures += 1;
				continue;
			}
			console.log('--- raw output ---');
			console.log(text);
			const prev = pruneExpired(normalizeModelOutput(fx.memory ?? ''), fx.today);
			const verdict = validateMemory({
				text,
				mode: fx.mode,
				prev: fx.memory ?? '',
				today: fx.today,
				userChars: userChars(fx)
			});
			const finalMemory = verdict.kind === 'ok' ? verdict.memory : prev;
			console.log(
				`--- verdict: ${verdict.kind}${verdict.code ? `:${verdict.code}` : ''}${
					verdict.notes
						? ` (truncated ${verdict.notes.truncatedLines}, dropped ${verdict.notes.droppedLines})`
						: ''
				} ---`
			);
			console.log(finalMemory || '(empty)');
			console.log(
				`tokens in=${usage.input_tokens} out=${usage.output_tokens} reasoning=${usage.reasoning_tokens} cost=$${usage.cost_usd.toFixed(5)} (${usage.cost_source}) chars=${finalMemory.length}`
			);
			const problems = check(fx, verdict, finalMemory);
			if (problems.length) {
				failures += 1;
				console.log(`FAIL: ${problems.join('; ')}`);
			} else {
				console.log('PASS');
			}
		}
	}
	console.log(
		`\n${failures === 0 ? 'all passed' : `${failures} failed`}; total cost $${totalUsd.toFixed(4)}`
	);
	return failures === 0 ? 0 : 1;
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(2);
	}
);
