import { beforeEach, describe, expect, it, vi } from 'vitest';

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
		taskLinksInObsidian: 'noLink',
		fileLinksInTickTick: 'noLink',
		syncNotes: false,
		stopInjectingTickTickTag: false,
		noteDelimiter: '',
	})),
	updateSettings: vi.fn(),
}));

vi.mock('@/db/projects', () => ({
	getAllProjects: vi.fn().mockResolvedValue([]),
}));

import { DateMan } from '@/dateMan';
import { TaskParser } from '@/taskParser';
import type { ITask } from '@/api/types/Task';
import {
	TASK_STATUS,
	checkboxForChecklistItemStatus,
	checkboxForStatus,
	checklistItemStatusFromCheckboxCharacter,
	getTaskStatusFromLineText,
	normalizeTaskStatus,
	replaceTaskCheckbox,
	statusAfterCheckboxClick,
	statusFromCheckboxAndCompletionDate,
} from '@/taskStatus';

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

function makeParser(): TaskParser {
	const plugin: Record<string, unknown> = {
		dateMan: { addDatesToLine: (line: string) => line },
	};
	const parser = new TaskParser(null as never, plugin as never);
	plugin.taskParser = parser;
	return parser;
}

describe('shared task status mapping', () => {
	it('maps all three TickTick statuses to the Tasks checkbox characters', () => {
		expect(checkboxForStatus(TASK_STATUS.WONT_DO)).toBe('-');
		expect(checkboxForStatus(TASK_STATUS.OPEN)).toBe(' ');
		expect(checkboxForStatus(TASK_STATUS.COMPLETED)).toBe('x');
	});

	it('normalizes unknown non-zero values to completed but preserves -1', () => {
		expect(normalizeTaskStatus(undefined)).toBe(TASK_STATUS.OPEN);
		expect(normalizeTaskStatus(-1)).toBe(TASK_STATUS.WONT_DO);
		expect(normalizeTaskStatus('-1')).toBe(TASK_STATUS.WONT_DO);
		expect(normalizeTaskStatus(1)).toBe(TASK_STATUS.COMPLETED);
		expect(normalizeTaskStatus(2)).toBe(TASK_STATUS.COMPLETED);
	});

	it('reads the legacy `[ ] … ✅` line as cancelled', () => {
		expect(statusFromCheckboxAndCompletionDate(TASK_STATUS.OPEN, true)).toBe(TASK_STATUS.WONT_DO);
		expect(statusFromCheckboxAndCompletionDate(TASK_STATUS.OPEN, false)).toBe(TASK_STATUS.OPEN);
		expect(statusFromCheckboxAndCompletionDate(TASK_STATUS.COMPLETED, true)).toBe(TASK_STATUS.COMPLETED);
		// A vault-only in-progress box is OPEN even if a stale date remains.
		expect(statusFromCheckboxAndCompletionDate(TASK_STATUS.OPEN, true, '/')).toBe(TASK_STATUS.OPEN);
	});

	it('parses and rewrites cancelled checkboxes', () => {
		expect(getTaskStatusFromLineText('- [-] task')).toBe(TASK_STATUS.WONT_DO);
		expect(getTaskStatusFromLineText('- [X] task')).toBe(TASK_STATUS.COMPLETED);
		expect(getTaskStatusFromLineText('- [ ] task')).toBe(TASK_STATUS.OPEN);
		expect(replaceTaskCheckbox('- [x] task', TASK_STATUS.WONT_DO)).toBe('- [-] task');
		expect(replaceTaskCheckbox('- [-] task', TASK_STATUS.OPEN)).toBe('- [ ] task');
	});

	it('treats `[/]` as vault-only OPEN and preserves it only while OPEN', () => {
		expect(getTaskStatusFromLineText('- [/] task')).toBe(TASK_STATUS.OPEN);
		expect(checkboxForStatus(TASK_STATUS.OPEN, '/')).toBe('/');
		expect(checkboxForStatus(TASK_STATUS.COMPLETED, '/')).toBe('x');
		expect(checkboxForStatus(TASK_STATUS.WONT_DO, '/')).toBe('-');
		expect(replaceTaskCheckbox('- [/] task', TASK_STATUS.OPEN)).toBe('- [/] task');
		// An Obsidian click may have already turned `[/]` into `[ ]`.
		expect(replaceTaskCheckbox('- [ ] task', TASK_STATUS.OPEN, '/')).toBe('- [/] task');
		expect(replaceTaskCheckbox('- [/] task', TASK_STATUS.COMPLETED)).toBe('- [x] task');
		expect(replaceTaskCheckbox('- [/] task', TASK_STATUS.WONT_DO)).toBe('- [-] task');
		expect(checklistItemStatusFromCheckboxCharacter('/')).toBe(TASK_STATUS.OPEN);
	});

	it('coerces a cancelled checklist item to completed', () => {
		expect(checklistItemStatusFromCheckboxCharacter('-')).toBe(TASK_STATUS.COMPLETED);
		expect(checklistItemStatusFromCheckboxCharacter('X')).toBe(TASK_STATUS.COMPLETED);
		expect(checklistItemStatusFromCheckboxCharacter(' ')).toBe(TASK_STATUS.OPEN);
		expect(checkboxForChecklistItemStatus(TASK_STATUS.WONT_DO)).toBe('x');
	});

	it('maps checkbox clicks using both DOM state and line status', () => {
		expect(statusAfterCheckboxClick(true, TASK_STATUS.OPEN)).toBe(TASK_STATUS.COMPLETED);
		expect(statusAfterCheckboxClick(false, TASK_STATUS.COMPLETED)).toBe(TASK_STATUS.OPEN);
		// CANCELLED is also rendered as checked; unchecking it must reopen.
		expect(statusAfterCheckboxClick(false, TASK_STATUS.WONT_DO)).toBe(TASK_STATUS.OPEN);
		// Tasks can cycle straight from DONE to CANCELLED while staying checked.
		expect(statusAfterCheckboxClick(true, TASK_STATUS.WONT_DO)).toBe(TASK_STATUS.WONT_DO);
		// Unchecking the vault-only `[/]` marker leaves the task OPEN; the
		// rewrite helper keeps `/` instead of stomping it to `[ ]`.
		expect(statusAfterCheckboxClick(false, TASK_STATUS.OPEN)).toBe(TASK_STATUS.OPEN);
		expect(replaceTaskCheckbox('- [/] task', statusAfterCheckboxClick(false, TASK_STATUS.OPEN))).toBe('- [/] task');
	});
});

