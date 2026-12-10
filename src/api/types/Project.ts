export interface IProject {
	id: string;
	name: string;
	isOwner: boolean;
	color: string;
	inAll: boolean;
	sortOrder: number;
	sortType: string;
	userCount: number;
	etag: string;
	modifiedTime: string;
	// Archive status. TickTick reports this as 0/1, true/false or null
	// depending on the API version, so it has to be treated loosely.
	closed?: number | boolean | null;
	// Set only when un-archiving a list. The web client sends it alongside
	// closed:false on the restore update; archived updates leave it out.
	fromClosed?: boolean;
	muted: boolean;
	transferred: number;
	groupId: string;
	viewMode: string;
	notificationOptions: unknown;
	teamId: string;
	permission: unknown;
	kind: string;
	timeline: unknown;
	// Some endpoints flag a removed project instead of dropping it.
	deleted?: number | boolean;
}

/**
 * Response from POST /api/v2/project. TickTick returns the new list without
 * an etag; the etag arrives with the next batch/check response.
 */
export interface IProjectCreateResult {
	id: string;
	name: string;
	[key: string]: unknown;
}

/**
 * batch/project response. id2etag carries the new concurrency token per
 * project; id2error carries a per-project failure instead.
 */
export interface IProjectBatchResult {
	id2etag: Record<string, string>;
	id2error: Record<string, unknown>;
}

export interface ISections {
	id: number,
	projectId: number,
	name: string,
	sortOrder: number,
}

/**
 * projectGroups
 */
export interface IGroup {
	id: number,
	name: string
}
