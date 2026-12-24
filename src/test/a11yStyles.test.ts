import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(process.cwd(), 'src');
const pluginStyles = readFileSync(join(root, 'static/styles.css'), 'utf8');
const settingsStyles = readFileSync(join(root, 'ui/settings/svelte/SettingsStyles.css'), 'utf8');

function collectFiles(dir: string, extensions: string[]): string[] {
	const result: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === 'test' || entry.name === 'zzz_noodling') continue;
			result.push(...collectFiles(full, extensions));
		} else if (extensions.some(ext => entry.name.endsWith(ext))) {
			result.push(full);
		}
	}
	return result;
}

describe('styling and accessibility guidelines', () => {
	it('defines :focus-visible indicators with Obsidian CSS variables', () => {
		for (const css of [pluginStyles, settingsStyles]) {
			expect(css).toMatch(/:focus-visible/);
			expect(css).toContain('var(--interactive-accent)');
			expect(css).not.toContain('!important');
			expect(css).not.toContain(':has(');
		}
		expect(pluginStyles).toContain('.tt-sortable-header:focus-visible');
		expect(settingsStyles).toContain('.collapsible-header:focus-visible');
		expect(settingsStyles).toContain('.tab-button:focus-visible');
		expect(settingsStyles).toContain('var(--background-modifier-border-focus)');
	});

	it('provides 44px minimum touch targets for interactive plugin controls', () => {
		expect(pluginStyles).toContain('--tts-touch-target: 44px;');
		expect(pluginStyles).toContain('var(--tts-touch-target, 44px)');
		expect(settingsStyles).toContain('var(--tts-touch-target, 44px)');
	});

	it('has no static inline styles in production TypeScript or Svelte markup', () => {
		const tsFiles = collectFiles(root, ['.ts']);
		const svelteFiles = collectFiles(root, ['.svelte']);

		const tsViolations = tsFiles.filter(file => {
			const source = readFileSync(file, 'utf8');
			return /style:\s*['"`]|style\s*=|setCssStyles\(|setCssProps\(|\.style\.[a-zA-Z]+\s*=/.test(source);
		});
		const svelteViolations = svelteFiles.filter(file => /style\s*=/.test(readFileSync(file, 'utf8')));

		expect(tsViolations).toEqual([]);
		expect(svelteViolations).toEqual([]);
	});

	it('exposes ARIA state and keyboard navigation in settings components', () => {
		const collapsible = readFileSync(join(root, 'ui/settings/svelte/sections/CollapsibleSection.svelte'), 'utf8');
		expect(collapsible).toContain('aria-expanded={open}');
		expect(collapsible).toContain("e.key === 'Enter' || e.key === ' '");

		const tabs = readFileSync(join(root, 'ui/settings/svelte/SettingsTabs.svelte'), 'utf8');
		expect(tabs).toContain('role="tablist"');
		expect(tabs).toContain('aria-selected={activeTab === id}');
		expect(tabs).toContain("event.key === 'ArrowRight'");
		expect(tabs).toContain("event.key === 'ArrowLeft'");
	});
});
