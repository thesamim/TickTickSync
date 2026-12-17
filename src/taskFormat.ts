/**
 * Single source of truth for the Obsidian Tasks line formats supported by
 * TickTickSync.
 *
 * Tasks can express the same metadata in two formats:
 *
 * - the default Tasks emoji format (`📅 2024-11-19`, `⏫`, `🔁 every day`)
 * - the Tasks "Dataview" format (`[due:: 2024-11-19]`, `[priority:: high]`,
 *   `[repeat:: every day]`)
 *
 * Reading always accepts both so a vault can be migrated gradually and lines
 * copied from either format keep working. Writing follows the configured
 * format. The regex construction lives here so the parser, date handling and
 * file rewrites cannot drift apart.
 */

export const TASK_FORMAT = {
	EMOJI: 'emoji',
	DATAVIEW: 'dataview'
} as const;

export type TaskFormat = typeof TASK_FORMAT[keyof typeof TASK_FORMAT];

export const DEFAULT_TASK_FORMAT: TaskFormat = TASK_FORMAT.EMOJI;

/** Coerce stored/settings values into a supported format. */
export function normalizeTaskFormat(format?: string | null): TaskFormat {
	return format === TASK_FORMAT.DATAVIEW ? TASK_FORMAT.DATAVIEW : TASK_FORMAT.EMOJI;
}

export const DATE_EMOJI = {
	createdTime: '➕',
	scheduled_date: '⏳',
	startDate: '🛫',
	dueDate: '📅',
	completedTime: '✅',
	cancelled_date: '❌'
} as const;

export type TaskDateKey = keyof typeof DATE_EMOJI;

/** `[09:00]` or `[09:00 - 17:00]` time range, with capture groups 1 and 2. */
export const TIMES_SOURCE = '\\[\\s*(\\d{1,2}:\\d{2})(?:\\s*-\\s*(\\d{1,2}:\\d{2}))?\\s*\\]';

/**
 * Strip a Tasks emoji date plus its optional trailing time. Used when deriving
 * a title from a rendered task line, so metadata never reaches TickTick.
 */
export const DATE_EMOJI_STRIP_SOURCE = `[${Object.values(DATE_EMOJI)
	.map(dateEmoji => escapeRegExp(dateEmoji))
	.join('')}]\\s(\\d{4}-\\d{2}-\\d{2})(\\s\\d{1,}:\\d{2})?`;

/**
 * One Tasks emoji date. Capture groups: 1 = emoji, 2 = date, 3 = optional time.
 */
export function emojiDateSource(dateEmoji: string): string {
	return `(${escapeRegExp(dateEmoji)})\\s(\\d{4}-\\d{2}-\\d{2})\\s*(\\d{1,}:\\d{2})*`;
}

/**
 * Dataview field names used by the Tasks plugin, keyed by the dateHolder key
 * TickTickSync already uses internally.
 */
export const DATAVIEW_DATE_FIELDS: Record<TaskDateKey, string> = {
	createdTime: 'created',
	scheduled_date: 'scheduled',
	startDate: 'start',
	dueDate: 'due',
	completedTime: 'completion',
	cancelled_date: 'cancelled'
};

export const DATAVIEW_PRIORITY_FIELD = 'priority';
export const DATAVIEW_REPEAT_FIELD = 'repeat';

/**
 * Tasks fields TickTickSync has no model for. They are vault-only metadata
 * (the Tasks plugin uses them for dependencies / recurring cleanup), so they
 * must survive every rewrite and be converted when the output format changes.
 */
export const DATAVIEW_VAULT_FIELDS = {
	taskId: 'id',
	dependsOn: 'dependsOn',
	onCompletion: 'onCompletion'
} as const;

export const EMOJI_VAULT_FIELDS = {
	taskId: '🆔',
	dependsOn: '⛔',
	onCompletion: '🏁'
} as const;

export type VaultMetadataKey = keyof typeof DATAVIEW_VAULT_FIELDS;

/** TickTick priority -> Tasks Dataview priority label. 0 (none) has none. */
export const DATAVIEW_PRIORITY_BY_TICKTICK: Record<number, string> = {
	1: 'low',
	3: 'medium',
	5: 'high'
};

/**
 * Tasks Dataview priority label -> TickTick priority. TickTick has no separate
 * highest level; both `high` and `highest` map to 5, matching the emoji
 * format's handling of `⏫` / `🔺`.
 */
export const TICKTICK_PRIORITY_BY_DATAVIEW: Record<string, number> = {
	lowest: 0,
	low: 1,
	medium: 3,
	high: 5,
	highest: 5
};

