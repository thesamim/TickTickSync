import { App, Modal, Setting } from 'obsidian';

/**
 * Confirms before replacing this vault's login with a different TickTick account.
 */
export class ConfirmAccountSwitchModal extends Modal {
	result = false;
	private resolvePromise?: (value: boolean) => void;

	constructor(app: App, private readonly messageText: string) {
		super(app);
	}

	onOpen(): void {
		const { titleEl, contentEl } = this;
		titleEl.setText('Switch TickTick account?');
		contentEl.createEl('p', { text: this.messageText });

		new Setting(contentEl)
			.addButton(btn => {
				btn.setButtonText('Cancel');
				btn.onClick(() => {
					this.result = false;
					this.close();
				});
			})
			.addButton(btn => {
				btn.setCta();
				btn.setButtonText('Switch account');
				btn.onClick(() => {
					this.result = true;
					this.close();
				});
			});
	}

	onClose(): void {
		this.titleEl.empty();
		this.contentEl.empty();
		super.onClose();
		this.resolvePromise?.(this.result);
	}

	showModal(): Promise<boolean> {
		this.open();
		return new Promise(resolve => {
			this.resolvePromise = resolve;
		});
	}
}
