import { App, Modal, Setting } from 'obsidian';

export interface ErrorModalOptions {
	title: string;
	summary: string;
	detail?: string;
	errorCode?: string;
	errorId?: string;
	statusCode?: number;
}

/**
 * Read-only modal used to explain why an action failed. Unlike a transient
 * notice, it stays open until dismissed and includes the TickTick error code
 * and id so the failure is never silent.
 */
export class ErrorModal extends Modal {
	private options: ErrorModalOptions;

	constructor(app: App, options: ErrorModalOptions) {
		super(app);
		this.options = options;
	}

	onOpen() {
		const { titleEl, contentEl } = this;

		titleEl.setText(this.options.title);
		contentEl.createEl('p', { text: this.options.summary });
		if (this.options.detail) {
			contentEl.createEl('p', { text: this.options.detail });
		}

		const details = [
			this.options.errorCode ? `Error code: ${this.options.errorCode}` : null,
			this.options.errorId ? `Error id: ${this.options.errorId}` : null,
			this.options.statusCode ? `HTTP status: ${this.options.statusCode}` : null,
		].filter((line): line is string => line !== null);

		if (details.length > 0) {
			const detailsEl = contentEl.createDiv({ cls: 'setting-item-description' });
			for (const line of details) {
				detailsEl.createEl('p', { text: line });
			}
		}

		new Setting(contentEl)
			.addButton(button => {
				button.setButtonText('OK');
				button.setCta();
				button.onClick(() => this.close());
			});
	}

	onClose() {
		this.titleEl.empty();
		this.contentEl.empty();
		super.onClose();
	}
}
