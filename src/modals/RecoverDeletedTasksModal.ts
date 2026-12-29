import { App, Modal, Notice, Setting } from 'obsidian';
import type TickTickSync from '@/main';
import type { LocalTask } from '@/db/schema';
import log from '@/utils/logger';

export class RecoverDeletedTasksModal extends Modal {
	private plugin: TickTickSync;
	private items: LocalTask[] = [];
	private resolvePromise!: (value: boolean) => void;

	constructor(app: App, plugin: TickTickSync, tasks: LocalTask[]) {
		super(app);
		this.plugin = plugin;
		this.items = [...tasks];
	}

	onOpen() {
		const { titleEl, contentEl } = this;

		titleEl.setText('Recover deleted tasks');

		contentEl.createEl('p', { text: 'Select tasks to recover. Default restores to original file.' });

		if (this.items.length === 0) {
			contentEl.createEl('p', { text: 'No deleted tasks found.' });
			new Setting(contentEl).addButton(btn => {
				btn.setButtonText('Close');
				btn.onClick(() => {
					this.resolvePromise(false);
					this.close();
				});
			});
			return;
		}

		const listEl = contentEl.createDiv({ cls: 'tts-modal-scroll-list tts-modal-scroll-list--tall' });

		this.items.forEach((localTask) => {
			const task = localTask;
			const title = task.task.title || 'Untitled';
			const originalFile = task.file || 'No file';
			const deletedAt = new Date(task.updatedAt).toLocaleDateString();

			const section = listEl.createDiv({ cls: 'tts-modal-section-card' });

			section.createEl('strong', { text: title.length > 80 ? title.substring(0, 80) + '...' : title });

			const meta = section.createDiv({ cls: 'tts-modal-meta' });
			meta.setText(`Original file: ${originalFile} | Deleted: ${deletedAt}`);

			const btnDiv = section.createDiv({ cls: 'tts-modal-button-row' });

			const recoverBtn = btnDiv.createEl('button', {
				text: 'Recover to original file',
				cls: 'ts_button tts-modal-action-button',
				attr: { type: 'button' }
			});
			recoverBtn.addEventListener('click', () => {
				this.recoverTask(task, task.file || undefined)
					.then(() => this.removeItem(task, section))
					.catch((e: unknown) => new Notice(`Recovery failed: ${(e as Error).message}`));
			});

			const customBtn = btnDiv.createEl('button', {
				text: 'Recover to different file...',
				cls: 'ts_button tts-modal-action-button',
				attr: { type: 'button' }
			});
			customBtn.addEventListener('click', () => {
				const fileInput = section.createEl('input', {
					cls: 'tts-modal-path-input',
					attr: {
						type: 'text',
						placeholder: 'Enter file path (e.g. Folder/task.md)',
						'aria-label': 'Destination file path for recovery'
					}
				});
				fileInput.value = task.file || '';

				const confirmCustom = section.createEl('button', {
					text: 'Confirm recovery',
					cls: 'ts_button tts-modal-action-button tts-modal-confirm-button',
					attr: { type: 'button' }
				});
				confirmCustom.addEventListener('click', () => {
					const targetPath = fileInput.value.trim();
					if (!targetPath) {
						new Notice('Please enter a valid file path.');
						return;
					}
					this.recoverTask(task, targetPath)
						.then(() => this.removeItem(task, section))
						.catch((e: unknown) => new Notice(`Recovery failed: ${(e as Error).message}`));
				});

				customBtn.remove();
			});
		});

		new Setting(contentEl).addButton(cancelBtn => {
			cancelBtn.setButtonText('Close');
			cancelBtn.onClick(() => {
				this.resolvePromise(false);
				this.close();
			});
		});
	}

	private async recoverTask(localTask: LocalTask, targetFile?: string) {
		const filePath = targetFile || localTask.file;
		if (!filePath) {
			throw new Error('No target file specified for recovery.');
		}

		// 1. Mark as not deleted in DB
		await this.plugin.taskRepository.recoverTask(localTask.taskId, filePath);

		// 2. Write task back to file and update TickTick
		const task = { ...localTask.task };
		task.modifiedTime = this.plugin.dateMan?.formatDateToISO(new Date()) || new Date().toISOString();

		const success = await this.plugin.fileOperation.synchronizeToVault(filePath, [task], false);
		if (!success) {
			log.warn(`File sync may have failed for recovered task ${localTask.taskId}`);
		}

		new Notice(`Task recovered to ${filePath}`);
	}

	private removeItem(localTask: LocalTask, sectionEl: HTMLDivElement) {
		const idx = this.items.indexOf(localTask);
		if (idx !== -1) this.items.splice(idx, 1);
		sectionEl.remove();
		if (this.items.length === 0) {
			new Notice('All tasks have been recovered.');
			this.resolvePromise(true);
			this.close();
		}
	}

	onClose() {
		this.titleEl.empty();
		this.contentEl.empty();
		super.onClose();
	}

	public showModal(): Promise<boolean> {
		this.open();
		return new Promise((resolve) => (this.resolvePromise = resolve));
	}
}
