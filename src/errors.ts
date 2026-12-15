export class ApiError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 500 | 502 | 503;
  readonly retryAfter?: number;

  constructor(status: ApiError["status"], message: string, options: { retryAfter?: number } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter;
  }
}

export const badRequest = (message: string) => new ApiError(400, message);
export const unauthorized = (message: string) => new ApiError(401, message);
export const forbidden = (message: string) => new ApiError(403, message);
export const notFound = (message: string) => new ApiError(404, message);
export const conflict = (message: string) => new ApiError(409, message);
export const unavailable = (message: string) => new ApiError(503, message);