const DATAVIEW_METADATA_FIELDS = [
	...Object.values(DATAVIEW_DATE_FIELDS),
	DATAVIEW_PRIORITY_FIELD,
	DATAVIEW_REPEAT_FIELD,
	...Object.values(DATAVIEW_VAULT_FIELDS)
];

/**
 * Fields TickTickSync owns and re-renders itself. Everything else in a task
 * line's inline fields is preserved verbatim across rewrites.
 *
 * `ticktick_id` is excluded because `addTickTickId()` re-emits it; keeping the
 * original would duplicate the ID.
 */
const RESERVED_DATAVIEW_FIELDS = new Set(
	[...DATAVIEW_METADATA_FIELDS, 'ticktick_id'].map(field => field.toLowerCase())
);

// Any inline field, e.g. `[id:: abc]` or `(dependsOn:: 123)`. The value stops
// at the first closing bracket, which matches how Tasks reads inline fields.
const DATAVIEW_INLINE_FIELD_SCAN = /[[(]\s*([A-Za-z][\w-]*)\s*::\s*([^\])]*?)\s*,?\s*[\])]/gu;

export function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Regex source for a Tasks Dataview inline field. Tasks accepts either
 * `[key:: value]` or `(key:: value)`, optional whitespace around the key and
 * value, and an optional trailing comma.
 */
function dataviewFieldSource(field: string): string {
	return `[\\[(]\\s*${escapeRegExp(field)}\\s*::\\s*(.*?)\\s*,?\\s*[\\])]`;
}

/** Value of a single Tasks Dataview field, or null when it is absent. */
export function getDataviewFieldValue(lineText: string, field: string): string | null {
	const match = new RegExp(dataviewFieldSource(field), 'iu').exec(lineText);
	if (!match) {
		return null;
	}
	const value = match[1].trim();
	return value.length > 0 ? value : null;
}

export interface DataviewDateValue {
	date: string;
	time?: string;
}

/**
 * Read a Tasks Dataview date field. Tasks itself only serialises calendar
 * dates, but the optional time is accepted because TickTickSync can carry one
 * in the same field.
 */
export function getDataviewDateValue(lineText: string, key: TaskDateKey): DataviewDateValue | null {
	const value = getDataviewFieldValue(lineText, DATAVIEW_DATE_FIELDS[key]);
	if (!value) {
		return null;
	}
	const match = /^(\d{4}-\d{2}-\d{2})(?:[\sT]+(\d{1,2}:\d{2}))?/.exec(value);
	if (!match) {
		return null;
	}
	return { date: match[1], time: match[2] };
}

/** Remove one metadata field (and the whitespace before it) from a line. */
export function stripDataviewField(lineText: string, field: string): string {
	return lineText.replace(new RegExp(`\\s*${dataviewFieldSource(field)}`, 'giu'), '');
}

/** Remove several metadata fields from a line. */
export function stripDataviewFields(lineText: string, fields: readonly string[]): string {
	return fields.reduce((line, field) => stripDataviewField(line, field), lineText);
}

/**
 * Remove every Dataview metadata field TickTickSync understands. Used when
 * deriving a TickTick task title from a markdown line, so metadata never gets
 * pushed into TickTick as part of the title.
 */
export function stripDataviewMetadata(lineText: string): string {
	return stripDataviewFields(lineText, DATAVIEW_METADATA_FIELDS);
}

/**
 * Remove inline fields TickTickSync does not model from a title. They are
 * preserved on the task line, but they are still line metadata: sending them
 * to TickTick would turn e.g. `[owner:: Sam]` into part of the task title.
 */
export function stripUnknownDataviewFields(lineText: string): string {
	return lineText.replace(DATAVIEW_INLINE_FIELD_SCAN, (match, key: string) => (
		RESERVED_DATAVIEW_FIELDS.has(String(key).toLowerCase()) ? match : ''
	));
}

/** Render a Dataview inline field, e.g. `[due:: 2024-11-19]`. */
export function formatDataviewField(field: string, value: string): string {
	return `[${field}:: ${value}]`;
}

export interface RawDataviewField {
	key: string;
	raw: string;
}

/**
 * Inline fields on a line that TickTickSync does not model, e.g. Tasks'
 * `[id::]`, `[dependsOn::]` or `[onCompletion::]`. These must survive a line
 * rewrite (a TickTick update, a status change, a format switch, ...).
 */
