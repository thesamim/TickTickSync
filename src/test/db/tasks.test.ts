import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/utils/logger', () => ({
	default: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('@/db/dexie', () => ({
	db: {
		tasks: {
			where: vi.fn(),
			update: vi.fn(),
		},
	},
}));

import { db } from '@/db/dexie';
import { clearTaskFromFile } from '@/db/tasks';

function mockLocalTask(file: string): void {
	vi.mocked(db.tasks.where).mockReturnValue({
		equals: () => ({
			first: async () => ({ localId: 'local-1', file }),
		}),
	} as never);
}

describe('clearTaskFromFile', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('clears the association when the task is still in the expected file', async () => {
		mockLocalTask('A.md');

		await clearTaskFromFile('task-1', 'A.md');

		expect(db.tasks.update).toHaveBeenCalledWith('local-1', { file: '' });
	});

	it('does not clear a task that has already moved to another file', async () => {
		mockLocalTask('B.md');

		await clearTaskFromFile('task-1', 'A.md');

		expect(db.tasks.update).not.toHaveBeenCalled();
	});
});
