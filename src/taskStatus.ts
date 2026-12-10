/**
 * Single source of truth for TickTick <-> Obsidian Tasks status mapping.
 *
 * TickTick uses numeric statuses; Obsidian Tasks uses the character between
 * the square brackets. Keeping both sides (and the regex fragments that read
 * them) here prevents the status rules from drifting across the parser,
 * repository, API wrapper and file operations.
 */

export const TASK_STATUS = {
	WONT_DO: -1,
	OPEN: 0,
	COMPLETED: 2
} as const;

/**
 * Obsidian Tasks' "In Progress" checkbox. TickTick has no such status, so this
 * is a vault-only presentation of an OPEN task: it must never be pushed as a
 * TickTick status, and it must survive vault rewrites until the task is closed
 * or marked "won't do".
 */
export const VAULT_ONLY_OPEN_CHECKBOX = '/';

export type TaskStatus = typeof TASK_STATUS[keyof typeof TASK_STATUS];
export type ChecklistItemStatus = typeof TASK_STATUS.OPEN | typeof TASK_STATUS.COMPLETED;

const STATUS_LABELS: Record<TaskStatus, string> = {
	[TASK_STATUS.WONT_DO]: "won't do",
	[TASK_STATUS.OPEN]: 'open',
	[TASK_STATUS.COMPLETED]: 'completed'
};

const CHECKBOX_BY_STATUS: Record<TaskStatus, string> = {
	[TASK_STATUS.WONT_DO]: '-',
	[TASK_STATUS.OPEN]: ' ',
	[TASK_STATUS.COMPLETED]: 'x'
};

const STATUS_BY_CHECKBOX: Record<string, TaskStatus> = {
	'-': TASK_STATUS.WONT_DO,
	' ': TASK_STATUS.OPEN,
	[VAULT_ONLY_OPEN_CHECKBOX]: TASK_STATUS.OPEN,
	x: TASK_STATUS.COMPLETED,
	X: TASK_STATUS.COMPLETED
};

// The '-' is last so it cannot be interpreted as a character-class range.
// x/X are both accepted because Obsidian and Tasks treat them equivalently.
const CHECKBOX_CHARACTERS = ` xX${VAULT_ONLY_OPEN_CHECKBOX}-`;

/** Regex source for any status checkbox, e.g. `\[[ xX/-]\]`. */
export const TASK_CHECKBOX_SOURCE = `\\[[${CHECKBOX_CHARACTERS}]\\]`;

/** Regex source that captures the status character. */
export const TASK_CHECKBOX_CAPTURE_SOURCE = `\\[([${CHECKBOX_CHARACTERS}])\\]`;

/** Regex source for a checked box (Tasks DONE), including uppercase X. */
export const CHECKED_CHECKBOX_SOURCE = `\\[[xX]\\]`;

/** Regex source for a cancelled box (Tasks CANCELLED). */
export const CANCELLED_CHECKBOX_SOURCE = `\\[-\\]`;

/** Regex source for the vault-only in-progress box. */
export const IN_PROGRESS_CHECKBOX_SOURCE = `\\[${VAULT_ONLY_OPEN_CHECKBOX}\\]`;

/** Regex source for a task/list line prefix followed by a known checkbox. */
export const TASK_LINE_CHECKBOX_SOURCE = `^\\s*(?:-|\\*)\\s+${TASK_CHECKBOX_CAPTURE_SOURCE}\\s`;

const STATUS_LINE_REGEX = new RegExp(TASK_LINE_CHECKBOX_SOURCE);
const CHECKBOX_CHARACTER_REGEX = new RegExp(TASK_CHECKBOX_CAPTURE_SOURCE);
const FIRST_CHECKBOX_REGEX = new RegExp(TASK_CHECKBOX_SOURCE);

/**
 * Coerce any number stored by TickTick or parsed from a line into one of the
 * three statuses we support. Unknown non-zero values keep the historical
 * behaviour of being treated as completed.
 */
export function normalizeTaskStatus(status?: number | string | null): TaskStatus {
	// TickTick normally sends a number, but data restored from older plugin
	// versions (or from JSON settings) can contain the numeric value as a
	// string. Treat that identically so -1 never degrades into DONE.
	const value = typeof status === 'string' && status.trim() !== '' ? Number(status) : status;
	if (value === TASK_STATUS.WONT_DO) {
		return TASK_STATUS.WONT_DO;
	}
	if (value === TASK_STATUS.OPEN || value === undefined || value === null || value === 0 || (typeof value === 'number' && Number.isNaN(value))) {
		return TASK_STATUS.OPEN;
	}
	return TASK_STATUS.COMPLETED;
}

/** True only for the Tasks status that has no TickTick counterpart. */
export function isVaultOnlyOpenCheckboxCharacter(character?: string | null): boolean {
	return character === VAULT_ONLY_OPEN_CHECKBOX;
}