describe('TaskParser status handling', () => {
	let parser: TaskParser;

	beforeEach(() => {
		parser = makeParser();
	});

	it.each([
		[TASK_STATUS.OPEN, '[ ]'],
		[TASK_STATUS.COMPLETED, '[x]'],
		[TASK_STATUS.WONT_DO, '[-]'],
	])('renders status %s as %s', async (status, checkbox) => {
		const line = await parser.convertTaskToLine(makeTask({ status }), 0);
		expect(line.startsWith(`- ${checkbox} Task`)).toBe(true);
	});

	it('treats cancelled as closed but not open', () => {
		expect(parser.getTaskStatusFromLineText('- [-] task')).toBe(TASK_STATUS.WONT_DO);
		expect(parser.isTaskCheckboxChecked('- [-] task')).toBe(true);
		expect(parser.isTaskCheckboxCancelled('- [-] task')).toBe(true);
		expect(parser.isTaskOpen('- [-] task')).toBe(false);
		expect(parser.isTaskOpen('- [ ] task')).toBe(true);
	});

	it('compares normalized statuses', () => {
		expect(parser.isStatusChanged({ status: -1 }, { status: 2 })).toBe(true);
		expect(parser.isStatusChanged({ status: undefined }, { status: 0 })).toBe(false);
		expect(parser.isStatusChanged({ status: -1 }, { status: -1 })).toBe(false);
	});

	it('repairs the legacy open checkbox with a done date', async () => {
		const plugin: Record<string, unknown> = {
			dateMan: new DateMan(),
			fileTaskQueries: { getDefaultProjectIdForFilepath: vi.fn().mockResolvedValue('proj1') },
			taskRepository: { loadTaskById: vi.fn() },
		};
		const repairParser = new TaskParser(null as never, plugin as never);
		plugin.taskParser = repairParser;

		const legacyLine = '- [ ] Task ✅ 2025-01-11 #ticktick %%[ticktick_id:: abc123]%%';
		const task = await repairParser.convertLineToTask(
			legacyLine, 0, 'test.md', null,
			{ task: legacyLine, taskLines: [], parentId: '' } as never
		);

		expect(task.status).toBe(TASK_STATUS.WONT_DO);
		const rendered = await repairParser.convertTaskToLine(task, 0);
		expect(rendered).toContain('- [-] Task');
		expect(rendered).toContain('❌ 2025-01-11');
		expect(rendered).not.toContain('✅');
	});

	it('round-trips [-] with ❌ and never emits ✅', async () => {
		const plugin: Record<string, unknown> = {
			dateMan: new DateMan(),
			fileTaskQueries: { getDefaultProjectIdForFilepath: vi.fn().mockResolvedValue('proj1') },
			taskRepository: { loadTaskById: vi.fn() },
		};
		const roundTripParser = new TaskParser(null as never, plugin as never);
		plugin.taskParser = roundTripParser;

		const line = '- [-] Task ❌ 2025-01-11 #ticktick %%[ticktick_id:: abc123]%%';
		const task = await roundTripParser.convertLineToTask(
			line, 0, 'test.md', null,
			{ task: line, taskLines: [], parentId: '' } as never
		);

		expect(task.status).toBe(TASK_STATUS.WONT_DO);
		expect(task.completedTime).toContain('2025-01-11');

		const rendered = await roundTripParser.convertTaskToLine(task, 0);
		expect(rendered).toContain('- [-] Task');
		expect(rendered).toContain('❌ 2025-01-11');
		expect(rendered).not.toContain('✅');
	});

	it('preserves the vault-only [/] marker while OPEN', async () => {
		const plugin: Record<string, unknown> = {
			dateMan: new DateMan(),
			fileTaskQueries: { getDefaultProjectIdForFilepath: vi.fn().mockResolvedValue('proj1') },
			taskRepository: { loadTaskById: vi.fn() },
		};
		const inProgressParser = new TaskParser(null as never, plugin as never);
		plugin.taskParser = inProgressParser;

		const line = '- [/] Task #ticktick %%[ticktick_id:: abc123]%%';
		const task = await inProgressParser.convertLineToTask(
			line, 0, 'test.md', null,
			{ task: line, taskLines: [], parentId: '' } as never
		);

		expect(task.status).toBe(TASK_STATUS.OPEN);
		expect(task.checkboxCharacter).toBe('/');
		expect(task.completedTime).toBe('');

		const rendered = await inProgressParser.convertTaskToLine(task, 0);
		expect(rendered.startsWith('- [/] Task')).toBe(true);
		expect(rendered).not.toContain('✅');
		expect(rendered).not.toContain('❌');

		const closed = await inProgressParser.convertTaskToLine(
			{ ...task, status: TASK_STATUS.COMPLETED }, 0
		);
		expect(closed.startsWith('- [x] Task')).toBe(true);

		const cancelled = await inProgressParser.convertTaskToLine(
			{ ...task, status: TASK_STATUS.WONT_DO }, 0
		);
		expect(cancelled.startsWith('- [-] Task')).toBe(true);
	});
});

