import { describe, expect, it, vi, type Mock } from 'vitest';
import { Tick } from '@/api/index';
import type { IProject } from '@/api/types/Project';

vi.mock('obsidian', () => ({
	Platform: { isIosApp: false, isAndroidApp: false, isDesktopApp: true, isMobileApp: false },
	requestUrl: vi.fn(),
}));

vi.mock('@/settings', () => ({
	getSettings: vi.fn(() => ({})),
	updateSettings: vi.fn(),
}));

function makeApi(): { tick: Tick; mock: Mock } {
	const tick = new Tick({
		username: 'user',
		password: 'pass',
		baseUrl: 'ticktick.com',
		token: 'token',
		checkPoint: 123,
	});
	const mock = vi.spyOn(tick, 'makeRequest') as unknown as Mock;
	mock.mockResolvedValue({ id2etag: { 'proj-1': 'new-etag' }, id2error: {} });
	return { tick, mock };
}

function makeProject(overrides: Partial<IProject> = {}): IProject {
	return {
		id: 'proj-1',
		name: 'Disposable List',
		isOwner: true,
		color: null as unknown as string,
		inAll: true,
		sortOrder: -5497558138880,
		sortType: null as unknown as string,
		userCount: 1,
		etag: 'current-etag',
		modifiedTime: '2026-12-05T16:45:12.889+0000',
		closed: null,
		muted: false,
		transferred: null as unknown as number,
		groupId: null as unknown as string,
		viewMode: 'list',
		notificationOptions: null,
		teamId: null as unknown as string,
		permission: null,
		kind: 'TASK',
		timeline: null,
		...overrides,
	};
}

describe('Tick.createProject', () => {
	it('posts the documented create payload', async () => {
		const { tick, mock } = makeApi();
		mock.mockResolvedValue({ id: 'proj-2', name: 'New List' });

		const result = await tick.createProject('  New List  ', -1099511627776);

		const [operation, url, method, body] = mock.mock.calls[0];
		expect(operation).toBe('Create Project');
		expect(method).toBe('POST');
		expect(url).toBe('https://api.ticktick.com/api/v2/project');
		expect(body).toMatchObject({
			name: 'New List',
			groupId: null,
			kind: 'TASK',
			viewMode: 'list',
			inAll: true,
			isOwner: true,
		});
		expect(body.sortOrder).toBe(-1099511627776);
		expect(result).toEqual({ id: 'proj-2', name: 'New List' });
	});

	it('puts the new list in the requested project group', async () => {
		const { tick, mock } = makeApi();
		mock.mockResolvedValue({ id: 'proj-2', name: 'New List' });

		await tick.createProject('New List', 0, 'group-1');

		const body = mock.mock.calls[0][3];
		expect(body.groupId).toBe('group-1');
	});

	it('rejects an empty name before calling the API', async () => {
		const { tick, mock } = makeApi();

		await expect(tick.createProject('   ')).rejects.toThrow('list name is required');

		expect(mock).not.toHaveBeenCalled();
	});

	it('keeps an error payload returned with HTTP 200 for the caller', async () => {
		const { tick, mock } = makeApi();
		const payload = {
			errorId: 'e0w9rvg4@tw10',
			errorCode: 'exceed_quota',
			errorMessage: 'exceed_quota',
			data: null,
		};
		mock.mockResolvedValue(payload);

		const result = await tick.createProject('New List');

		expect(result).toBeNull();
		expect(tick.lastError).toMatchObject({
			operation: 'Create Project',
			errorMessage: payload,
		});
	});
});

