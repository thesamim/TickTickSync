import { type App, type MetadataCache, Notice } from 'obsidian';
import type TickTickSync from '@/main';
import type { ITask, ITaskItem, Reminder } from '@/api/types/Task';
import { getSettings } from '@/settings';
import { sha256 } from 'crypto-hash';
import type { NewFileMap, ITaskRecord } from '@/services/NewFileMap';
import { getAllProjects } from '@/db/projects';
import type { TagService } from '@/services/TagService';
import { tasksTextToRRule, rruleToTasksText } from '@/utils/RecurrenceConverter';
import { normalizeTrigger, parseReminderText, secondsToShorthand, triggerToSeconds } from '@/utils/ReminderConverter';
import log from '@/utils/logger';
import {
	CHECKED_CHECKBOX_SOURCE,
	CANCELLED_CHECKBOX_SOURCE,
	TASK_CHECKBOX_CAPTURE_SOURCE,
	TASK_CHECKBOX_SOURCE,
	TASK_STATUS,
	checkboxCharacterFromLineText,
	checkboxForChecklistItemStatus,
	checkboxForStatus,
	checklistItemStatusFromCheckboxCharacter,
	getTaskStatusFromLineText as parseTaskStatusFromLineText,
	isClosedStatus,
	isCancelledStatus,
	isOpenStatus,
	normalizeTaskStatus,
	statusFromCheckboxAndCompletionDate
} from '@/taskStatus';
import {
	DATAVIEW_PRIORITY_BY_TICKTICK,
	DATAVIEW_PRIORITY_FIELD,
	DATAVIEW_REPEAT_FIELD,
	TASK_FORMAT,
	TICKTICK_PRIORITY_BY_DATAVIEW,
	formatDataviewField,
	getDataviewFieldValue,
	mergeUnknownDataviewFields,
	mergeVaultMetadata,
	normalizeTaskFormat,
	stripDataviewMetadata,
	stripEmojiVaultMetadata,
	stripUnknownDataviewFields
} from '@/taskFormat';

const prioritySymbols = {
	Highest: '🔺', High: '⏫', Medium: '🔼', Low: '🔽', Lowest: '⏬', None: ''
} as const;

enum Priority {
	Highest = '5', Medium = '3', Low = '1', None = '0',
}

//From https://publish.obsidian.md/tasks/Reference/Task+Formats/Tasks+Emoji+Format
// - [ ] #task Has a created date ➕ 2023-04-13
// - [ ] #task Has a scheduled date ⏳ 2023-04-14
// - [ ] #task Has a start date 🛫 2023-04-15
// - [ ] #task Has a due date 📅 2023-04-16
// - [x] #task Has a done date ✅ 2023-04-17
// - [-] #task Has a cancelled date ❌ 2023-04-18

const keywords = {
	TickTick_TAG: '#ticktick',
	DUE_DATE: '⏳|🗓️|📅|📆|🗓',
	TIME: '⌚',
	TASK_DUE_DATE: '📅',
	TASK_COMPLETE: '✅',
	RECURRENCE: '🔁',
	REMINDER: '⏰',
	ALL_TASK_EMOJI: '➕|⏳|🛫|📅|✅|❌|🔁|⏰|🆔|⛔|🏁|🔺|⏫|🔼|🔽|⏬',
	// priorityIcons: "⏬|🔽|🔼|⏫|🔺",
	priority: `\\s([\u{23EC}\u{1F53D}\u{1F53C}\u{23EB}\u{1F53A}])\\s`
};


//For now, we're going to do task view emojies only
const priorityMapping = [{ ticktick: 0, obsidian: null }, { ticktick: 0, obsidian: '⏬' }, {
	ticktick: 1,
	obsidian: '🔽'
}, { ticktick: 3, obsidian: '🔼' }, { ticktick: 5, obsidian: '⏫' }, { ticktick: 5, obsidian: '🔺' }];


const tag_regex = /(^|\s)#[\p{L}\p{N}_/-]+/gu;
// const due_date_regex = `(${keywords.DUE_DATE})\\s(\\d{4}-\\d{2}-\\d{2})(\\s\\d{1,}:\\d{2})?`
const due_date_regex = `(${keywords.DUE_DATE})\\s(\\d{4}-\\d{2}-\\d{2})\\s*(\\d{1,}:\\d{2})*`;
const due_date_strip_regex = `(?:${keywords.DUE_DATE})\\s\\d{4}-\\d{2}-\\d{2}(\\s\\d{1,}:\\d{2}|)`;
const completion_date_regex = `(${keywords.TASK_COMPLETE})\\s(\\d{4}-\\d{2}-\\d{2})\\s*(\\d{1,}:\\d{2})*`;
const completion_date_strip_regex = `${keywords.TASK_COMPLETE}\\s\\d{4}-\\d{2}-\\d{2}(\\s*\\d{1,}:\\d{2}|)`;

/*
* Adapted from https://github.com/obsidian-tasks-group/obsidian-tasks/blob/main/src/Task/TaskRegularExpressions.ts
* Status characters now come from the shared status module so there is only
* one definition of what a TickTickSync task checkbox can contain.
* */

const indentationRegex = /^([\s\t>]*)/;

// Matches - * and + list markers, or numbered list markers (eg 1.)
const listMarkerRegex = /([-*+]|[0-9]+\.)/;

// Matches a checkbox and saves the status character inside
const checkboxRegex = new RegExp(TASK_CHECKBOX_CAPTURE_SOURCE, 'u');

// Matches the rest of the task after the checkbox.
const afterCheckboxRegex = / *(.*)/u;
const taskIDRegex = / %%(.*)%%/u;
const taskRegex = new RegExp(
	indentationRegex.source +
	listMarkerRegex.source +
	' +' +
	checkboxRegex.source +
	afterCheckboxRegex.source,
	'u'
);
/*End of stolen regex*/

