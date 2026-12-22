import { describe, it, expect, vi, beforeEach } from 'vitest';

type FileRow = {
	path: string;
	defaultProjectId?: string;
	managedByPlugin?: boolean;
};

const filesTable = new Map<string, FileRow>();
const tasksTable: Array<{ localId: string; file: string }> = [];

vi.mock('@/utils/logger', () => ({
	default: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('@/db/dexie', () => ({
	db: {
		files: {
			get: vi.fn(async (path: string) => filesTable.get(path)),
			toArray: vi.fn(async () => [...filesTable.values()]),
			put: vi.fn(async (row: FileRow) => {
				filesTable.set(row.path, row);
			}),
			delete: vi.fn(async (path: string) => {
				filesTable.delete(path);
			}),
		},
		tasks: {
			where: vi.fn(() => ({
				equals: vi.fn((path: string) => ({
					toArray: vi.fn(async () => tasksTable.filter(t => t.file === path)),
				})),
			})),
			update: vi.fn(async (localId: string, changes: { file: string }) => {
				const task = tasksTable.find(t => t.localId === localId);
				if (task) Object.assign(task, changes);
				return 1;
			}),
		},
	},
}));

import { getFilepathForProjectId, updateFilePathAndTasks } from '@/db/files';

describe('updateFilePathAndTasks', () => {
	beforeEach(() => {
		filesTable.clear();
		tasksTable.length = 0;
	});

	it('moves the file record and keeps the user-managed flag', async () => {
		filesTable.set('Custom/List.md', {
			path: 'Custom/List.md',
			defaultProjectId: 'p1',
			managedByPlugin: false,
		});
		tasksTable.push({ localId: 't1', file: 'Custom/List.md' });

		await updateFilePathAndTasks('Custom/List.md', 'Archived/List.md');

		expect(filesTable.has('Custom/List.md')).toBe(false);
		expect(filesTable.get('Archived/List.md')).toEqual({
			path: 'Archived/List.md',
			defaultProjectId: 'p1',
			managedByPlugin: false,
		});
		expect(tasksTable[0].file).toBe('Archived/List.md');
	});
});

describe('getFilepathForProjectId', () => {
	beforeEach(() => {
		filesTable.clear();
		tasksTable.length = 0;
	});

	it('prefers the file the user placed over a duplicate plugin-managed file', async () => {
		filesTable.set('tasksRoot/deep/ThisOneIsDeep.md', {
			path: 'tasksRoot/deep/ThisOneIsDeep.md',
			defaultProjectId: 'p1',
		});
		filesTable.set('this/is/deep/ThisOneIsDeep.md', {
			path: 'this/is/deep/ThisOneIsDeep.md',
			defaultProjectId: 'p1',
			managedByPlugin: false,
		});

		const path = await getFilepathForProjectId('p1');

		expect(path).toBe('this/is/deep/ThisOneIsDeep.md');
	});
});
