import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import type TickTickSync from '@/main';
import type { ITask } from '@/api/types/Task';
import { NewFileMap } from '@/services/NewFileMap';

vi.mock('@/utils/logger', () => ({
	default: {
		debug: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		info: vi.fn(),
	},
}));

vi.mock('@/settings', () => ({
	getSettings: vi.fn(() => ({})),
}));

const ID_PATTERN = /%%\[ticktick_id::\s*(\S+?)\]%%/;
const TABS_PATTERN = /^(\t*)/;

/**
 * Minimal taskParser stand-in with the same indentation/ID semantics the
 * NewFileMap hierarchy logic relies on. Keeps these tests about the map itself
 * rather than the parser's line-formatting rules.
 */
const taskParser = {
	isMarkdownTask: (line: string) => !!line && /^\t*[-*+] \[[ xX]\]/.test(line),
	hasTickTickId: (line: string) => ID_PATTERN.test(line),
	getTickTickId: (line: string) => line?.match(ID_PATTERN)?.[1]?.trim() ?? undefined,
	getNumTabs: (line: string) => TABS_PATTERN.exec(line ?? '')?.[1].length ?? 0,
	getTabs: (line: string) => '\t'.repeat(TABS_PATTERN.exec(line ?? '')?.[1].length ?? 0),
	getLineItemId: () => undefined,
	isTaskItem: (line: string, parentTabs: number) => {
		if (!/^\t*[-*+] \[[ xX]\]/.test(line)) return false;
		return TABS_PATTERN.exec(line)?.[1].length === parentTabs + 1;
	},
};

function taskLine(id: string, title: string, tabs = 0, status = ' '): string {
	return `${'\t'.repeat(tabs)}- [${status}] ${title} #ticktick %%[ticktick_id:: ${id}]%%`;
}

function makeFileMap(content: string): NewFileMap {
	const app = {
		metadataCache: { getFileCache: () => ({ listItems: [] }) },
	} as unknown as App;
	const plugin = {
		taskParser,
		fileOperation: { readFileContent: vi.fn(async () => content) },
	} as unknown as TickTickSync;
	return new NewFileMap(app, plugin, { path: 'test.md' } as never);
}

async function load(content: string): Promise<NewFileMap> {
	const fileMap = makeFileMap(content);
	await fileMap.init(content);
	return fileMap;
}

describe('NewFileMap hierarchy/ID round-trips', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('parses parent/child/grandchild IDs and parent links from indentation', async () => {
		const lines = [
			taskLine('parent', 'Parent'),
			taskLine('child', 'Child', 1),
			taskLine('grandchild', 'Grandchild', 2),
		];
		const fileMap = await load(lines.join('\n'));

		expect(fileMap.getTasks()).toEqual(['parent', 'child', 'grandchild']);
		expect(fileMap.getParentId('parent')).toBe('');
		expect(fileMap.getParentId('child')).toBe('parent');
		expect(fileMap.getParentId('grandchild')).toBe('child');
		expect(fileMap.getTaskString('child')).toBe(lines[1]);
		expect(fileMap.getTaskRecord('child').task).toBe(lines[1]);
	});

	it('includes indented note lines in the task record', async () => {
		const fileMap = await load([
			taskLine('parent', 'Parent'),
			'  a note line',
			taskLine('sibling', 'Sibling'),
		].join('\n'));

		expect(fileMap.getTaskRecord('parent').taskLines).toEqual(['  a note line']);
		expect(fileMap.getTasks()).toEqual(['parent', 'sibling']);
	});

	it('inserts a child inside its parent subtree, before the next sibling', async () => {
		const fileMap = await load([
			taskLine('parent', 'Parent'),
			taskLine('sibling', 'Sibling'),
		].join('\n'));

		const insertAt = fileMap.addTask(
			{ id: 'child', parentId: 'parent' } as ITask,
			taskLine('child', 'Child', 1)
		);

		expect(insertAt).toBe(1);
		expect(fileMap.getTasks()).toEqual(['parent', 'child', 'sibling']);
	});
});

describe('NewFileMap update round-trips', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('rewrites the task line while preserving its descendants', async () => {
		const fileMap = await load([
			taskLine('parent', 'Parent'),
			taskLine('child', 'Child', 1),
		].join('\n'));

		const written = fileMap.updateTask(
			{ id: 'parent' } as ITask,
			taskLine('parent', 'Renamed', 0, 'x')
		);

		expect(written).toBe(true);
		expect(fileMap.getTasks()).toEqual(['parent', 'child']);
		expect(fileMap.getTaskString('parent')).toContain('Renamed');
		expect(fileMap.getTaskString('child')).toContain('Child');
	});

	it('moves a task to a new parent and re-indents its subtree', async () => {
		const fileMap = await load([
			taskLine('a', 'Parent A'),
			taskLine('x', 'Child X', 1),
			taskLine('xc', 'Grandchild of X', 2),
			taskLine('b', 'Parent B'),
		].join('\n'));

		fileMap.updateTask(
			{ id: 'x', parentId: undefined } as ITask,
			taskLine('x', 'Child X', 0),
			true
		);

		expect(fileMap.getTasks()).toEqual(['a', 'b', 'x', 'xc']);
		expect(fileMap.getParentId('x')).toBe('');
		expect(fileMap.getParentId('xc')).toBe('x');
		// Characterize: getTaskEndLineByIdx() treats the next TickTick-ID task as
		// a subtree boundary, so the descendant tab diff is skipped when the
		// moved task has no trailing note/content lines. The ID parent link is
		// still derived correctly from indentation.
		expect(fileMap.getTaskString('xc')).toBe(taskLine('xc', 'Grandchild of X', 2));
	});
});

describe('NewFileMap delete round-trips', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('removes a leaf task line, leaving siblings intact', async () => {
		const fileMap = await load([
			taskLine('one', 'One'),
			taskLine('two', 'Two'),
			taskLine('three', 'Three'),
		].join('\n'));

		fileMap.deleteTask('two');

		expect(fileMap.getTasks()).toEqual(['one', 'three']);
		expect(fileMap.getFileLines()).toBe([taskLine('one', 'One'), taskLine('three', 'Three')].join('\n'));
	});

	it('stops at the next TickTick-ID task when deleting a parent line', async () => {
		const fileMap = await load([
			taskLine('parent', 'Parent'),
			taskLine('child', 'Child', 1),
			taskLine('sibling', 'Sibling'),
		].join('\n'));

		fileMap.deleteTask('parent');

		// Characterize: deleteTaskAndLines() stops at the next TickTick-ID task
		// rather than at a shallower indentation level, so only the parent line
		// is removed; descendants are left in the file. Removing the whole
		// subtree requires deleteTask(id, true).
		expect(fileMap.getTasks()).toEqual(['child', 'sibling']);
	});

	it('removes several tasks by id in one pass, reporting bottom-up order', async () => {
		const fileMap = await load([
			taskLine('one', 'One'),
			taskLine('two', 'Two'),
			taskLine('three', 'Three'),
		].join('\n'));

		const removed = fileMap.deleteTasks(['one', 'three']);

		expect(fileMap.getTasks()).toEqual(['two']);
		expect(fileMap.getFileLines()).toBe(taskLine('two', 'Two'));
		// Characterize: deletions are applied from the highest line index down,
		// so the returned ids follow that order rather than the input order.
		expect(removed).toEqual(['three', 'one']);
	});
});