export const REGEX = {
	//hopefully tighter find.
	TickTick_TAG: new RegExp(`^[\\s]*[-]\\s+${TASK_CHECKBOX_SOURCE}\\s+[\\s\\S]*${keywords.TickTick_TAG}[\\s\\S]*$`, 'i'),

	TickTick_ID: /\[ticktick_id::\s*[\d\S]+\]/,
	TickTick_ID_NUM: /\[ticktick_id::\s*(.*?)\s*\]/,
	TickTick_ID_DV_NUM: /ticktick_id(.*?)%/,
	TickTick_LINK: /\[link\]\(.*?\)/,
	DUE_DATE_WITH_EMOJ: new RegExp(`(${keywords.DUE_DATE})\\s?\\d{4}-\\d{2}-\\d{2}`), // DUE_DATE : new RegExp(`(?:${keywords.DUE_DATE})\\s?(\\d{4}-\\d{2}-\\d{2})`),
	DUE_DATE: new RegExp(due_date_regex, 'gmu'),
	COMPLETION_DATE: new RegExp(completion_date_regex, 'gmu'),

	PROJECT_NAME: /\[project::\s*(.*?)\]/,
	TASK_CONTENT: {
		REMOVE_PRIORITY: /[🔺⏫🔼🔽⏬]/ug, //accommodate UTF-16 languages.
		REMOVE_TAGS: tag_regex,
		REMOVE_SPACE: /^\s+|\s+$/g,
		REMOVE_DATE: new RegExp(due_date_strip_regex, 'gum'),
		REMOVE_COMPLETION_DATE: new RegExp(completion_date_strip_regex, 'gmu'),
		REMOVE_INLINE_METADATA: /%%\[\w+::\s*\w+\]%%/g,
		REMOVE_RECURRENCE: /🔁\s+[^🔁➕⏳🛫📅✅❌⏰🆔⛔🏁🔺⏫🔼🔽⏬\n]+/gu,
		REMOVE_REMINDER: /⏰\s+[^⏰➕⏳🛫📅✅❌🔁🔺⏫🔼🔽⏬🆔⛔🏁\n]+/gu,
		REMOVE_CHECKBOX: new RegExp(`^(-|\\*)\\s+${TASK_CHECKBOX_SOURCE}\\s`),
		REMOVE_CHECKBOX_WITH_INDENTATION: new RegExp(`^([ \\t]*)?(-|\\*)\\s+${TASK_CHECKBOX_SOURCE}\\s`),
		REMOVE_TickTick_LINK: /\[link\]\(.*?\)/
	}, //todo: this and remove_tags are redundant. Probably some of the other stuff to. Rationalize this lot.
	ALL_TAGS: tag_regex,
	TASK_CHECKBOX_CHECKED: new RegExp(`- ${CHECKED_CHECKBOX_SOURCE} `),
	TASK_CHECKBOX_CANCELLED: new RegExp(`- ${CANCELLED_CHECKBOX_SOURCE} `),
	TASK_INDENTATION: new RegExp(`^(\\s{2,}|\\t)(-|\\*)\\s+${TASK_CHECKBOX_SOURCE}`),
	TAB_INDENTATION: /^(\t+)/, // TASK_PRIORITY: /\s!!([1-4])\s/,
	TASK_PRIORITY: new RegExp(keywords.priority, 'u'),
	priorityRegex: /^.*([🔺⏫🔼🔽⏬]).*$/u,
	BLANK_LINE: /^\s*$/,
	RECURRENCE_RULE: /🔁\s+([^🔁➕⏳🛫📅✅❌⏰🆔⛔🏁🔺⏫🔼🔽⏬]+?)(?=\s*[➕⏳🛫📅✅❌⏰🆔⛔🏁🔺⏫🔼🔽⏬]|\s*$)/u,
	REMINDER_RULE: /⏰\s+([^⏰➕⏳🛫📅✅❌🔁🔺⏫🔼🔽⏬🆔⛔🏁\n]+?)(?=\s*(?:[➕⏳🛫📅✅❌🔁⏰🔺⏫🔼🔽⏬🆔⛔🏁]|#|%%|\[)|\s*$)/gu,
	TickTick_EVENT_DATE: /(\d{4})-(\d{2})-(\d{2})/,
	ITEM_LINE: /\[(.*?)\]\s*(.*?)\s*%%(.*?)%%/,
	LINE_ITEM_ID: /%%(?!\[ticktick_id::\s)[a-f0-9]{24}%%/g
};

export class TaskParser {
	app: App;
	plugin: TickTickSync;

	constructor(app: App, plugin: TickTickSync) {
		//super(app,settings);
		this.app = app;
		this.plugin = plugin;
	}

	//convert a task object to a task line.
	//When sourceLineText is supplied (an update/rewrite of an existing line),
	//inline fields TickTickSync does not model are carried over verbatim.
	async convertTaskToLine(task: ITask, numTabs: number, sourceLineText?: string): Promise<string> {

		const tabs = '\t'.repeat(numTabs);
		let resultLine = tabs;

		task.title = this.stripOBSUrl(task.title);

		resultLine += `- [${checkboxForStatus(task.status, task.checkboxCharacter)}] ${task.title}`;


		//add Tags
		if (task.tags) {
			resultLine = this.addTagsToLine(resultLine, task.tags);
		}
		resultLine = this.addTickTickTag(resultLine);

		if (getSettings().taskLinksInObsidian === 'taskLink') {
			resultLine = this.addTickTickLink(resultLine, task.id, task.projectId);
		}

		resultLine = this.addTickTickId(resultLine, task.id);

		//add reminders
		//Reminders are not a signifier emoji the Obsidian Tasks plugin
		//understands. Tasks reads back from the end of the line and stops at
		//unrecognized text, so `⏰ ...` must be emitted *before* the priority /
		//recurrence / date cluster or those emojis would be unreadable.
		resultLine = this.addRemindersToLine(resultLine, task);

		//add priority
		resultLine = this.addPriorityToLine(resultLine, task);

		//add recurrence
		if (task.repeatFlag) {
			const recurrenceText = rruleToTasksText(task.repeatFlag);
			if (recurrenceText) {
				const suffix = task.repeatFrom === 'completedDate' ? ' when done' : '';
				if (normalizeTaskFormat(getSettings().taskFormat) === TASK_FORMAT.DATAVIEW) {
					resultLine += ` ${formatDataviewField(DATAVIEW_REPEAT_FIELD, `${recurrenceText}${suffix}`)}`;
				} else {
					resultLine += ` ${keywords.RECURRENCE} ${recurrenceText}${suffix}`;
				}
			}
		}

		//add dates
		resultLine = this.plugin.dateMan?.addDatesToLine(resultLine, task);


		if (getSettings().syncNotes || getSettings().taskLinksInObsidian === 'noteLink') {
			if (this.plugin.taskParser.hasDescription(task)) {
				resultLine = await this.addNote(resultLine, task.desc, numTabs, 'Description', task.id, task.projectId);
			} else if (this.plugin.taskParser.hasNote(task)) {
				resultLine = await this.addNote(resultLine, task.content, numTabs, 'Note', task.id, task.projectId);
			} else if (getSettings().taskLinksInObsidian === 'noteLink') {
				resultLine = await this.addNote(resultLine, task.content, numTabs, 'Note', task.id, task.projectId);
			}
		}

		if (this.plugin.taskParser.hasItems(task)) {
			resultLine = this.addItems(resultLine, task.items, numTabs);
		}

		resultLine = mergeVaultMetadata(
			resultLine,
			sourceLineText,
			normalizeTaskFormat(getSettings().taskFormat)
		);
		return mergeUnknownDataviewFields(resultLine, sourceLineText);
	}

	stripOBSUrl(title: string | undefined): string {
		//TODO: this is ugly but I can't find a clean regex to make it happen.
		let result = title;
		if (result) {
			let eoURL = result.lastIndexOf('.md)');
			let boURL = 0;
			if (eoURL > 0) {
				for (let i = eoURL; i > 0; i--) {
					if (result[i] === '[') {
						boURL = i;
						break;
					}
				}
				if (boURL > 0) {
					result = result.substring(0, boURL);
					result = result + result.substring(eoURL + 4); //magic number is len of .md + 1
				}
			}
		}
		return (result ?? '').trim();
	}

	//Append `⏰ <shorthand>` tokens for each relative reminder, e.g. `⏰ 30m`.
	//Reminders whose trigger isn't a relative lead time (absolute date-times)
	//can't be round-tripped and are omitted from the line.
	addRemindersToLine(resultLine: string, task: ITask): string {
		if (!task.reminders?.length) {
			return resultLine;
		}
		for (const reminder of task.reminders) {
			const seconds = triggerToSeconds(reminder.trigger);
			if (seconds === null) {
				continue;
			}
			resultLine += ` ${keywords.REMINDER} ${secondsToShorthand(seconds)}`;
		}
		return resultLine;
	}

	//Parse `⏰ <value>` tokens. A value of `off` clears all reminders; multiple
	//`⏰ <duration>` tokens add multiple reminders.
	getRemindersFromLine(lineText: string): { reminders: Reminder[]; clear: boolean } {
		const reminders: Reminder[] = [];
		let clear = false;
		for (const match of lineText.matchAll(REGEX.REMINDER_RULE)) {
			const parsed = parseReminderText(match[1]);
			if (!parsed) {
				continue;
			}
			if ('clear' in parsed) {
				clear = true;
			} else {
				reminders.push({ trigger: parsed.trigger });
			}
		}
		if (clear) {
			return { reminders: [], clear: true };
		}
		return { reminders, clear: false };
	}

	/**
	 * Recurrence text from either the emoji (`🔁 every day`) or Dataview
	 * (`[repeat:: every day]`) format.
	 */
	getRecurrenceTextFromLine(lineText: string): string | null {
		const dataviewRepeat = getDataviewFieldValue(lineText, DATAVIEW_REPEAT_FIELD);
		if (dataviewRepeat) {
			return dataviewRepeat;
		}
		const match = lineText.match(REGEX.RECURRENCE_RULE);
		return match ? match[1].trim() : null;
	}

	//True when the reminder sets (by trigger value) differ between the line task
	//and the last-known state. Triggers are compared in their normalized form,
	//so `TRIGGER:PT35M` (as written in a line) matches `TRIGGER:-PT35M` (as
	//TickTick returns it). `⏰ off` (clearReminders) always counts as changed
	//when there were reminders to clear.
	areRemindersChanged(lineTask: ITask, savedTask: ITask): boolean {
		const lineTriggers = (lineTask.reminders || []).map(r => normalizeTrigger(r.trigger));
		const savedTriggers = (savedTask.reminders || []).map(r => normalizeTrigger(r.trigger));
		const sort = (arr: string[]) => [...arr].sort();
		if (lineTask.clearReminders && savedTriggers.length > 0) {
			return true;
		}
		if (lineTriggers.length !== savedTriggers.length) {
			return true;
		}
		return JSON.stringify(sort(lineTriggers)) !== JSON.stringify(sort(savedTriggers));
	}

	//Carry over reminders from the last-known state when the line task has none
	//and the user didn't explicitly ask to clear them (`⏰ off`). This stops a
	//plain Obsidian text edit from silently wiping a TickTick-side reminder.
	//Also merges TickTick ids onto line reminders by matching trigger (in
	//normalized form, so `PT35M` matches `-PT35M`), keeping the original
	//TickTick trigger value so an update to `batch/task` keeps referencing the
	//existing reminder objects.
	preserveReminders(lineTask: ITask, savedTask: ITask | null | undefined): void {
		if (lineTask.clearReminders) {
			lineTask.reminders = [];
			return;
		}
		const savedReminders = savedTask?.reminders;
		if (!savedReminders?.length) {
			return;
		}
		if (!lineTask.reminders || lineTask.reminders.length === 0) {
			lineTask.reminders = savedReminders;
			return;
		}
		lineTask.reminders = lineTask.reminders.map(reminder => {
			if (reminder.id) {
				return reminder;
			}
			const match = savedReminders.find(saved => normalizeTrigger(saved.trigger) === normalizeTrigger(reminder.trigger));
			return match ? { ...reminder, id: match.id, trigger: match.trigger } : reminder;
		});
	}

	//Remove Extraneous data from line.
	getTaskContentFromLineText(lineText: string) {
		let taskContent = lineText.replace(REGEX.TASK_CONTENT.REMOVE_INLINE_METADATA, '')
			.replace(REGEX.TASK_CONTENT.REMOVE_TickTick_LINK, '')
			.replace(REGEX.TASK_CONTENT.REMOVE_PRIORITY, '');

		// 🆔 / ⛔ / 🏁 are Tasks metadata, never part of the TickTick title.
		// Strip them before recurrence so `🔁 ... 🏁 delete` can't absorb them.
		taskContent = stripEmojiVaultMetadata(taskContent);

		taskContent = taskContent
			.replace(REGEX.TASK_CONTENT.REMOVE_RECURRENCE, '')
			.replace(REGEX.TASK_CONTENT.REMOVE_REMINDER, '')
			.replace(REGEX.TASK_CONTENT.REMOVE_TAGS, ' ')
			.replace(REGEX.TASK_CONTENT.REMOVE_CHECKBOX, '')
			.replace(REGEX.TASK_CONTENT.REMOVE_CHECKBOX_WITH_INDENTATION, '');

		// Dataview fields are line metadata, not part of the task title. This
		// includes fields we do not model: they are preserved on the line, but
		// must never leak into the TickTick title.
		taskContent = stripDataviewMetadata(taskContent);
		taskContent = stripUnknownDataviewFields(taskContent);
		taskContent = taskContent.replace(REGEX.TASK_CONTENT.REMOVE_SPACE, '');

		taskContent = this.stripOBSUrl(taskContent);
		taskContent = this.plugin.dateMan?.stripDatesFromLine(taskContent) ?? taskContent;
		return (taskContent);
	}

	stripLineItemId(lineText: string) {
		let line = lineText.replace(REGEX.LINE_ITEM_ID, '');
		return line;
	}

	/**
	 * When the stopInjectingTickTickTag setting is enabled, convertLineToTask
	 * excludes the "ticktick" control tag from lineTask.tags. If TickTick
	 * already independently has a genuine "ticktick" tag on this task (per our
	 * last-known state in savedTask), carry it over here so comparisons and
	 * updates never silently strip it. We only ever preserve what's already
	 * there -- never actively add it back.
	 */
	preserveTickTickTag(lineTask: ITask, savedTask: ITask | null | undefined): void {
		if (!getSettings().stopInjectingTickTickTag) return;
		if (savedTask?.tags?.some(t => t.toLowerCase() === 'ticktick') &&
			!lineTask.tags?.some(t => t.toLowerCase() === 'ticktick')) {
			lineTask.tags = [...(lineTask.tags || []), 'ticktick'];
		}
	}

	/**
	 * Actively remove the "ticktick" tag from the task's tags. Used during a
	 * full reset (forceUpdates) when the user opted into stripTickTickTagOnReset,
	 * so legacy injected tags are cleaned up on TickTick. The counterpart to
	 * preserveTickTickTag. The caller decides when to strip vs preserve.
	 */
	stripTickTickTag(lineTask: ITask): void {
		lineTask.tags = (lineTask.tags || []).filter(t => t.toLowerCase() !== 'ticktick');
	}

	addTagsToLine(resultLine: string, tags: string[]) {
		//we're looking for the ticktick tag without the #
		const regEx = new RegExp(keywords.TickTick_TAG.substring(1), 'i');
		const tagSvc = this.plugin?.tagService;
		// Snapshot the vault's tags once so we can decide whether a hyphenated
		// tag's leading segment is an existing parent (hierarchy) or a literal
		// flat tag. Doing it once per line avoids N metadataCache lookups.
		const vaultTags = this.getVaultTags();
		tags.forEach((tag: string) => {
			//TickTick tag, if present, will be added at the end.
			if (!tag.match(regEx)) {
				let display: string;
				if (tagSvc) {
					// Try hierarchical display (parent/child) first
					const hierarchical = Object.keys(vaultTags).length > 0
						? tagSvc.resolveHierarchicalLabel(tag, vaultTags)
						: tagSvc.resolveHierarchicalLabel(tag);
					if (hierarchical) {
						display = hierarchical.trim();
					} else {
						// Fallback: only convert - → / when the tag genuinely
						// belongs to a known hierarchy (its leading segment is an
						// existing parent). Otherwise keep the flat hyphenated
						// label verbatim — e.g. `a12s-2026-q2` must stay flat,
						// not become `a12s/2026/q2`.
						display = (tagSvc.getLabel(tag) ?? tag).trim();
						if (this.tagIsHierarchical(tag, tagSvc, vaultTags)) {
							display = display.replace(/-/g, '/');
						}
					}
				} else {
					display = tag.trim();
					if (this.tagIsHierarchical(tag, undefined, vaultTags)) {
						display = display.replace(/-/g, '/');
					}
				}
				resultLine = resultLine + ' #' + display;
			}
		});
		return resultLine;
	}

	/**
	 * True when a TickTick tag name should be rendered/interpreted as part of a
	 * hierarchy (so hyphen segments become slash segments). This is only the case
	 * when the tag's leading hyphen-segment already exists as a parent tag in
	 * either Obsidian's vault tags (metadataCache) or TickTick's cached tag list
	 * (TagService). A bare hyphenated tag like `a12s-2026-q2` with no known
	 * `a12s` parent stays flat.
	 */
	private tagIsHierarchical(name: string, tagSvc: TagService | undefined, vaultTags: Record<string, number>): boolean {
		// Already known as a child in TickTick's cache.
		if (tagSvc?.getParent(name)) return true;

		// Leading hyphen-segment (e.g. "a12s" from "a12s-2026-q2").
		const segments = name.split('-');
		if (!segments.length || !segments[0]) return false;
		const needle = segments[0].trim().toLowerCase() + '/';

		// Any vault tag that starts with "<seg>/" means <seg> is used as a parent.
		for (const key of Object.keys(vaultTags)) {
			if (key.toLowerCase().startsWith(needle)) return true;
		}
		return false;
	}

	/**
	 * Obsidian's `metadataCache.getTags()` (available at runtime in modern
	 * Obsidian but not present in the older type definitions) returns a map of
	 * tag -> count for the whole vault. We consult it to decide whether a
	 * hyphenated tag's leading segment is an existing parent tag. Falls back to
	 * an empty map when unavailable.
	 */
	private getVaultTags(): Record<string, number> {
		const mc = this.app?.metadataCache as (MetadataCache & { getTags?: () => Record<string, number> }) | undefined;
		return mc?.getTags?.() ?? {};
	}

	/**
	 * Returns the slash form of a raw Obsidian tag for the purpose of hierarchy
	 * splitting. A tag containing an explicit `/` is already hierarchical and is
	 * returned unchanged. A bare hyphenated tag (`a12s-2026-q2`) only gains
	 * hierarchy when its leading hyphen-segment (`a12s`) is an existing parent
	 * tag — matching the render direction and the "explicit slash form" rule for
	 * creating brand-new hierarchies. Otherwise it stays flat.
	 */
	private effectiveTagForHierarchy(raw: string): string {
		if (raw.includes('/')) return raw;
		const segments = raw.split('-');
		if (!segments.length || !segments[0]) return raw;
		const seg = segments[0].trim().toLowerCase();
		const vaultTags = this.getVaultTags();
		const needle = seg + '/';
		for (const key of Object.keys(vaultTags)) {
			if (key.toLowerCase().startsWith(needle)) return raw.replace(/-/g, '/');
		}
		return raw;
	}

	//convert line text to a task object
	async convertLineToTask(lineText: string, lineNumber: number, filepath: string, fileMap: NewFileMap | null, inTaskRecord: ITaskRecord | null) {
		let hasParent = false;
		let parentId: string | null = null;
		let parentTaskObject: ITask | null = null;
		let taskItems: ITaskItem[] = [];
		let textWithoutIndentation = this.removeTaskIndentation(lineText);

		const TickTick_id = this.getTickTickId(textWithoutIndentation) ?? '';

		const allDatesStruct = this.plugin.dateMan?.parseDates(textWithoutIndentation);

		const recurrenceText = this.getRecurrenceTextFromLine(textWithoutIndentation);
		const recurrenceResult = recurrenceText ? tasksTextToRRule(recurrenceText) : null;

		const reminderResult = this.getRemindersFromLine(textWithoutIndentation);

		let taskRecord: ITaskRecord;

		if (inTaskRecord) {
			taskRecord = inTaskRecord;
		} else {
			if (TickTick_id) {
				taskRecord = fileMap!.getTaskRecord(TickTick_id);
			} else {
				taskRecord = await fileMap!.getTaskRecordByLine(lineNumber);
			}
		}
		let description = null;
		let content = null;

		let { taskURL, noteURL } = this.getLinkLocation(filepath);

		//Detect parentID
		if (taskRecord.parentId && taskRecord.parentId.length > 0) {
			parentId = taskRecord.parentId;
			hasParent = true;
			// log.debug(`parent id is ${parentId}`)
			parentTaskObject = (await this.plugin.taskRepository.loadTaskById(parentId)) ?? null;
		}


		//Do the description/content thing
		const __ret = this.getTaskPayLoad(fileMap, TickTick_id, noteURL, taskRecord);
		description = __ret.description;
		content = __ret.content;
		taskItems = __ret.taskItems;

		// A timezone only means something relative to a date -- don't
		// manufacture one for a task that doesn't have either.
		let timeZone: string | undefined;
		if (allDatesStruct?.dueDate || allDatesStruct?.startDate) {
			timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		}

		// The #ticktick tag is an Obsidian-side control signal (marks this
		// line as plugin-tracked). It has historically also been injected as
		// a real TickTick tag; that injection is opt-out via the
		// stopInjectingTickTickTag setting. When opted out, it's excluded
		// here so it never flows into task.tags for creation, comparison, or
		// update -- see preserveTickTickTag for the step that keeps a
		// *genuinely* TT-side "ticktick" tag if one already exists there.
		const rawTags = this.getAllTagsFromLineText(textWithoutIndentation)
			.filter(t => getSettings().stopInjectingTickTickTag ? t.toLowerCase() !== 'ticktick' : true);

		// Resolve tags: handle hierarchy and create unknown tags in TickTick
		const tagSvc = this.plugin?.tagService;
		const api = this.plugin?.tickTickRestAPI;
		const tagsToCreate: { label: string; name: string; parent: string | null }[] = [];

		if (tagSvc) {
			for (const raw of rawTags) {
				// Before hierarchy splitting, check if this tag matches a project name
				const projectCheckName = raw.replace(/[/_]/g, ' ');

				const isProjectTag = (await getAllProjects()).some(obj => obj.name.toLowerCase() === projectCheckName.toLowerCase());

				if (isProjectTag) {
					// Treat as simple tag — don't create hierarchy
					const preferredName = raw.toLowerCase().replace(/[/\s]+/g, '-').replace(/-+/g, '-');
					const resolvedTopLevel = tagSvc.resolveTopLevelName(raw, preferredName);
					if (!resolvedTopLevel.known) {
						tagsToCreate.push({ label: raw, name: resolvedTopLevel.name, parent: null });
					}
				} else {
					const parts = this.effectiveTagForHierarchy(raw).split('/');
					if (parts.length === 1) {
						// Simple tag (no hierarchy)
						const preferredName = raw.toLowerCase().replace(/[/\s]+/g, '-').replace(/-+/g, '-');
						const resolvedTopLevel = tagSvc.resolveTopLevelName(raw, preferredName);
						if (!resolvedTopLevel.known) {
							tagsToCreate.push({ label: raw, name: resolvedTopLevel.name, parent: null });
						}
					} else {
						// TickTick supports two hierarchy levels: a top-level parent and
						// one child (deeper levels are joined into the child's label/name).
						const parentLabel = parts[0];
						const childLabel = parts.length === 2 ? parts[1] : parts.slice(1).join('/');
						const preferredParentName = parentLabel.toLowerCase().replace(/[/\s]+/g, '-').replace(/-+/g, '-');
						const resolvedParent = tagSvc.resolveTopLevelName(parentLabel, preferredParentName);
						const parentName = resolvedParent.name;
						const preferredChildName = parts.slice(1).join('-').toLowerCase().replace(/[/\s]+/g, '-').replace(/-+/g, '-');
						if (!resolvedParent.known) {
							tagsToCreate.push({ label: parentLabel, name: parentName, parent: null });
						}
						const resolvedChild = tagSvc.resolveChildNameForParent(childLabel, preferredChildName, parentName);
						if (!resolvedChild.known) {
							tagsToCreate.push({ label: childLabel, name: resolvedChild.name, parent: parentName });
						}
					}
				}
			}
		}

		if (tagsToCreate.length > 0 && api) {
			const created = await api.CreateTags(tagsToCreate);
			if (created) {
				for (const t of tagsToCreate) {
					await tagSvc.addTag(t.name, t.label, t.parent);
				}
			}
		}

		let tags: string[];
		if (tagSvc) {
			tags = rawTags.map(raw => {
				const parts = this.effectiveTagForHierarchy(raw).split('/');
				if (parts.length === 1) {
					const preferredName = raw.toLowerCase().replace(/[/\s]+/g, '-').replace(/-+/g, '-');
					return tagSvc.resolveTopLevelName(raw, preferredName).name;
				}
				const parentLabel = parts[0];
				const childLabel = parts.length === 2 ? parts[1] : parts.slice(1).join('/');
				const preferredParentName = parentLabel.toLowerCase().replace(/[/\s]+/g, '-').replace(/-+/g, '-');
				const parentName = tagSvc.resolveTopLevelName(parentLabel, preferredParentName).name;
				const preferredChildName = (parts.length === 2 ? parts[1] : parts.slice(1).join('-'))
					.toLowerCase().replace(/[/\s]+/g, '-').replace(/-+/g, '-');
				return tagSvc.resolveChildNameForParent(childLabel, preferredChildName, parentName).name;
			});
		} else {
			tags = rawTags.map(raw => raw.toLowerCase().replace(/[/\s]+/g, '-').replace(/-+/g, '-'));
		}

		let projectId = await this.plugin.fileTaskQueries?.getDefaultProjectIdForFilepath(filepath);

		if (hasParent) {
			if (parentTaskObject) {
				projectId = parentTaskObject.projectId;
			}
		} else {
			//Check if we need to add this to a specific project by tag.
			// Use rawTags (pre-resolution) so underscores are preserved for matching
			if (rawTags) {
				for (const rawTag of rawTags) {
					const labelName = rawTag.replace(/[/_]/g, ' ');

					const hasProjectId = (await getAllProjects()).find(obj => obj.name.toLowerCase() === labelName.toLowerCase())?.id;
					if (!hasProjectId) {
						continue;
					}
					projectId = hasProjectId;
					break;
				}
			}
		}

		const title = this.getTaskContentFromLineText(textWithoutIndentation);
		if ((getSettings().debugMode) && (!projectId)) {
			log.error('Converting line to Object, could not find project Id: ', title);
		}

		const checkboxCharacter = checkboxCharacterFromLineText(textWithoutIndentation);
		const checkboxStatus = parseTaskStatusFromLineText(textWithoutIndentation) ?? TASK_STATUS.OPEN;
		const hasCompletionDate = !!(allDatesStruct?.completedTime?.isoDate || allDatesStruct?.cancelled_date?.isoDate);
		// Older plugin versions wrote won't-do tasks as `[ ] … ✅`. Treat that
		// combination as CANCELLED so scanning the file never reopens a task
		// that TickTick still considers won't do. `[/]` is a vault-only OPEN
		// marker and never inherits a completion date.
		const lineStatus = statusFromCheckboxAndCompletionDate(checkboxStatus, hasCompletionDate, checkboxCharacter);
		// TickTick stores one completion timestamp for both completed and
		// won't-do tasks. Tasks writes it as ✅ for DONE and ❌ for CANCELLED,
		// but old cache records may have the date under either key.
		const lineCompletedTime = isCancelledStatus(lineStatus)
			? (allDatesStruct?.cancelled_date?.isoDate || allDatesStruct?.completedTime?.isoDate)
			: (allDatesStruct?.completedTime?.isoDate || allDatesStruct?.cancelled_date?.isoDate);

		const priority = this.getTaskPriority(textWithoutIndentation);

		let actualStartDate = allDatesStruct?.startDate ?
			allDatesStruct?.startDate.isoDate : //there's a start date
			allDatesStruct?.dueDate ? //there are neither start date nor scheduled date.
				allDatesStruct?.dueDate.isoDate : '';  //use the due date if there is one.

		const task: ITask = {
			id: TickTick_id || '',
			projectId: projectId ?? '',
			checkboxCharacter: checkboxCharacter ?? undefined,
			title: title.trim() + (taskURL ? ' ' + taskURL : ''),
			content: content ? content : '',
			desc: description ? description : '',
			items: taskItems || [],
			parentId: parentId || '',
			childIds: [],
			sortOrder: 0,
			reminder: '',
			reminders: reminderResult.clear ? [] : reminderResult.reminders,
			clearReminders: reminderResult.clear || undefined,
			progress: 0,
			deleted: 0,
			lineHash: '',
			dueDate: allDatesStruct?.dueDate?.isoDate || '',
			startDate: actualStartDate || '',
			completedTime: lineCompletedTime || '',
			isAllDay: allDatesStruct?.isAllDay || false,
			tags: tags || [],
			priority: Number(priority),
			modifiedTime: this.plugin.dateMan?.formatDateToISO(new Date()) || '',
			status: lineStatus,
			timeZone: timeZone,
			repeatFlag: recurrenceResult?.repeatFlag || '',
			repeatFrom: recurrenceResult?.repeatFrom,
			dateHolder: allDatesStruct //Assume that there's a dateStruct of some kind
		};

		return task;

	}

	getTaskPayLoad(fileMap: NewFileMap | null, TickTick_id: string, noteURL: string, inTaskRecord?: ITaskRecord): {
		description: string,
		content: string,
		taskItems: ITaskItem []
	} {
		if (!fileMap) {
			return { description: '', content: '', taskItems: [] };
		}

		const taskRecord = inTaskRecord || fileMap.getTaskRecord(TickTick_id);
		const taskItems: ITaskItem[] = [];
		let description = '';
		let content = '';

		//find task items
		const taskLineItems = fileMap.getTaskItems(TickTick_id);
		if (taskLineItems && taskLineItems.length > 0) {
			for (const taskLineItem of taskLineItems) {
				taskItems.push(this.getItemFromLine(taskLineItem));
			}
		}

		if (taskRecord) {
			if (taskRecord.taskLines && taskRecord.taskLines.length > 0) {
				const textContent = this.getNoteString(taskRecord, TickTick_id);
				let noteText = noteURL + textContent;
				if (taskLineItems && taskLineItems.length > 0) {
					description = noteText;
				} else {
					content = noteText;
				}
			} else { //no notes
				if (noteURL) {
					if (taskItems.length > 0) { //has task items
						description = noteURL;
					} else { //has no notes, not task items.
						content = noteURL;
					}
				}

			}
		}
		return { description, content, taskItems };
	}

	getLinkLocation(filepath: string) {
		let taskURL = '';
		let noteURL = '';
		let url = '';
		if (getSettings().fileLinksInTickTick !== 'noLink') {
			if (filepath) {
				url = this.plugin.taskParser.getObsidianUrlFromFilepath(filepath);
			}
		}
		if (getSettings().fileLinksInTickTick === 'taskLink') {
			taskURL = url;
		}
		if (getSettings().fileLinksInTickTick === 'noteLink') {
			noteURL = url + '\n';
		}
		return { taskURL, noteURL };
	}

	escapeRegExp(str: string) {
		return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	}

	getNoteString(taskRecord: ITaskRecord, id?: string) {
		let textContent = '';
		if (taskRecord.taskLines) {
			let descriptionStrings = [...taskRecord.taskLines];

			// Always strip matching opening/closing delimiter lines if present in the record,
			// regardless of current settings. This enables conversion when user turns delimiter off.
			if (descriptionStrings.length >= 2) {
				const firstLine = descriptionStrings[0];
				const lastLine = descriptionStrings[descriptionStrings.length - 1];
				// Extract raw text for comparison (trim, but keep indentation logic in FileMap)
				const firstText = firstLine.replace(/^\t*\s{2}/, '').trim();
				const lastText = lastLine.replace(/^\t*\s{2}/, '').trim();
				if (firstText.length > 0 && firstText === lastText) {
					descriptionStrings = descriptionStrings.slice(1, -1);
				}
			}

			// Respect current configured delimiter only for output formatting elsewhere;
			// here we just produce plain note text.
			let filteredDescriptionStrings;
			if (id) {
				// Filter out TickTick link lines that contain the task id so we don't duplicate links in notes
				const linkRegex = new RegExp(`\\[link\\]\\(.*${this.escapeRegExp(id)}.*\\)`, 'i');
				filteredDescriptionStrings = descriptionStrings.filter(line => !linkRegex.test(line));
			}
			if (filteredDescriptionStrings) {
				filteredDescriptionStrings = filteredDescriptionStrings.map(line => line.replace(/^\t*\s{2}|^\s{2}/g, ''));
				textContent = filteredDescriptionStrings.length > 0 ? filteredDescriptionStrings.join('\n') : '';
			} else {
				descriptionStrings = descriptionStrings.map(line => line.replace(/^\t*\s{2}|^\s{2}/g, ''));
				textContent = descriptionStrings.length > 0 ? descriptionStrings.join('\n') : '';
			}
		}
		// log.warn('Text Content in GetNoteString', textContent);
		return textContent;
	}

	hasTickTickTag(text: string) {
		if (this.isMarkdownTask(text)) {
			// log.debug("hasTickTickTag", `${text}
			// ${REGEX.TickTick_TAG}
			// ${REGEX.TickTick_TAG.test(text)}`);
			return REGEX.TickTick_TAG.test(text);
		} else {
			return false;
		}
	}

	hasTickTickId(text: string) {
		let result = REGEX.TickTick_ID.test(text);
		if (!result) {
			//try the dataview version
			result = REGEX.TickTick_ID_DV_NUM.test(text);
		}
		return (result);
	}

	getLineItemId(text: string) {
		if (!text) {
			log.error('No Text passed to getLineItemId');
			return undefined;
		}
		let res = text.match(REGEX.LINE_ITEM_ID);
		let lineItemId;
		if (res) {
			lineItemId = res[0].slice(2, -2);
			// log.debug("\nResult: ", res);
		}
		return lineItemId;
	}

	isTickTickTask(text: string) {
		return this.hasTickTickId(text);
	}

	addTickTickId(line: string, ticktick_id: string) {
		line = `${line} %%[ticktick_id:: ${ticktick_id}]%%`;
		return line;
	}

	addChildToParent(parentTask: ITask, childId: string) {
		if (!parentTask.childIds) {
			parentTask.childIds = [];
		}
		parentTask.childIds.push(childId);
		return parentTask;
	}

	//pretty sure this is surplus to requirements. Kill it next time.
	getProjectNameFromLineText(text: string) {
		const result = REGEX.PROJECT_NAME.exec(text);
		return result ? result[1] : null;
	}

	getTickTickId(text: string) {
		let result = REGEX.TickTick_ID_NUM.exec(text);
		if (!result) {
			//try the dataview version
			result = REGEX.TickTick_ID_DV_NUM.exec(text);
		}
		return result ? result[1].trim() : undefined;
	}

	isTaskOpen(line: string) {
		const status = parseTaskStatusFromLineText(line);
		if (status === null) {
			throw new Error(`Status not found in line: ${line}`);
		}
		return isOpenStatus(status);
	}


	//get all tags from task text, preserving original casing and slashes
	getAllTagsFromLineText(lineText: string): string[] {
		const tags = [...lineText.matchAll(REGEX.ALL_TAGS)];
		return tags.map(tag => tag[0].replace(/^[\s]*#/, ''));
	}

	// True for either closed Tasks state (DONE or CANCELLED).
	isTaskCheckboxChecked(lineText: string) {
		return isClosedStatus(parseTaskStatusFromLineText(lineText));
	}

	isTaskCheckboxCancelled(lineText: string) {
		return REGEX.TASK_CHECKBOX_CANCELLED.test(lineText);
	}

	// TickTick status represented by a markdown task line.
	getTaskStatusFromLineText(lineText: string): number {
		return parseTaskStatusFromLineText(lineText) ?? TASK_STATUS.OPEN;
	}

	//task content compare
	isTitleChanged(lineTask: ITask, TickTickTask: ITask) {
		//TODO: This is ugly, but I'm tired of chasing it. There's still a place where
		//      we're adding the OBSUrl to the tile when we don't need to. Everything else
		//      works, so just kludge it for now.

		const lineTaskTitle = this.stripOBSUrl(lineTask.title);
		const TickTickTaskTitle = this.stripOBSUrl(TickTickTask.title);
		//Whether content is modified?
		const contentModified = (lineTaskTitle.trim() === TickTickTaskTitle.trim());
		return (!contentModified);
	}

	//tag compare
	isTagsChanged(lineTask: ITask, TickTickTask: ITask) {
		const lineTaskTags = lineTask.tags ? lineTask.tags : [];
		const TickTickTaskTags = TickTickTask.tags ? TickTickTask.tags : [];
		if (!lineTaskTags && !TickTickTaskTags) {
			return false; //no tags.
		} else if ((lineTaskTags && !TickTickTaskTags) || (!lineTaskTags && TickTickTaskTags)) {
			return true; //tasks added or deleted.
		}
		//Whether content is modified?
		let areTagsSame = lineTaskTags.length === TickTickTaskTags.length
			&& lineTaskTags.sort().every((val, index) =>
				val === TickTickTaskTags.sort()[index]);
		return !(areTagsSame);
	}

	//task status compare
	isStatusChanged(lineTask: Record<string, unknown>, TickTickTask: Record<string, unknown>) {
		const lineStatus = normalizeTaskStatus(lineTask.status as number | undefined);
		const cachedStatus = normalizeTaskStatus(TickTickTask.status as number | undefined);
		return lineStatus !== cachedStatus;
	}

	isParentIdChanged(lineTask: ITask, TickTickTask: ITask): boolean {
		let lineParentId = lineTask.parentId ? lineTask.parentId : '';
		let cacheParentId = TickTickTask.parentId ? TickTickTask.parentId : '';
		return (lineParentId != cacheParentId);
	}

	isChildrenChanged(lineTask: ITask, TickTickTask: ITask): boolean {
		if (!lineTask.childIds && !TickTickTask.childIds) {
			return false;
		} else if (!lineTask.childIds && TickTickTask.childIds) {
			return true;
		} else if (lineTask.childIds && !TickTickTask.childIds) {
			return true;
		}

		return lineTask?.childIds.length != TickTickTask?.childIds.length;

	}


	//task project id compare
	async isProjectIdChanged(lineTask: ITask, TickTickTask: ITask) {
		if (lineTask.projectId !== TickTickTask.projectId) {
			log.debug('Project ID changed: ', lineTask.projectId, TickTickTask.projectId);
			//make sure that they're not in a non-project file.
			const taskFile = await this.plugin.fileTaskQueries.getFilepathForTask(TickTickTask.id);
			if (taskFile) {
				// log.debug('Task file: ', taskFile);
				const hasADefaultProject = await this.plugin.fileTaskQueries.filepathHasDefaultProjectID(taskFile)
				if (hasADefaultProject) {
					return true;
				} else {
					log.debug('Task file does not have a default project: ', taskFile);
					//hate to do a notification from here, but I don't want to blindside them either.
					new Notice(`Task ${TickTickTask.title} was moved in TickTick, but is in ${taskFile}. Assuming that this is intentional and not moving it.`, 10000	);

					return false;
				}

			}
		} else {
			return false;
		}
	}

	//Determine whether the task is indented
	isIndentedTask(text: string) {
		return (REGEX.TASK_INDENTATION.test(text));
	}

	//get Number of tabs in line.
	getNumTabs(lineText: string) {
		const match = REGEX.TAB_INDENTATION.exec(lineText);
		return match ? match[1].length : 0;
	}

	//get the tabs for line.
	getTabs(lineText: string) {
		const numTabs = this.getNumTabs(lineText);
		let tabs = '';
		for (let i = 0; i < numTabs; i++) {
			tabs = tabs + '\t';
		}
		return tabs;
	}

	/**
	 * A line is a task item if it is a markdown checklist at exactly
	 * parentTabs + 1 tabs of indentation — one tab deeper than the parent.
	 * Note content (same tabs + 2 spaces) and siblings (same tabs) are excluded.
	 */
	isTaskItem(line: string, parentTabs: number): boolean {
		if (!this.isMarkdownTask(line)) return false;
		const lineTabs = this.getNumTabs(line);
		if (lineTabs !== parentTabs + 1) return false;
		const afterTabs = line.slice(lineTabs);
		return afterTabs.startsWith('- [');
	}

	/**
	 * A line is note-level content if it is indented with the same number of
	 * tabs as the parent, followed by two spaces (the note prefix).  Note
	 * content — including note checklists — must never be parsed as task items.
	 *
	 * Also checks for orphaned note content that was originally under a child
	 * item (parentTabs + 1 tabs + 2 spaces).
	 */
	isNoteLevel(line: string, parentTabs: number): boolean {
		if (!this.isMarkdownTask(line)) return false;
		const lineTabs = this.getNumTabs(line);
		if (lineTabs > parentTabs + 1) return false;
		for (let p = parentTabs; p <= parentTabs + 1; p++) {
			if (line.startsWith('\t'.repeat(p) + '  ')) return true;
		}
		return false;
	}

	getIndentation(lineText: string) {
		const match = lineText.match(/^([\s\t>]*)/);
		if (match) {
			return match[1];
		} else {
			return '';
		}
	}

	// Task priority from 0 (none) to 4 (urgent).
	getTaskPriority(lineText: string) {
		const dataviewPriority = getDataviewFieldValue(lineText, DATAVIEW_PRIORITY_FIELD);
		if (dataviewPriority) {
			const tickTickPriority = TICKTICK_PRIORITY_BY_DATAVIEW[dataviewPriority.toLowerCase()];
			if (tickTickPriority !== undefined) {
				return String(tickTickPriority);
			}
		}

		let priority = '0';
		const priorityMatch = lineText.match(REGEX.priorityRegex);
		if (priorityMatch !== null) {
			priority = this.parsePriority(priorityMatch[1]);
		}

		return priority;
	}


	//Determine the number of tab characters
	//log.debug(getNumTabs("\t\t- [x] This is a task with two tabs")); // 2

	//remove task indentation
	removeTaskIndentation(text: string): string {
		const regex = new RegExp(`^([ \\t]*)?- ${TASK_CHECKBOX_CAPTURE_SOURCE} `);
		return text.replace(regex, '- [$2] ');
	}

	//Judge whether line is a blank line
	isLineBlank(lineText: string) {
		return (REGEX.BLANK_LINE.test(lineText));
	}

	isMarkdownTask(str: string): boolean {
		if (str) {
			const forRealRegex = taskRegex;
			return forRealRegex.test(str);
		}
		return false;
	}

	addTickTickTag(str: string): string {
		str = (str + ` ${keywords.TickTick_TAG}`);
		return str;
	}

	getObsidianUrlFromFilepath(filepath: string) {
		// if (getSettings().debugMode) {
		// log.debug("Getting OBS path for: ", filepath)
		// }
		const url = encodeURI(`obsidian://open?vault=${this.app.vault.getName()}&file=${filepath}`);
		const obsidianUrl = `[${filepath}](${url})`;
		return (obsidianUrl);
	}

	addTickTickLink(linetext: string, taskId: string, projecId: string): string {
		let url = this.createURL(taskId, projecId);
		const regex = new RegExp(`${keywords.TickTick_TAG}`, 'gi');
		const link = ` [link](${url})`;
		return linetext.replace(regex, link + ' ' + '$&');
	}

	//Check whether TickTick link is included
	hasTickTickLink(lineText: string) {
		return (REGEX.TickTick_LINK.test(lineText));
	}

	//ticktick specific url
	createURL(newTaskId: string, projectId: string): string {
		let url = '';
		if (projectId) {
			url = `https://${getSettings().baseURL}/webapp/#p/${projectId}/tasks/${newTaskId}`;
		} else {
			url = `https://${getSettings().baseURL}/webapp/#q/all/tasks/${newTaskId}`;
		}
		return url;
	}

	translateTickTickToObsidian(ticktickPriority: number) {
		const mapping = priorityMapping.find((item) => item.ticktick === ticktickPriority);
		return mapping ? mapping.obsidian : null;
	}

	translateObsidianToTickTick(obsidianPriority: string | null): number | null {
		const mapping = priorityMapping.find((item) => item.obsidian === obsidianPriority);
		return mapping ? mapping.ticktick : null;
	}

	//Returns the Item WITHOUT task ID
	taskFromLine(line: string) {
		let matches = taskRegex.exec(line);
		if (!matches) {
			return null;
		}

		let checkBox = matches[3] || '';

		// Checklist items have no won't-do state in TickTick, so a cancelled
		// checkbox closes the item just like a done checkbox.
		//https://publish.obsidian.md/tasks/Getting+Started/Statuses
		const status = checklistItemStatusFromCheckboxCharacter(checkBox);
		let description = matches[4] || '';
		description = description.replace(taskIDRegex, '');
		let indent = matches[1] ? matches[1].length : 0;

		return {
			line,
			status,
			description,
			indent
		};
	}

	//                   with tag management.
	getAllTags() {
		// 	const tags = Object.keys(this.app.metadataCache.getTags())
		// 	tags.forEach(tag => log.debug(tag))
		// 	// foo.forEach(tag => log.debug(tag));
	}

	async getLineHash(resultLine: string) {
		try {
			return await sha256(resultLine);
		} catch (e) {
			log.error('Hashing error.', e);
		}
	}

	hasNote(task: ITask) {
		return ((task.content) && (task.content.length > 0));
	}

	hasDescription(task: ITask) {
		return ((task.desc) && (task.desc.length > 0));
	}

	hasItems(task: ITask): boolean {
		return ((task.items) && (task.items.length > 0));
	}

	//Note to future me: I wanted to get all the known tags in Obsidian to something clever

	areNotesChanged(newNoteString: string, oldNoteString: string) {
		// Check if arrays have different lengths
		// log.debug(newNoteString, oldNoteString);
		if (newNoteString.length !== oldNoteString.length) {
			return true;  // strings are different, save some time.
		}
		const newNote = newNoteString.split('\n');
		const oldNote = oldNoteString.split('\n');
		// Check if elements are different
		for (let i = 0; i < newNote.length; i++) {
			if (newNote[i] !== oldNote[i]) {
				return true;  // Arrays are different
			}
		}

		return false;  // Arrays are exactly the same
	}

	areItemsChanged(newItems: ITaskItem[], oldItems: ITaskItem[]) {
		if (newItems?.length != oldItems?.length) {
			return true;
		}
		newItems.sort((a, b) => a.id.localeCompare(b.id));
		oldItems.sort((a, b) => a.id.localeCompare(b.id));

		for (let i = 0; i < newItems.length; i++) {
			if ((newItems[i].id !== oldItems[i].id) ||
				(newItems[i].status !== oldItems[i].status) ||
				(newItems[i].title !== oldItems[i].title)) {
				return true;  // Arrays are different
			}
		}
		return false;

	}

	protected parsePriority(p: string): Priority {
		// const { prioritySymbols } = prioritySymbols;
		switch (p) {
			case prioritySymbols.Lowest:
				return Priority.None;
			case prioritySymbols.Low:
				return Priority.Low;
			case prioritySymbols.Medium:
				return Priority.Medium;
			case prioritySymbols.High:
			case prioritySymbols.Highest:
				return Priority.Highest;
			default:
				return Priority.None;
		}
	}

	private addItems(resultLine: string, items: ITaskItem[], numTabs: number): string {
		//TODO count indentations?
		items.forEach(item => {
			let completion = `- [${checkboxForChecklistItemStatus(item.status)}]`;
			// When Full Vault Sync is enabled, we can't tell the difference between items and subtasks
			// everything is a subtask
			// TODO: in the fullness of time, see if there's a way to differentiate.
			const tabs = '\t'.repeat(numTabs + 1);
			resultLine = `${resultLine} \n${tabs}${completion} ${item.title} `;
			resultLine = `${resultLine} %%${item.id}%%`;
		});
		// log("trace", resultLine)
		return resultLine;
	}

	private async addNote(resultLine: string, content: string, numbTabs: number, type: string, id: string, projectId: string) {
		//TODO figure out Note presentation
		//admonitions just don't work in indented tasks. Until I sort out the presentation, keep it simple until I
		//get all the functionality sorted out,
		// Matches the file link the plugin prepends to a task note when
		// fileLinksInTickTick is 'noteLink': [file](obsidian://open?vault=..&file=..)
		const linkRegex = new RegExp(`\\[.*\\]\\(obsidian://open\\?vault=[^)]*&file=[^)]*\\)`, 'giu');
		let noteLines: string[];

		if (content.length > 0) {
			noteLines = content.split('\n');
		} else {
			noteLines = [];
		}

		if (getSettings().taskLinksInObsidian === 'taskLink' && getSettings().fileLinksInTickTick == 'noteLink') {
			// The note's first line is normally the file link the plugin prepended
			// when the task was pushed to TickTick. Only drop it when it actually
			// is such a link; a task created in TickTick may have real note content
			// on its first line.
			if (noteLines.length > 0 && noteLines[0].trim().search(linkRegex) >= 0) {
				noteLines.splice(0, 1);
				if (noteLines.length === 0 || (noteLines.length === 1 && noteLines[0].trim().length === 0)) {
					//just the link. bail
					return resultLine;
				}
			}

		}
		const prefix = '\n' + '\t'.repeat(numbTabs) + '  ';
		// resultLine = `${resultLine}${prefix}=== start ${type} ${this.getTickTickId(resultLine)}`;
		// resultLine = `${resultLine}${prefix}`;
		const delimiter = getSettings().noteDelimiter;
		if (delimiter.length > 0) {
			resultLine = `${resultLine}${prefix}${delimiter}`;
		}
		if (getSettings().taskLinksInObsidian === 'noteLink') {
			const url = `[link](${this.createURL(id, projectId)})`;
			resultLine = `${resultLine}${prefix}${url}`;
		}
		if (noteLines.length > 0) {
			if (noteLines[noteLines.length - 1].length === 0) {
				//if last line is empty remove it so it don't look ugly in markdown
				noteLines.pop();
			}
		} else {
			noteLines = [];
		}


		noteLines.forEach(item => {
			if (item.search(linkRegex) < 0) {
				resultLine = `${resultLine}${prefix}${item}`;
			}
		});
		if (delimiter.length > 0) {
			resultLine = `${resultLine}${prefix}${delimiter}`;
		}
		// resultLine = `${resultLine}${prefix}=== end ${type}  ${this.getTickTickId(resultLine)}`;
		return resultLine;
	}

	//Returns the Item with task ID and all. taskFromLine returns the description WITHOUT the ID.
	private getItemFromLine(itemLine: string): ITaskItem {

		const matches = REGEX.ITEM_LINE.exec(itemLine);
		let item: ITaskItem = { id: '', title: '', status: 0 };
		if (matches) {

			const status = matches[1] ?? '';
			const text = matches[2] ?? '';
			const id = matches[3] ?? '';

			const itemStatus = checklistItemStatusFromCheckboxCharacter(status);

			item = {
				id, title: text, status: itemStatus
			};
		}
		return item;

	}

	private addPriorityToLine(resultLine: string, task: ITask) {
		if (normalizeTaskFormat(getSettings().taskFormat) === TASK_FORMAT.DATAVIEW) {
			const dataviewPriority = DATAVIEW_PRIORITY_BY_TICKTICK[task.priority];
			if (dataviewPriority) {
				resultLine = `${resultLine} ${formatDataviewField(DATAVIEW_PRIORITY_FIELD, dataviewPriority)}`;
			}
			return resultLine;
		}

		const priority = this.translateTickTickToObsidian(task.priority);
		if (priority != null) {
			// log.debug("task pri: ", task.priority, " emoji num: ", priority, priorityEmojis[priority])
			// log.debug("task pri: ", task.priority, " emoji num: ", priority)
			resultLine = `${resultLine} ${priority}`;
		}
		// else
		// {
		//     log.debug("task pri: ", task.priority, " undefined: ", priority)
		// }
		return resultLine;
	}


}
