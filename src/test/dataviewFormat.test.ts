/**
 * Scope: Obsidian Tasks "Dataview format" support.
 *
 * Both formats are read; the configured `taskFormat` controls how dates,
 * priority and recurrence are written back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/ui/settings/settingsstore', async () => {
	const { writable } = await import('svelte/store');
	return {
		settingsStore: writable(undefined),
		settingsLoad: () => undefined,
	};
});

vi.mock('@/db/projects', () => ({
	getAllProjects: vi.fn().mockResolvedValue([]),
}));

import { TaskParser } from '@/taskParser';
import { DateMan } from '@/dateMan';
import type { ITask } from '@/api/types/Task';
import { DEFAULT_SETTINGS, getSettings, updateSettings } from '@/settings';
import {
	DATAVIEW_DATE_FIELDS,
	DATAVIEW_VAULT_FIELDS,
	EMOJI_VAULT_FIELDS,
	TASK_FORMAT,
	formatDataviewField,
	formatVaultMetadata,
	getDataviewDateValue,
	getDataviewFieldValue,
	getUnknownDataviewFields,
	getVaultMetadata,
	mergeUnknownDataviewFields,
	mergeVaultMetadata,
	stripDataviewMetadata,
	stripEmojiVaultMetadata,
	stripUnknownDataviewFields
} from '@/taskFormat';
import { TASK_STATUS } from '@/taskStatus';

function localISODate(year: number, month: number, day: number, hours = 0, minutes = 0): string {
	return new Date(year, month - 1, day, hours, minutes).toISOString().replace(/Z$/, '+0000');
}

function makePlugin(parser: TaskParser, dateMan: DateMan) {
	return {
		taskParser: parser,
		fileTaskQueries: {
			getDefaultProjectIdForFilepath: (_: string) => 'proj-1',
		},
		fileMetadataService: {
			getFilepathForTask: (_: string) => 'Folder/File.md',
		},
		dateMan,
		app: {
			vault: { getName: () => 'TestVault' },
			metadataCache: { getTags: () => ({}) },
		},
	} as unknown;
}

function makeParser(): { parser: TaskParser; dateMan: DateMan } {
	const dateMan = new DateMan();
	const parser = new TaskParser({} as unknown, {} as unknown);
	parser.plugin = makePlugin(parser, dateMan);
	return { parser, dateMan };
}

function makeFileMap(line: string) {
	return {
		getTaskRecord: (_: string) => ({ task: line, parentId: '', taskLines: [] }),
		getTaskRecordByLine: (_: number) => ({ task: line, parentId: '', taskLines: [] }),
		getTaskItems: (_: string) => [],
	} as unknown;
}

function makeTask(overrides: Partial<ITask> = {}): ITask {
	return {
		id: 'abcdefabcdefabcdefabcdef',
		projectId: 'proj-1',
		title: 'Task',
		status: TASK_STATUS.OPEN,
		tags: [],
		priority: 0,
		desc: '',
		content: '',
		items: [],
		reminders: [],
		dateHolder: new DateMan().getEmptydateHolder(),
		...overrides,
	} as ITask;
}

beforeEach(() => {
	updateSettings({ taskFormat: TASK_FORMAT.EMOJI, fileLinksInTickTick: 'noLink', noteDelimiter: '' });
});

afterEach(() => {
	updateSettings({ taskFormat: DEFAULT_SETTINGS.taskFormat });
});

describe('Dataview field helpers', () => {
	it('reads square-bracket and parenthesis fields', () => {
		expect(getDataviewFieldValue('Task [due:: 2026-01-02]', 'due')).toBe('2026-01-02');
		expect(getDataviewFieldValue('Task (due:: 2026-01-03)', 'due')).toBe('2026-01-03');
		expect(getDataviewFieldValue('Task [priority:: high]', 'priority')).toBe('high');
		expect(getDataviewFieldValue('Task [due:: 2026-01-02]', 'start')).toBeNull();
	});

	it('parses date and optional time values', () => {
		expect(getDataviewDateValue('Task [due:: 2026-01-02]', 'dueDate')).toEqual({
			date: '2026-01-02',
			time: undefined
		});
		expect(getDataviewDateValue('Task [due:: 2026-01-02 09:30]', 'dueDate')).toEqual({
			date: '2026-01-02',
			time: '09:30'
		});
	});

	it('strips every understood metadata field from a title', () => {
		const line = 'Task [due:: 2026-01-02] [start:: 2026-01-01] [priority:: high] '
			+ '[repeat:: every day] [completion:: 2026-01-03]';
		expect(stripDataviewMetadata(line)).toBe('Task');
	});

	it('does not confuse the TickTick id field with a supported field', () => {
		const line = 'Task [due:: 2026-01-02] %%[ticktick_id:: abc123]%%';
		expect(stripDataviewMetadata(line)).toContain('%%[ticktick_id:: abc123]%%');
	});

	it('strips unmodelled inline fields from a title too', () => {
		const line = 'Task [owner:: Sam] (custom:: abc) %%[ticktick_id:: abc123]%%';
		const stripped = stripUnknownDataviewFields(line);
		expect(stripped).not.toContain('[owner::');
		expect(stripped).not.toContain('(custom::');
		expect(stripped).toContain('%%[ticktick_id:: abc123]%%');
	});
});

describe('Unmodelled Dataview fields', () => {
	it('collects fields TickTickSync does not render', () => {
		const line = 'Task [due:: 2026-01-02] [custom:: abc] (owner:: def) [priority:: high]';
		expect(getUnknownDataviewFields(line).map(f => f.key)).toEqual([
			'custom',
			'owner'
		]);
	});

	it('does not treat Tasks-owned or TickTick fields as unmodelled', () => {
		const line = 'Task [due:: 2026-01-02] [id:: abc] [dependsOn:: def] '
			+ '[onCompletion:: keep] %%[ticktick_id:: abc123]%%';
		expect(getUnknownDataviewFields(line)).toEqual([]);
	});

	it('carries unknown fields onto a rewritten task line exactly once', () => {
		const source = '- [ ] Task [due:: 2026-01-02] [custom:: abc] [owner:: def] '
			+ '%%[ticktick_id:: abc123]%%';
		const rendered = '- [ ] Task [due:: 2026-03-04] [priority:: high] '
			+ '%%[ticktick_id:: abc123]%%';

		const merged = mergeUnknownDataviewFields(rendered, source);
		expect(merged).toContain('[custom:: abc]');
		expect(merged).toContain('[owner:: def]');
		expect(merged).toContain('[due:: 2026-03-04]');
		expect(merged).not.toContain('[due:: 2026-01-02]');
		expect(merged.match(/\[due::/g)).toHaveLength(1);
		expect(merged.match(/ticktick_id/g)).toHaveLength(1);
	});

	it('only rewrites the task line, leaving note lines alone', () => {
		const source = '- [ ] Task [custom:: abc] %%[ticktick_id:: abc123]%%';
		const rendered = '- [ ] Task %%[ticktick_id:: abc123]%%\n\tnote line [custom:: nope]';

		expect(mergeUnknownDataviewFields(rendered, source)).toBe(
			'- [ ] Task %%[ticktick_id:: abc123]%% [custom:: abc]\n\tnote line [custom:: nope]'
		);
	});
});

describe('Vault-only Tasks fields (id / dependsOn / onCompletion)', () => {
	it('reads the emoji and Dataview forms', () => {
		expect(getVaultMetadata('Task 🆔 abc ⛔ def, ghi 🏁 keep')).toEqual({
			taskId: 'abc',
			dependsOn: 'def, ghi',
			onCompletion: 'keep'
		});
		expect(getVaultMetadata('Task [id:: abc] [dependsOn:: def, ghi] [onCompletion:: DELETE]')).toEqual({
			taskId: 'abc',
			dependsOn: 'def, ghi',
			onCompletion: 'delete'
		});
	});

	it('formats in either direction', () => {
		const metadata = { taskId: 'abc', dependsOn: 'def, ghi', onCompletion: 'keep' };
		expect(formatVaultMetadata(metadata, TASK_FORMAT.EMOJI)).toEqual([
			`${EMOJI_VAULT_FIELDS.taskId} abc`,
			`${EMOJI_VAULT_FIELDS.dependsOn} def, ghi`,
			`${EMOJI_VAULT_FIELDS.onCompletion} keep`
		]);
		expect(formatVaultMetadata(metadata, TASK_FORMAT.DATAVIEW)).toEqual([
			`[${DATAVIEW_VAULT_FIELDS.taskId}:: abc]`,
			`[${DATAVIEW_VAULT_FIELDS.dependsOn}:: def, ghi]`,
			`[${DATAVIEW_VAULT_FIELDS.onCompletion}:: keep]`
		]);
	});

	it('carries them across a line rewrite without duplicating them', () => {
		const source = '- [ ] Old 🆔 abc ⛔ def 🏁 delete';
		const rendered = '- [ ] New 🆔 abc';

		expect(mergeVaultMetadata(rendered, source, TASK_FORMAT.EMOJI)).toBe(
			'- [ ] New 🆔 abc ⛔ def 🏁 delete'
		);
	});

	it('strips the emoji form from a title', () => {
		expect(stripEmojiVaultMetadata('Task 🆔 abc ⛔ def, ghi 🏁 keep')).toBe('Task');
	});

	it('round-trips the fully decorated emoji line without losing fields', async () => {
		const { parser } = makeParser();
		const line = '- [ ] This task has every possible decoration 🆔 rjdl5o ⛔ joiyqb '
			+ '⏫ 🔁 every day when done ➕ 2026-11-30 🛫 2026-12-01 ⏳ 2026-12-02 📅 2026-12-07';

		const task = await parser.convertLineToTask(
			line, 0, 'test.md', makeFileMap(line),
			{ task: line, taskLines: [], parentId: '' } as never
		);

		expect(task.title).toBe('This task has every possible decoration');
		expect(task.priority).toBe(5);
		expect(task.repeatFlag).toContain('FREQ=DAILY');
		expect(task.repeatFrom).toBe('completedDate');
		expect(task.dateHolder?.createdTime?.date).toBe('2026-11-30');
		expect(task.dateHolder?.startDate?.date).toBe('2026-12-01');
		expect(task.dateHolder?.scheduled_date?.date).toBe('2026-12-02');
		expect(task.dateHolder?.dueDate?.date).toBe('2026-12-07');

		const rendered = await parser.convertTaskToLine(task, 0, line);
		expect(rendered).toContain('🆔 rjdl5o');
		expect(rendered).toContain('⛔ joiyqb');
		expect(rendered).toContain('🔁 every day when done');
		expect(rendered).toContain('➕ 2026-11-30');
		expect(rendered).toContain('🛫 2026-12-01');
		expect(rendered).toContain('⏳ 2026-12-02');
		expect(rendered).toContain('📅 2026-12-07');
		expect(rendered.match(/🆔/g)).toHaveLength(1);
		expect(rendered.match(/⛔/g)).toHaveLength(1);
		expect(rendered.match(/🔁/g)).toHaveLength(1);
	});

	it('converts the fully decorated emoji line to Dataview fields', async () => {
		updateSettings({ taskFormat: TASK_FORMAT.DATAVIEW });
		const { parser } = makeParser();
		const line = '- [ ] This task has every possible decoration 🆔 rjdl5o ⛔ joiyqb '
			+ '⏫ 🔁 every day when done ➕ 2026-11-30 🛫 2026-12-01 ⏳ 2026-12-02 📅 2026-12-07';

		const task = await parser.convertLineToTask(
			line, 0, 'test.md', makeFileMap(line),
			{ task: line, taskLines: [], parentId: '' } as never
		);
		const rendered = await parser.convertTaskToLine(task, 0, line);

		expect(rendered).toContain('[id:: rjdl5o]');
		expect(rendered).toContain('[dependsOn:: joiyqb]');
		expect(rendered).toContain('[priority:: high]');
		expect(rendered).toContain('[repeat:: every day when done]');
		expect(rendered).toContain('[created:: 2026-11-30]');
		expect(rendered).toContain('[start:: 2026-12-01]');
		expect(rendered).toContain('[scheduled:: 2026-12-02]');
		expect(rendered).toContain('[due:: 2026-12-07]');
		expect(rendered).not.toContain('🆔');
		expect(rendered).not.toContain('⛔');
	});

	it('converts Dataview vault fields and recurrence back to emoji', async () => {
		const { parser } = makeParser();
		const line = '- [ ] Decorated [id:: rjdl5o] [dependsOn:: joiyqb] '
			+ '[onCompletion:: delete] [repeat:: every day when done] '
			+ '[due:: 2026-12-07] #ticktick %%[ticktick_id:: abc123]%%';
		const task = await parser.convertLineToTask(
			line, 0, 'test.md', makeFileMap(line),
			{ task: line, taskLines: [], parentId: '' } as never
		);
		expect(task.title).toBe('Decorated');
		expect(task.repeatFlag).toContain('FREQ=DAILY');
		expect(task.repeatFrom).toBe('completedDate');

		const rendered = await parser.convertTaskToLine(task, 0, line);
		expect(rendered).toContain('🆔 rjdl5o');
		expect(rendered).toContain('⛔ joiyqb');
		expect(rendered).toContain('🏁 delete');
		expect(rendered).toContain('🔁 every day when done');
		expect(rendered).toContain('📅 2026-12-07');
		expect(rendered).not.toContain('[id::');
		expect(rendered).not.toContain('[onCompletion::');
		expect(rendered.match(/🔁/g)).toHaveLength(1);
	});

	it('does not let recurrence swallow onCompletion', async () => {
		const { parser } = makeParser();
		const line = '- [ ] Recurring task 🔁 every day 🏁 delete';

		expect(parser.getRecurrenceTextFromLine(line)).toBe('every day');

		const task = await parser.convertLineToTask(
			line, 0, 'test.md', makeFileMap(line),
			{ task: line, taskLines: [], parentId: '' } as never
		);
		expect(task.repeatFlag).toContain('FREQ=DAILY');
		expect(task.title).toBe('Recurring task');

		const rendered = await parser.convertTaskToLine(task, 0, line);
		expect(rendered).toContain('🔁 every day');
		expect(rendered).toContain('🏁 delete');
		expect(rendered.match(/🏁/g)).toHaveLength(1);
		expect(rendered.match(/🔁/g)).toHaveLength(1);
	});
});

describe('DateMan Dataview parsing', () => {
	it('reads every supported Dataview date field', () => {
		const dateMan = new DateMan();
		const line = [
			'Task',
			`[created:: 2026-01-01]`,
			`[scheduled:: 2026-01-02]`,
			`[start:: 2026-01-03]`,
			`[due:: 2026-01-04]`,
			`[completion:: 2026-01-05]`,
			`[cancelled:: 2026-01-06]`
		].join(' ');

		const dates = dateMan.parseDates(line, 'UTC');
		expect(dates.createdTime?.date).toBe('2026-01-01');
		expect(dates.scheduled_date?.date).toBe('2026-01-02');
		expect(dates.startDate?.date).toBe('2026-01-03');
		expect(dates.dueDate?.date).toBe('2026-01-04');
		expect(dates.completedTime?.date).toBe('2026-01-05');
		expect(dates.cancelled_date?.date).toBe('2026-01-06');
	});

	it('still reads emoji dates when Dataview output is configured', () => {
		updateSettings({ taskFormat: TASK_FORMAT.DATAVIEW });
		const dateMan = new DateMan();
		const dates = dateMan.parseDates('Task 📅 2026-02-01', 'UTC');
		expect(dates.dueDate?.date).toBe('2026-02-01');
	});
});

describe('DateMan Dataview rendering', () => {
	it('writes date fields in Dataview format', () => {
		updateSettings({ taskFormat: TASK_FORMAT.DATAVIEW });
		const dateMan = new DateMan();
		const due = localISODate(2026, 3, 4);

		const task = makeTask({ dueDate: due, isAllDay: true });
		dateMan.addDateHolderToTask(task, undefined);

		const line = dateMan.addDatesToLine('- [ ] Task', task);
		expect(line).toContain(`[due:: 2026-03-04]`);
		expect(line).not.toContain('📅');
	});

	it('writes completion and cancellation fields in Dataview format', () => {
		updateSettings({ taskFormat: TASK_FORMAT.DATAVIEW });
		const dateMan = new DateMan();
		const completedTime = localISODate(2026, 4, 5, 10, 15);

		expect(dateMan.completionDateTokenForLine(makeTask({
			status: TASK_STATUS.COMPLETED,
			completedTime
		}))).toBe(`[${DATAVIEW_DATE_FIELDS.completedTime}:: 2026-04-05]`);

		expect(dateMan.completionDateTokenForLine(makeTask({
			status: TASK_STATUS.WONT_DO,
			completedTime
		}))).toBe(`[${DATAVIEW_DATE_FIELDS.cancelled_date}:: 2026-04-05]`);
	});

	it('strips both formats before appending a new completion token', () => {
		const dateMan = new DateMan();
		expect(dateMan.stripCompletionDatesFromLine(
			'- [x] Task ✅ 2026-01-01 [completion:: 2026-01-01] ❌ 2026-01-02 [cancelled:: 2026-01-02]'
		)).toBe('- [x] Task');
	});
});

describe('TaskParser Dataview round trip', () => {
	it('reads a Dataview task line and keeps metadata out of the title', async () => {
		const { parser } = makeParser();
		const line = '- [ ] Call mom [due:: 2026-05-06] [priority:: high] [repeat:: every week] '
			+ '[owner:: Sam] #ticktick %%[ticktick_id:: abc123]%%';

		const task = await parser.convertLineToTask(
			line, 0, 'test.md', makeFileMap(line),
			{ task: line, taskLines: [], parentId: '' } as never
		);

		expect(task.title).toBe('Call mom');
		expect(task.priority).toBe(5);
		expect(task.repeatFlag).toContain('FREQ=WEEKLY');
		expect(task.dateHolder?.dueDate?.date).toBe('2026-05-06');
	});

	it('writes priority, recurrence and due date in Dataview format', async () => {
		updateSettings({ taskFormat: TASK_FORMAT.DATAVIEW });
		const { parser, dateMan } = makeParser();
		const task = makeTask({
			title: 'Water plants',
			priority: 5,
			repeatFlag: 'RRULE:FREQ=WEEKLY;INTERVAL=1',
			repeatFrom: 'dueDate',
			dueDate: localISODate(2026, 6, 7),
			isAllDay: true
		});
		dateMan.addDateHolderToTask(task, undefined);

		const line = await parser.convertTaskToLine(task, 0);
		expect(line).toContain('[priority:: high]');
		expect(line).toContain('[repeat:: every week]');
		expect(line).toContain('[due:: 2026-06-07]');
		expect(line).not.toContain('⏫');
		expect(line).not.toContain('🔁');
		expect(line).not.toContain('📅');
	});

	it('writes a won\'t-do completion date as cancelled:: in Dataview format', async () => {
		updateSettings({ taskFormat: TASK_FORMAT.DATAVIEW });
		const { parser, dateMan } = makeParser();
		const task = makeTask({
			title: 'Task',
			status: TASK_STATUS.WONT_DO,
			completedTime: localISODate(2026, 7, 8)
		});
		dateMan.addDateHolderToTask(task, undefined);

		const line = await parser.convertTaskToLine(task, 0);
		expect(line.startsWith('- [-] Task')).toBe(true);
		expect(line).toContain('[cancelled:: 2026-07-08]');
		expect(line).not.toContain('[completion::');
		expect(line).not.toContain('❌');
		expect(line).not.toContain('✅');
	});

	it('reads emoji metadata while writing Dataview format', async () => {
		updateSettings({ taskFormat: TASK_FORMAT.DATAVIEW });
		const { parser, dateMan } = makeParser();
		const line = '- [ ] Legacy ⏫ 🔁 every day 📅 2026-08-09 #ticktick %%[ticktick_id:: abc123]%%';

		const task = await parser.convertLineToTask(
			line, 0, 'test.md', makeFileMap(line),
			{ task: line, taskLines: [], parentId: '' } as never
		);
		expect(task.title).toBe('Legacy');
		expect(task.priority).toBe(5);
		expect(task.repeatFlag).toContain('FREQ=DAILY');

		const rendered = await parser.convertTaskToLine({ ...task, dateHolder: task.dateHolder ?? dateMan.getEmptydateHolder() }, 0);
		expect(rendered).toContain('[priority:: high]');
		expect(rendered).toContain('[repeat:: every day]');
		expect(rendered).toContain('[due:: 2026-08-09]');
	});

	it('formats a field the same way the Tasks plugin does', () => {
		expect(formatDataviewField('due', '2026-01-02')).toBe('[due:: 2026-01-02]');
		expect(getSettings().taskFormat).toBe(TASK_FORMAT.EMOJI);
	});
});
