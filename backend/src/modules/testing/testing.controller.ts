import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition, allowedCommands } from '../../common/state-machine.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';
import { insertIssue } from '../issue/issue.controller.js';
import { recomputeDeliveryStatus } from '../changeset/delivery-status.js';

export const testingRouter = Router();

const priorityEnum = z.enum(['low', 'medium', 'high', 'critical']);
const runStatusEnum = z.enum(['passed', 'failed', 'blocked', 'skipped']);

async function loadTask(db: pg.Pool | pg.PoolClient, id: string, forUpdate = false) {
  const row = (
    await db.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`, [id])
  ).rows[0];
  if (!row) throw Errors.notFound('任务', id);
  return row;
}

function toTestCase(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, taskId: r.task_id,
    requirementId: r.requirement_id ?? null, featureId: r.feature_id ?? null,
    acceptanceCriteriaId: r.acceptance_criteria_id ?? null,
    title: r.title, description: r.description ?? null, preconditions: r.preconditions ?? null,
    steps: r.steps_json ?? [], expectedResult: r.expected_result ?? null,
    priority: r.priority, isRequired: r.is_required, status: r.status, createdAt: r.created_at,
  };
}

function toTestRun(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, testCaseId: r.test_case_id, taskId: r.task_id,
    changesetId: r.changeset_id ?? null, status: r.status,
    actualResult: r.actual_result ?? null, failureReason: r.failure_reason ?? null,
    reproduceCommand: r.reproduce_command ?? null, environment: r.environment ?? null,
    logs: r.logs ?? null, executedAt: r.executed_at,
  };
}

testingRouter.post(
  '/tasks/:taskId/test-cases',
  h(async (req, res) => {
    requireScope(req.auth, 'test_case', 'create');
    const body = parseBody(
      z.object({
        title: z.string().min(1).max(300),
        description: z.string().optional(),
        preconditions: z.string().optional(),
        steps: z.array(z.string()).min(1),
        expectedResult: z.string().min(1),
        requirementId: z.string().uuid().optional(),
        featureId: z.string().uuid().optional(),
        acceptanceCriteriaId: z.string().optional(),
        priority: priorityEnum.default('medium'),
        isRequired: z.boolean().default(true),
      }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'test-case:create', () =>
      withTransaction(async (client) => {
        const task = await loadTask(client, pathParam(req, 'taskId'));
        await assertProjectRole(client, req.auth, task.project_id, 'write');
        const row = (
          await client.query(
            `INSERT INTO test_cases (project_id, task_id, requirement_id, feature_id, acceptance_criteria_id,
               title, description, preconditions, steps_json, expected_result, priority, is_required,
               created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
            [
              task.project_id, task.id, body.requirementId ?? null, body.featureId ?? null,
              body.acceptanceCriteriaId ?? null, body.title, body.description ?? null,
              body.preconditions ?? null, JSON.stringify(body.steps), body.expectedResult,
              body.priority, body.isRequired,
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        await writeTimeline(client, req.auth, {
          projectId: task.project_id,
          eventType: 'test_case.created',
          targetType: 'test_case',
          targetId: row.id,
          summary: `任务「${task.title}」创建测试用例「${body.title}」`,
          payload: { taskId: task.id, isRequired: body.isRequired, priority: body.priority },
        });
        return toTestCase(row);
      }),
    );
    res.status(201).json(result);
  }),
);

