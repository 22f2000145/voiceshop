export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra?: Record<string, unknown>,
    public retryable = false,
  ) {
    super(message);
  }
}

export const E = {
  unauthorized: () => new AppError(401, 'UNAUTHORIZED', 'Please sign in again.'),
  forbidden: (msg = 'You are not allowed to do this.') => new AppError(403, 'FORBIDDEN', msg),
  approval: () => new AppError(403, 'OWNER_APPROVAL_REQUIRED', 'Owner PIN is needed for this.'),
  notFound: (what = 'Record') => new AppError(404, 'NOT_FOUND', `${what} not found.`),
  conflict: (code: string, msg: string, extra?: Record<string, unknown>) => new AppError(409, code, msg, extra),
  bad: (code: string, msg: string, extra?: Record<string, unknown>) => new AppError(400, code, msg, extra),
  rate: (retryAfterS: number) => new AppError(429, 'RATE_LIMITED', 'Too many attempts. Please wait and try again.', { retry_after_s: retryAfterS }, true),
};

/** True when a Postgres unique index (by name) rejected the write. */
export function isUniqueViolation(e: unknown, index: string) {
  return typeof e === 'object' && e !== null && (e as any).code === '23505' && String((e as any).constraint) === index;
}
