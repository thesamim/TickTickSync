import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { IProject } from '@/api/types/Project';
import type { IProjectGroup } from '@/api/types/ProjectGroup';
import type { LocalFile, LocalProject } from '@/db/schema';

const projectTable = new Map<string, LocalProject>();
const serverProjects: { value: IProject[] } = { value: [] };
const groupTable: { value: Partial<IProjectGroup>[] } = { value: [] };
const confirmState = vi.hoisted(() => ({
	confirmed: false,
	requests: [] as { title: string; message: string; confirmLabel: string }[],
}));
const modalState = vi.hoisted(() => ({ errors: [] as Record<string, unknown>[] }));

vi.mock('obsidian', () => ({
	App: class {},
	Menu: class {},
	Modal: class {},
	Notice: vi.fn(),
	Setting: class {},
	TFile: class {},
}));

vi.mock('@/utils/logger', () => ({
	default: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('@/settings', () => ({
	getSettings: vi.fn(() => ({
		token: 'token',
		inboxID: 'inbox',
		inboxName: 'Inbox',
		handleArchivedLists: true,
		handleDeletedLists: true,
		archivedListsFolder: 'Archived',
		keepProjectFolders: true,
	})),
	getDefaultFolder: vi.fn(() => 'Tasks'),
}));

vi.mock('@/db/dexie', () => ({
	db: {
		tasks: {
			where: vi.fn(() => ({
				equals: vi.fn(() => ({
					toArray: vi.fn(async () => []),
				})),
			})),
			update: vi.fn(async () => 1),
			toArray: vi.fn(async () => []),
		},
		files: {
			update: vi.fn(async () => 1),
		},
	},
}));

vi.mock('@/db/projects', () => ({
	getAllLocalProjects: vi.fn(async () => [...projectTable.values()]),
	getLocalProjectById: vi.fn(async (id: string) => projectTable.get(id)),
	updateCachedProjectLifecycle: vi.fn(async (id: string, changes: Partial<IProject>) => {
		const existing = projectTable.get(id);
		if (existing) {
			Object.assign(existing.project, changes);
		}
	}),
	updateProjectState: vi.fn(async (id: string, changes: Partial<LocalProject>) => {
		const existing = projectTable.get(id);
		if (existing) Object.assign(existing, changes);
	}),
	deleteProject: vi.fn(async (id: string) => {
		projectTable.delete(id);
	}),
	upsertProjectGroups: vi.fn(async () => undefined),
}));

vi.mock('@/db/files', () => ({
	getAllFiles: vi.fn(async () => []),
	deleteFile: vi.fn(async () => undefined),
	upsertFile: vi.fn(async () => undefined),
}));

vi.mock('@/modals/ConfirmListActionModal', () => ({
	ConfirmListActionModal: class {
		constructor(_app: unknown, title: string, message: string, confirmLabel: string) {
			confirmState.requests.push({ title, message, confirmLabel });
		}

		async showModal(): Promise<boolean> {
			return confirmState.confirmed;
		}
	},
}));

vi.mock('@/modals/ErrorModal', () => ({
	ErrorModal: class {
		constructor(_app: unknown, options: Record<string, unknown>) {
			modalState.errors.push(options);
		}

		open(): void {
			// no-op in tests
		}
	},
}));

import { Notice, TFile, type Menu, type MenuItem } from 'obsidian';
import { TickTickApiError } from '@/api/errors';
import { updateCachedProjectLifecycle, updateProjectState, deleteProject, upsertProjectGroups } from '@/db/projects';
import { getAllFiles } from '@/db/files';
import { db } from '@/db/dexie';
import { ListLifecycleService } from '@/services/ListLifecycleService';
import type TickTickSync from '@/main';
import type { App } from 'obsidian';

function makeProject(id: string, name: string, overrides: Partial<IProject> = {}): IProject {
	return { id, name, etag: `${id}-etag`, closed: null, ...overrides };
}

function addProject(
	id: string,
	name: string,
	flags: Partial<LocalProject> = {},
	overrides: Partial<IProject> = {}
): void {
	projectTable.set(id, { id, project: makeProject(id, name, overrides), ...flags });
}

function makeRestAPI() {
	return {
		GetAllProjects: vi.fn(async () => serverProjects.value),
		createProject: vi.fn(async () => ({ id: 'new-project', name: 'New List' })),
		createProjectGroup: vi.fn(async (name: string) => ({ id: 'new-group', name, etag: 'new-group-etag' })),
		archiveProject: vi.fn(async () => ({ id2etag: {}, id2error: {} })),
		restoreProject: vi.fn(async () => ({ id2etag: {}, id2error: {} })),
		deleteProject: vi.fn(async () => ({ id2etag: {}, id2error: {} })),
	};
}

function makeFile(path: string): TFile {
	const file = new TFile();
	Object.defineProperty(file, 'path', { value: path });
	Object.defineProperty(file, 'name', { value: path.split('/').pop() ?? path });
	Object.defineProperty(file, 'basename', {
		value: (path.split('/').pop() ?? path).replace(/\.[^.]+$/, ''),
	});
	return file;
}

function makeMenu(): { menu: Menu; titles: string[] } {
	const titles: string[] = [];
	const menu = {
		addSeparator: vi.fn(),
		addItem: vi.fn((callback: (item: MenuItem) => void) => {
			const chain = {
				title: '',
				setTitle(title: string) {
					this.title = title;
					titles.push(title);
					return this;
				},
				setIcon() {
					return this;
				},
				setWarning() {
					return this;
				},
				onClick() {
					return this;
				},
			};
			callback(chain as unknown as MenuItem);
		}),
	} as unknown as Menu;
	return { menu, titles };
}

function makeService(
	rest = makeRestAPI(),
	vaultLookup: (path: string) => unknown = () => null
): {
	service: ListLifecycleService;
	rest: ReturnType<typeof makeRestAPI>;
	plugin: TickTickSync;
	app: {
		vault: {
			getAbstractFileByPath: ReturnType<typeof vi.fn>;
			createFolder: ReturnType<typeof vi.fn>;
		};
		fileManager: { renameFile: ReturnType<typeof vi.fn> };
		workspace: { getLeaf: ReturnType<typeof vi.fn> };
	};
} {
	const app = {
		vault: {
			getAbstractFileByPath: vi.fn(vaultLookup),
			createFolder: vi.fn(async () => undefined),
		},
		fileManager: { renameFile: vi.fn() },
		workspace: { getLeaf: vi.fn(() => ({ openFile: vi.fn() })) },
	};
	const plugin = {
		checkModuleClass: vi.fn(() => true),
		tickTickRestAPI: rest,
		saveProjectsToCache: vi.fn(async () => true),
		fileTaskQueries: { getDefaultProjectForFile: vi.fn(async () => 'p1') },
		fileMetadataService: {
			getFilepathForProjectId: vi.fn(async () => undefined),
			updateFilePath: vi.fn(async () => undefined),
		},
		fileOperation: { isMarkdownFile: vi.fn(() => true) },
		projectGroupRepository: {
			getAllProjectGroups: vi.fn(async () => groupTable.value),
		},
	} as unknown as TickTickSync;

	return {
		service: new ListLifecycleService(app as unknown as App, plugin),
		rest,
		plugin,
		app,
	};
}

describe('ListLifecycleService list actions', () => {
	beforeEach(() => {
		projectTable.clear();
		serverProjects.value = [];
		groupTable.value = [];
		confirmState.confirmed = false;
		confirmState.requests.length = 0;
		modalState.errors.length = 0;
		vi.clearAllMocks();
		vi.mocked(getAllFiles).mockResolvedValue([]);
		vi.mocked(db.tasks.toArray).mockResolvedValue([]);
	});

	it('lists actionable projects, excluding the Inbox and deleted lists', async () => {
		addProject('active', 'Beta');
		addProject('archived', 'Alpha', { archived: true });
		addProject('closed', 'Gamma', {}, { closed: true });
		addProject('deleted', 'Gone', { deleted: true });
		addProject('inbox', 'Inbox');

		const lists = await makeService().service.getActionableLists();

		expect(lists).toEqual([
			{ id: 'archived', name: 'Alpha', archived: true },
			{ id: 'active', name: 'Beta', archived: false },
			{ id: 'closed', name: 'Gamma', archived: true },
		]);
	});

	it('adds file menu actions synchronously for mapped list files', async () => {
		addProject('p1', 'Alpha');
		addProject('p2', 'Old', { archived: true }, { closed: true });
		addProject('inbox', 'Inbox');
		addProject('gone', 'Gone', { deleted: true });
		vi.mocked(getAllFiles).mockResolvedValue([
			{ path: 'Alpha.md', defaultProjectId: 'p1' },
			{ path: 'Old.md', defaultProjectId: 'p2' },
			{ path: 'Inbox.md', defaultProjectId: 'inbox' },
			{ path: 'Gone.md', defaultProjectId: 'gone' },
		] as LocalFile[]);

		const { service } = makeService();
		await service.refreshFileMenuIndex();

		const active = makeMenu();
		expect(service.addFileMenuItems(active.menu, makeFile('Alpha.md'))).toBe(true);
		expect(active.titles).toEqual([
			'Archive TickTick list "Alpha"',
			'Delete TickTick list "Alpha"',
		]);

		const archived = makeMenu();
		expect(service.addFileMenuItems(archived.menu, makeFile('Old.md'))).toBe(true);
		expect(archived.titles).toEqual([
			'Restore TickTick list "Old"',
			'Delete TickTick list "Old"',
		]);

		const inbox = makeMenu();
		expect(service.addFileMenuItems(inbox.menu, makeFile('Inbox.md'))).toBe(false);
		expect(inbox.titles).toEqual([]);

		const unknown = makeMenu();
		expect(service.addFileMenuItems(unknown.menu, makeFile('Unknown.md'))).toBe(false);
		expect(unknown.titles).toEqual([]);
	});

	it('finds file menu entries by list name when the file mapping is missing', async () => {
		addProject('p1', 'Alpha');
		const { service } = makeService();
		await service.refreshFileMenuIndex();

		const menu = makeMenu();
		expect(service.addFileMenuItems(menu.menu, makeFile('Alpha.md'))).toBe(true);
		expect(menu.titles).toEqual([
			'Archive TickTick list "Alpha"',
			'Delete TickTick list "Alpha"',
		]);
	});

	it('falls back to tasks in a file when no mapping or name match exists', async () => {
		addProject('p1', 'Alpha');
		vi.mocked(db.tasks.toArray).mockResolvedValue([
			{ file: 'Notes/Random.md', task: { projectId: 'p1' }, deleted: false },
		] as never);

		const { service } = makeService();
		await service.refreshFileMenuIndex();

		const menu = makeMenu();
		expect(service.addFileMenuItems(menu.menu, makeFile('Notes/Random.md'))).toBe(true);
		expect(menu.titles).toEqual([
			'Archive TickTick list "Alpha"',
			'Delete TickTick list "Alpha"',
		]);
	});

	it('creates a list and refreshes the project cache', async () => {
		const rest = makeRestAPI();
		const { service, plugin } = makeService(rest);

		const ok = await service.createList('  New List  ');

		expect(ok).toBe(true);
		expect(rest.createProject).toHaveBeenCalledWith('New List', expect.any(Number), undefined);
		expect(plugin.saveProjectsToCache).toHaveBeenCalled();
		expect(Notice).toHaveBeenCalledWith('Created list "New List".');
	});

	it('places a new list file in the requested folder', async () => {
		const rest = makeRestAPI();
		const source = makeFile('Tasks/New List.md');
		const { service, plugin, app } = makeService(rest, path => {
			if (path === source.path) return source;
			if (path === 'Custom') return { path: 'Custom' };
			return null;
		});
		const fms = plugin.fileMetadataService as unknown as {
			getFilepathForProjectId: ReturnType<typeof vi.fn>;
			updateFilePath: ReturnType<typeof vi.fn>;
		};
		fms.getFilepathForProjectId.mockResolvedValue('Tasks/New List.md');

		const ok = await service.createList('New List', 'Custom');

		expect(ok).toBe(true);
		expect(app.fileManager.renameFile).toHaveBeenCalledWith(source, 'Custom/New List.md');
		expect(fms.updateFilePath).toHaveBeenCalledWith('Tasks/New List.md', 'Custom/New List.md');
		expect(db.files.update).toHaveBeenCalledWith('Custom/New List.md', { managedByPlugin: false });
	});

	it('places a new list file in the vault root when the folder is empty', async () => {
		const rest = makeRestAPI();
		const source = makeFile('Tasks/New List.md');
		const { service, plugin, app } = makeService(rest, path => {
			if (path === source.path) return source;
			return null;
		});
		const fms = plugin.fileMetadataService as unknown as {
			getFilepathForProjectId: ReturnType<typeof vi.fn>;
			updateFilePath: ReturnType<typeof vi.fn>;
		};
		fms.getFilepathForProjectId.mockResolvedValue('Tasks/New List.md');

		expect(await service.createList('New List', '')).toBe(true);
		expect(app.fileManager.renameFile).toHaveBeenCalledWith(source, 'New List.md');
		expect(fms.updateFilePath).toHaveBeenCalledWith('Tasks/New List.md', 'New List.md');
	});

	it('creates the list in the TickTick group that matches the folder', async () => {
		const rest = makeRestAPI();
		const source = makeFile('Tasks/Work/New List.md');
		const { service, plugin } = makeService(rest, path => {
			if (path === source.path) return source;
			return null;
		});
		const getProjectGroupIdFromFolder = vi.fn(async (folder: string) =>
			folder === 'Work' ? 'group-1' : undefined
		);
		service.setFolderSyncService({ getProjectGroupIdFromFolder } as never);
		const fms = plugin.fileMetadataService as unknown as {
			getFilepathForProjectId: ReturnType<typeof vi.fn>;
		};
		fms.getFilepathForProjectId.mockResolvedValue('Tasks/Work/New List.md');

		expect(await service.createList('New List', 'Tasks/Work')).toBe(true);
		expect(getProjectGroupIdFromFolder).toHaveBeenCalledWith('Work');
		expect(rest.createProject).toHaveBeenCalledWith('New List', expect.any(Number), 'group-1');
	});

	it('creates the TickTick folder when the chosen folder does not exist yet', async () => {
		const rest = makeRestAPI();
		groupTable.value = [
			{ id: 'existing-group', name: 'Other', sortOrder: -1000, userId: 7 },
		];
		const source = makeFile('Tasks/New Folder/New List.md');
		const { service, plugin } = makeService(rest, path => {
			if (path === source.path) return source;
			return null;
		});
		service.setFolderSyncService({
			getProjectGroupIdFromFolder: vi.fn(async () => undefined),
		} as never);
		const fms = plugin.fileMetadataService as unknown as {
			getFilepathForProjectId: ReturnType<typeof vi.fn>;
		};
		fms.getFilepathForProjectId.mockResolvedValue('Tasks/New Folder/New List.md');

		expect(await service.createList('New List', 'Tasks/New Folder')).toBe(true);
		expect(rest.createProjectGroup).toHaveBeenCalledWith('New Folder', -1000 - 2 ** 40);
		expect(rest.createProject).toHaveBeenCalledWith('New List', expect.any(Number), 'new-group');
		expect(upsertProjectGroups).toHaveBeenCalledWith([
			expect.objectContaining({
				id: 'new-group',
				name: 'New Folder',
				etag: 'new-group-etag',
				userId: 7,
			}),
		]);
	});

	it('does not create a TickTick folder that already exists', async () => {
		const rest = makeRestAPI();
		const { service } = makeService(rest);
		service.setFolderSyncService({
			getProjectGroupIdFromFolder: vi.fn(async () => 'group-1'),
		} as never);

		expect(await service.createList('New List', 'Tasks/Work')).toBe(true);
		expect(rest.createProjectGroup).not.toHaveBeenCalled();
		expect(rest.createProject).toHaveBeenCalledWith('New List', expect.any(Number), 'group-1');
	});

	it('warns that TickTick has one folder level and uses the last folder name', async () => {
		const rest = makeRestAPI();
		confirmState.confirmed = true;
		const { service } = makeService(rest);
		service.setFolderSyncService({
			getProjectGroupIdFromFolder: vi.fn(async () => undefined),
		} as never);

		expect(await service.createList('New List', 'Tasks/Work/Sub')).toBe(true);
		expect(confirmState.requests).toHaveLength(1);
		expect(confirmState.requests[0]).toMatchObject({
			title: 'TickTick folders are one level deep',
			confirmLabel: 'Create list',
		});
		expect(confirmState.requests[0].message).toContain('"Sub"');
		expect(confirmState.requests[0].message).toContain('"Tasks/Work/Sub"');
		expect(rest.createProjectGroup).toHaveBeenCalledWith('Sub', -(2 ** 40));
		expect(rest.createProject).toHaveBeenCalledWith('New List', expect.any(Number), 'new-group');
	});

	it('creates nothing when the one-level warning is cancelled', async () => {
		const rest = makeRestAPI();
		confirmState.confirmed = false;
		const { service, plugin } = makeService(rest);
		service.setFolderSyncService({
			getProjectGroupIdFromFolder: vi.fn(async () => undefined),
		} as never);

		expect(await service.createList('New List', 'Tasks/Work/Sub')).toBe(false);
		expect(confirmState.requests).toHaveLength(1);
		expect(rest.createProjectGroup).not.toHaveBeenCalled();
		expect(rest.createProject).not.toHaveBeenCalled();
		expect(plugin.saveProjectsToCache).not.toHaveBeenCalled();
	});

	it('creates the full local folder chain before placing the file', async () => {
		const rest = makeRestAPI();
		confirmState.confirmed = true;
		const createdFolders: string[] = [];
		const { service, app } = makeService(rest, path => {
			if (createdFolders.includes(path)) return { path };
			return null;
		});
		app.vault.createFolder.mockImplementation(async (path: string) => {
			createdFolders.push(path);
		});
		service.setFolderSyncService({
			getProjectGroupIdFromFolder: vi.fn(async () => 'group-1'),
		} as never);

		expect(await service.createList('New List', 'this/is/deep')).toBe(true);
		expect(app.vault.createFolder).toHaveBeenCalledWith('this');
		expect(app.vault.createFolder).toHaveBeenCalledWith('this/is');
		expect(app.vault.createFolder).toHaveBeenCalledWith('this/is/deep');
		expect(rest.createProject).toHaveBeenCalledWith('New List', expect.any(Number), 'group-1');
	});

	it('shows a folder error and does not create the list when the folder cannot be created', async () => {
		const rest = makeRestAPI();
		rest.createProjectGroup.mockRejectedValue(new TickTickApiError('Bad folder', { code: 'invalid_param' }));
		const { service } = makeService(rest);
		service.setFolderSyncService({
			getProjectGroupIdFromFolder: vi.fn(async () => undefined),
		} as never);

		expect(await service.createList('New List', 'Tasks/New Folder')).toBe(false);
		expect(rest.createProject).not.toHaveBeenCalled();
		expect(modalState.errors).toHaveLength(1);
		expect(modalState.errors[0]).toMatchObject({
			title: 'Could not create the TickTick folder',
			summary: 'TickTick did not create folder "New Folder".',
			errorCode: 'invalid_param',
		});
	});

	it('maps a folder outside the tasks root to a TickTick folder named after it', async () => {
		const rest = makeRestAPI();
		const getProjectGroupIdFromFolder = vi.fn(async (folder: string) =>
			folder === 'Elsewhere' ? 'group-1' : undefined
		);
		const { service } = makeService(rest);
		service.setFolderSyncService({ getProjectGroupIdFromFolder } as never);

		expect(await service.createList('New List', 'Elsewhere')).toBe(true);
		expect(confirmState.requests).toHaveLength(0);
		expect(getProjectGroupIdFromFolder).toHaveBeenCalledWith('Elsewhere');
		expect(rest.createProject).toHaveBeenCalledWith('New List', expect.any(Number), 'group-1');
	});

	it('does not create a TickTick folder for the tasks root itself', async () => {
		const rest = makeRestAPI();
		const getProjectGroupIdFromFolder = vi.fn(async () => 'group-1');
		const { service } = makeService(rest);
		service.setFolderSyncService({ getProjectGroupIdFromFolder } as never);

		expect(await service.createList('New List', 'Tasks')).toBe(true);
		expect(getProjectGroupIdFromFolder).not.toHaveBeenCalled();
		expect(rest.createProject).toHaveBeenCalledWith('New List', expect.any(Number), undefined);
	});

	it('refuses empty and duplicate list names', async () => {
		addProject('p1', 'Alpha');
		const rest = makeRestAPI();
		const { service } = makeService(rest);

		expect(await service.createList('   ')).toBe(false);
		expect(await service.createList('alpha')).toBe(false);
		expect(rest.createProject).not.toHaveBeenCalled();
	});

	it('does not refresh the cache when creation fails', async () => {
		const rest = makeRestAPI();
		rest.createProject.mockResolvedValue(null as unknown as { id: string; name: string });
		const { service, plugin } = makeService(rest);

		expect(await service.createList('New List')).toBe(false);
		expect(plugin.saveProjectsToCache).not.toHaveBeenCalled();
		expect(modalState.errors).toHaveLength(1);
		expect(modalState.errors[0]).toMatchObject({
			title: 'Could not create the TickTick list',
			detail: 'TickTick did not return the new list.',
		});
	});

	it('shows the list limit error in a modal when TickTick returns exceed_quota', async () => {
		const rest = makeRestAPI();
		rest.createProject.mockRejectedValue(new TickTickApiError('exceed_quota', {
			code: 'exceed_quota',
			statusCode: 403,
			errorId: 'e0w9rvg4@tw10',
			payload: {
				errorId: 'e0w9rvg4@tw10',
				errorCode: 'exceed_quota',
				errorMessage: 'exceed_quota',
				data: null,
			},
		}));
		const { service, plugin } = makeService(rest);

		expect(await service.createList('New List')).toBe(false);
		expect(plugin.saveProjectsToCache).not.toHaveBeenCalled();
		expect(modalState.errors).toHaveLength(1);
		expect(modalState.errors[0]).toMatchObject({
			title: 'TickTick list limit reached',
			errorCode: 'exceed_quota',
			errorId: 'e0w9rvg4@tw10',
			statusCode: 403,
		});
		expect(modalState.errors[0].summary).toContain('"New List"');
	});

	it('reports a creation error in a modal without refreshing the cache', async () => {
		const rest = makeRestAPI();
		rest.createProject.mockRejectedValue(new Error('offline'));
		const { service, plugin } = makeService(rest);

		expect(await service.createList('New List')).toBe(false);
		expect(plugin.saveProjectsToCache).not.toHaveBeenCalled();
		expect(modalState.errors).toHaveLength(1);
		expect(modalState.errors[0]).toMatchObject({
			title: 'Could not create the TickTick list',
			detail: 'offline',
		});
	});

	it('archives with the fresh etag and freezes the list locally', async () => {
		addProject('p1', 'Alpha', {}, { etag: 'cached-etag' });
		serverProjects.value = [makeProject('p1', 'Alpha', { etag: 'fresh-etag' })];
		const rest = makeRestAPI();
		rest.archiveProject.mockResolvedValue({
			id2etag: { p1: 'archived-etag' },
			id2error: {},
		});

		const { service } = makeService(rest);
		const ok = await service.archiveList('p1');

		expect(ok).toBe(true);
		expect(rest.archiveProject).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'p1', etag: 'fresh-etag' })
		);
		expect(updateCachedProjectLifecycle).toHaveBeenCalledWith('p1', {
			closed: true,
			etag: 'archived-etag',
		});
		expect(updateProjectState).toHaveBeenCalledWith('p1', {
			archived: true,
			syncPaused: true,
			archivedFromPath: undefined,
			restoreSkipped: false,
		});
		expect(projectTable.get('p1')?.archived).toBe(true);
		expect(projectTable.get('p1')?.syncPaused).toBe(true);
		expect(Notice).toHaveBeenCalledWith('Archived list "Alpha".');
	});

	it('does not touch local state when TickTick rejects the archive', async () => {
		addProject('p1', 'Alpha');
		const rest = makeRestAPI();
		rest.archiveProject.mockResolvedValue({
			id2etag: {},
			id2error: { p1: 'Etag mismatch' },
		});

		const { service } = makeService(rest);
		const ok = await service.archiveList('p1');

		expect(ok).toBe(false);
		expect(updateCachedProjectLifecycle).not.toHaveBeenCalled();
		expect(updateProjectState).not.toHaveBeenCalled();
		expect(Notice).toHaveBeenCalledWith('Could not archive list "Alpha": Etag mismatch', 8000);
	});

	it('restores with closed:false and clears the frozen flags', async () => {
		addProject('p1', 'Alpha', { archived: true, syncPaused: true, userPaused: true }, { closed: true });
		serverProjects.value = [makeProject('p1', 'Alpha', { etag: 'restore-etag', closed: true })];
		const rest = makeRestAPI();
		rest.restoreProject.mockResolvedValue({
			id2etag: { p1: 'active-etag' },
			id2error: {},
		});

		const { service } = makeService(rest);
		const ok = await service.restoreList('p1');

		expect(ok).toBe(true);
		expect(rest.restoreProject).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'p1', etag: 'restore-etag', closed: false })
		);
		expect(updateCachedProjectLifecycle).toHaveBeenCalledWith('p1', {
			closed: false,
			etag: 'active-etag',
		});
		expect(updateProjectState).toHaveBeenCalledWith('p1', {
			archived: false,
			deleted: false,
			syncPaused: false,
			userPaused: false,
			archivedFromPath: undefined,
			restoreSkipped: false,
		});
		expect(projectTable.get('p1')?.archived).toBe(false);
		expect(projectTable.get('p1')?.syncPaused).toBe(false);
		expect(projectTable.get('p1')?.userPaused).toBe(false);
		expect(Notice).toHaveBeenCalledWith('Restored list "Alpha".');
	});

	it('keeps the list frozen when the archived file cannot be moved back', async () => {
		addProject('p1', 'Alpha', { archived: true, syncPaused: true }, { closed: true });
		serverProjects.value = [makeProject('p1', 'Alpha', { etag: 'restore-etag', closed: true })];
		const rest = makeRestAPI();
		const archiveFile = new TFile();
		const targetFile = new TFile();
		vi.mocked(getAllFiles).mockResolvedValue([
			{ path: 'Archived/Alpha.md', defaultProjectId: 'p1' },
			{ path: 'Notes/Alpha.md', defaultProjectId: 'p1' },
		] as LocalFile[]);

		const { service } = makeService(rest, (path) => {
			if (path === 'Archived/Alpha.md') return archiveFile;
			if (path === 'Notes/Alpha.md') return targetFile;
			return null;
		});
		const ok = await service.restoreList('p1');

		expect(ok).toBe(true);
		expect(rest.restoreProject).toHaveBeenCalled();
		expect(projectTable.get('p1')?.archived).toBe(true);
		expect(projectTable.get('p1')?.syncPaused).toBe(true);
		expect(projectTable.get('p1')?.restoreSkipped).toBe(true);
		expect(Notice).toHaveBeenCalledWith(
			'Restored list "Alpha" in TickTick, but its file could not be moved back. It will retry on the next sync.',
			8000
		);
	});

	it('deletes in TickTick and cleans the local records', async () => {
		addProject('p1', 'Alpha');
		const rest = makeRestAPI();

		const { service } = makeService(rest);
		const ok = await service.deleteList('p1');

		expect(ok).toBe(true);
		expect(rest.deleteProject).toHaveBeenCalledWith('p1');
		expect(deleteProject).toHaveBeenCalledWith('p1');
		expect(projectTable.has('p1')).toBe(false);
		expect(Notice).toHaveBeenCalledWith('Deleted list removed from vault and database');
	});

	it('does nothing when the delete confirmation is cancelled', async () => {
		addProject('p1', 'Alpha');
		const rest = makeRestAPI();

		const { service } = makeService(rest);
		const ok = await service.requestDeleteList('p1');

		expect(ok).toBe(false);
		expect(rest.deleteProject).not.toHaveBeenCalled();
		expect(projectTable.has('p1')).toBe(true);
	});

	it('refuses to archive or delete the Inbox', async () => {
		addProject('inbox', 'Inbox');
		const rest = makeRestAPI();

		const { service } = makeService(rest);
		expect(await service.archiveList('inbox')).toBe(false);
		expect(await service.deleteList('inbox')).toBe(false);
		expect(rest.archiveProject).not.toHaveBeenCalled();
		expect(rest.deleteProject).not.toHaveBeenCalled();
	});
});
