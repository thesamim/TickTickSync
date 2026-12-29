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
	MarkdownView: class MarkdownView {},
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
	getSettings: vi.fn(() => ({ debugMode: false })),
	updateSettings: vi.fn(),
}));
vi.mock('@/db/dexie', () => ({ db: { tasks: {} } }));
vi.mock('@/db/projects', () => ({
	getAllProjects: vi.fn().mockResolvedValue([]),
	getProjectById: vi.fn().mockResolvedValue(undefined),
}));

import { MarkdownView, TFile } from 'obsidian';
import { FileOperation } from '@/fileOperation';
import { NewFileMap } from '@/services/NewFileMap';
import { DateMan } from '@/dateMan';
import { TASK_STATUS } from '@/taskStatus';
import type { ITask } from '@/api/types/Task';

const ID = 'abc123';
const TASK_LINE = `- [ ] Task #ticktick %%[ticktick_id:: ${ID}]%%`;

function makeTask(): ITask {
	return {
		id: ID,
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
	};
}

function makePlugin(overrides: Record<string, unknown> = {}) {
	return {
		fileTaskQueries: { getFilepathForTask: vi.fn().mockResolvedValue('test.md') },
		taskRepository: { loadTaskById: vi.fn().mockResolvedValue(makeTask()) },
		dateMan: new DateMan(),
		taskParser: {
			hasTickTickTag: (line: string) => line.includes('#ticktick'),
			hasTickTickId: (line: string) => line.includes('[ticktick_id::'),
			isMarkdownTask: (line: string) => /^\s*- \[.\] /.test(line),
			getTickTickId: (line: string) => line.match(/\[ticktick_id:: (\w+)\]/)?.[1] ?? '',
			getLineItemId: () => '',
			getNumTabs: (line: string) => (line.match(/^\s*/)?.[0].length ?? 0),
			getTabs: (line: string) => line.match(/^\s*/)?.[0] ?? '',
			isNoteLevel: () => false,
			getTaskContentFromLineText: (line: string) => line.replace(/^\s*- \[.\] /, ''),
			addTickTickTag: (line: string) => `${line} #ticktick`,
		},
		...overrides,
	};
}

function makeApp(file: TFile) {
	return {
		vault: {
			getAbstractFileByPath: vi.fn(() => file),
			read: vi.fn(),
			process: vi.fn(),
		},
		metadataCache: { getFileCache: vi.fn(() => undefined) },
		workspace: {
			getActiveFile: vi.fn(),
			activeEditor: undefined,
			getActiveViewOfType: vi.fn(() => null),
		},
	};
}

describe('atomic single-line writes', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('uses editor.replaceRange for the active Markdown view and skips vault.process', async () => {
		const file = new TFile();
		const lines = ['Header', TASK_LINE, 'Footer'];
		const editor = {
			lineCount: () => lines.length,
			getLine: (i: number) => lines[i],
			replaceRange: vi.fn((text: string, from: { line: number }, to: { line: number }) => {
				lines[from.line] = text;
			}),
		};
		const app = makeApp(file);
		app.workspace.getActiveViewOfType.mockImplementation((cls: unknown) =>
			cls === MarkdownView ? { file, editor } : null
		);
		const operation = new FileOperation(app as never, makePlugin() as never);

		await operation.completeTaskInTheFile(ID);

		expect(editor.replaceRange).toHaveBeenCalledTimes(1);
		expect(lines[0]).toBe('Header');
		expect(lines[1].startsWith('- [x] Task')).toBe(true);
		expect(lines[2]).toBe('Footer');
		expect(app.vault.process).not.toHaveBeenCalled();
	});

	it('recomputes rewrite against fresh data inside vault.process when no view is active', async () => {
		const file = new TFile();
		let diskContent = `Header\n${TASK_LINE}\nFooter`;
		const app = makeApp(file);
		app.vault.process.mockImplementation(async (_f: TFile, cb: (data: string) => string) => {
			diskContent = cb(diskContent);
			return diskContent;
		});
		const plugin = makePlugin({
			taskParser: {
				hasTickTickTag: (line: string) => line.includes('#ticktick'),
			},
		});
		const operation = new FileOperation(app as never, plugin as never);

		// Simulate a concurrent editor insertion just before process applies the callback.
		diskContent = `Header\nConcurrent note\n${TASK_LINE}\nFooter`;
		await operation.completeTaskInTheFile(ID);

		expect(app.vault.process).toHaveBeenCalledTimes(1);
		expect(diskContent).toContain('Concurrent note');
		expect(diskContent).toContain('- [x] Task');
	});
});

describe('NewFileMap.initFromContent', () => {
	it('synchronously initializes entries for use inside vault.process callbacks', () => {
		const file = new TFile();
		const app = makeApp(file);
		const plugin = makePlugin();
		const map = new NewFileMap(app as never, plugin as never, file);

		map.initFromContent(`Header\n${TASK_LINE}\nFooter`);

		expect(map.getTaskIndex(ID)).toBe(1);
		expect(map.getTaskString(ID)).toBe(TASK_LINE);
	});

	it('recomputes markAllTasks on fresh process data rather than a stale snapshot', async () => {
		const file = new TFile();
		let diskContent = `Header\n${TASK_LINE}\nFooter`;
		const app = makeApp(file);
		const plugin = makePlugin();
		const fileMap = new NewFileMap(app as never, plugin as never, file);
		await fileMap.init(`${diskContent}\n- [ ] First untagged task`);

		app.vault.process.mockImplementation(async (_f: TFile, cb: (data: string) => string) => {
			diskContent = cb(diskContent);
			return diskContent;
		});
		const operation = new FileOperation(app as never, plugin as never);

		// A second untagged task appeared on disk after the fileMap snapshot;
		// the process callback must recompute against fresh data and tag both.
		diskContent = `${diskContent}\n- [ ] First untagged task\n- [ ] New untagged task`;
		await operation.addTickTickTagToFile(fileMap);

		expect(app.vault.process).toHaveBeenCalledTimes(1);
		expect(diskContent).toContain('- [ ] First untagged task #ticktick');
		expect(diskContent).toContain('- [ ] New untagged task #ticktick');
		expect(diskContent.match(/#ticktick/g)?.length).toBe(3);
	});
});
