/**
 * EventHandlerService - Handles all Obsidian events
 * Extracts event handling logic from main.ts
 */

import { App, Editor, type MarkdownFileInfo, MarkdownView, TFile, TFolder } from 'obsidian';
import type TickTickSync from '@/main';
import { getSettings } from '@/settings';
import log from '@/utils/logger';

export class EventHandlerService {
	private app: App;
	private plugin: TickTickSync;
	private processTimeout?: number;

	constructor(app: App, plugin: TickTickSync) {
		this.app = app;
		this.plugin = plugin;
	}

	/**
	 * Register all event handlers
	 */
	registerAll(): void {
		this.registerDocumentEvents();
		this.registerEditorChangeEvents();
		this.registerFileEvents();
		this.registerFileMenuEvents();
		this.registerWorkspaceEvents();
	}

	/**
	 * Documents owned by the main window and any already-open popouts, plus
	 * popouts opened later via `window-open`. `registerDomEvent` captures the
	 * target at registration time, so listeners are removed automatically on
	 * unload even if window focus changes in the meantime.
	 */
	private getDocuments(): Document[] {
		const docs = new Set<Document>([this.app.workspace.containerEl.ownerDocument]);
		this.app.workspace.iterateAllLeaves(leaf => {
			docs.add(leaf.view.containerEl.ownerDocument);
		});
		return Array.from(docs);
	}

	private registerDocumentEvents(): void {
		const onKeyUp = async (evt: KeyboardEvent) => {
			if (!getSettings().token) {
				return;
			}

			const editor = this.app.workspace.activeEditor?.editor;
			if (!editor || !editor.hasFocus()) {
				return;
			}

			// Handle arrow key navigation
			if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown'].includes(evt.key)) {
				if (!this.plugin.checkModuleClass()) {
					return;
				}
				await this.plugin.lineNumberCheck();
			}

			// Handle deletion keys
			if (['Delete', 'Backspace'].includes(evt.key)) {
				try {
					if (!this.plugin.checkModuleClass()) {
						return;
					}
					await this.plugin.service.deletedTaskCheck(null);
					await this.plugin.saveSettings();
				} catch (error) {
					log.warn(`An error occurred while deleting tasks: ${String(error)}`);
				}
			}
		};

		const onClick = async (evt: MouseEvent) => {
			const { target } = evt;

			if (!getSettings().token) {
				return;
			}

			const editor = this.app.workspace.activeEditor?.editor;

			if (!this.plugin.checkModuleClass()) {
				return;
			}

			await this.plugin.lineNumberCheck();

			// Handle checkbox clicks
			if (target && (target as HTMLInputElement).type === 'checkbox') {
				await this.plugin.checkboxEventhandler(evt, editor!);
			}
		};

		const attach = (doc: Document) => {
			this.plugin.registerDomEvent(doc, 'keyup', onKeyUp);
			this.plugin.registerDomEvent(doc, 'click', onClick);
		};

