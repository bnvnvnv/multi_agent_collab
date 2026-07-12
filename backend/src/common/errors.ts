/** 统一错误结构（编码规范 §4）：{ code, message, details }，错误码 UPPER_SNAKE_CASE 且稳定。 */
export class AppError extends Error {
  constructor(
    public readonly code: string,
    public readonly httpStatus: number,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const Errors = {
  validation: (message: string, details?: Record<string, unknown>) =>
    new AppError('VALIDATION_ERROR', 400, message, details),
  unauthorized: (message = '缺少或无效的 API Key') => new AppError('UNAUTHORIZED', 401, message),
  forbidden: (message = '无权执行该操作', details?: Record<string, unknown>) =>
    new AppError('FORBIDDEN', 403, message, details),
  notFound: (resource: string, id?: string) =>
    new AppError('NOT_FOUND', 404, `${resource} 不存在`, id ? { id } : {}),
  versionConflict: (expected: number, actual: number) =>
    new AppError('VERSION_CONFLICT', 409, '版本冲突，请拉取最新版本后重试', { expected, actual }),
  invalidState: (message: string, details?: Record<string, unknown>) =>
    new AppError('INVALID_STATE', 409, message, details),
  taskAlreadyClaimed: (taskId: string) =>
    new AppError('TASK_ALREADY_CLAIMED', 409, '任务已被其他 Agent 领取', { taskId }),
  leaseExpired: (taskId: string) =>
    new AppError('LEASE_EXPIRED', 409, '任务租约已过期，请重新领取', { taskId }),
  workAssignmentLeaseExpired: (assignmentId: string) =>
    new AppError('WORK_ASSIGNMENT_LEASE_EXPIRED', 409, '工作占用已过期，请重新领取', { assignmentId }),
  contextStale: (taskId: string) =>
    new AppError('CONTEXT_STALE', 409, '任务上下文已过期，请重新获取 Context Package 并确认', { taskId }),
  selfReviewForbidden: () =>
    new AppError('SELF_REVIEW_FORBIDDEN', 403, '不得测试、评审或批准自己提交的内容'),
  environmentNotAvailable: () =>
    new AppError('ENVIRONMENT_NOT_AVAILABLE', 409, '没有可用的测试环境'),
  environmentLeaseExpired: (environmentId: string) =>
    new AppError('ENVIRONMENT_LEASE_EXPIRED', 409, '测试环境租约已过期', { environmentId }),
  credentialsAlreadyIssued: (environmentId: string) =>
    new AppError('CREDENTIALS_ALREADY_ISSUED', 409, '本租约周期内凭证已获取过，不能再次获取', {
      environmentId,
    }),
  capabilityNotConfigured: (
    capability: string,
    details?: Record<string, unknown>,
  ) =>
    new AppError('CAPABILITY_NOT_CONFIGURED', 501, '服务端未配置可执行该操作的真实能力', {
      capability,
      ...details,
    }),
  idempotencyKeyRequired: () =>
    new AppError('IDEMPOTENCY_KEY_REQUIRED', 428, 'POST 请求必须提供 Idempotency-Key'),
  rateLimited: (decision: { limit: number; remaining: number; resetAt: string; retryAfter: number }) =>
    new AppError('RATE_LIMITED', 429, '请求过于频繁，请稍后重试', {
      limit: decision.limit,
      remaining: decision.remaining,
      resetAt: decision.resetAt,
      retryAfter: decision.retryAfter,
    }),
  trustedExecutionEvidenceRequired: (details: Record<string, unknown>) =>
    new AppError(
      'TRUSTED_EXECUTION_EVIDENCE_REQUIRED',
      409,
      'high/critical Issue 必须补充未撤销的 Trusted Runner 复验证据',
      details,
    ),
  serverConfiguration: (message: string, details?: Record<string, unknown>) =>
    new AppError('SERVER_CONFIGURATION_ERROR', 503, message, details),
  conflict: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(code, 409, message, details),
};
