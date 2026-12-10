import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { pullFromTickTick } from '../sync/pull';
import { db } from '../db/dexie';

// Mock the dependencies
vi.mock('../db/dexie', () => ({
	db: {
		tasks: {
			get: vi.fn(),
			put: vi.fn(),
			update: vi.fn(),
			bulkPut: vi.fn(),
			where: vi.fn(() => ({
				anyOf: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
				equals: vi.fn(() => ({ first: vi.fn(), toArray: vi.fn().mockResolvedValue([]) })),
				first: vi.fn(),
				toArray: vi.fn().mockResolvedValue([]),
			})),
		},
		meta: {
			update: vi.fn(),
		},
		transaction: vi.fn((_mode: string, _table: string, callback: () => void) => callback()),
	},
}));

vi.mock('../sync/journal', () => ({
	logSyncEvent: vi.fn(),
}));

vi.mock('../utils/logger', () => ({
	default: {
		debug: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		info: vi.fn(),
	},
}));

vi.mock('../sync/conflicts', () => ({
	resolveTaskConflict: vi.fn((local: unknown, remote: unknown) => ({
		resolved: remote,
		conflictDetected: false,
		winner: "remote" as const,
	})),
}));

const mockSaveSettings = vi.fn().mockResolvedValue(undefined);
vi.mock('../settings', () => ({
	updateSettings: vi.fn(),
}));

