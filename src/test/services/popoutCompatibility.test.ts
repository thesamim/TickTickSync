import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import type TickTickSync from '@/main';
import { EventHandlerService } from '@/services/EventHandlerService';
import { TaskDisplayProcessor } from '@/query/TaskDisplayProcessor';

function makeWorkspace(mainDoc: Document) {
	const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
	const workspace = {
		containerEl: { ownerDocument: mainDoc },
		iterateAllLeaves: vi.fn(),
		getActiveFile: vi.fn(),
		on: vi.fn((name: string, cb: (...args: unknown[]) => void) => {
			const list = listeners.get(name) ?? [];
			list.push(cb);
			listeners.set(name, list);
			return {};
		}),
	};
	return { workspace, listeners };
}

function emit(listeners: Map<string, Array<(...args: unknown[]) => void>>, name: string, ...args: unknown[]) {
	for (const cb of listeners.get(name) ?? []) cb(...args);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('popout window compatibility', () => {
	it('EventHandlerService registers DOM listeners in main and newly opened popout documents', () => {
		const popoutDoc = document.implementation.createHTMLDocument('popout');
		const { workspace, listeners } = makeWorkspace(document);
		const plugin = {
			registerEvent: vi.fn(),
			registerDomEvent: vi.fn(),
			listLifecycleService: { refreshFileMenuIndex: vi.fn() },
		};
		const app = { workspace, vault: { on: vi.fn(() => ({})) } } as unknown as App;

		new EventHandlerService(app, plugin as unknown as TickTickSync).registerAll();

		expect(plugin.registerDomEvent).toHaveBeenCalledWith(document, 'keyup', expect.any(Function));
		expect(plugin.registerDomEvent).toHaveBeenCalledWith(document, 'click', expect.any(Function));

		emit(listeners, 'window-open', { doc: popoutDoc }, popoutDoc.defaultView);

		expect(plugin.registerDomEvent).toHaveBeenCalledWith(popoutDoc, 'keyup', expect.any(Function));
		expect(plugin.registerDomEvent).toHaveBeenCalledWith(popoutDoc, 'click', expect.any(Function));
	});

	it('TaskDisplayProcessor observes main and popout documents and scans them', () => {
		const popoutDoc = document.implementation.createHTMLDocument('popout');
		const popoutWin = { document: popoutDoc } as unknown as Window;
		Object.defineProperty(popoutDoc, 'defaultView', { value: popoutWin });
		const { workspace, listeners } = makeWorkspace(document);
		const observe = vi.spyOn(MutationObserver.prototype, 'observe').mockImplementation(() => {});
		const plugin = {
			app: { workspace },
			registerMarkdownPostProcessor: vi.fn(),
			registerEditorExtension: vi.fn(),
			register: vi.fn(),
			registerEvent: vi.fn(),
			registerDomEvent: vi.fn(),
		};

		const processor = new TaskDisplayProcessor(plugin as unknown as TickTickSync);
		processor.activate();

		expect(observe).toHaveBeenCalledWith(document.body, { childList: true, subtree: true });
		expect(plugin.registerDomEvent).toHaveBeenCalledWith(window, 'blur', expect.any(Function));
		expect(plugin.registerDomEvent).toHaveBeenCalledWith(document, 'visibilitychange', expect.any(Function));

		emit(listeners, 'window-open', { doc: popoutDoc }, popoutWin);

		expect(observe).toHaveBeenCalledWith(popoutDoc.body, { childList: true, subtree: true });
		expect(plugin.registerDomEvent).toHaveBeenCalledWith(popoutWin, 'blur', expect.any(Function));
		expect(plugin.registerDomEvent).toHaveBeenCalledWith(popoutWin, 'focus', expect.any(Function));
		expect(plugin.registerDomEvent).toHaveBeenCalledWith(popoutDoc, 'visibilitychange', expect.any(Function));

		processor.deactivate();
	});
});
