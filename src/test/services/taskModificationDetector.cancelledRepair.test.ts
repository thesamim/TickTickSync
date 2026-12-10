import { beforeEach, describe, expect, it, vi } from 'vitest';
import type TickTickSync from '@/main';
import { TaskModificationDetector } from '@/services/TaskModificationDetector';
import type { LocalTask } from '@/db/schema';

vi.mock('@/db/projects', () => ({
	getPausedProjectIds: vi.fn(async () => new Set<string>()),
}));

function makeDetector() {
	const abandonTaskInTheFile = vi.fn().mockResolvedValue(undefined);
	const savedTask = {
		id: 'task-1',
		projectId: 'project-1',
		status: -1,
		completedTime: '2026-11-28T10:00:00.000+0000',
		lineHash: 'same-hash',
	};
	const localTask = {
		localId: 'local-1',
		taskId: 'task-1',
		task: savedTask,
		updatedAt: Date.now(),
		file: 'Lists/Inbox.md',
	} as unknown as LocalTask;

	const plugin = {
		taskParser: {
			hasTickTickId: vi.fn().mockReturnValue(true),
			hasTickTickTag: vi.fn().mockReturnValue(true),
			getTickTickId: vi.fn().mockReturnValue('task-1'),
			isMarkdownTask: vi.fn().mockReturnValue(true),
			getLineHash: vi.fn().mockResolvedValue('same-hash'),
			getNoteString: vi.fn().mockReturnValue(''),
		},
		taskRepository: {
			loadLocalTaskById: vi.fn().mockResolvedValue(localTask),
			upsertTask: vi.fn(),
		},
		fileMetadataService: {
			getFilepathForTask: vi.fn().mockResolvedValue('Lists/Inbox.md'),
		},
		fileOperation: { abandonTaskInTheFile },
		tickTickRestAPI: {
			OpenTask: vi.fn(),
			CloseTask: vi.fn(),
			AbandonTask: vi.fn(),
		},
	};
	const detector = new TaskModificationDetector({} as never, plugin as unknown as TickTickSync);
	return { detector, abandonTaskInTheFile, savedTask };
}

function checkLine(detector: TaskModificationDetector): Promise<boolean> {
	const fileMap = {
		getTaskRecord: () => ({ task: 'A task', taskLines: ['A task'] }),
	};
	return (detector as unknown as {
		checkLineForModifications(
			filepath: string,
			lineText: string,
			lineNumber: number,
			fileMap: unknown
		): Promise<boolean>;
	}).checkLineForModifications(
		'Lists/Inbox.md',
		'- [ ] A task ✅ 2026-11-28 #ticktick %%[ticktick_id:: task-1]%%',
		0,
		fileMap
	);
}

describe('TaskModificationDetector legacy cancelled lines', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('repairs an unchanged legacy won\'t-do line instead of reopening it', async () => {
		const { detector, abandonTaskInTheFile } = makeDetector();

		const result = await checkLine(detector);

		expect(result).toBe(true);
		expect(abandonTaskInTheFile).toHaveBeenCalledWith('task-1');
	});
});
