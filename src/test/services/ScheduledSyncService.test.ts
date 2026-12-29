import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type TickTickSync from '@/main';
import type { IProject } from '@/api/types/Project';
import { db } from '@/db/dexie';
import { ScheduledSyncService } from '@/services/ScheduledSyncService';
import { syncTickTickWithDexie } from '@/sync/sync';

vi.mock('@/utils/logger', () => ({
	default: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('@/utils/locks', () => ({
	doWithLock: vi.fn(async (_name: string, fn: () => Promise<void>) => fn()),
}));

vi.mock('@/db/dexie', () => ({
	db: { meta: { get: vi.fn() } },
}));

vi.mock('@/sync/sync', () => ({
	syncTickTickWithDexie: vi.fn(),
}));

describe('ScheduledSyncService', () => {
	let order: string[];
	let plugin: TickTickSync;
	let deps: {
		saveProjectsToCache: Mock;
		reorganizeFilesToFolders: Mock;
		ensureVaultFilesRegistered: Mock;
		syncFiles: Mock;
	};
	let service: ScheduledSyncService;

	const projects: IProject[] = [
		{ id: 'p1', name: 'P1', modifiedTime: '2024-01-01T00:00:00Z' } as IProject,
	];

	beforeEach(() => {
		vi.clearAllMocks();
		order = [];

		plugin = {
			taskCache: {
				fill: vi.fn(async () => { order.push('cache.fill'); }),
				clear: vi.fn(() => { order.push('cache.clear'); }),
			},
			tickTickRestAPI: {},
			listLifecycleService: {
				handleListLifecycle: vi.fn(async () => { order.push('lifecycle'); }),
				refreshFileMenuIndex: vi.fn(async () => { order.push('refreshIndex'); }),
			},
			vaultSyncCoordinator: {
				syncVaultWithDatabase: vi.fn(async () => { order.push('vault.sync'); }),
			},
		} as unknown as TickTickSync;

		deps = {
			saveProjectsToCache: vi.fn(async () => { order.push('projects'); return projects; }),
			reorganizeFilesToFolders: vi.fn(async () => { order.push('reorganize'); return 0; }),
			ensureVaultFilesRegistered: vi.fn(async () => { order.push('registerFiles'); }),
			syncFiles: vi.fn(async () => { order.push('syncFiles'); }),
		};

		(db.meta.get as Mock).mockResolvedValue({
			lastFullSync: Date.parse('2025-01-01T00:00:00Z'),
			lastDeltaSync: 0,
		});
		(syncTickTickWithDexie as Mock).mockImplementation(async () => { order.push('dexie.sync'); });

		service = new ScheduledSyncService(plugin, deps);
	});

	it('runs the live sync composition in order and finalizes the cache/index', async () => {
		await service.run(false);

		expect(order).toEqual([
			'cache.fill',
			'projects',
			'lifecycle',
			'registerFiles',
			'dexie.sync',
			'vault.sync',
			'syncFiles',
			'cache.clear',
			'refreshIndex',
		]);
		expect(deps.reorganizeFilesToFolders).not.toHaveBeenCalled();
	});

	it('reorganizes files when a project changed after the last sync', async () => {
		(db.meta.get as Mock).mockResolvedValue({
			lastFullSync: Date.parse('2023-01-01T00:00:00Z'),
			lastDeltaSync: 0,
		});

		await service.run(true);

		expect(deps.reorganizeFilesToFolders).toHaveBeenCalledTimes(1);
		expect(order.indexOf('reorganize')).toBeGreaterThan(order.indexOf('lifecycle'));
		expect(order.indexOf('reorganize')).toBeLessThan(order.indexOf('registerFiles'));
	});

	it('still syncs vault files when the project cache refresh is unavailable', async () => {
		deps.saveProjectsToCache.mockResolvedValue(undefined);

		await service.run(false);

		expect(plugin.listLifecycleService?.handleListLifecycle).not.toHaveBeenCalled();
		expect(order).toContain('registerFiles');
		expect(order).toContain('dexie.sync');
		expect(order).toContain('vault.sync');
	});

	it('clears the cache and refreshes the index even when the pull fails', async () => {
		(syncTickTickWithDexie as Mock).mockRejectedValue(new Error('pull failed'));

		await expect(service.run(false)).resolves.toBeUndefined();

		expect(order).toContain('cache.clear');
		expect(order).toContain('refreshIndex');
	});
});
