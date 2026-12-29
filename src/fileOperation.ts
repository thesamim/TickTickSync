import { App, MarkdownView, Notice, TFile, TFolder } from 'obsidian';
import TickTickSync from '@/main';
import type { ITask } from './api/types/Task';
import { getSettings } from '@/settings';
import { NewFileMap } from '@/services/NewFileMap';
import log from '@/utils/logger';
import type { DeletionItem } from './modals/TaskDeletionModal';
import { TaskDeletionModal } from './modals/TaskDeletionModal';
import { getProjectById } from '@/db/projects';
import { getFilepathForProjectId, upsertFile } from '@/db/files';
import { db } from '@/db/dexie';
import { TASK_STATUS, replaceTaskCheckbox } from '@/taskStatus';
import { TASK_ID_MARKER_SOURCE, taskIdMarkerSource } from '@/taskFormat';

export class FileOperation {
	app: App;
	plugin: TickTickSync;


	constructor(app: App, plugin: TickTickSync) {
		//super(app,settings);
		this.app = app;
		this.plugin = plugin;

	}


	/**
	 * Read file content, preferring the editor buffer when the file is active.
	 * This prevents sync from reading stale filesystem data after editor changes.
	 */
	async readFileContent(file: TFile): Promise<string> {
		const activeFile = this.app.workspace.getActiveFile();
		if (activeFile?.path === file.path) {
			const editor = this.app.workspace.activeEditor?.editor;
			if (editor) {
				return editor.getValue();
			}
		}
		return await this.app.vault.read(file);
	}

	/**
	 * Rewrite a single line without clobbering concurrent edits. Uses the Editor
	 * API when the file is open in the active Markdown view (preserving cursor
	 * and selection); otherwise uses atomic `vault.process` on fresh content.
	 * `rewriteLine` returns `null` when the line needs no change.
	 */
	private async editLineInFile(
		file: TFile,
		rewriteLine: (line: string) => string | null
	): Promise<void> {
		const view = this.app.workspace.getActiveViewOfType?.(MarkdownView);
		if (view?.file?.path === file.path) {
			const editor = view.editor;
			for (let i = 0; i < editor.lineCount(); i++) {
				const current = editor.getLine(i);
				const updated = rewriteLine(current);
				if (updated !== null && updated !== current) {
					editor.replaceRange(updated, { line: i, ch: 0 }, { line: i, ch: current.length });
					return;
				}
			}
			return;
		}
		await this.app.vault.process(file, (data) => {
			const lines = data.split('\n');
			let modified = false;
			for (let i = 0; i < lines.length; i++) {
				const updated = rewriteLine(lines[i]);
				if (updated !== null && updated !== lines[i]) {
					lines[i] = updated;
					modified = true;
					break;
				}
			}
			return modified ? lines.join('\n') : data;
		});
	}

	/**
	 * Rewrite a task line for a new status. Dates are rewritten too: DONE uses
	 * ✅ and CANCELLED uses ❌, while reopening removes both.
	 */
	private async setTaskStatusInTheFile(taskId: string, status: number): Promise<void> {
		const filepath = await this.plugin.fileTaskQueries.getFilepathForTask(taskId);
		if (!filepath) return;

		const file = this.app.vault.getAbstractFileByPath(filepath);
		if (!(file instanceof TFile)) return;

		const task = await this.plugin.taskRepository?.loadTaskById(taskId);
		const dateToken = task ? this.plugin.dateMan?.completionDateTokenForLine({
			...task,
			status
		}) : null;

		await this.editLineInFile(file, (line) => {
			if (!(line.includes(taskId) && this.plugin.taskParser?.hasTickTickTag(line))) {
				return null;
			}
			let updatedLine = replaceTaskCheckbox(line, status, task?.checkboxCharacter);
			updatedLine = this.plugin.dateMan?.stripCompletionDatesFromLine(updatedLine) ?? updatedLine;
			return dateToken ? `${updatedLine} ${dateToken}` : updatedLine;
		});
	}

	//Complete a task and mark it as completed
	async completeTaskInTheFile(taskId: string): Promise<void> {
		await this.setTaskStatusInTheFile(taskId, TASK_STATUS.COMPLETED);
	}

	// Mark a task as won't do (cancelled) in the file
	async abandonTaskInTheFile(taskId: string): Promise<void> {
		await this.setTaskStatusInTheFile(taskId, TASK_STATUS.WONT_DO);
	}

	// uncheck completed/cancelled tasks
	async uncompleteTaskInTheFile(taskId: string): Promise<void> {
		await this.setTaskStatusInTheFile(taskId, TASK_STATUS.OPEN);
	}

	//add #TickTick at the end of task line, if full vault sync enabled
	async addTickTickTagToFile(fileMap: NewFileMap) {


		if (fileMap.markAllTasks()) {
			const file = fileMap.file;
			await this.app.vault.process(file, (data) => {
				const freshMap = new NewFileMap(this.app, this.plugin, file);
				freshMap.initFromContent(data);
				return freshMap.markAllTasks() ? freshMap.getFileLines() : data;
			});
			new Notice('New tasks will be added to ticktick on next sync.');
			// log.error("Modified: ", file?.path, new Date().toISOString());
		}
	}


