import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => ({
	App: class {},
	Notice: class {},
	TFile: class TFile { path = 'test.md' },
	TFolder: class {},
	Modal: class {},
	Setting: class {},
	ButtonComponent: class {},
	Editor: class {},
	MarkdownView: class {},
	Platform: { isDesktopApp: true },
	requestUrl: vi.fn(),
}));

vi.mock('@/main', () => ({ default: class TickTickSyncMock {} }));

vi.mock('@/utils/logger', () => ({
	default: {
		debug: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		info: vi.fn(),
		trace: vi.fn(),
	}
}));

vi.mock('@/settings', () => ({
	getSettings: vi.fn(() => ({
		token: 'test-token',
		baseURL: 'https://api.ticktick.com',
		checkPoint: 0,
		debugMode: false,
	})),
	updateSettings: vi.fn(),
}));

vi.mock('@/db/dexie', () => ({ db: { tasks: {} } }));
vi.mock('@/db/projects', () => ({
	getAllProjects: vi.fn().mockResolvedValue([]),
	getProjectById: vi.fn().mockResolvedValue(undefined),
}));

import { TFile } from 'obsidian';
import { FileOperation } from '@/fileOperation';
import { TickTickRestAPI } from '@/services/TicktickRestAPI';
import { DateMan } from '@/dateMan';
import { TaskModificationDetector } from '@/services/TaskModificationDetector';
import type { ITask } from '@/api/types/Task';
import { TASK_STATUS } from '@/taskStatus';

function makeTask(overrides: Partial<ITask> = {}): ITask {
	return {
		id: 'abc123',
		projectId: 'proj1',
		title: 'Task',
		content: '',
		desc: '',
		status: TASK_STATUS.OPEN,
		priority: 0,
		isAllDay: true,
		items: [],
		progress: 0,
		deleted: 0,
		childIds: [],
		parentId: '',
		sortOrder: 0,
		reminder: '',
		reminders: [],
		repeatFlag: '',
		modifiedTime: '2025-01-12T08:00:00.000+0000',
		completedTime: '',
		dateHolder: {} as never,
		lineHash: '',
		...overrides,
	};
}

describe('FileOperation status rewrites', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('rewrites a line to [-] with ❌ and reopens to [ ] without either emoji', async () => {
		let content = '- [x] Task ✅ 2025-01-11 #ticktick %%[ticktick_id:: abc123]%%';
		const file = new TFile();
		const plugin = {
			fileTaskQueries: { getFilepathForTask: vi.fn().mockResolvedValue('test.md') },
			taskRepository: {
				loadTaskById: vi.fn().mockResolvedValue(makeTask({
					status: TASK_STATUS.WONT_DO,
					completedTime: '2025-01-12T10:00:00.000+0000',
				})),
			},
			dateMan: new DateMan(),
			taskParser: { hasTickTickTag: (line: string) => line.includes('#ticktick') },
		};
		const app = {
			vault: {
				getAbstractFileByPath: vi.fn(() => file),
				read: vi.fn(async () => content),
				process: vi.fn(async (_file, cb: (data: string) => string) => { content = cb(content); return content; }),
			},
			workspace: { getActiveFile: vi.fn(), activeEditor: undefined, getActiveViewOfType: vi.fn(() => null) },
		};
		const operation = new FileOperation(app as never, plugin as never);

		await operation.abandonTaskInTheFile('abc123');
		expect(content).toContain('- [-] Task');
		expect(content).toContain('❌ 2025-01-12');
		expect(content).not.toContain('✅');

		await operation.uncompleteTaskInTheFile('abc123');
		expect(content).toContain('- [ ] Task');
		expect(content).not.toContain('❌');
		expect(content).not.toContain('✅');
	});

	it('preserves the [/] marker while OPEN and replaces it only on close or won\'t do', async () => {
		let content = '- [/] Task #ticktick %%[ticktick_id:: abc123]%%';
		const file = new TFile();
		const plugin = {
			fileTaskQueries: { getFilepathForTask: vi.fn().mockResolvedValue('test.md') },
			taskRepository: { loadTaskById: vi.fn().mockResolvedValue(makeTask()) },
			dateMan: new DateMan(),
			taskParser: { hasTickTickTag: (line: string) => line.includes('#ticktick') },
		};
		const app = {
			vault: {
				getAbstractFileByPath: vi.fn(() => file),
				read: vi.fn(async () => content),
				process: vi.fn(async (_file, cb: (data: string) => string) => { content = cb(content); return content; }),
			},
			workspace: { getActiveFile: vi.fn(), activeEditor: undefined, getActiveViewOfType: vi.fn(() => null) },
		};
		const operation = new FileOperation(app as never, plugin as never);

		await operation.uncompleteTaskInTheFile('abc123');
		expect(content).toBe('- [/] Task #ticktick %%[ticktick_id:: abc123]%%');

		await operation.completeTaskInTheFile('abc123');
		expect(content.startsWith('- [x] Task')).toBe(true);

		content = '- [/] Task #ticktick %%[ticktick_id:: abc123]%%';
		await operation.abandonTaskInTheFile('abc123');
		expect(content.startsWith('- [-] Task')).toBe(true);
	});
});

describe('TaskModificationDetector status changes', () => {
	it('routes a won\'t-do line to AbandonTask instead of CloseTask', async () => {
		const abandonApi = vi.fn().mockResolvedValue(true);
		const closeApi = vi.fn().mockResolvedValue(true);
		const abandonRepo = vi.fn().mockResolvedValue('proj1');
		const plugin = {
			tickTickRestAPI: { AbandonTask: abandonApi, CloseTask: closeApi, OpenTask: vi.fn() },
			taskRepository: { abandonTask: abandonRepo, closeTask: vi.fn(), reopenTask: vi.fn() },
		};
		const detector = new TaskModificationDetector({} as never, plugin as never);
		const handle = (detector as unknown as { handleStatusChange(task: ITask): Promise<void> }).handleStatusChange.bind(detector);

		await handle(makeTask({ status: TASK_STATUS.WONT_DO }));

		expect(abandonApi).toHaveBeenCalledWith('abc123', 'proj1');
		expect(abandonRepo).toHaveBeenCalledWith('abc123');
		expect(closeApi).not.toHaveBeenCalled();
	});
});

describe('TickTickRestAPI status calls', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('sends -1 for abandon and clears completedTime on reopen', async () => {
		const task = makeTask({ status: TASK_STATUS.OPEN });
		const api = {
			getTask: vi.fn().mockResolvedValue(task),
			updateTask: vi.fn().mockResolvedValue(true),
		};
		const plugin = { dateMan: { addDateHolderToTask: vi.fn() }, saveSettings: vi.fn() };
		const rest = new TickTickRestAPI({} as never, plugin as never, api as never);

		await rest.AbandonTask('abc123', 'proj1');
		expect(api.updateTask).toHaveBeenCalledWith(expect.objectContaining({ status: TASK_STATUS.WONT_DO }));

		task.status = TASK_STATUS.WONT_DO;
		task.completedTime = '2025-01-11T10:00:00.000+0000';
		await rest.OpenTask('abc123', 'proj1');
		await vi.waitFor(() => {
			expect(api.updateTask).toHaveBeenLastCalledWith(expect.objectContaining({
				status: TASK_STATUS.OPEN,
				completedTime: '',
			}));
		});
	});
});
