import "@testing-library/jest-dom/vitest";
import { vi } from 'vitest';

vi.stubGlobal('moment', vi.fn(() => ({
	format: vi.fn(() => '2024-01-01-00:00:00')
})));

// Obsidian patches DOM helpers onto Window/Node at runtime. jsdom does not, so
// provide the detached createSpan helper used by TaskDisplayProcessor.
vi.stubGlobal('createSpan', (options?: string | { cls?: string | string[]; text?: string }) => {
	const span = document.createElement('span');
	if (typeof options === 'string') {
		span.className = options;
	} else if (options) {
		span.className = Array.isArray(options.cls) ? options.cls.join(' ') : (options.cls ?? '');
		span.textContent = options.text ?? '';
	}
	return span;
});
