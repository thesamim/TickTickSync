import type { ITag } from '@/api/types/Tag';
import { db } from '@/db/dexie';
import log from '@/utils/logger';

export class TagService {
	private nameToLabel: Map<string, string> = new Map();
	private labelLookup: Map<string, string> = new Map();
	private nameToParent: Map<string, string | null> = new Map();

	async loadFromDb(): Promise<void> {
		try {
			const localTags = await db.tags.toArray();
			this.buildMaps(localTags.map(lt => lt.tag));
		} catch (error) {
			log.error('TagService: error loading from DB', error);
		}
	}

	async saveTags(tags: ITag[]): Promise<void> {
		try {
			await db.tags.clear();
			if (tags.length > 0) {
				await db.tags.bulkPut(tags.map(tag => ({ name: tag.name, tag })));
			}
			this.buildMaps(tags);
		} catch (error) {
			log.error('TagService: error saving tags', error);
		}
	}

	getName(input: string): string | undefined {
		if (!input) return undefined;
		const key = this.normalize(input);
		return this.labelLookup.get(key);
	}

	getLabel(name: string): string | undefined {
		if (!name) return undefined;
		return this.nameToLabel.get(name);
	}

	getParent(name: string): string | null | undefined {
		return this.nameToParent.get(name);
	}

	resolveToName(input: string): string {
		const found = this.getName(input);
		if (found) return found;
		return input.toLowerCase().replace(/[/\s]+/g, '-').replace(/-+/g, '-');
	}

	resolveToLabel(name: string): string {
		const found = this.getLabel(name);
		if (found) return found;
		return name;
	}

	/**
	 * Returns the full hierarchical label (e.g. "Work/Meeting") if the tag
	 * has a parent cached. Converts - to / in the child label for backward
	 * compat with old flattened tags, but only when the vault does not have a
	 * hyphenated nested tag with that exact label (so genuinely hyphenated
	 * nested tags like `#wontDo/touch-every-thing` survive the round trip).
	 * Returns null if the tag has no parent (caller should fall back to old
	 * -→/ conversion).
	 */
	resolveHierarchicalLabel(name: string, vaultTags?: Record<string, number>): string | null {
		const parent = this.nameToParent.get(name);
		if (!parent) return null;
		let childLabel = this.nameToLabel.get(name);
		const parentLabel = this.nameToLabel.get(parent) ?? parent;
		if (!childLabel) return null;
		if (childLabel.includes('-')) {
			const slashChild = childLabel.replace(/-/g, '/');
			let convertDashes = !vaultTags;
			if (vaultTags) {
				const hyphenatedKey = `${parentLabel}/${childLabel}`.toLowerCase();
				const slashedKey = `${parentLabel}/${slashChild}`.toLowerCase();
				const keys = Object.keys(vaultTags).map(k => k.toLowerCase());
				convertDashes = keys.includes(slashedKey) && !keys.includes(hyphenatedKey);
			}
			if (convertDashes) {
				childLabel = slashChild;
			}
		}
		return parentLabel + '/' + childLabel;
	}