export function getUnknownDataviewFields(lineText: string): RawDataviewField[] {
	const fields: RawDataviewField[] = [];
	for (const match of lineText.matchAll(DATAVIEW_INLINE_FIELD_SCAN)) {
		const key = match[1].toLowerCase();
		if (RESERVED_DATAVIEW_FIELDS.has(key)) {
			continue;
		}
		fields.push({ key, raw: match[0].trim() });
	}
	return fields;
}

/** True when the line already carries an inline field with this key. */
export function hasDataviewField(lineText: string, field: string): boolean {
	return new RegExp(dataviewFieldSource(field), 'iu').test(lineText);
}

/**
 * Carry unmodelled inline fields from the original task line onto a rendered
 * replacement line. Only the task's first line is touched; note/item lines that
 * follow it are returned unchanged.
 */
export function mergeUnknownDataviewFields(
	renderedLine: string,
	sourceLineText: string | null | undefined
): string {
	if (!sourceLineText) {
		return renderedLine;
	}
	const unknownFields = getUnknownDataviewFields(sourceLineText);
	if (unknownFields.length === 0) {
		return renderedLine;
	}

	const newlineIndex = renderedLine.indexOf('\n');
	const firstLine = newlineIndex === -1 ? renderedLine : renderedLine.slice(0, newlineIndex);
	const remainingLines = newlineIndex === -1 ? '' : renderedLine.slice(newlineIndex);

	let merged = firstLine;
	for (const field of unknownFields) {
		// Preserve the original spelling/brackets, but never duplicate a field
		// the rendered line (or an earlier copy of this one) already has.
		if (hasDataviewField(merged, field.key) || merged.includes(field.raw)) {
			continue;
		}
		merged += ` ${field.raw}`;
	}
	return merged + remainingLines;
}

// Matches the Tasks plugin's id grammar (`TaskSerializer/DefaultTaskSerializer`).
export const TASK_ID_SOURCE = '[a-zA-Z0-9-_]+';
export const TASK_ID_SEQUENCE_SOURCE = `${TASK_ID_SOURCE}(?: *, *${TASK_ID_SOURCE})*`;

/**
 * A single inline task-id marker. With no argument this captures the id in
 * group 1 and accepts both formats the plugin reads: `%%[ticktick_id:: id]%%`
 * and `[ticktick_id:: id]`. With an id, it matches only that id and escapes it
 * so runtime values can never be interpreted as regex syntax.
 */
export function taskIdMarkerSource(taskId?: string): string {
	const idSource = taskId === undefined ? `(${TASK_ID_SOURCE})` : escapeRegExp(taskId);
	return `(?:%%)?\\[ticktick_id::\\s*${idSource}\\s*\\](?:%%)?`;
}

export const TASK_ID_MARKER_SOURCE = taskIdMarkerSource();
// Tasks tolerates an optional Unicode variation selector after its emojis.
const EMOJI_VARIATION_SELECTOR = '\uFE0F?';

export interface VaultMetadata {
	taskId?: string;
	dependsOn?: string;
	onCompletion?: string;
}

function readEmojiVaultMetadata(lineText: string): VaultMetadata {
	const metadata: VaultMetadata = {};
	const idMatch = new RegExp(
		`${EMOJI_VAULT_FIELDS.taskId}${EMOJI_VARIATION_SELECTOR}\\s*(${TASK_ID_SOURCE})`,
		'u'
	).exec(lineText);
	if (idMatch) {
		metadata.taskId = idMatch[1];
	}
	const dependsOnMatch = new RegExp(
		`${EMOJI_VAULT_FIELDS.dependsOn}${EMOJI_VARIATION_SELECTOR}\\s*(${TASK_ID_SEQUENCE_SOURCE})`,
		'u'
	).exec(lineText);
	if (dependsOnMatch) {
		metadata.dependsOn = dependsOnMatch[1];
	}
	const onCompletionMatch = new RegExp(
		`${EMOJI_VAULT_FIELDS.onCompletion}${EMOJI_VARIATION_SELECTOR}\\s*([a-zA-Z]+)`,
		'iu'
	).exec(lineText);
	if (onCompletionMatch) {
		metadata.onCompletion = onCompletionMatch[1].toLowerCase();
	}
	return metadata;
}

function readDataviewVaultMetadata(lineText: string): VaultMetadata {
	const metadata: VaultMetadata = {};
	const taskId = getDataviewFieldValue(lineText, DATAVIEW_VAULT_FIELDS.taskId);
	if (taskId) {
		metadata.taskId = taskId;
	}
	const dependsOn = getDataviewFieldValue(lineText, DATAVIEW_VAULT_FIELDS.dependsOn);
	if (dependsOn) {
		metadata.dependsOn = dependsOn;
	}
	const onCompletion = getDataviewFieldValue(lineText, DATAVIEW_VAULT_FIELDS.onCompletion);
	if (onCompletion) {
		metadata.onCompletion = onCompletion.toLowerCase();
	}
	return metadata;
}

