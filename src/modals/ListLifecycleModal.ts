import { App, Modal, Setting } from 'obsidian';
import type { IProject } from '@/api/types/Project';
import { getSettings } from '@/settings';

export type ListLifecycleAction =
	| { type: 'keep' }
	| { type: 'stop' }
	| { type: 'move'; folder: string }
	| { type: 'trash' };

export interface ListLifecycleItem {
	project: IProject;
	filePath?: string;
	reason: 'archived' | 'deleted';
}

/**
 * Ask the user what to do with an archived or deleted list.
 * Each list is presented with 4 choices, matching the requested behavior:
 * 1) Keep file and delete tasks / stop syncing tasks? (we offer keep+stop)
 * 2) Move file to a chosen folder
 * 3) Trash the file from the vault + clean DB (for deleted)
 */
export class ListLifecycleModal extends Modal {
	private items: ListLifecycleItem[] = [];
	private resolvePromise!: (value: Map<string, ListLifecycleAction>) => void;
	private actions: Map<string, ListLifecycleAction> = new Map();
	private folders: Map<string, string> = new Map();
	private confirmed = false;

	constructor(app: App, items: ListLifecycleItem[]) {
		super(app);
		this.items = items;
		// sensible defaults
		for (const item of items) {
			this.actions.set(item.project.id, { type: 'keep' });
		}
	}

	onOpen() {
		const { titleEl, contentEl } = this;
		const defaultFolder = getSettings().archivedListsFolder || 'Archived';
		for (const item of this.items) {
			this.folders.set(item.project.id, defaultFolder);
		}
		titleEl.setText('Archived / deleted lists');

		contentEl.createEl('p', {
			text: 'Choose what the plugin should do with lists that were archived or removed in TickTick.'
		});

		for (const item of this.items) {
			const section = contentEl.createDiv({ cls: 'tt-list-lifecycle-item' });

			const header = section.createDiv({ cls: 'tt-list-lifecycle-header' });
			header.createEl('strong', { text: item.project.name });
			header.createSpan({ text: item.reason === 'archived' ? 'archived' : 'deleted' });

			if (item.filePath) {
				section.createDiv({
					text: `File: ${item.filePath}`,
					cls: 'tt-list-lifecycle-path'
				});
			}

			new Setting(section)
				.setName('Action')
				.addDropdown(dropdown => {
					dropdown
						.addOption('keep', '1) keep file — stop syncing tasks')
						.addOption('stop', '1B) keep file — keep but mark list as paused (no sync)')
						.addOption('move', '2) move file to a folder')
						.addOption('trash', '3) trash the file from the vault and clean db')
						.setValue('keep')
						.onChange(value => {
							if (value === 'move') {
								const folder = this.folders.get(item.project.id) || defaultFolder;
								this.actions.set(item.project.id, { type: 'move', folder });
							} else {
								this.actions.set(item.project.id, { type: value } as ListLifecycleAction);
							}
						});
				})
				.addText(text => {
					text.setValue(defaultFolder)
						.setPlaceholder('Folder for archived lists (e.g. Archived)')
						.onChange(value => {
							this.folders.set(item.project.id, value);
							const current = this.actions.get(item.project.id);
							if (current?.type === 'move') {
								this.actions.set(item.project.id, { type: 'move', folder: value });
							}
						});
					// hide until move is selected? keep visible for simplicity
				});
		}

		new Setting(contentEl)
			.addButton(cancelBtn => {
				cancelBtn.setButtonText('Cancel');
				cancelBtn.onClick(() => {
					this.close();
				});
			})
			.addButton(confirmBtn => {
				confirmBtn.setButtonText('Apply');
				confirmBtn.buttonEl.addClass('mod-cta');
				confirmBtn.onClick(() => {
					this.confirmed = true;
					this.close();
				});
			});
	}

	onClose() {
		this.titleEl.empty();
		this.contentEl.empty();
		super.onClose();
		if (this.resolvePromise) {
			// Cancel / Escape / clicking outside aborts: resolve with no actions
			this.resolvePromise(this.confirmed ? this.actions : new Map<string, ListLifecycleAction>());
		}
	}

	public showModal(): Promise<Map<string, ListLifecycleAction>> {
		this.open();
		return new Promise((resolve) => (this.resolvePromise = resolve));
	}
}
