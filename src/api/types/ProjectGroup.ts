export type { IProjectGroup };

interface IProjectGroup {
	id: string;
	etag: string;
	name: string;
	showAll: boolean;
	sortOrder: number;
	viewMode: string;
	deleted: number;
	userId: number;
	sortType: string;
	teamId: string;
	timeline: unknown;
}

/**
 * Result of creating a project group (a TickTick folder). The web client
 * generates the id itself and sends it in batch/projectGroup; the response only
 * carries the new etag for that id.
 */
export interface IProjectGroupCreateResult {
	id: string;
	name: string;
	etag?: string;
}
