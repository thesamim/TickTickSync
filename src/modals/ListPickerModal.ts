import { App, FuzzySuggestModal } from 'obsidian';
import type { ActionableList } from '@/services/ListLifecycleService';

/**
 * Fuzzy picker used by the archive / restore / delete list commands.
 */
export class ListPickerModal extends FuzzySuggestModal<ActionableList> {
	private lists: ActionableList[];
	private onChoose: (list: ActionableList) => void | Promise<void>;

	constructor(
		app: App,
		lists: ActionableList[],
		placeholder: string,
		onChoose: (list: ActionableList) => void | Promise<void>
	) {
		super(app);
		this.lists = lists;
		this.onChoose = onChoose;
		this.setPlaceholder(placeholder);
	}

	getItems(): ActionableList[] {
		return this.lists;
	}

	getItemText(item: ActionableList): string {
		return item.name;
	}

	onChooseItem(item: ActionableList): void {
		void this.onChoose(item);
	}
}
