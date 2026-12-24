import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requestUrl } from 'obsidian';
import { Tick } from '@/api/index';

vi.mock('obsidian', () => ({
	Platform: { isIosApp: false, isAndroidApp: false, isDesktopApp: true, isMobileApp: false },
	requestUrl: vi.fn(),
}));

vi.mock('@/settings', () => ({
	getSettings: vi.fn(() => ({})),
	updateSettings: vi.fn(),
}));

function makeApi(): Tick {
	return new Tick({
		username: 'user',
		password: 'pass',
		baseUrl: 'ticktick.com',
		token: 'token',
		checkPoint: 123,
	});
}

function makeResponse(status: number, text: string) {
	return {
		status,
		text,
		get json() {
			return JSON.parse(text);
		},
		headers: {},
	};
}

describe('requestUrl response boundary', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('parses response.text as JSON on success without relying on response.json', async () => {
		const response = makeResponse(200, '{"id":"task-1","ok":true}');
		Object.defineProperty(response, 'json', { get() { throw new Error('json getter should not be used'); } });
		vi.mocked(requestUrl).mockResolvedValue(response as never);

		const data = await makeApi().makeRequest('Test', 'https://api.ticktick.com/test', 'GET');
		expect(data).toEqual({ id: 'task-1', ok: true });
	});

	it('returns null for an empty 200 text body', async () => {
		vi.mocked(requestUrl).mockResolvedValue(makeResponse(200, '') as never);

		const data = await makeApi().makeRequest('Test', 'https://api.ticktick.com/test', 'GET');
		expect(data).toBeNull();
	});

	it('parses JSON error text into lastError', async () => {
		vi.mocked(requestUrl).mockResolvedValue(makeResponse(500, '{"message":"bad request"}') as never);
		const api = makeApi();

		expect(await api.makeRequest('Test', 'https://api.ticktick.com/test', 'GET')).toBeNull();
		expect(api.lastError).toMatchObject({ statusCode: 500, errorMessage: { message: 'bad request' } });
	});

	it('falls back to HTML title when error text is not JSON', async () => {
		vi.mocked(requestUrl).mockResolvedValue(
			makeResponse(502, '<html><head><title>Gateway Error</title></head></html>') as never
		);
		const api = makeApi();

		expect(await api.makeRequest('Test', 'https://api.ticktick.com/test', 'GET')).toBeNull();
		expect(api.lastError).toMatchObject({ statusCode: 502, errorMessage: 'Gateway Error' });
	});

	it('keeps the 429 rate-limit message', async () => {
		vi.mocked(requestUrl).mockResolvedValue(makeResponse(429, '{"error":"slow down"}') as never);
		const api = makeApi();

		expect(await api.makeRequest('Test', 'https://api.ticktick.com/test', 'GET')).toBeNull();
		expect(api.lastError).toMatchObject({
			statusCode: 429,
			errorMessage: 'Error: 429 TickTick reporting too many requests.',
		});
	});
});