/**
 * Checkbox to render for a status. A vault-only OPEN marker is preserved while
 * the task remains OPEN, but is discarded as soon as it closes or is cancelled.
 */
export function checkboxForStatus(
	status?: number | string | null,
	existingCheckboxCharacter?: string | null
): string {
	const normalized = normalizeTaskStatus(status);
	if (normalized === TASK_STATUS.OPEN && isVaultOnlyOpenCheckboxCharacter(existingCheckboxCharacter)) {
		return VAULT_ONLY_OPEN_CHECKBOX;
	}
	return CHECKBOX_BY_STATUS[normalized];
}

export function statusFromCheckboxCharacter(character?: string): TaskStatus {
	return STATUS_BY_CHECKBOX[character ?? ''] ?? TASK_STATUS.OPEN;
}

/** Raw checkbox character from a task line, or null if it has no checkbox. */
export function checkboxCharacterFromLineText(lineText?: string | null): string | null {
	if (!lineText) {
		return null;
	}
	const match = CHECKBOX_CHARACTER_REGEX.exec(lineText);
	return match ? match[1] : null;
}

/** Status represented by a markdown task line, or null if it has no checkbox. */
export function getTaskStatusFromLineText(lineText?: string | null): TaskStatus | null {
	if (!lineText) {
		return null;
	}
	const match = STATUS_LINE_REGEX.exec(lineText);
	return match ? statusFromCheckboxCharacter(match[1]) : null;
}

/**
 * Resolve a line's status when its checkbox and completion date disagree.
 * Older versions wrote a won't-do task as `[ ] … ✅`; that combination must
 * still be read as CANCELLED instead of being pushed back to TickTick as OPEN.
 * A vault-only `[/]` checkbox is always OPEN and never inherits a completion
 * date.
 */
export function statusFromCheckboxAndCompletionDate(
	lineStatus: TaskStatus | null,
	hasCompletionDate: boolean,
	checkboxCharacter?: string | null
): TaskStatus {
	if (lineStatus !== null && lineStatus !== TASK_STATUS.OPEN) {
		return lineStatus;
	}
	if (isVaultOnlyOpenCheckboxCharacter(checkboxCharacter)) {
		return TASK_STATUS.OPEN;
	}
	return hasCompletionDate ? TASK_STATUS.WONT_DO : TASK_STATUS.OPEN;
}

export function isOpenStatus(status?: number | string | null): boolean {
	return normalizeTaskStatus(status) === TASK_STATUS.OPEN;
}

export function isCancelledStatus(status?: number | string | null): boolean {
	return normalizeTaskStatus(status) === TASK_STATUS.WONT_DO;
}

export function isClosedStatus(status?: number | string | null): boolean {
	return normalizeTaskStatus(status) !== TASK_STATUS.OPEN;
}

export function statusLabel(status?: number | string | null): string {
	return STATUS_LABELS[normalizeTaskStatus(status)];
}

/**
 * TickTick checklist items only have open/completed states. A cancelled
 * checkbox is therefore coerced to completed; the vault-only in-progress
 * checkbox stays open because it is not a closed state.
 */
export function checklistItemStatusFromCheckboxCharacter(character?: string): ChecklistItemStatus {
	return statusFromCheckboxCharacter(character) === TASK_STATUS.OPEN
		? TASK_STATUS.OPEN
		: TASK_STATUS.COMPLETED;
}

export function checkboxForChecklistItemStatus(status?: number | string | null): string {
	return normalizeTaskStatus(status) === TASK_STATUS.OPEN ? ' ' : 'x';
}

/**
 * TickTick status for a checkbox click. `checked` is the DOM state after the
 * click; `lineStatus` is needed because Tasks' CANCELLED checkbox is also
 * rendered as checked, so a plain boolean cannot distinguish it from DONE.
 */
export function statusAfterCheckboxClick(checked: boolean, lineStatus?: TaskStatus | null): TaskStatus {
	if (checked && lineStatus === TASK_STATUS.WONT_DO) {
		return TASK_STATUS.WONT_DO;
	}
	return checked ? TASK_STATUS.COMPLETED : TASK_STATUS.OPEN;
}

/**
 * Replace the first task checkbox in a line with the one for `status`.
 * `checkboxCharacterOverride` restores a known vault-only marker when the
 * current line no longer carries it (for example after an Obsidian click).
 */
export function replaceTaskCheckbox(
	line: string,
	status?: number | string | null,
	checkboxCharacterOverride?: string | null
): string {
	const existingCheckboxCharacter = checkboxCharacterOverride !== undefined
		? checkboxCharacterOverride
		: checkboxCharacterFromLineText(line);
	return line.replace(FIRST_CHECKBOX_REGEX, `[${checkboxForStatus(status, existingCheckboxCharacter)}]`);
}
