import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mountMock, unmountMock, settingsLoadMock } = vi.hoisted(() => ({
	mountMock: vi.fn(() => ({ mounted: true })),
	unmountMock: vi.fn(),
	settingsLoadMock: vi.fn(),
}));

vi.mock('obsidian', () => {
	class SettingPage {
		containerEl = { empty: vi.fn() };
	}
	class PluginSettingTab {
		app: unknown;
		plugin: unknown;
		containerEl = { empty: vi.fn() };
		constructor(app: unknown, plugin: unknown) {
			this.app = app;
			this.plugin = plugin;
		}
	}
	return {
		App: class {},
		Modal: class { app: unknown; constructor(app: unknown) { this.app = app; } },
		Notice: class {},
		PluginSettingTab,
		Setting: class {},
		SettingPage,
		TFile: class {},
	};
});

vi.mock('svelte', () => ({ mount: mountMock, unmount: unmountMock }));
vi.mock('@/ui/settings/settingsstore', () => ({ settingsLoad: settingsLoadMock }));
vi.mock('@/ui/settings/svelte/SettingsTabs.svelte', () => ({ default: {} }));
vi.mock('@/main', () => ({ default: class TickTickSync {} }));

import { TickTickSyncSettingTab } from '@/ui/settings/index';

describe('TickTickSyncSettingTab.getSettingDefinitions', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('exposes one declarative page per settings section for 1.13+ navigation/search', () => {
		const plugin = { app: { workspace: {} }, name: 'TickTickSync' };
		const tab = new TickTickSyncSettingTab(plugin.app as never, plugin as never);

		const defs = tab.getSettingDefinitions();

		expect(settingsLoadMock).toHaveBeenCalledWith(plugin);
		expect(defs).toHaveLength(6);
		expect(defs.map((d) => d.type)).toEqual(['page', 'page', 'page', 'page', 'page', 'page']);
		expect(defs.map((d) => (d as { id?: string }).id)).toEqual([
			'tickticksync-access',
			'tickticksync-sync',
			'tickticksync-manual',
			'tickticksync-debug',
			'tickticksync-tasks',
			'tickticksync-notes',
		]);
		expect(defs.map((d) => (d as { name: string }).name)).toEqual([
			'Access Control',
			'Sync Control',
			'Maintenance',
			'Debug Options',
			'Task Settings',
			'Notes',
		]);
		for (const def of defs) {
			expect(typeof (def as { page?: unknown }).page).toBe('function');
		}
	});

	it('mounts the selected section without internal tab nav when a declarative page is displayed', () => {
		const plugin = { app: { workspace: {} }, name: 'TickTickSync' };
		const tab = new TickTickSyncSettingTab(plugin.app as never, plugin as never);
		const defs = tab.getSettingDefinitions();
		const notesDef = defs.find((d) => (d as { id?: string }).id === 'tickticksync-notes') as { page: () => { display: () => void; containerEl: { empty: ReturnType<typeof vi.fn> } } };

		const page = notesDef.page();
		page.display();

		expect(mountMock).toHaveBeenCalledTimes(1);
		const mountArgs = mountMock.mock.calls[0][1] as { props: Record<string, unknown> };
		expect(mountArgs.props.plugin).toBe(plugin);
		expect(mountArgs.props.initialTab).toBe('notes');
		expect(mountArgs.props.showNav).toBe(false);
	});
});