testingRouter.get(
  '/tasks/:taskId/test-cases',
  h(async (req, res) => {
    const task = await loadTask(getPool(), pathParam(req, 'taskId'));
    await assertProjectRole(getPool(), req.auth, task.project_id, 'read');
    const p = parsePagination(req);
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM test_cases WHERE task_id = $1`, [task.id])
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT * FROM test_cases WHERE task_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [task.id, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toTestCase), total, p));
  }),
);

testingRouter.post(
  '/tasks/:taskId/test-runs',
  h(async (req, res) => {
    requireScope(req.auth, 'test_run', 'create');
    const body = parseBody(
      z.object({
        testCaseId: z.string().uuid(),
        changesetId: z.string().uuid(),
        status: runStatusEnum,
        actualResult: z.string().optional(),
        failureReason: z.string().optional(),
        reproduceCommand: z.string().optional(),
        environment: z.string().optional(),
        logs: z.string().optional(),
        // failed/blocked 自动建 Issue 的严重级别
        severity: priorityEnum.default('high'),
      }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'test-run:create', () =>
      withTransaction(async (client) => {
        const task = await loadTask(client, pathParam(req, 'taskId'), true);
        await assertProjectRole(client, req.auth, task.project_id, 'write');
        const testCase = (
          await client.query(`SELECT * FROM test_cases WHERE id = $1 AND task_id = $2`, [body.testCaseId, task.id])
        ).rows[0];
        if (!testCase) throw Errors.notFound('测试用例', body.testCaseId);
        const cs = (
          await client.query(`SELECT * FROM changesets WHERE id = $1 AND task_id = $2`, [body.changesetId, task.id])
        ).rows[0];
        if (!cs) throw Errors.notFound('ChangeSet', body.changesetId);
        // 护栏：不得测试自己提交的 ChangeSet（同账户 / 同 Key / 同 Agent）
        if (
          cs.submitted_by_account_id === req.auth.accountId ||
          cs.submitted_by_api_key_id === req.auth.apiKeyId ||
          (cs.submitted_by_agent_id != null && cs.submitted_by_agent_id === req.auth.agentId)
        ) {
          throw Errors.selfReviewForbidden();
        }
        const run = (
          await client.query(
            `INSERT INTO test_runs (project_id, test_case_id, task_id, changeset_id, status,
               actual_result, failure_reason, reproduce_command, environment, logs,
               executed_by_account_id, executed_by_api_key_id, executed_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
            [
              task.project_id, testCase.id, task.id, cs.id, body.status,
              body.actualResult ?? null, body.failureReason ?? null, body.reproduceCommand ?? null,
              body.environment ?? null, body.logs ?? null,
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        const eventType =
          body.status === 'passed' ? 'test_run.passed' : body.status === 'failed' ? 'test_run.failed' : 'test_run.submitted';
        await writeTimeline(client, req.auth, {
          projectId: task.project_id,
          eventType,
          targetType: 'test_run',
          targetId: run.id,
          summary: `测试用例「${testCase.title}」执行 ${body.status}`,
          payload: { taskId: task.id, testCaseId: testCase.id, changesetId: cs.id, status: body.status },
        });

        let issueId: string | null = null;
        if (body.status === 'failed' || body.status === 'blocked') {
          // 失败/被阻塞 → 自动创建 Issue（07 §8.1），负责人默认任务当前 assignee
          const issue = await insertIssue(client, req.auth, {
            projectId: task.project_id,
            title: `测试失败：${testCase.title}`,
            description: body.failureReason ?? body.actualResult ?? null,
            sourceType: 'test_run',
            sourceId: run.id,
            severity: body.severity,
            ownerAccountId: task.assignee_account_id,
            ownerAgentId: task.assignee_agent_id,
            links: [
              { targetType: 'task', targetId: task.id },
              { targetType: 'changeset', targetId: cs.id },
            ],
          });
          issueId = issue.id as string;
        }

        let taskStatus: string = task.status;
        if (body.status === 'blocked' && allowedCommands('task', task.status).includes('block')) {
          // blocked：任务进入 blocked 并记录 previous_status（07 §8.1）
          const target = assertTransition('task', task.status, 'block');
          await client.query(
            `UPDATE tasks SET status = $2, previous_status = $3, updated_at = now() WHERE id = $1`,
            [task.id, target, task.status],
          );
          await writeTimeline(client, req.auth, {
            projectId: task.project_id,
            eventType: 'task.blocked',
            targetType: 'task',
            targetId: task.id,
            summary: `任务「${task.title}」因测试被阻塞进入 blocked`,
            payload: { fromStatus: task.status, toStatus: target, testRunId: run.id },
          });
          await recomputeUpstreamStatus(client, req.auth, { taskId: task.id });
          taskStatus = target;
        } else {
          // failed/passed/skipped：按 07 §8 重算展示状态
          const updated = await recomputeDeliveryStatus(client, req.auth, task.id);
          taskStatus = (updated?.status as string) ?? task.status;
        }
        return { ...toTestRun(run), issueId, taskStatus };
      }),
    );
    res.status(201).json(result);
  }),
);

testingRouter.get(
  '/tasks/:taskId/test-runs',
  h(async (req, res) => {
    const task = await loadTask(getPool(), pathParam(req, 'taskId'));
    await assertProjectRole(getPool(), req.auth, task.project_id, 'read');
    const p = parsePagination(req);
    const params: unknown[] = [task.id];
    let where = `task_id = $1`;
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    if (status) {
      params.push(status);
      where += ` AND status = $${params.length}`;
    }
    const changesetId = typeof req.query.changesetId === 'string' ? req.query.changesetId : null;
    if (changesetId) {
      params.push(changesetId);
      where += ` AND changeset_id = $${params.length}`;
    }
    const total = (await getPool().query(`SELECT count(*)::int AS n FROM test_runs WHERE ${where}`, params)).rows[0].n;
    const rows = await getPool().query(
      `SELECT * FROM test_runs WHERE ${where} ORDER BY executed_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toTestRun), total, p));
  }),
);

testingRouter.post(
  '/test-runs/:testRunId/evidences',
  h(async (req, res) => {
    requireScope(req.auth, 'test_run', 'update');
    const body = parseBody(
      z.object({
        evidenceType: z.enum(['log', 'screenshot', 'file', 'url']),
        uri: z.string().optional(),
        contentText: z.string().optional(),
        metadata: z.record(z.unknown()).default({}),
      }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'test-evidence:create', () =>
      withTransaction(async (client) => {
        const run = (
          await client.query(`SELECT * FROM test_runs WHERE id = $1`, [pathParam(req, 'testRunId')])
        ).rows[0];
        if (!run) throw Errors.notFound('测试执行', pathParam(req, 'testRunId'));
        await assertProjectRole(client, req.auth, run.project_id, 'write');
        const row = (
          await client.query(
            `INSERT INTO test_evidences (test_run_id, evidence_type, uri, content_text, metadata)
             VALUES ($1,$2,$3,$4,$5) RETURNING *`,
            [run.id, body.evidenceType, body.uri ?? null, body.contentText ?? null, JSON.stringify(body.metadata)],
          )
        ).rows[0];
        await writeTimeline(client, req.auth, {
          projectId: run.project_id,
          eventType: 'test_evidence.attached',
          targetType: 'test_run',
          targetId: run.id,
          summary: `测试执行附加证据（${body.evidenceType}）`,
          payload: { evidenceId: row.id, evidenceType: body.evidenceType },
        });
        return {
          id: row.id, testRunId: row.test_run_id, evidenceType: row.evidence_type,
          uri: row.uri ?? null, contentText: row.content_text ?? null,
          metadata: row.metadata ?? {}, createdAt: row.created_at,
        };
      }),
    );
    res.status(201).json(result);
  }),
);
