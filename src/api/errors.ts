/**
 * Error body returned by the TickTick v2 API when a request fails, for
 * example when an account has reached its list limit:
 *
 * ```json
 * {
 *   "errorId": "e0w9rvg4@tw10",
 *   "errorCode": "exceed_quota",
 *   "errorMessage": "exceed_quota",
 *   "data": null
 * }
 * ```
 */
export interface ITickTickErrorPayload {
	errorId?: string;
	errorCode?: string;
	errorMessage?: string;
	data?: unknown;
}

export interface TickTickApiErrorOptions {
	code?: string;
	statusCode?: number;
	errorId?: string;
	payload?: unknown;
}

/**
 * Normalized error for a failed TickTick request. `code` carries the
 * machine-readable `errorCode` (for example `exceed_quota`) so callers can
 * explain the failure to the user instead of only showing a generic message.
 */
export class TickTickApiError extends Error {
	readonly code?: string;
	readonly statusCode?: number;
	readonly errorId?: string;
	readonly payload?: unknown;

	constructor(message: string, options: TickTickApiErrorOptions = {}) {
		super(message);
		this.name = 'TickTickApiError';
		this.code = options.code;
		this.statusCode = options.statusCode;
		this.errorId = options.errorId;
		this.payload = options.payload;
	}
}