	//add TickTick at the line
	async addTickTickLinkToFile(filepath: string) {
		// Get the file object and update the content
		const file = this.app.vault.getAbstractFileByPath(filepath);
		if (!(file instanceof TFile)) return;
		const content = await this.app.vault.read(file);

		const lines = content.split('\n');
		const replacements = new Map<string, string>();

		for (const line of lines) {
			if (this.plugin.taskParser?.hasTickTickId(line) && this.plugin.taskParser?.hasTickTickTag(line)) {
				if (this.plugin.taskParser?.hasTickTickLink(line)) {
					return;
				}
				const taskID = this.plugin.taskParser?.getTickTickId(line) ?? '';
				const taskObject = await this.plugin.taskRepository.loadTaskById(taskID);
				if (!taskObject) continue;
				const newLine = this.plugin.taskParser?.addTickTickLink(line, taskObject.id, taskObject.projectId);
				if (newLine && newLine !== line) {
					replacements.set(taskID, newLine);
				}
			}
		}

		if (replacements.size > 0) {
			await this.editLineInFile(file, (line) => {
				if (!(this.plugin.taskParser?.hasTickTickId(line) &&
					this.plugin.taskParser?.hasTickTickTag(line) &&
					!this.plugin.taskParser?.hasTickTickLink(line))) {
					return null;
				}
				const taskID = this.plugin.taskParser.getTickTickId(line);
				return taskID ? replacements.get(taskID) ?? null : null;
			});
		}
	}

	// sync updated task content to file
	/**
	 * @param sourceLines Task id -> the line the task currently occupies in
	 *   another file. Used when a task is moved between files: the destination
	 *   has no old line of its own, so fields TickTick doesn't model (Tasks'
	 *   `🆔`, `⛔`, `🏁`, custom Dataview fields) could otherwise be dropped.
	 */
	async synchronizeToVault(
		taskFile: string,
		tasks: ITask[],
		bUpdating: boolean,
		sourceLines?: Map<string, string>
	): Promise<boolean> {
		if (!tasks || tasks.length === 0) {
			log.error('No tasks to process.');
			return false;
		}

		// Sort the tasks for that file so that Parents are processed first
		const sortedTasks = this.doTheSortMambo(tasks);
		// log.debug('Sorted Tasks:');
		// sortedTasks.forEach(t => {
		// 	log.debug(`Task: id=${t.id}, ParentID=${t.parentId}, title=${t.title.substring(0, 20)}`);
		// });
		const result = await this.synchronizeToFile(taskFile, sortedTasks, bUpdating, sourceLines);

		// Sleep for 1 second if successful to allow vault to settle
		if (result) {
			await new Promise(resolve => window.setTimeout(resolve, 1000));
		}

		if (getSettings().debugMode) {
			const opString = bUpdating ? 'updating' : 'adding';
			log.debug('===', taskFile, tasks, result ? `Completed ${opString} task(s).` : ` Failed ${opString} task(s).`);
		}
		return result;
	}

	async getOrCreateDefaultFile(taskFile: string, projectId?: string) {
		let file;
		// Normalize taskFile path (remove leading slash)
		if (taskFile.startsWith('/')) {
			taskFile = taskFile.substring(1);
		}

		//TODO: Debug only.
		// log.debug('Taskfile: ', taskFile);
		// log.debug('doit exist: ', this.app.vault.getAbstractFileByPath(taskFile));
		// log.debug('ProjectId', projectId);
		// log.debug('ProjectName', await getProjectById(projectId));

		try {
			//do we have one?
			if (taskFile) {
				file = this.app.vault.getAbstractFileByPath(taskFile);
				//does it exist?
				if (file && projectId) {
					const project = await getProjectById(projectId);
					if (project) {
						const projectName = project.name;
						//assume can't have duplicate project names in one group
						if (file.name.includes(projectName)) {
							return file;
						}
					}
				}

			}
			// Ensure all parent folders exist (supports TickTick folder structure)
			const parentPath = taskFile.includes('/') ? taskFile.substring(0, taskFile.lastIndexOf('/')) : '';
			if (parentPath) {
				const parts = parentPath.split('/').filter(Boolean);
				let current = '';
				for (const part of parts) {
					current = current ? `${current}/${part}` : part;
					const folder = this.app.vault.getAbstractFileByPath(current);
					if (!folder) {
						log.warn(`Folder ${current} does not exit. It will be created`);
						await this.app.vault.createFolder(current);
					} else if (!(folder instanceof TFolder)) {
						throw new Error(`Path conflict: ${current} exists and is not a folder`);
					}
				}
			}

			new Notice(`Creating new file: ${taskFile}`);
			log.warn(`Creating new file: ${taskFile}`);
			const whoAdded = `${this.plugin.manifest.name} -- ${this.plugin.manifest.version}`;
			try {
				//TODO: Do the thing with saving the project id to the DB here.
				file = await this.app.vault.create(taskFile, `== Added by ${whoAdded} == `);
				if (projectId) {
					// Associate this file with the project in DB (used for folder management decisions)
					await upsertFile(taskFile, projectId);
				}
			} catch (error) {
				if ((error as Error).message.includes('File already exists')) {
					log.debug('Attempting to find existing file', taskFile);
					file = this.app.vault.getAbstractFileByPath(taskFile);
					if (projectId) {
						await upsertFile(taskFile, projectId);
					}
					if (!file) {
						const fileName = taskFile.split('/').pop();
						if (fileName) {
							//there's a file on the filesystem. But we can't get to it by name.
							//try to find the file by name case insensitively
							const files = this.app.vault.getMarkdownFiles();
							for (const f of files) {
								log.debug('Checking file', f.path);
								if (f.path.toLowerCase() === taskFile.toLowerCase()) {
									log.debug('Found existing file', f.path);
									file = f;
									break;
								}
							}
						}
					}

				} else {
					throw error;
				}
			}
			return file;
		} catch (error) {
			log.error('Error on create file: ', error);
			throw new Error(String(error));
		}
	}