		for (const doc of this.getDocuments()) {
			attach(doc);
		}
		this.plugin.registerEvent(
			this.app.workspace.on('window-open', (win) => attach(win.doc))
		);
	}

	/**
	 * Register editor change events
	 */
	private registerEditorChangeEvents(): void {
		this.plugin.registerEvent(
			this.app.workspace.on('editor-change', (editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
				if (this.processTimeout) {
					window.clearTimeout(this.processTimeout);
				}

				this.processTimeout = window.setTimeout(() => {
					void (async () => {
						try {
							if (!getSettings().token) {
								return;
							}

							if (getSettings().enableFullVaultSync) {
								return;
							}

							await this.plugin.lineNumberCheck();

							if (!this.plugin.checkModuleClass()) {
								return;
							}

							await this.plugin.service.lineNewContentTaskCheck(editor, info);
							await this.plugin.saveSettings();
						} catch (error) {
							log.error('An error occurred while check new task in line: ', error);
						}
					})();
				}, 1000);
			})
		);
	}

	/**
	 * Register file events (create, delete, rename, modify)
	 */
	private registerFileEvents(): void {
		// Create event - ensure new files are registered in metadata
		this.plugin.registerEvent(
			this.app.vault.on('create', async (file) => {
				if (file instanceof TFolder || !getSettings().token) {
					return;
				}

				// Register the file in metadata so it can be scanned for tasks
				if (this.plugin.fileOperation.isMarkdownFile(file.name)) {
					await this.plugin.fileTaskQueries?.getDefaultProjectForFile(file.path);
				} else {
					log.debug('non markdown file detected.', file.name);
				}
			})
		);

		// Delete event
		this.plugin.registerEvent(
			this.app.vault.on('delete', async (file) => {
				if (file instanceof TFolder || !getSettings().token) {
					return;
				}

				const updated = await this.plugin.service.deletedFileCheck(file.path);
				if (updated) {
					await this.plugin.saveSettings();
				}
			})
		);

		// Rename event
		this.plugin.registerEvent(
			this.app.vault.on('rename', async (file, oldPath) => {
				if (file instanceof TFolder || !getSettings().token) {
					return;
				}

				const updated = await this.plugin.service.renamedFileCheck(file.path, oldPath);
				if (updated) {
					await this.plugin.saveSettings();
				}
			})
		);

		// Modify event
		this.plugin.registerEvent(
			this.app.vault.on('modify', async (file) => {
				try {
					if (!getSettings().token) {
						return;
					}

					const filepath = file.path;
					if (!this.plugin.fileOperation.isMarkdownFile(file.path)) {
						log.debug('on modify non markdown file detected.', file.path);
						return;
					}
					const activateFile = this.app.workspace.getActiveFile();

					// To avoid conflicts, do not check files being edited
					if (activateFile?.path === filepath) {
						return;
					}

					await this.plugin.service.fullTextNewTaskCheck(filepath);
				} catch (error) {
					log.error('An error occurred while modifying the file: ', error);
				}
			})
		);
	}

	/**
	 * Register the file explorer context menu entries for list actions.
	 */
	private registerFileMenuEvents(): void {
		void this.plugin.listLifecycleService?.refreshFileMenuIndex();

		this.plugin.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (!getSettings().token) return;
				if (!(file instanceof TFile) || !this.plugin.fileOperation.isMarkdownFile(file.path)) return;

				const lifecycle = this.plugin.listLifecycleService;
				if (!lifecycle) return;

				try {
					if (!lifecycle.addFileMenuItems(menu, file)) {
						// Index may be cold or stale (for example a file created
						// since the last sync). Refresh it for the next menu.
						void lifecycle.refreshFileMenuIndex();
					}
				} catch (error) {
					log.error('Failed to add TickTick list actions to the file menu:', error);
				}
			})
		);

		// Folder right-clicks pass the folder, and blank-space right-clicks in
		// the file explorer pass the vault root, so this one handler covers
		// both. Other sources (tabs, bookmarks, links) are ignored.
		this.plugin.registerEvent(
			this.app.workspace.on('file-menu', (menu, file, source) => {
				if (!getSettings().token) return;
				if (source !== 'file-explorer-context-menu') return;
				if (!(file instanceof TFolder)) return;
				if (!this.plugin.listLifecycleService) return;

				const targetFolder = file.isRoot() ? '' : file.path;
				menu.addItem(item => item
					.setTitle('Create a TickTick list')
					.setIcon('plus')
					.setSection('action')
					.onClick(() => {
						void this.createListInFolder(targetFolder);
					}));
			})
		);
	}

	private async createListInFolder(folder: string): Promise<void> {
		const { CreateListModal } = await import('@/modals/CreateListModal');
		const result = await new CreateListModal(this.app, { initialFolder: folder }).showModal();
		if (!result) return;
		await this.plugin.listLifecycleService?.createList(result.name, result.folder);
	}

	/**
	 * Register workspace events
	 */
	private registerWorkspaceEvents(): void {
		this.plugin.registerEvent(
			this.app.workspace.on('active-leaf-change', async () => {
				await this.plugin.setStatusBarText();
			})
		);
	}

	/**
	 * Cleanup timeouts
	 */
	cleanup(): void {
		if (this.processTimeout) {
			window.clearTimeout(this.processTimeout);
		}
	}
}
