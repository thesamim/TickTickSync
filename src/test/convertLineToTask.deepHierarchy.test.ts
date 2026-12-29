/**
 * Scope: TaskParser.convertLineToTask() tag-hierarchy creation when a user
 * enters a tag with more than two levels, eg `#firstLevel/secondLevel/thirdLevel/fourthLevel`.
 * TickTick only supports two hierarchy levels, so the second and subsequent
 * levels must be joined into a single hyphen-separated child name, keeping
 * only the first level as the parent: `firstLevel/secondLevel-thirdLevel-fourthLevel`.
 */
import { describe, expect, it, vi } from 'vitest';
import { TaskParser } from '@/taskParser';
import { TagService } from '@/services/TagService';
import type { ITaskRecord } from '@/services/NewFileMap';
import { getSettings } from '@/settings';

vi.mock('@/db/projects', () => ({
	getAllProjects: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/db/dexie', () => ({
	db: {
		tags: {
			toArray: vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
			clear: vi.fn(),
			bulkPut: vi.fn(),
			put: vi.fn(),
		},
	},
}));

vi.mock('@/utils/logger', () => ({ default: { error: vi.fn() } }));

function makePlugin(parser: TaskParser, tagService = new TagService()) {
	return {
		taskParser: parser,
		tagService,
		tickTickRestAPI: {
			CreateTags: vi.fn().mockResolvedValue(true),
		},
		fileTaskQueries: {
			getDefaultProjectIdForFilepath: (_: string) => 'proj-1',
			getFilepathForTask: (_: string) => 'Some/Path.md',
		},
		dateMan: {
			parseDates: (_: string) => ({}),
			stripDatesFromLine: (s: string) => s,
			formatDateToISO: (_: Date) => '2025-01-01T00:00:00.000Z',
			addDatesToLine: (line: string) => line,
		},
		app: { vault: { getName: () => 'TestVault' } },
	} as unknown;
}