	// update task content to file
	async checkForDuplicates(fileMetadata: Record<string, unknown>, taskList: Record<string, string> | undefined) {
		const taskIds: Record<string, string> = {};
		const duplicates: Record<string, string[]> = {};
		const notFoundFiles: string[] = [];

		if (!fileMetadata) {
			return { duplicates, notFoundFiles };
		}

		let fileName;
		try {

			for (const file in fileMetadata) {
				fileName = file;
				const currentFile = this.app.vault.getAbstractFileByPath(file);
				if ((!currentFile)) {
					log.debug('Duplicate check Skipping ', file, ' because it\'s not found.');
					notFoundFiles.push(file);
					continue;
				}
				if (currentFile instanceof TFolder) {
					log.debug('Duplicate check Skipping ', file, ' because it\'s a folder.');
					continue;
				}
				if (!(currentFile instanceof TFile)) { continue; }
				try {
					const content = await this.readFileContent(currentFile);
					for (let taskListKey in taskList) {
						// Only consider task ids that appear in a TickTick id marker:
						// %%[ticktick_id:: <id>]%% or [ticktick_id:: <id>].
						const pattern = new RegExp(taskIdMarkerSource(taskListKey), 'i');
						if (pattern.test(content)) {
							if (taskIds[taskListKey]) {
								if (!duplicates[taskListKey]) {
									duplicates[taskListKey] = [taskIds[taskListKey]];
								}
								duplicates[taskListKey].push(file);
							} else {
								taskIds[taskListKey] = file;
							}

						}
					}
				} catch {
					log.error('Duplicate check Skipping ', file, ' because it\'s not readable.');
				}

			}
			return { duplicates, notFoundFiles };
		} catch (Fail) {
			const errMsg = `File [${fileName}] not found, or is locked. If file exists, Please try again later.`;
			log.error(Fail, errMsg);
			throw new Error(errMsg);
		}
	}

	// delete task from file
	async deleteTaskFromSpecificFile(filePath: TFile, task: ITask, bConfirmDialog: boolean) {
		await this.deleteTasksFromSpecificFile(filePath, [task], bConfirmDialog);
	}

	async deleteTasksFromSpecificFile(filePath: TFile, tasks: ITask[], bConfirmDialog: boolean): Promise<string[]> {
		// Get the file object and update the content
		if (bConfirmDialog) {
			const items: DeletionItem[] = tasks.map(t => ({
				title: this.plugin.taskParser.stripOBSUrl(t.title),
				filePath: filePath.path
			}));
			const bConfirm = await this.confirmDeletion(items);
			if (!bConfirm) {
				new Notice('Tasks will not be deleted. Please rectify the issue before the next sync.', 5000);
				return [];
			}
		}
		log.info(`Deleting ${tasks.length} tasks from file: `, filePath.path);

		const fileMap: NewFileMap = new NewFileMap(this.app, this.plugin, filePath);
		await fileMap.init();

		const ids = tasks.map(t => (t.id ?? ''));
		const oldContent = fileMap.getFileLines();
		fileMap.deleteTasks(ids);
		const newContent = fileMap.getFileLines();

		if (oldContent === newContent) {
			log.warn(`No changes made to file ${filePath.path} during deletion attempt. Could not find tasks in file.`);
			this.plugin.lastLines.set(filePath.path, newContent.length);
			return [];
		}

		let deletedIds: string[] = [];
		const processedContent = await this.app.vault.process(filePath, (data) => {
			const freshMap = new NewFileMap(this.app, this.plugin, filePath);
			freshMap.initFromContent(data);
			deletedIds = freshMap.deleteTasks(ids);
			return deletedIds.length > 0 ? freshMap.getFileLines() : data;
		});
		log.info(`File ${filePath.path} modified with deletions.`);
		this.plugin.lastLines.set(filePath.path, processedContent.length);
		return deletedIds;
	}

	async deleteTaskFromFile(task: ITask) {
		const taskId = task.id;
		// Get the task file path

		const filepath = await this.plugin.fileTaskQueries.getFilepathForTask(taskId);
		if (!filepath) {
			throw new Error(`File not found for ${task.title}. File path found is ${filepath}`);
		}
		const file = this.app.vault.getAbstractFileByPath(filepath);
		if (!(file instanceof TFile)) {
			throw new Error(`File not found for ${task.title}. File path found is ${filepath}`);
		}
		await this.deleteTaskFromSpecificFile(file, task, false);

	}