/** Read the vault-only Tasks fields from either supported format. */
export function getVaultMetadata(lineText: string): VaultMetadata {
	const emojiMetadata = readEmojiVaultMetadata(lineText);
	const dataviewMetadata = readDataviewVaultMetadata(lineText);
	return {
		taskId: emojiMetadata.taskId ?? dataviewMetadata.taskId,
		dependsOn: emojiMetadata.dependsOn ?? dataviewMetadata.dependsOn,
		onCompletion: emojiMetadata.onCompletion ?? dataviewMetadata.onCompletion
	};
}

/** Render the vault-only fields in the requested format. */
export function formatVaultMetadata(metadata: VaultMetadata, format: TaskFormat): string[] {
	const useDataview = format === TASK_FORMAT.DATAVIEW;
	const tokens: string[] = [];
	if (metadata.taskId) {
		tokens.push(useDataview
			? formatDataviewField(DATAVIEW_VAULT_FIELDS.taskId, metadata.taskId)
			: `${EMOJI_VAULT_FIELDS.taskId} ${metadata.taskId}`);
	}
	if (metadata.dependsOn) {
		tokens.push(useDataview
			? formatDataviewField(DATAVIEW_VAULT_FIELDS.dependsOn, metadata.dependsOn)
			: `${EMOJI_VAULT_FIELDS.dependsOn} ${metadata.dependsOn}`);
	}
	if (metadata.onCompletion) {
		tokens.push(useDataview
			? formatDataviewField(DATAVIEW_VAULT_FIELDS.onCompletion, metadata.onCompletion)
			: `${EMOJI_VAULT_FIELDS.onCompletion} ${metadata.onCompletion}`);
	}
	return tokens;
}

function hasVaultMetadataField(lineText: string, key: VaultMetadataKey): boolean {
	const emoji = EMOJI_VAULT_FIELDS[key];
	const dataview = DATAVIEW_VAULT_FIELDS[key];
	return new RegExp(`${emoji}${EMOJI_VARIATION_SELECTOR}\\s*`, 'u').test(lineText)
		|| hasDataviewField(lineText, dataview);
}

/**
 * Carry the vault-only Tasks fields (`🆔` / `[id::]`, `⛔` / `[dependsOn::]`,
 * `🏁` / `[onCompletion::]`) onto a rendered line, in the configured output
 * format. Only the task's first line is touched.
 */
export function mergeVaultMetadata(
	renderedLine: string,
	sourceLineText: string | null | undefined,
	format: TaskFormat
): string {
	if (!sourceLineText) {
		return renderedLine;
	}
	const metadata = getVaultMetadata(sourceLineText);
	if (!metadata.taskId && !metadata.dependsOn && !metadata.onCompletion) {
		return renderedLine;
	}

	const newlineIndex = renderedLine.indexOf('\n');
	const firstLine = newlineIndex === -1 ? renderedLine : renderedLine.slice(0, newlineIndex);
	const remainingLines = newlineIndex === -1 ? '' : renderedLine.slice(newlineIndex);

	let merged = firstLine;
	const presentKeys: VaultMetadataKey[] = [];
	if (metadata.taskId) presentKeys.push('taskId');
	if (metadata.dependsOn) presentKeys.push('dependsOn');
	if (metadata.onCompletion) presentKeys.push('onCompletion');
	const tokens = formatVaultMetadata(metadata, format);
	presentKeys.forEach((key, index) => {
		if (hasVaultMetadataField(merged, key)) {
			return;
		}
		merged += ` ${tokens[index]}`;
	});
	return merged + remainingLines;
}

/** Remove the emoji form of the vault-only fields from a task title. */
export function stripEmojiVaultMetadata(lineText: string): string {
	return lineText
		.replace(new RegExp(`\\s*${EMOJI_VAULT_FIELDS.taskId}${EMOJI_VARIATION_SELECTOR}\\s*${TASK_ID_SOURCE}`, 'gu'), '')
		.replace(new RegExp(`\\s*${EMOJI_VAULT_FIELDS.dependsOn}${EMOJI_VARIATION_SELECTOR}\\s*${TASK_ID_SEQUENCE_SOURCE}`, 'gu'), '')
		.replace(new RegExp(`\\s*${EMOJI_VAULT_FIELDS.onCompletion}${EMOJI_VARIATION_SELECTOR}\\s*[a-zA-Z]+`, 'giu'), '');
}