describe('Tick.createProjectGroup', () => {
	it('posts the documented batch/projectGroup add payload', async () => {
		const { tick, mock } = makeApi();
		mock.mockResolvedValue({
			id2etag: { '6b183d536ede9a5d444440ff': 'c45urd70' },
			id2error: {},
		});

		const result = await tick.createProjectGroup(
			'  New Folder  ',
			-1845272818761728,
			'6b183d536ede9a5d444440ff'
		);

		const [operation, url, method, body] = mock.mock.calls[0];
		expect(operation).toBe('Create Project Group');
		expect(method).toBe('POST');
		expect(url).toBe('https://api.ticktick.com/api/v2/batch/projectGroup');
		expect(body).toEqual({
			add: [{
				showAll: true,
				open: false,
				name: 'New Folder',
				sortOrder: -1845272818761728,
				teamId: null,
				listType: 'group',
				sortType: '',
				id: '6b183d536ede9a5d444440ff',
			}],
			update: [],
			delete: [],
		});
		expect(result).toEqual({
			id: '6b183d536ede9a5d444440ff',
			name: 'New Folder',
			etag: 'c45urd70',
		});
	});

	it('generates a 24-character id when none is supplied', async () => {
		const { tick, mock } = makeApi();
		mock.mockResolvedValue({ id2etag: {}, id2error: {} });

		const result = await tick.createProjectGroup('New Folder');

		const body = mock.mock.calls[0][3];
		expect(body.add[0].id).toMatch(/^[0-9a-f]{24}$/);
		expect(result?.id).toBe(body.add[0].id);
	});

	it('returns null and keeps a per-folder id2error for the caller', async () => {
		const { tick, mock } = makeApi();
		const failure = {
			errorId: 'quota-id',
			errorCode: 'exceed_quota',
			errorMessage: 'exceed_quota',
			data: null,
		};
		mock.mockResolvedValue({ id2etag: {}, id2error: { 'group-1': failure } });

		const result = await tick.createProjectGroup('New Folder', 0, 'group-1');

		expect(result).toBeNull();
		expect(tick.lastError).toMatchObject({
			operation: 'Create Project Group',
			errorMessage: failure,
		});
	});

	it('keeps a top-level error payload returned with HTTP 200 for the caller', async () => {
		const { tick, mock } = makeApi();
		const payload = {
			errorId: 'e0w9rvg4@tw10',
			errorCode: 'exceed_quota',
			errorMessage: 'exceed_quota',
			data: null,
		};
		mock.mockResolvedValue(payload);

		const result = await tick.createProjectGroup('New Folder');

		expect(result).toBeNull();
		expect(tick.lastError).toMatchObject({
			operation: 'Create Project Group',
			errorMessage: payload,
		});
	});
});

describe('Tick.archiveProject', () => {
	it('posts an update with closed:true and the current etag', async () => {
		const { tick, mock } = makeApi();
		const project = makeProject({ etag: '085upr35' });

		await tick.archiveProject(project);

		const [operation, url, method, body] = mock.mock.calls[0];
		expect(operation).toBe('Archive Project');
		expect(method).toBe('POST');
		expect(url).toBe('https://api.ticktick.com/api/v2/batch/project');
		expect(body.update).toHaveLength(1);
		expect(body.update[0]).toMatchObject({ id: 'proj-1', closed: true, etag: '085upr35' });
		expect(body.add).toEqual([]);
		expect(body.delete).toEqual([]);
	});

	it('drops a stale fromClosed flag so a re-archive is not treated as a restore', async () => {
		const { tick, mock } = makeApi();

		await tick.archiveProject(makeProject({ fromClosed: true }));

		const body = mock.mock.calls[0][3];
		expect('fromClosed' in body.update[0]).toBe(false);
	});

	it('returns the id2etag response', async () => {
		const { tick } = makeApi();

		const result = await tick.archiveProject(makeProject());

		expect(result).toEqual({ id2etag: { 'proj-1': 'new-etag' }, id2error: {} });
	});
});

describe('Tick.restoreProject', () => {
	it('posts an update with closed:false and fromClosed:true', async () => {
		const { tick, mock } = makeApi();

		await tick.restoreProject(makeProject({ closed: true, etag: '9puik3oz' }));

		const [operation, url, , body] = mock.mock.calls[0];
		expect(operation).toBe('Restore Project');
		expect(url).toBe('https://api.ticktick.com/api/v2/batch/project');
		expect(body.update[0]).toMatchObject({
			id: 'proj-1',
			closed: false,
			fromClosed: true,
			etag: '9puik3oz',
		});
	});
});

describe('Tick.deleteProject', () => {
	it('posts a batch/project delete keyed by id with no etag', async () => {
		const { tick, mock } = makeApi();

		await tick.deleteProject('proj-1');

		const [operation, url, method, body] = mock.mock.calls[0];
		expect(operation).toBe('Delete Project');
		expect(method).toBe('POST');
		expect(url).toBe('https://api.ticktick.com/api/v2/batch/project');
		expect(body).toEqual({
			add: [],
			addAttachments: [],
			delete: ['proj-1'],
			deleteAttachments: [],
			updateAttachments: [],
			update: [],
		});
	});

	it('returns the id2etag response', async () => {
		const { tick } = makeApi();

		const result = await tick.deleteProject('proj-1');

		expect(result).toEqual({ id2etag: { 'proj-1': 'new-etag' }, id2error: {} });
	});

	it('throws when the project id is missing', async () => {
		const { tick } = makeApi();

		await expect(tick.deleteProject('')).rejects.toThrow('project id is required');
	});
});