	//search TickTick_id by content
	async searchTickTickIdFromFilePath(filepath: string, searchTerm: string): Promise<string | null> {
		const file = this.app.vault.getAbstractFileByPath(filepath);
		if (!(file instanceof TFile)) return null;
		const fileContent = await this.readFileContent(file);
		const fileLines = fileContent.split('\n');
		let TickTickId: string | null = null;

		for (let i = 0; i < fileLines.length; i++) {
			const line = fileLines[i];

			if (line.includes(searchTerm)) {
				const regexResult = new RegExp(TASK_ID_MARKER_SOURCE, 'i').exec(line);

				if (regexResult) {
					TickTickId = regexResult[1];
				}

				break;
			}
		}

		return TickTickId;
	}

	//get all files in the vault
	async getAllFilesInTheVault() {
		const files = this.app.vault.getFiles();
		return (files);
	}

	async searchFilepathsByTaskidInVault(taskId: string) {
		const files = await this.getAllFilesInTheVault();
		const tasks = files.map(async (file) => {
			if (!this.isMarkdownFile(file.path)) {
				return;
			}
			const fileContent = await this.app.vault.cachedRead(file);
			if (fileContent.includes(taskId)) {
				return file.path;
			}
		});

		const results = await Promise.all(tasks);
		const filePaths = results.filter((filePath) => filePath !== undefined);
		return filePaths[0] || null;
		//return filePaths || null
	}

	//search filepath by taskid in vault

	isMarkdownFile(filename: string) {
		const extension = filename.split('.').pop() ?? '';
		return extension.toLowerCase() === 'md';
	}

