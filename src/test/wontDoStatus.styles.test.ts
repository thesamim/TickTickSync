import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const styles = readFileSync(resolve(process.cwd(), 'src/static/styles.css'), 'utf8');
const cancelledStyleStart = styles.indexOf("/* --- Won't do / CANCELLED checkbox styling");
const cancelledStyleEnd = styles.indexOf('.tt-sortable-header', cancelledStyleStart);
const cancelledStyles = styles.slice(cancelledStyleStart, cancelledStyleEnd);

describe('won\'t-do checkbox styling', () => {
	it('ships a cancelled checkbox style for TickTick [-] tasks', () => {
		// Scoped to our tagged task lines so other checkboxes are untouched.
		expect(cancelledStyles).toContain(':where(.ticktick-task[data-task="-"])');
		// Covers both the Reading mode <li> and Live Preview checkbox input.
		expect(cancelledStyles).toMatch(/input\[type="checkbox"\]:checked::after/);
		expect(cancelledStyles).toMatch(/input\[type="checkbox"\]\[data-task="-"\]:checked::after/);
		// Hide the generic tick and draw an X instead.
		expect(cancelledStyles).toContain('content: none;');
		expect(cancelledStyles).toContain('-webkit-mask-image: url("data:image/svg+xml');
		// Color defaults are variables on the checkbox, not painted values.
		expect(cancelledStyles).toContain(':where(.ticktick-task input[type="checkbox"]:checked)');
		expect(cancelledStyles).not.toMatch(/background-color:/);
		expect(cancelledStyles).not.toMatch(/border-color:/);
	});

	it('lets theme and snippet decorations win in the cascade', () => {
		// :where() has zero specificity and forced overrides beat every theme.
		expect(cancelledStyles).not.toContain('!important');
		expect(cancelledStyles).toContain(':where(');
	});
});
