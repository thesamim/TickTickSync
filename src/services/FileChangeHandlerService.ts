import { Editor, MarkdownView, Notice, TFile, type MarkdownFileInfo } from 'obsidian';
import type TickTickSync from '@/main';
import type { IProject } from '@/api/types/Project';
import { getProjectById, upsertProjects } from '@/db/projects';
import { updateFilePathAndTasks } from '@/db/files';
import { NewFileMap } from '@/services/NewFileMap';
import { LOCK_TASKS } from '@/services/lockNames';
import { doWithLock } from '@/utils/locks';
import log from '@/utils/logger';

/**
 * Handles vault/task change events by delegating to the existing detectors and
 * handlers while preserving the shared task lock and call order.
 */
export class FileChangeHandlerService {
	constructor(private readonly plugin: TickTickSync) {}

	async deletedTaskCheck(filePath: string | null) {
		return await doWithLock(LOCK_TASKS, async () => {
			await this.plugin.taskDeletionHandler.checkFileForDeletedTasks(filePath);
		});
	}

	async deletedFileCheck(filePath: string): Promise<boolean> {
		const hasTasks = await this.plugin.fileTaskQueries.fileHasTasks(filePath);
		if (!hasTasks) {
			return false;
		}

		await doWithLock(LOCK_TASKS, async () => {
			await this.plugin.taskDeletionHandler.handleFileDeleted(filePath);
		});
		return true;
	}

	async renamedFileCheck(filePath: string, oldPath: string): Promise<boolean> {
		const hasTasks = await this.plugin.fileTaskQueries.fileHasTasks(oldPath);
		const hasDefaultProjectId = await this.plugin.fileTaskQueries.filepathHasDefaultProjectID(oldPath);

		// Only process rename if file has tasks OR has a default project ID
		if (!hasTasks && !hasDefaultProjectId) {
			return false;
		}

		await doWithLock(LOCK_TASKS, async () => {
			// Check if file was moved between folders (project groups), or got renamed.
			const groupChange = await this.plugin.folderSyncService?.detectProjectGroupChange(oldPath, filePath);

			if (groupChange?.changed) {
				log.info(`File moved or renamed, updating tasks`);
				//TODO: IS this the right place to do this?
				if (groupChange.newGroupId) {
					log.debug("group move ", groupChange);
					const project = await getProjectById(groupChange.newProjectId!);
					if (!project) {
						log.error("No project found for ID: ", groupChange.newProjectId);
						return false;
					}
					project.groupId = groupChange.newGroupId;
					project.name = groupChange.newProjectName ?? '';
					await this.plugin.tickTickRestAPI?.updateProject(project);
					const aProjects: IProject[] = [];
					aProjects.push(project);
					await upsertProjects(aProjects);
				}

				// Get all tasks in this file
				const tasks = await this.plugin.fileTaskQueries.getTasksInFile(oldPath);

				// Move each task to the new project
				for (const currentTask of tasks) {
					try {
						const task = await this.plugin.taskRepository.loadTaskById(currentTask.taskId);
						const newProjectId = groupChange.newProjectId;
						if (task && newProjectId && task.projectId !== newProjectId) {
							// Update project in TickTick
							await this.plugin.tickTickRestAPI?.moveTaskProject(
								task,
								task.projectId,
								newProjectId
							);

							// Update local cache
							task.projectId = newProjectId;
							await this.plugin.taskRepository.upsertTask(task, filePath, Date.now());

							log.debug(`Moved task ${task.id} to project ${groupChange.newProjectId}`);
						}
					} catch (error) {
						log.error(`Error moving task ${currentTask.taskId} to new project:`, error);
					}
				}

				new Notice(`File moved to different project group. ${tasks.length} task(s) updated.`);
			}

			await this.plugin.taskOperationsService.updateTaskContentForFile(filePath);
			await updateFilePathAndTasks(oldPath, filePath);
		});
		return true;
	}

	async fullTextNewTaskCheck(filepath: string) {
		await doWithLock(LOCK_TASKS, async () => {
			await this.plugin.taskModificationDetector.checkFileForNewTasks(filepath);
		});
	}

	async lineNewContentTaskCheck(editor: Editor, info: MarkdownView | MarkdownFileInfo) {
		return await doWithLock(LOCK_TASKS, async () => {
			await this.plugin.taskModificationDetector.checkLineForNewTask(editor, info);
		});
	}

	async lineModifiedTaskCheck(filepath: string, lastLineText: string, lastLine: number): Promise<boolean> {
		return await doWithLock(LOCK_TASKS, async () => {
			const file = this.plugin.app.vault.getAbstractFileByPath(filepath);
			if (!(file instanceof TFile)) { return false; }
			const fileMap = new NewFileMap(this.plugin.app, this.plugin, file);
			await fileMap.init();
			return await this.plugin.taskModificationDetector.checkLineForModifications(filepath, lastLineText, lastLine, fileMap);
		});
	}
}