	private async synchronizeToFile(
		taskFile: string,
		projectTasks: ITask[],
		bUpdating: boolean,
		sourceLines?: Map<string, string>
	) {
		let file;
		let result;

		if (taskFile) {
			// Normalize taskFile path (remove leading slash)
			if (taskFile.startsWith('/')) {
				taskFile = taskFile.substring(1);
			}

			file = this.app.vault.getAbstractFileByPath(taskFile);
			if (!(file instanceof TFile)) {
				file = await this.getOrCreateDefaultFile(taskFile, projectTasks[0].projectId);
				if (file && file instanceof TFile) {
					log.debug('Created/found new file: ', file.path);
				}
			} else {
				// File exists on disk. Ensure it's in our database association.
				const hasAssociation = await this.plugin.fileTaskQueries.filepathHasDefaultProjectID(taskFile);
				if (!hasAssociation && projectTasks.length > 0) {
					const projectId = projectTasks[0].projectId;
					// Only associate if this file is actually the one intended for this project,
					// or if it's the global default project file.
					const expectedFilepath = await getFilepathForProjectId(projectId);
					if (expectedFilepath && expectedFilepath.replace(/^\//, '') === taskFile) {
						await upsertFile(taskFile, projectId);
					}
				}
			}
		}

		if (!file || !(file instanceof TFile)) {
			log.error('Could not find or create file: ', taskFile);
			return false;
		}

		result = await this.syncTasks(file, projectTasks, bUpdating, sourceLines);
		return result;
	}

	private async syncTasks(
		file: TFile,
		tasks: ITask[],
		bUpdating: boolean,
		sourceLines?: Map<string, string>
	): Promise<boolean> {
		try {
			const newData = await this.persistToFile(tasks, file, bUpdating, sourceLines);
			const currentData = await this.readFileContent(file);
			if (newData === currentData) {
				log.debug(`No changes to write for ${file.path}, skipping write`);
				return true;
			}
			await this.app.vault.process(file, (data) => {
				data = newData;
				return data;
			});
			return true;
		} catch (error) {
			log.error(`Could not ${bUpdating ? 'update' : 'add'} Tasks to file ${file.path} \n Error: ${String(error)}`);
			return false;
		}
	}

	private async persistToFile(
		tasks: ITask[],
		file: TFile,
		bUpdating: boolean,
		sourceLines?: Map<string, string>
	): Promise<string> {
		// Go through the tasks.
		// For every task
		// 	if it has a parent, add it after the parent.
		//  else add at the the insertion point in lines.
		log.debug('Processing File: ', file.path);
		const fileMap = new NewFileMap(this.app, this.plugin, file);
		await fileMap.init();
		let bTaskMove: boolean = false;
		const parentChanges: Array<{ task: ITask; oldParentId: string; newParentId: string }> = [];


		// log.debug('================');
		// log.debug('Tasks: ', tasks);
		// log.debug('Data: \n', fileMap.getFileLines());
		// log.debug('file: ', file);
		// log.debug('================');
		for (const task of tasks) {
			let numParentTabs = 0;
			const parentID = task.parentId;
			if (parentID) {
				const parentTabs = fileMap.getNumParentTabs(parentID);
				numParentTabs = parentTabs + 1;
			}

			let lineText = '';
			let filePath = fileMap.getFilePath();
			//Did this task's line actually make it into the file? Only then may we
			//record a vault sync for it.
			let bLinePersisted = true;

			// Preserve inline fields the plugin doesn't model (e.g. Tasks'
			// `[id::]`, `[dependsOn::]`) when rewriting an existing line. For a
			// move, the old line comes from the source file instead.
			const sourceLine = sourceLines?.get(task.id) ?? fileMap.getTaskString(task.id);
			lineText = await this.plugin.taskParser?.convertTaskToLine(task, numParentTabs, sourceLine);
			//Tired of seeing duplicates because of Sync conflicts.
			if (!bUpdating) {
				if (fileMap.getTaskIndex(task.id) != -1) {
					log.warn('A Task was being added but was already in file: ', task.id, task.title);
					//it's in the file, but not in cache. Just update it.
					await this.recordVaultSync(task, file, fileMap.updateTask(task, lineText));
					continue;
				} else {
					fileMap.addTask(task, lineText);
				}
			} else if (fileMap.getTaskIndex(task.id) == -1) {
				//it's in the cache, but not in the file. Just add it.
				//Mirrors the add branch above: without this the update is a silent
				//no-op, and the task is then read back as deleted from the vault.
				log.warn('A Task was being updated but was not in file: ', task.id, task.title);
				fileMap.addTask(task, lineText);
			} else {
				//For updates doing the dateHolder mambo here because we need to make sure we get old dates....
				const oldTask = await this.plugin.taskRepository.loadTaskById(task.id);
				this.plugin.dateMan?.addDateHolderToTask(task, oldTask);
				if (oldTask) {
					// Compare incoming task (from DB/TickTick) with current vault state
					const vaultProjectId = await this.plugin.fileTaskQueries?.getDefaultProjectIdForFilepath(file.path);
					const vaultParentId = fileMap.getParentId(task.id);
					const vaultTask: ITask = { ...task, projectId: vaultProjectId ?? '', parentId: vaultParentId ?? '' };
					//Only check for Project/Parent change if task is in cache.
					if ((await this.plugin.taskParser?.isProjectIdChanged(vaultTask, task))) {
						const { getPausedProjectIds } = await import('@/db/projects');
						const paused = await getPausedProjectIds();
						if (paused.has(vaultTask.projectId) || paused.has(task.projectId)) {
							new Notice('Cannot move tasks in or out of a paused list');
							continue;
						}
						log.debug('Moving Task: ', task.id, task.title, ' from Project: ', vaultTask.projectId, ' to Project: ', task.projectId);
						filePath = await this.handleTickTickStructureMove(task, vaultTask, lineText, fileMap);
						//because we need to update the OBS URL in TT and fix up the cache.
						bTaskMove = true;

						// Check if project groups differ and move file if necessary
						const localTaskRecord = await this.plugin.taskRepository.loadLocalTaskById(task.id);
						if (localTaskRecord) {
							await this.plugin.taskModificationDetector?.checkForProjectGroupChange(task, localTaskRecord);
						}
					} else {
						const bParentUpdate = this.plugin.taskParser?.isParentIdChanged(vaultTask, task);
						bLinePersisted = fileMap.updateTask(task, lineText, bParentUpdate);
						if (bParentUpdate && bLinePersisted) {
							parentChanges.push({
								task,
								oldParentId: vaultParentId ?? '',
								newParentId: task.parentId ?? ''
							});
						}
					}
				} else {
					//how would that happen???? The task has no DB record, so we
					//never touched the file -- don't record a vault sync that
					//would make it look user-deleted on the next scan.
					log.warn('No Old Task found for: ', task.id);
					bLinePersisted = false;
				}
			}

			// Calculate hash for change detection
			//TODO:consider getting the taskRecord from getTaskPayload and be done....
			let taskRecord = fileMap.getTaskRecord(task.id);
			const taskString = taskRecord?.task ?? '';
			const stringToHash = taskString + (taskRecord ? this.plugin.taskParser.getNoteString(taskRecord, task.id) : '');
			let lineHash = await this.plugin.taskParser?.getLineHash(stringToHash);
			if (!lineHash) {
				lineHash = '';
			}

			//we've made changes. Let's get the TTversion of the task right.
			const linkLoc = this.plugin.taskParser.getLinkLocation(filePath)
			if (linkLoc.taskURL) {
				task.title = task.title + ' ' + linkLoc.taskURL;
			} else if (linkLoc.noteURL) {
				const taskPayLoad = this.plugin.taskParser.getTaskPayLoad(fileMap, task.id, linkLoc.noteURL);
				task.content = taskPayLoad.content ? taskPayLoad.content : '';
				task.desc = taskPayLoad.description ? taskPayLoad.description : '';

			}

			// Backwards compatibility: keep the "ticktick" tag injected on
			// the TickTick task unless the user opted out (see
			// stopInjectingTickTickTag setting).
			if (!getSettings().stopInjectingTickTickTag && !task.tags?.includes('ticktick')) {
				task.tags = [...(task.tags || []), 'ticktick'];
			}

			if (!bUpdating) {
				//we're updating the task to get the right OBS URL in there.
				let addedTask = (await this.plugin.tickTickRestAPI?.updateTask(task))!;
				addedTask.lineHash = lineHash;
				await this.plugin.taskRepository.upsertTask(addedTask, file.path, Date.now());
			} else {
				if (!bTaskMove) {
					task.lineHash = lineHash;
					await this.recordVaultSync(task, file, bLinePersisted);
				} else {
					task.lineHash = lineHash;
					let addedTask = (await this.plugin.tickTickRestAPI?.updateTask(task))!;
					await this.plugin.taskRepository.upsertTask(addedTask, filePath, Date.now());
				}

			}
		}

		const resultLines = fileMap.getFileLines();
		this.plugin.lastLines.set(file.path, resultLines.length);
		await this.notifyPullParentChanges(file, parentChanges);
		return resultLines;
	}

	/**
	 * Announce parent changes that arrived from TickTick. The push direction is
	 * reported by TaskModificationDetector; the pull direction used to rewrite
	 * the vault silently. Changes are consolidated per file so a batch of
	 * re-parented tasks produces a single Notice.
	 */
	private async notifyPullParentChanges(
		file: TFile,
		changes: Array<{ task: ITask; oldParentId: string; newParentId: string }>
	): Promise<void> {
		if (changes.length === 0) {
			return;
		}

		const describeParent = async (parentId: string): Promise<string> => {
			if (!parentId) {
				return 'top level';
			}
			const parent = await this.plugin.taskRepository.loadTaskById(parentId);
			const parentTitle = this.plugin.taskParser?.stripOBSUrl(parent?.title);
			const title = parentTitle?.trim();
			return title ? `${title} (${parentId})` : parentId;
		};

		const lines: string[] = [];
		for (const change of changes) {
			const strippedTitle = this.plugin.taskParser?.stripOBSUrl(change.task.title);
			const taskTitle = strippedTitle?.trim() || change.task.id;
			const from = await describeParent(change.oldParentId);
			const to = await describeParent(change.newParentId);
			log.debug(`Parent changed in TickTick: task ${change.task.id} in ${file.path}: ${from} -> ${to}`);
			lines.push(`"${taskTitle}" moved from ${from} to ${to}`);
		}

		const preview = lines.slice(0, 5);
		if (lines.length > preview.length) {
			preview.push(`… and ${lines.length - preview.length} more`);
		}
		const heading = changes.length === 1
			? `Parent changed in TickTick (${file.path})`
			: `${changes.length} parent changes from TickTick (${file.path})`;
		new Notice(`${heading}\n${preview.join('\n')}`, 8000);
	}

	/**
	 * Record that a task was synced to the vault -- but only when its line was
	 * actually written to the file. Recording a vault sync for a write that
	 * never happened makes the task look user-deleted on the next scan, and it
	 * gets offered up for deletion in TickTick.
	 */
	private async recordVaultSync(task: ITask, file: TFile, bLinePersisted: boolean): Promise<void> {
		if (bLinePersisted) {
			await this.plugin.taskRepository.upsertTask(task, file.path, Date.now());
		} else {
			log.warn(`Not recording a vault sync for ${task.id}: its line was not written to ${file.path}`);
			await this.plugin.taskRepository.upsertTask(task);
		}
	}

	private hasChildren(currentTask: ITask) {

		if (currentTask.childIds) {
			return currentTask.childIds?.length > 0;
		} else {
			return false;
		}
	}

	private async confirmDeletion(items: DeletionItem[]) {
		const reason: string = 'task not found in local cache.';
		const myModal = new TaskDeletionModal(this.app, items, reason, (result) => {
		});
		return await myModal.showModal();
	}


	//Just the notification now.
	private async handleTickTickStructureMove(newTask: ITask, oldTask: ITask, lineText: string, fileMap: NewFileMap) {
		log.debug('deleting old task: ', oldTask.id, oldTask.title, ' from file');
		let filePathForNewProject = await getFilepathForProjectId(newTask.projectId);
		if (!filePathForNewProject) {
			let errmsg = `File not found for moved newTask:  ${newTask.id}, ${newTask.title}`;
			throw new Error(errmsg);
		}
		const tFilePathForProject = await this.plugin.fileOperation.getOrCreateDefaultFile(filePathForNewProject, newTask.projectId);
		if (!tFilePathForProject || (!(tFilePathForProject instanceof TFile))) {
			let errmsg = `File not found for moved newTask:  ${newTask.id}, ${newTask.title}, ${filePathForNewProject}`;
			throw new Error(errmsg);
		}
		log.debug('oldFilePath: ', fileMap.getFilePath());
		if (!fileMap || !fileMap.getFilePath()) {
			let errmsg = `File not found for moved newTask:  ${newTask.id}, ${newTask.title}`;
			throw new Error(errmsg);
		}
		fileMap.deleteTask(oldTask.id);
		log.debug('deleted from: ', fileMap.getFilePath());

		await this.plugin.taskRepository.deleteTask(oldTask.id);

		const destFileMap = new NewFileMap(this.app, this.plugin, tFilePathForProject);
		await destFileMap.init();
		//insert into the new file.
		log.debug('Adding Task: ', newTask.id, newTask.title, ' to new file: ', destFileMap.getFilePath());
		destFileMap.addTask(newTask, lineText);
		const newData = destFileMap.getFileLines();
		await this.app.vault.process(tFilePathForProject, (data) => {
			data = newData;
			return data;
		});

		//task is updated to cache in the caller....!


		const cleanTitle = this.plugin.taskParser?.stripOBSUrl(newTask.title);
		let message = '';
		if (newTask.projectId != oldTask.projectId) {
			const newProject = newTask.projectId ? await db.projects.get(newTask.projectId) : undefined;
			const oldProject = oldTask.projectId ? await db.projects.get(oldTask.projectId) : undefined;
			const newProjectName = newProject?.project?.name || 'Unknown Project';
			const oldProjectName = oldProject?.project?.name || 'Unknown Project';
			message = 'Task Moved.\nTask: ' + cleanTitle + '\nwas moved from\n ' + oldProjectName + '\nto\n' + newProjectName;
		} else {
			if (newTask.parentId) {
				const parentTask = (await this.plugin.taskRepository.loadTaskById(newTask.parentId))!;
				const cleanParentTaskTitle = this.plugin.taskParser?.stripOBSUrl(parentTask.title);
				message = 'Task has new Parent.\nTask: ' + cleanTitle + '\nis now a child of\n ' + cleanParentTaskTitle;
			} else {
				message = 'Task is now a top level task.\nTask: ' + cleanTitle;
			}
		}

		new Notice(message, 5000);
		return filePathForNewProject;

	}


	private async deleteTaskFromOldFile(oldTask: ITask, newTask: ITask, fileMap: NewFileMap) {
		const oldFilePath = await this.plugin.fileTaskQueries.getFilepathForTask(oldTask.id);
		log.debug('oldFilePath: ', oldFilePath);
		if (!oldFilePath) {
			let errmsg = `File not found for moved newTask:  ${newTask.id}, ${newTask.title}`;
			throw new Error(errmsg);
		}
		fileMap.deleteTask(oldTask.id);
		log.debug('deleted from: ', fileMap.getFilePath());
		return oldFilePath;
	}

	private async moveChildTasks(newTask: ITask, toBeProcessed: string[], filepath: string) {
		for (const childId of newTask.childIds) {
			//Are they going to be processed later?
			if (toBeProcessed.includes(childId)) {
				//We'll deal with it in the downloaded list.
				continue;
			}
			//get it from cache
			const currentChild = await this.plugin.taskRepository.loadTaskById(childId);
			if (currentChild) {
				currentChild.parentId = newTask.id;
				currentChild.projectId = newTask.projectId;
				const numChildTaskItems = currentChild.items?.length;

				await this.moveTask(filepath, currentChild, numChildTaskItems, currentChild.id, currentChild.projectId);
				const currentChildHasChildren = this.hasChildren(currentChild);
				if (currentChildHasChildren) {
					const currentChild = (await this.plugin.taskRepository.loadTaskById(childId))!;
					await this.moveChildTasks(currentChild, toBeProcessed, filepath);
				}
			} else {
				//weird move. Don't break. Assume it will be taken care of on the next sync
				log.warn('Child not found: ', childId);
			}

		}
	}

	//TODO: Possibly not needed any longer.
	private async moveTask(filepath: string, task: ITask, oldtaskItemNum: number, oldTaskId: string, oldProjectId: string) {
		const tFilePath = this.app.vault.getAbstractFileByPath(filepath);
		if (!(tFilePath instanceof TFile)) return;
		await this.deleteTaskFromSpecificFile(tFilePath, task, false);
		await this.plugin.taskRepository.deleteTask(oldTaskId);

		await this.synchronizeToVault(filepath, [task], false);
		const cleanTitle = this.plugin.taskParser?.stripOBSUrl(task.title);
		let message = '';
		if (task.projectId != oldProjectId) {
			const newProject = task.projectId ? await db.projects.get(task.projectId) : undefined;
			const oldProject = oldProjectId ? await db.projects.get(oldProjectId) : undefined;
			const newProjectName = newProject?.project?.name || 'Unknown Project';
			const oldProjectName = oldProject?.project?.name || 'Unknown Project';
			message = 'Task Moved.\nTask: ' + cleanTitle + '\nwas moved from\n ' + oldProjectName + '\nto\n' + newProjectName;
		} else {
			if (task.parentId) {
				const parentTask = (await this.plugin.taskRepository.loadTaskById(task.parentId))!;
				const cleanParentTaskTitle = this.plugin.taskParser?.stripOBSUrl(parentTask.title);
				message = 'Task has new Parent.\nTask: ' + cleanTitle + '\nis now a child of\n ' + cleanParentTaskTitle;
			} else {
				message = 'Task is now a top level task.\nTask: ' + cleanTitle;
			}
		}

		new Notice(message, 5000);
	}

	//TODO: Get rid of extraneous sorts!
	private compareTasks(a: ITask, b: ITask) {
		// Check for tasks with no parentId (parent tasks)
		if (!a.parentId && b.parentId) {
			return -1; // Parent task comes first
		} else if (a.parentId && !b.parentId) {
			return 1; // Task with parentId comes after
		} else if (a.parentId && b.parentId) {
			return b.parentId.localeCompare(a.parentId);
		} else {
			return a.sortOrder - b.sortOrder;
		}
	}

	// private compareTasks(a: ITask, b: ITask, depth = 0, tasks: ITask[]) {
	// 	// Check for tasks with no parentId (parent tasks)
	// 	if (!a.parentId && b.parentId) {
	// 		return -1; // Parent task comes first
	// 	} else if (a.parentId && !b.parentId) {
	// 		return 1; // Task with parentId comes after
	// 	} else if (!a.parentId && !b.parentId) {
	// 		// No parent - sort by sortOrder
	// 		return a.sortOrder - b.sortOrder;
	// 	} else {
	// 		// Use a set to track visited tasks to detect circular dependencies
	// 		const visited = new Set();
	//
	// 		let currentA = a;
	// 		while (currentA.parentId && depth < 100) { // Set a maximum depth limit (adjust as needed)
	// 			if (visited.has(currentA.id)) {
	// 				// Circular dependency detected - sort based on task id as a fallback
	// 				return a.id.localeCompare(b.id);
	// 			}
	// 			visited.add(currentA.id);
	// 			currentA = this.getParent(currentA.id, tasks);
	// 		}
	//
	// 		let currentB = b;
	// 		visited.clear(); // Clear visited set for task B
	// 		while (currentB.parentId && depth < 100) {
	// 			if (visited.has(currentB.id)) {
	// 				// Circular dependency detected
	// 				return a.id.localeCompare(b.id);
	// 			}
	// 			visited.add(currentB.id);
	// 			currentB = this.getParent(currentB.id, tasks);
	// 		}
	//
	// 		// If one stack is empty, remaining elements in the other are higher level parents
	// 		return currentA ? -1 : 1;
	// 	}
	// }

	private getParent(taskId: string, tasks: ITask[]) {
		return tasks.find(task => task.id === taskId);
	}


	// Recursive function to sort tasks, placing child tasks before their parents
	private sortChildrenfirst(tasks: ITask[]): ITask[] {
		const sorted: ITask[] = [];
		const taskMap = new Map<string, ITask>();

		// Map tasks by their IDs for easy lookup
		tasks.forEach(task => taskMap.set(task.id, task));

		// Function to recursively add tasks, making sure children appear before parents
		const addTaskWithChildren = (task: ITask) => {
			if (!sorted.includes(task)) {
				// Add children first
				if (task.childIds) {
					task.childIds.forEach(childId => {
						const childTask = taskMap.get(childId);
						if (childTask) {
							addTaskWithChildren(childTask);
						}
					});
				}

				// Add the current task after its children
				sorted.push(task);
			}
		};

		// Iterate through all tasks and ensure children are added before their parents
		tasks.forEach(task => {
			addTaskWithChildren(task);
		});
		return sorted;
	}

	private sortTasks(tasks: ITask[]) {
		type TaskNode = ITask & { children: TaskNode[] };
		const taskMap = new Map<string, TaskNode>();

		// Populate the map
		tasks.forEach(task => taskMap.set(task.id, { ...task, children: [] }));

		const rootTasks: TaskNode[] = [];

		// Build the hierarchy
		tasks.forEach(task => {
			const node = taskMap.get(task.id)!;
			if (task.parentId && taskMap.has(task.parentId)) {
				taskMap.get(task.parentId)!.children.push(node);
			} else {
				rootTasks.push(node);
			}
		});

		// Function to flatten the hierarchy with depth-first traversal
		function flattenHierarchy(taskList: TaskNode[], sortedArray: TaskNode[] = []): TaskNode[] {
			for (const task of taskList) {
				sortedArray.push(task);
				if (task.children.length) {
					flattenHierarchy(task.children, sortedArray);
				}
			}
			return sortedArray;
		}

		// Get the sorted array
		return flattenHierarchy(rootTasks).map(({ children, ...task }) => task);
	}

	private doTheSortMambo(tasks: ITask[]) {
		// Example usage with the provided tasks
		const jsonStringifiedTasks = JSON.parse(JSON.stringify(tasks)) as ITask[]; // Deep copy the tasks
		const sortedTasks = this.sortTasksByLevel(jsonStringifiedTasks);

		// // Format the result to show the hierarchy
		// const result = sortedTasks.map(task => {
		// 	const indent = '  '.repeat(task.level - 1);
		// 	return `${indent}${task.id} - ${task.parentId} - ${task.title} (Level: ${task.level})`;
		// }).join('\n');
		//
		// log.debug('Sorted Tasks Hierarchy:');
		// result.split('\n').forEach(line => {
		// 	log.debug(line);
		// });

		return sortedTasks as ITask[];
	}

	private sortTasksByLevel(tasks: ITask[]) {
		// Create a map of tasks by ID for easy reference
		type TaskWithLevel = ITask & { level: number };
		const taskMap: Record<string, TaskWithLevel> = {};
		tasks.forEach(task => {
			taskMap[task.id] = { ...task, level: 0 };
		});

		// Calculate the level of each task
		tasks.forEach(task => {
			const entry = taskMap[task.id];
			if (!entry.parentId) {
				// This is a top-level task
				entry.level = 1;
			} else {
				// Child task - we need to calculate its level
				let currentId = task.id;
				let level = 1;

				while (taskMap[currentId] && taskMap[currentId].parentId) {
					level++;
					//This happened once. It caused an infinite loop. Throw an error.
					if (level > 6) {
						log.debug('this is the issue: ', currentId, ' ', taskMap[currentId].parentId, '');
						new Notice('A circular parent-child dependency was found. Please fix in ticktick by checking parent-child relationships.');
						throw new Error('Circular parent-child dependency was found.');
					}
					currentId = taskMap[currentId].parentId;
				}

				entry.level = level;
			}
		});

		// Convert back to array and sort by level
		const sortedTasks = Object.values(taskMap);
		sortedTasks.sort((a, b) => {
			// Primary sort by level
			if (a.level !== b.level) {
				return a.level - b.level;
			}

			// Secondary sort by original order (using sortOrder property)
			return a.sortOrder - b.sortOrder;
		});

		return sortedTasks;
	}

}
