import { describe, expect, it } from 'vitest';
import { createScreenWakeLock, type WakeLockEnv } from './wakeLock';

function stubEnv() {
	let visible = 'visible';
	const listeners: Array<() => void> = [];
	const sentinels: Array<{ released: boolean; release(): Promise<void> }> = [];
	const env = {
		nav: {
			wakeLock: {
				request: async () => {
					const s = {
						released: false,
						release: async () => {
							s.released = true;
						},
						addEventListener: () => {}
					};
					sentinels.push(s);
					return s as unknown as WakeLockSentinel;
				}
			}
		},
		doc: {
			get visibilityState() {
				return visible;
			},
			addEventListener: (_t: 'visibilitychange', cb: () => void) => {
				listeners.push(cb);
			}
		}
	} satisfies WakeLockEnv;
	return {
		env,
		sentinels,
		setVisibility(v: 'visible' | 'hidden') {
			visible = v;
			for (const l of listeners) l();
		}
	};
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('createScreenWakeLock', () => {
	it('re-acquires on becoming visible while wanted', async () => {
		const { env, sentinels, setVisibility } = stubEnv();
		const lock = createScreenWakeLock(env);
		await lock.enable();
		expect(sentinels).toHaveLength(1);
		setVisibility('hidden');
		await settle();
		expect(sentinels[0]!.released).toBe(true);
		setVisibility('visible');
		await settle();
		expect(sentinels).toHaveLength(2);
		expect(sentinels[1]!.released).toBe(false);
	});

	it('does not re-acquire on visibility after a deliberate release', async () => {
		const { env, sentinels, setVisibility } = stubEnv();
		const lock = createScreenWakeLock(env);
		await lock.enable();
		await lock.disable();
		expect(sentinels[0]!.released).toBe(true);
		setVisibility('hidden');
		await settle();
		setVisibility('visible');
		await settle();
		expect(sentinels).toHaveLength(1);
	});

	it('is a no-op without the Wake Lock API', async () => {
		const { env, setVisibility } = stubEnv();
		const lock = createScreenWakeLock({ nav: {}, doc: env.doc });
		await expect(lock.enable()).resolves.toBeUndefined();
		setVisibility('visible');
		await expect(lock.disable()).resolves.toBeUndefined();
	});
});