describe('pullFromTickTick field mapping and echo detection', () => {
	const mockApi = {
		getUpdatedTasks: vi.fn(),
		checkpoint: 123456789,
		plugin: {
			dateMan: { addDateHolderToTask: vi.fn() },
			saveSettings: mockSaveSettings,
		},
	};

	const mockMeta = {
		deviceId: 'test-device',
		lastFullSync: 0,
		lastDeltaSync: 0,
		schemaVersion: 2,
	};

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('should correctly map modifiedTime to updatedAt and use "ticktick" as default deviceId', async () => {
		const now = new Date();
		const modifiedTimeString = now.toISOString();
		const expectedTimestamp = now.getTime();

		const remoteTask = {
			id: 'remote-task-id',
			modifiedTime: modifiedTimeString,
			deleted: 0,
		};

		mockApi.getUpdatedTasks.mockResolvedValue({ update: [remoteTask], delete: [] });

		// Mock where chain to support both anyOf (bulk fetch) and equals (per-task lookup)
		const anyOfToArray = vi.fn().mockResolvedValue([]);
		const anyOf = vi.fn(() => ({ toArray: anyOfToArray }));
		const first = vi.fn().mockResolvedValue(undefined);
		const equals = vi.fn(() => ({ first }));
		(db.tasks.where as unknown as Mock) = vi.fn(() => ({ anyOf, equals, first: vi.fn(), toArray: vi.fn() }));

		await pullFromTickTick(mockApi, mockMeta, false);

		expect((db.tasks as unknown as Record<string, Mock>).bulkPut).toHaveBeenCalledWith([expect.objectContaining({
			updatedAt: expectedTimestamp,
		})]);
	});

	it('should ignore echoes (when remote task was originally sent by us)', async () => {
		const now = new Date();
		const modifiedTimeString = now.toISOString();

		const remoteTask = {
			id: 'remote-task-id',
			modifiedTime: modifiedTimeString,
			deleted: 0,
		};

		mockApi.getUpdatedTasks.mockResolvedValue({ update: [remoteTask], delete: [] });

		// Local task matches this device and the same modifiedTime — our own echo
		const localTask = {
			localId: 'local-uuid',
			taskId: 'remote-task-id',
			updatedAt: now.getTime(),
			lastModifiedByDeviceId: 'test-device',
			task: { modifiedTime: modifiedTimeString },
		};

		const anyOfToArray = vi.fn().mockResolvedValue([localTask]);
		const anyOf = vi.fn(() => ({ toArray: anyOfToArray }));
		const first = vi.fn().mockResolvedValue(localTask);
		const equals = vi.fn(() => ({ first }));
		(db.tasks.where as unknown as Mock) = vi.fn(() => ({ anyOf, equals, first: vi.fn(), toArray: vi.fn() }));

		const applied = await pullFromTickTick(mockApi, mockMeta, false);

		expect(applied).toBe(0);
		expect((db.tasks as unknown as Record<string, Mock>).bulkPut).not.toHaveBeenCalled();
	});

	it('should force a vault rewrite when TickTick status changes', async () => {
		const modifiedTime = new Date('2026-11-28T10:00:00.000Z').toISOString();
		const remoteTask = {
			id: 'remote-task-id',
			status: -1,
			completedTime: '2026-11-28T10:00:00.000+0000',
			modifiedTime,
			deleted: 0,
		};
		mockApi.getUpdatedTasks.mockResolvedValue({ update: [remoteTask], delete: [] });

		const localTask = {
			localId: 'local-uuid',
			taskId: 'remote-task-id',
			updatedAt: new Date(modifiedTime).getTime() - 1000,
			lastVaultSync: new Date(modifiedTime).getTime() + 60000,
			lastModifiedByDeviceId: 'test-device',
			task: { id: 'remote-task-id', status: 0, modifiedTime },
		};
		const anyOfToArray = vi.fn().mockResolvedValue([localTask]);
		const anyOf = vi.fn(() => ({ toArray: anyOfToArray }));
		(db.tasks.where as unknown as Mock) = vi.fn(() => ({
			anyOf,
			equals: vi.fn(() => ({ first: vi.fn().mockResolvedValue(localTask) })),
			first: vi.fn(),
			toArray: vi.fn(),
		}));

		const applied = await pullFromTickTick(mockApi, mockMeta, false);

		expect(applied).toBe(1);
		expect((db.tasks as unknown as Record<string, Mock>).bulkPut).toHaveBeenCalledWith([
			expect.objectContaining({
				lastVaultSync: undefined,
				task: expect.objectContaining({ status: -1 }),
			}),
		]);
	});

	it('should preserve the vault-only in-progress marker while the remote task is OPEN', async () => {
		const modifiedTime = new Date('2026-11-28T11:00:00.000Z').toISOString();
		const remoteTask = {
			id: 'remote-task-id',
			status: 0,
			modifiedTime,
			deleted: 0,
		};
		mockApi.getUpdatedTasks.mockResolvedValue({ update: [remoteTask], delete: [] });

		const localTask = {
			localId: 'local-uuid',
			taskId: 'remote-task-id',
			updatedAt: new Date(modifiedTime).getTime() - 1000,
			lastVaultSync: new Date(modifiedTime).getTime() - 1000,
			lastModifiedByDeviceId: 'another-device',
			task: { id: 'remote-task-id', status: 0, modifiedTime: '2026-11-28T09:00:00.000Z', checkboxCharacter: '/' },
		};
		const anyOfToArray = vi.fn().mockResolvedValue([localTask]);
		const anyOf = vi.fn(() => ({ toArray: anyOfToArray }));
		(db.tasks.where as unknown as Mock) = vi.fn(() => ({
			anyOf,
			equals: vi.fn(() => ({ first: vi.fn().mockResolvedValue(localTask) })),
			first: vi.fn(),
			toArray: vi.fn(),
		}));

		await pullFromTickTick(mockApi, mockMeta, false);

		expect((db.tasks as unknown as Record<string, Mock>).bulkPut).toHaveBeenCalledWith([
			expect.objectContaining({
				task: expect.objectContaining({ status: 0, checkboxCharacter: '/' }),
			}),
		]);
	});

	it('should drop the in-progress marker when TickTick closes the task', async () => {
		const modifiedTime = new Date('2026-11-28T12:00:00.000Z').toISOString();
		const remoteTask = {
			id: 'remote-task-id',
			status: 2,
			modifiedTime,
			deleted: 0,
		};
		mockApi.getUpdatedTasks.mockResolvedValue({ update: [remoteTask], delete: [] });

		const localTask = {
			localId: 'local-uuid',
			taskId: 'remote-task-id',
			updatedAt: new Date(modifiedTime).getTime() - 1000,
			lastVaultSync: new Date(modifiedTime).getTime() - 1000,
			lastModifiedByDeviceId: 'another-device',
			task: { id: 'remote-task-id', status: 0, modifiedTime: '2026-11-28T09:00:00.000Z', checkboxCharacter: '/' },
		};
		const anyOfToArray = vi.fn().mockResolvedValue([localTask]);
		const anyOf = vi.fn(() => ({ toArray: anyOfToArray }));
		(db.tasks.where as unknown as Mock) = vi.fn(() => ({
			anyOf,
			equals: vi.fn(() => ({ first: vi.fn().mockResolvedValue(localTask) })),
			first: vi.fn(),
			toArray: vi.fn(),
		}));

		await pullFromTickTick(mockApi, mockMeta, false);

		expect((db.tasks as unknown as Record<string, Mock>).bulkPut).toHaveBeenCalledWith([
			expect.objectContaining({
				lastVaultSync: undefined,
				task: expect.objectContaining({ status: 2, checkboxCharacter: undefined }),
			}),
		]);
	});

	it('should persist checkpoint to data.json after pull', async () => {
		const { updateSettings } = await import('../settings');

		mockApi.getUpdatedTasks.mockResolvedValue({ update: [], delete: [] });
		mockApi.checkpoint = 9999999;

		await pullFromTickTick(mockApi, mockMeta, false);

		// Should update Dexie DB
		expect((db.meta as unknown as Record<string, Mock>).update).toHaveBeenCalledWith('sync', {
			lastDeltaSync: 9999999,
		});

		// Should also persist to data.json
		expect(updateSettings).toHaveBeenCalledWith({ checkPoint: 9999999 });
		expect(mockSaveSettings).toHaveBeenCalled();
	});

	it('should persist fullSync checkpoint to data.json', async () => {
		const { updateSettings } = await import('../settings');

		mockApi.getUpdatedTasks.mockResolvedValue({ update: [], delete: [] });
		mockApi.checkpoint = 8888888;

		await pullFromTickTick(mockApi, mockMeta, true);

		// Should update Dexie DB with lastFullSync
		expect((db.meta as unknown as Record<string, Mock>).update).toHaveBeenCalledWith('sync', {
			lastFullSync: 8888888,
		});

		// Should also persist to data.json
		expect(updateSettings).toHaveBeenCalledWith({ checkPoint: 8888888 });
		expect(mockSaveSettings).toHaveBeenCalled();
	});
});
