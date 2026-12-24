import { beforeAll, describe, expect, it, vi } from 'vitest';

type CreateElOptions = string | {
	cls?: string | string[];
	text?: string;
	type?: string;
	href?: string;
	attr?: Record<string, string>;
};

vi.mock('obsidian', () => ({
	App: class {},
	TFile: class TFile {},
	Notice: class {},
	Modal: class ModalMock {
		titleEl = document.createElement('div');
		contentEl = document.createElement('div');
		close = vi.fn();
	},
	Setting: class SettingMock {
		addButton(fn: (btn: { setButtonText: (t: string) => unknown; setCta: () => unknown; onClick: (f: () => unknown) => unknown }) => void) {
			const btn = {
				setButtonText: vi.fn(() => btn),
				setCta: vi.fn(() => btn),
				onClick: vi.fn(() => btn),
			};
			fn(btn);
			return this;
		}
	},
}));

vi.mock('@/main', () => ({ default: class TickTickSyncMock {} }));
vi.mock('@/db/dexie', () => ({ db: { tasks: {} } }));
vi.mock('@/db/files', () => ({ getFile: vi.fn() }));
vi.mock('@/db/tasks', () => ({ clearTaskFromFile: vi.fn() }));
vi.mock('@/utils/logger', () => ({
	default: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		trace: vi.fn(),
	}
}));

import { FoundDuplicateTasksModal } from '@/modals/FoundDuplicateTasksModal';

interface ObsidianDomElement extends HTMLElement {
	createEl(tag: string, options?: CreateElOptions): HTMLElement;
	setText(text: string): void;
	empty(): void;
}

beforeAll(() => {
	const proto = HTMLElement.prototype as unknown as ObsidianDomElement;
	proto.createEl = function (tag: string, options?: CreateElOptions) {
		const el = document.createElement(tag);
		if (typeof options === 'string') {
			el.className = options;
		} else if (options) {
			if (typeof options.cls === 'string') el.className = options.cls;
			else if (Array.isArray(options.cls)) el.className = options.cls.join(' ');
			if (options.text !== undefined) el.textContent = options.text;
			if (options.type) el.setAttribute('type', options.type);
			if (options.href) el.setAttribute('href', options.href);
			for (const [key, value] of Object.entries(options.attr ?? {})) {
				el.setAttribute(key, value);
			}
		}
		this.appendChild(el);
		return el;
	};
	proto.setText = function (text: string) {
		this.textContent = text;
	};
	proto.empty = function () {
		this.innerHTML = '';
	};
});

function makeModal() {
	const plugin = {
		taskRepository: {
			loadTaskById: vi.fn(async (id: string) => ({
				id,
				title: id === 'task-a' ? 'Alpha' : 'Zeta',
			})),
		},
	};
	return new FoundDuplicateTasksModal(
		{} as never,
		plugin as never,
		{ 'task-a': ['b.md'], 'task-z': ['a.md'] },
		{ 'task-a': 'a.md', 'task-z': 'z.md' }
	);
}

function headers(modal: FoundDuplicateTasksModal) {
	return Array.from((modal as unknown as { contentEl: HTMLElement }).contentEl.querySelectorAll('th'));
}

function rowTitles(modal: FoundDuplicateTasksModal) {
	return Array.from((modal as unknown as { contentEl: HTMLElement }).contentEl.querySelectorAll('tbody tr'))
		.map(row => row.children[1].textContent);
}

describe('FoundDuplicateTasksModal sortable header accessibility', () => {
	it('marks headers keyboard-focusable with aria-sort and toggles sort on Enter and Space', async () => {
		const modal = makeModal();
		await modal.onOpen();

		const [removeHeader, titleHeader, fileHeader] = headers(modal);
		expect(removeHeader.textContent).toBe('Remove?');
		expect(titleHeader.getAttribute('tabindex')).toBe('0');
		expect(titleHeader.getAttribute('aria-sort')).toBe('none');
		expect(titleHeader.getAttribute('aria-label')).toBe('Sort by task title');
		expect(fileHeader.getAttribute('aria-sort')).toBe('none');

		titleHeader.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
		expect(titleHeader.getAttribute('aria-sort')).toBe('ascending');
		expect(fileHeader.getAttribute('aria-sort')).toBe('none');
		expect(rowTitles(modal)).toEqual(['Alpha', 'Alpha', 'Zeta', 'Zeta']);

		titleHeader.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
		expect(titleHeader.getAttribute('aria-sort')).toBe('descending');
		expect(rowTitles(modal)).toEqual(['Zeta', 'Zeta', 'Alpha', 'Alpha']);

		fileHeader.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		expect(fileHeader.getAttribute('aria-sort')).toBe('ascending');
		expect(titleHeader.getAttribute('aria-sort')).toBe('none');
	});

	it('labels checkboxes with the task title and file path', async () => {
		const modal = makeModal();
		await modal.onOpen();

		const checkboxes = Array.from(
			(modal as unknown as { contentEl: HTMLElement }).contentEl.querySelectorAll('tbody input[type="checkbox"]')
		);
		expect(checkboxes.length).toBe(4);
		for (const checkbox of checkboxes) {
			expect(checkbox.getAttribute('aria-label')).toMatch(/^Select .+ in .+\.md for removal$/);
		}
	});
});
