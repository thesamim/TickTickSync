import { App, Modal, Setting } from 'obsidian';

/**
 * Simple yes/no confirmation for a list action. Used before deleting a list,
 * which removes it from TickTick and deletes its vault file.
 */
export class ConfirmListActionModal extends Modal {
	private confirmed = false;
	private resolvePromise!: (value: boolean) => void;

	constructor(
		app: App,
		private title: string,
		private message: string,
		private confirmLabel: string,
		private destructive = false
	) {
		super(app);
	}

	onOpen() {
		const { titleEl, contentEl } = this;

		titleEl.setText(this.title);
		for (const line of this.message.split('\n')) {
			contentEl.createEl('p', { text: line });
		}

		new Setting(contentEl)
			.addButton(cancelBtn => {
				cancelBtn.setButtonText('Cancel');
				cancelBtn.onClick(() => this.close());
			})
			.addButton(confirmBtn => {
				confirmBtn.setButtonText(this.confirmLabel);
				confirmBtn.buttonEl.addClass('mod-cta');
				if (this.destructive) {
					confirmBtn.buttonEl.addClass('mod-destructive');
				}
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
			this.resolvePromise(this.confirmed);
		}
	}

	public showModal(): Promise<boolean> {
		this.open();
		return new Promise((resolve) => (this.resolvePromise = resolve));
	}
}
