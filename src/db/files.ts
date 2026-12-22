import { db } from "./dexie";
import type { LocalFile } from './schema';

export async function upsertFile(path: string, defaultProjectId?: string) {
	const existing = await db.files.get(path);
	await db.files.put({
		...existing,
		path,
		defaultProjectId
	});
}

export async function getFile(path: string): Promise<LocalFile | undefined> {
	return db.files.get(path);
}

export async function getAllFiles(): Promise<LocalFile[]> {
	return db.files.toArray();
}

export async function deleteFile(path: string) {
	await db.files.delete(path);
}

export async function updateFilePath(oldPath: string, newPath: string) {
	const file = await db.files.get(oldPath);
	if (file) {
		await db.files.delete(oldPath);
		await db.files.put({
			...file,
			path: newPath
		});
	}
}

/**
 * Remove a file record and clear file association from tasks in that file.
 * This is the canonical file-deletion implementation.
 */
export async function deleteFileAndClearTasks(filepath: string) {
	const tasksInFile = await db.tasks.where("file").equals(filepath).toArray();
	for (const lt of tasksInFile) {
		await db.tasks.update(lt.localId, { file: "" });
	}
	await db.files.delete(filepath);
}

/**
 * Move a file record and update task file associations.
 * Preserves the full file record (project mapping, managedByPlugin).
 * This is the canonical file-rename implementation.
 */
export async function updateFilePathAndTasks(oldPath: string, newPath: string) {
	const tasksInFile = await db.tasks.where("file").equals(oldPath).toArray();
	for (const lt of tasksInFile) {
		await db.tasks.update(lt.localId, { file: newPath });
	}

	const file = await db.files.get(oldPath);
	if (file) {
		await db.files.delete(oldPath);
		await db.files.put({ ...file, path: newPath });
	}
}

/**
 * Resolve a filepath for a project. If multiple files map to the same project,
 * prefer a user-managed record over plugin-managed ones.
 */
export async function getFilepathForProjectId(projectId: string): Promise<string | undefined> {
	const files = await db.files.toArray();
	const matches = files.filter(f => f.defaultProjectId === projectId);
	const userManaged = matches.find(f => f.managedByPlugin === false);
	return (userManaged ?? matches[0])?.path;
}
