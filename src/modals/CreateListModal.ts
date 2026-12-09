import { App, Modal, Notice, Setting, TextComponent } from 'obsidian';
import { FolderSuggest } from '@/utils/FolderSuggester';
import { getDefaultFolder } from '@/settings';

/**
 * Where the new list file should be created.
 * - `folder` omitted: use the plugin's normal placement (tasks folder /
 *   project-group folder).
 * - `folder` provided: create the file in that folder, even when it is empty
 *   for the vault root.
 */
export interface CreateListResult {
	name: string;
	folder?: string;
}

export interface CreateListModalOptions {
	/**
	 * Pre-select a folder and enable the folder field. Pass an empty string for
	 * the vault root. Omit it to keep the plugin's default placement.
	 */
	initialFolder?: string;
}

/**
 * Asks for the name of a new TickTick list, and optionally the vault folder
 * that should hold its file. Resolves with the trimmed values, or null when the
 * user cancels.
 */
export class CreateListModal extends Modal {
	private name = '';
	private folder: string;
	private useFolder: boolean;
	private folderSetting?: Setting;
	private folderInput?: TextComponent;
	private folderSuggest?: FolderSuggest;
	private submitted = false;
	private resolvePromise!: (value: CreateListResult | null) => void;

	constructor(app: App, private options: CreateListModalOptions = {}) {
		super(app);
		this.folder = options.initialFolder ?? getDefaultFolder();
		this.useFolder = options.initialFolder !== undefined;
	}

	onOpen() {
		this.titleEl.setText('Create a TickTick list');

		let inputEl: HTMLInputElement | null = null;
		new Setting(this.contentEl)
			.setName('List name')
			.addText(text => {
				text.setPlaceholder('List name')
					.onChange(value => {
						this.name = value;
					});
				inputEl = text.inputEl;
				text.inputEl.addEventListener('keydown', event => {
					if (event.key === 'Enter') {
						event.preventDefault();
						this.submit();
					}
				});
			});

		new Setting(this.contentEl)
			.setName('Choose a folder')
			.setDesc('Place the list file in a specific vault folder. When off, the plugin uses its configured location.')
			.addToggle(toggle => toggle
				.setValue(this.useFolder)
				.onChange(value => {
					this.useFolder = value;
					this.updateFolderVisibility();
				}));

		this.folderSetting = new Setting(this.contentEl)
			.setName('Folder')
			.setDesc('Leave empty to create the file in the vault root. TickTick supports one folder level, so the last folder in the path becomes the TickTick folder; the full local path is created.')
			.addText(text => {
				text.setPlaceholder('Vault root')
					.setValue(this.folder)
					.onChange(value => {
						this.folder = value;
					});
				this.folderInput = text;
				this.folderSuggest = new FolderSuggest(text.inputEl, this.app);
			});
		this.updateFolderVisibility();

		new Setting(this.contentEl)
			.addButton(button => {
				button.setButtonText('Cancel');
				button.onClick(() => this.close());
			})
			.addButton(button => {
				button.setButtonText('Create');
				button.setCta();
				button.onClick(() => this.submit());
			});

		window.setTimeout(() => inputEl?.focus(), 0);
	}

	private updateFolderVisibility(): void {
		this.folderSetting?.settingEl.toggle(this.useFolder);
		if (this.useFolder) {
			window.setTimeout(() => this.folderInput?.inputEl.focus(), 0);
		}
	}

	private submit(): void {
		if (!this.name.trim()) {
			new Notice('Enter a list name.');
			return;
		}
		this.submitted = true;
		this.close();
	}

	onClose() {
		this.folderSuggest?.close();
		this.titleEl.empty();
		this.contentEl.empty();
		super.onClose();
		if (this.resolvePromise) {
			this.resolvePromise(this.submitted
				? {
					name: this.name.trim(),
					folder: this.useFolder ? this.folder.trim() : undefined,
				}
				: null);
		}
	}

	public showModal(): Promise<CreateListResult | null> {
		this.open();
		return new Promise((resolve) => (this.resolvePromise = resolve));
	}
}