describe('TaskParser.convertLineToTask deep tag hierarchy', () => {
	const id = 'abcdefabcdefabcdefabcdef';
	const filepath = 'Folder/File.md';

	function baseSettings() {
		((getSettings as unknown as () => Record<string, string>)()).noteDelimiter = '';
		((getSettings as unknown as () => Record<string, string>)()).fileLinksInTickTick = 'noLink';
		((getSettings as unknown as () => Record<string, unknown>)()).stopInjectingTickTickTag = false;
	}

	function fileMapFor(line: string) {
		return {
			getTaskItems: (_: string) => [],
			getTaskRecord: (_: string) => ({
				task: line,
				parentId: '',
				taskLines: [],
			} satisfies Partial<ITaskRecord>)
		} as unknown;
	}

	it('flattens the 2nd+ levels into a hyphen-separated child name on the task tags', async () => {
		baseSettings();

		const line = `- [ ] Task #firstLevel/secondLevel/thirdLevel/fourthLevel %%[ticktick_id:: ${id}]%%`;
		const parser = new TaskParser({} as unknown, {} as unknown);
		const plugin = makePlugin(parser);
		parser.plugin = plugin;

		const api = (plugin as { tickTickRestAPI: { CreateTags: ReturnType<typeof vi.fn> } }).tickTickRestAPI;

		const task = await parser.convertLineToTask(line, 0, filepath, fileMapFor(line), null);

		expect(task.tags).toEqual(['secondlevel-thirdlevel-fourthlevel']);
		expect(api.CreateTags).toHaveBeenCalledWith([
			{ label: 'firstLevel', name: 'firstlevel', parent: null },
			{ label: 'secondLevel/thirdLevel/fourthLevel', name: 'secondlevel-thirdlevel-fourthlevel', parent: 'firstlevel' },
		]);
	});

	it('keeps a plain two-level tag as parent/child with no further flattening', async () => {
		baseSettings();

		const line = `- [ ] Task #firstLevel/secondLevel %%[ticktick_id:: ${id}]%%`;
		const parser = new TaskParser({} as unknown, {} as unknown);
		const plugin = makePlugin(parser);
		parser.plugin = plugin;

		const api = (plugin as { tickTickRestAPI: { CreateTags: ReturnType<typeof vi.fn> } }).tickTickRestAPI;

		const task = await parser.convertLineToTask(line, 0, filepath, fileMapFor(line), null);

		expect(task.tags).toEqual(['secondlevel']);
		expect(api.CreateTags).toHaveBeenCalledWith([
			{ label: 'firstLevel', name: 'firstlevel', parent: null },
			{ label: 'secondLevel', name: 'secondlevel', parent: 'firstlevel' },
		]);
	});

	/**
	 * Regression: changing a flat `#touchEverything` tag to a nested
	 * `#wontDo/touchEveryThing` must not resolve back onto the existing
	 * top-level tag. Otherwise isTagsChanged() sees no change (bulk edits are
	 * silently dropped), and a pull from TickTick rewrites the line with the
	 * flat tag.
	 */
	it('distinguishes a nested tag from an existing top-level tag with the same label', async () => {
		baseSettings();

		const tagService = new TagService();
		await tagService.saveTags([
			{ name: 'toucheverything', label: 'touchEverything', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
		]);

		const line = `- [ ] Task #wontDo/touchEveryThing %%[ticktick_id:: ${id}]%%`;
		const parser = new TaskParser({} as unknown, {} as unknown);
		const plugin = makePlugin(parser, tagService);
		parser.plugin = plugin;

		const api = (plugin as { tickTickRestAPI: { CreateTags: ReturnType<typeof vi.fn> } }).tickTickRestAPI;

		const lineTask = await parser.convertLineToTask(line, 0, filepath, fileMapFor(line), null);

		expect(lineTask.tags).toEqual(['wontdo-toucheverything']);
		expect(api.CreateTags).toHaveBeenCalledWith([
			{ label: 'wontDo', name: 'wontdo', parent: null },
			{ label: 'touchEveryThing', name: 'wontdo-toucheverything', parent: 'wontdo' },
		]);
		expect(parser.isTagsChanged(lineTask, { tags: ['toucheverything'] })).toBe(true);

		// Simulate the tags returned by TickTick on the next pull and verify
		// the vault line keeps the nested form.
		await tagService.saveTags([
			{ name: 'toucheverything', label: 'touchEverything', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
			{ name: 'wontdo', label: 'wontDo', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
			{ name: 'wontdo-toucheverything', label: 'touchEveryThing', parent: 'wontdo', sortOrder: 0, sortType: '', color: '', etag: '' },
		]);

		const rendered = await parser.convertTaskToLine(
			{ ...lineTask, tags: ['wontdo-toucheverything'], title: 'Task', status: 0 },
			0
		);
		expect(rendered).toContain('#wontDo/touchEveryThing');
		expect(rendered).not.toMatch(/#touchEveryThing(?!\/)/);
	});

	it('reuses an already-created nested child tag on subsequent tasks', async () => {
		baseSettings();

		const tagService = new TagService();
		await tagService.saveTags([
			{ name: 'toucheverything', label: 'touchEverything', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
			{ name: 'wontdo', label: 'wontDo', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
			{ name: 'wontdo-toucheverything', label: 'touchEveryThing', parent: 'wontdo', sortOrder: 0, sortType: '', color: '', etag: '' },
		]);

		const line = `- [ ] Task #wontDo/touchEveryThing %%[ticktick_id:: ${id}]%%`;
		const parser = new TaskParser({} as unknown, {} as unknown);
		const plugin = makePlugin(parser, tagService);
		parser.plugin = plugin;

		const api = (plugin as { tickTickRestAPI: { CreateTags: ReturnType<typeof vi.fn> } }).tickTickRestAPI;

		const task = await parser.convertLineToTask(line, 0, filepath, fileMapFor(line), null);

		expect(task.tags).toEqual(['wontdo-toucheverything']);
		expect(api.CreateTags).not.toHaveBeenCalled();
	});

	/**
	 * Regression: removing the parent from `#child/deep` to make it flat `#deep`
	 * must not resolve back onto the existing child tag under `child`.
	 */
	it('detects and pushes a nested tag flattened to a top-level tag', async () => {
		baseSettings();

		const tagService = new TagService();
		await tagService.saveTags([
			{ name: 'child', label: 'child', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
			{ name: 'deep', label: 'deep', parent: 'child', sortOrder: 0, sortType: '', color: '', etag: '' },
		]);

		const line = `- [ ] Task #deep %%[ticktick_id:: ${id}]%%`;
		const parser = new TaskParser({} as unknown, {} as unknown);
		const plugin = makePlugin(parser, tagService);
		parser.plugin = plugin;

		const api = (plugin as { tickTickRestAPI: { CreateTags: ReturnType<typeof vi.fn> } }).tickTickRestAPI;

		const lineTask = await parser.convertLineToTask(line, 0, filepath, fileMapFor(line), null);

		expect(lineTask.tags).toEqual(['deep-2']);
		expect(api.CreateTags).toHaveBeenCalledWith([
			{ label: 'deep', name: 'deep-2', parent: null },
		]);
		expect(parser.isTagsChanged(lineTask, { tags: ['deep'] })).toBe(true);

		// Simulate the tags returned by TickTick on the next pull.
		await tagService.saveTags([
			{ name: 'child', label: 'child', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
			{ name: 'deep', label: 'deep', parent: 'child', sortOrder: 0, sortType: '', color: '', etag: '' },
			{ name: 'deep-2', label: 'deep', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
		]);
		const rendered = await parser.convertTaskToLine(
			{ ...lineTask, tags: ['deep-2'], title: 'Task', status: 0 },
			0
		);
		expect(rendered).toContain('#deep');
		expect(rendered).not.toContain('#child/deep');
	});

	it('resolves a flattened tag to an existing top-level tag with the same label', async () => {
		baseSettings();

		const tagService = new TagService();
		await tagService.saveTags([
			{ name: 'child', label: 'child', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
			{ name: 'child-deep', label: 'deep', parent: 'child', sortOrder: 0, sortType: '', color: '', etag: '' },
			{ name: 'deep', label: 'Deep', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
		]);

		const line = `- [ ] Task #deep %%[ticktick_id:: ${id}]%%`;
		const parser = new TaskParser({} as unknown, {} as unknown);
		const plugin = makePlugin(parser, tagService);
		parser.plugin = plugin;

		const api = (plugin as { tickTickRestAPI: { CreateTags: ReturnType<typeof vi.fn> } }).tickTickRestAPI;

		const lineTask = await parser.convertLineToTask(line, 0, filepath, fileMapFor(line), null);

		expect(lineTask.tags).toEqual(['deep']);
		expect(api.CreateTags).not.toHaveBeenCalled();
		expect(parser.isTagsChanged(lineTask, { tags: ['child-deep'] })).toBe(true);
	});

	it('does not attach a nested tag to a child tag used as a parent label', async () => {
		baseSettings();

		const tagService = new TagService();
		await tagService.saveTags([
			{ name: 'child', label: 'child', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
			{ name: 'deep', label: 'deep', parent: 'child', sortOrder: 0, sortType: '', color: '', etag: '' },
		]);

		const line = `- [ ] Task #deep/leaf %%[ticktick_id:: ${id}]%%`;
		const parser = new TaskParser({} as unknown, {} as unknown);
		const plugin = makePlugin(parser, tagService);
		parser.plugin = plugin;

		const api = (plugin as { tickTickRestAPI: { CreateTags: ReturnType<typeof vi.fn> } }).tickTickRestAPI;

		const task = await parser.convertLineToTask(line, 0, filepath, fileMapFor(line), null);

		expect(api.CreateTags).toHaveBeenCalledWith([
			{ label: 'deep', name: 'deep-2', parent: null },
			{ label: 'leaf', name: 'leaf', parent: 'deep-2' },
		]);
		expect(task.tags).toEqual(['leaf']);
		expect(parser.isTagsChanged(task, { tags: ['deep'] })).toBe(true);
	});

	it('preserves hyphens in a nested child label on the TickTick -> vault round trip', async () => {
		baseSettings();

		const tagService = new TagService();
		await tagService.saveTags([
			{ name: 'wontdo', label: 'wontDo', parent: null, sortOrder: 0, sortType: '', color: '', etag: '' },
			{ name: 'wontdo-touch-every-thing', label: 'touch-every-thing', parent: 'wontdo', sortOrder: 0, sortType: '', color: '', etag: '' },
		]);

		const parser = new TaskParser({} as unknown, {} as unknown);
		parser.plugin = makePlugin(parser, tagService);
		(parser as unknown as { app: unknown }).app = {
			metadataCache: { getTags: () => ({ 'wontDo/touch-every-thing': 1 }) },
		};

		const rendered = await parser.convertTaskToLine(
			{ id, tags: ['wontdo-touch-every-thing'], title: 'Task', status: 0 },
			0
		);
		expect(rendered).toContain('#wontDo/touch-every-thing');
	});
});