	/**
	 * Resolve a child tag name for an explicit hierarchy (parent/child).
	 * Prefers an existing tag with the same label that is already under the
	 * intended parent. If a same-named tag exists under a different parent (or
	 * as a top-level tag), returns a disambiguated name so we don't collapse a
	 * nested tag onto an unrelated existing tag.
	 */
	resolveChildNameForParent(childLabel: string, preferredChildName: string, parentName: string): { name: string; known: boolean } {
		const normalizedChild = this.normalize(childLabel);

		// Exact preferred name already belongs to this parent.
		if (this.nameToParent.get(preferredChildName) === parentName && this.nameToLabel.has(preferredChildName)) {
			return { name: preferredChildName, known: true };
		}

		// Any known tag with the same normalized label already under this parent.
		for (const [name, label] of this.nameToLabel.entries()) {
			if (this.normalize(label) === normalizedChild && this.nameToParent.get(name) === parentName) {
				return { name, known: true };
			}
		}

		// Preferred name is free.
		if (!this.nameToLabel.has(preferredChildName) && !this.nameToParent.has(preferredChildName)) {
			return { name: preferredChildName, known: false };
		}

		// Preferred name exists but belongs to a different parent/context; disambiguate.
		const disambiguated = `${parentName}-${preferredChildName}`.toLowerCase().replace(/[/\s]+/g, '-').replace(/-+/g, '-');
		if (this.nameToParent.get(disambiguated) === parentName && this.nameToLabel.has(disambiguated)) {
			return { name: disambiguated, known: true };
		}
		if (!this.nameToLabel.has(disambiguated) && !this.nameToParent.has(disambiguated)) {
			return { name: disambiguated, known: false };
		}

		// Fallback: deterministic suffix from parent to avoid collisions.
		let candidate = disambiguated;
		let i = 2;
		while (this.nameToLabel.has(candidate) && this.nameToParent.get(candidate) !== parentName) {
			candidate = `${disambiguated}-${i++}`;
		}
		const known = this.nameToParent.get(candidate) === parentName && this.nameToLabel.has(candidate);
		return { name: candidate, known };
	}

	/**
	 * Resolve a top-level (flat) tag name for an Obsidian tag with no `/`.
	 * A flat `#deep` is a different TickTick tag from a nested `#parent/deep`
	 * even when they share a label, so this never resolves onto a child tag.
	 * Returns `known: false` with a free name when a new top-level tag must be
	 * created.
	 */
	resolveTopLevelName(label: string, preferredName: string): { name: string; known: boolean } {
		const normalized = this.normalize(label);

		// Prefer an exact top-level match on the preferred name.
		if (this.nameToParent.get(preferredName) == null && this.nameToLabel.has(preferredName)) {
			return { name: preferredName, known: true };
		}

		// Any existing top-level tag with the same normalized label.
		for (const [name, existingLabel] of this.nameToLabel.entries()) {
			if (this.normalize(existingLabel) === normalized && this.nameToParent.get(name) == null) {
				return { name, known: true };
			}
		}

		// Preferred name is free.
		if (!this.nameToLabel.has(preferredName) && !this.nameToParent.has(preferredName)) {
			return { name: preferredName, known: false };
		}

		// Preferred name is taken (e.g. by a child tag with the same label).
		// TickTick names are unique across all tags, so pick a free suffix.
		let candidate = preferredName;
		let i = 2;
		while (this.nameToLabel.has(candidate) || this.nameToParent.has(candidate)) {
			candidate = `${preferredName}-${i++}`;
		}
		return { name: candidate, known: false };
	}

	isKnownTag(input: string): boolean {
		return this.getName(input) !== undefined;
	}

	async addTag(name: string, label: string, parent: string | null = null): Promise<void> {
		this.nameToLabel.set(name, label);
		this.nameToParent.set(name, parent);
		const key = this.normalize(label);
		if (!this.labelLookup.has(key)) {
			this.labelLookup.set(key, name);
		}
		try {
			await db.tags.put({ name, tag: { name, label, parent, sortOrder: 0, sortType: '', color: '', etag: '' } });
		} catch (error) {
			log.error('TagService: error persisting tag', error);
		}
	}

	private normalize(s: string): string {
		return s.toLowerCase().replace(/[-_\s/]+/g, '-');
	}

	private buildMaps(tags: ITag[]): void {
		this.nameToLabel.clear();
		this.labelLookup.clear();
		this.nameToParent.clear();
		for (const tag of tags) {
			this.nameToLabel.set(tag.name, tag.label);
			this.nameToParent.set(tag.name, tag.parent ?? null);
			const key = this.normalize(tag.label);
			if (!this.labelLookup.has(key)) {
				this.labelLookup.set(key, tag.name);
			}
		}
	}
}