describe('cancelled date handling', () => {
	let dateMan: DateMan;

	beforeEach(() => {
		dateMan = new DateMan();
		process.env.TZ = 'UTC';
	});

	it('writes ❌ rather than ✅ for a won\'t-do task', () => {
		const task = makeTask({
			status: TASK_STATUS.WONT_DO,
			completedTime: '2025-01-11T10:00:00.000+0000',
		});
		dateMan.addDateHolderToTask(task, undefined);

		expect(task.dateHolder.cancelled_date?.emoji).toBe('❌');
		expect(task.dateHolder.completedTime).toBeNull();

		const line = dateMan.addDatesToLine('- [-] Task', task);
		expect(line).toContain('❌ 2025-01-11');
		expect(line).not.toContain('✅');
	});

	it('never writes ✅ for a cancelled task with a legacy date holder', () => {
		const task = makeTask({
			status: TASK_STATUS.WONT_DO,
			completedTime: '2025-01-11T10:00:00.000+0000',
		});
		// Simulate a cache record produced by the old implementation, which
		// stored every completion timestamp under `completedTime` with ✅.
		const legacyDate = {
			isoDate: '2025-01-11T10:00:00.000+0000',
			date: '2025-01-11',
			time: '',
			hasATime: false,
			emoji: '✅',
		};
		task.dateHolder = {
			...dateMan.getEmptydateHolder(),
			completedTime: legacyDate,
		} as never;

		const line = dateMan.addDatesToLine('- [-] Task', task);
		expect(line).toContain('❌ 2025-01-11');
		expect(line).not.toContain('✅');
	});

	it('writes ✅ for a completed task', () => {
		const task = makeTask({
			status: TASK_STATUS.COMPLETED,
			completedTime: '2025-01-11T10:00:00.000+0000',
		});
		dateMan.addDateHolderToTask(task, undefined);
		const line = dateMan.addDatesToLine('- [x] Task', task);

		expect(line).toContain('✅ 2025-01-11');
		expect(line).not.toContain('❌');
	});

	it('does not resurrect a stale cancelled date when a task is reopened', () => {
		const oldTask = makeTask({
			status: TASK_STATUS.WONT_DO,
			completedTime: '2025-01-11T10:00:00.000+0000',
		});
		dateMan.addDateHolderToTask(oldTask, undefined);

		const reopened = makeTask({ status: TASK_STATUS.OPEN, completedTime: '' });
		dateMan.addDateHolderToTask(reopened, oldTask);

		expect(reopened.dateHolder.cancelled_date).toBeNull();
		expect(reopened.dateHolder.completedTime).toBeNull();
	});

	it('emits no completion token for OPEN or vault-only in-progress tasks', () => {
		const task = makeTask({
			status: TASK_STATUS.OPEN,
			completedTime: '2025-01-11T10:00:00.000+0000',
		});
		expect(dateMan.completionDateTokenForLine(task)).toBeNull();

		const inProgress = { ...task, checkboxCharacter: '/' };
		const line = dateMan.addDatesToLine('- [/] Task', inProgress);
		expect(line).toBe('- [/] Task');
	});

	it('strips both completion emoji before rewriting a status', () => {
		const line = dateMan.stripCompletionDatesFromLine('- [x] Task ✅ 2025-01-11 ❌ 2025-01-12');
		expect(line).toBe('- [x] Task');
	});
});
