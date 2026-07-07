import { Router } from 'express';
import { z } from 'zod';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';
import { detectConflicts } from '../conflict/conflict.controller.js';
import type pg from 'pg';

export const splittingRouter = Router();

/**
 * 任务拆分建议引擎（09_TASK_SPLITTING_DESIGN v0.2）：纯规则引擎，无 LLM。
 * 拆分建议 / 复杂度评估 / 优先级公式（v0.2 归一化版）/ 依赖图 / 拆分质量检查 / 任务模板。
 */

const impactAreaSchema = z.object({
  areaType: z.enum(['api', 'class', 'table', 'page', 'job', 'config', 'path']),
  areaKey: z.string().min(1),
  changeType: z.enum(['create', 'modify', 'delete', 'read']).default('modify'),
  description: z.string().optional(),
});
type ImpactAreaInput = z.infer<typeof impactAreaSchema>;

// ---------- 1. 拆分建议（09 §2） ----------

interface TaskDraft {
  taskName: string;
  description: string;
  goal: string;
  boundary: { inScope: string[]; outOfScope: string[] };
  completionCriteria: string[];
  estimatedComplexity: 'simple' | 'medium' | 'complex';
  estimatedHours: number;
  impactAreas: ImpactAreaInput[];
  /** 依赖的其他任务草案名称（OpenAPI TaskDraft.dependencies；prompt 别名 suggestedDependencies）。 */
  dependencies: string[];
  suggestedDependencies: string[];
  reasoning: string;
}

const DEFAULT_CRITERIA = ['实现代码通过全部关联测试用例', '通过代码评审'];

function makeDraft(input: {
  taskName: string; description: string; inScope: string[]; outOfScope: string[];
  complexity: TaskDraft['estimatedComplexity']; hours: number;
  impactAreas: ImpactAreaInput[]; dependencies?: string[]; reasoning: string;
}): TaskDraft {
  return {
    taskName: input.taskName,
    description: input.description,
    goal: input.description,
    boundary: { inScope: input.inScope, outOfScope: input.outOfScope },
    completionCriteria: DEFAULT_CRITERIA,
    estimatedComplexity: input.complexity,
    estimatedHours: input.hours,
    impactAreas: input.impactAreas,
    dependencies: input.dependencies ?? [],
    suggestedDependencies: input.dependencies ?? [],
    reasoning: input.reasoning,
  };
}

/** 契约类型 → 任务草案（09 §2.1 通用拆分规则）。 */
function draftFromContract(c: Record<string, unknown>): TaskDraft {
  const name = c.name as string;
  const schema = (c.schema_json ?? {}) as Record<string, unknown>;
  switch (c.contract_type) {
    case 'api': {
      const areaKey = schema.method && schema.path ? `${schema.method}:${schema.path}` : name;
      return makeDraft({
        taskName: `实现接口「${name}」`,
        description: `按契约「${name}」实现 API 接口，包括参数校验、业务逻辑与错误处理`,
        inScope: [`${name} 接口实现`], outOfScope: ['契约之外的接口改动', '前端页面'],
        complexity: 'medium', hours: 6,
        impactAreas: [{ areaType: 'api', areaKey, changeType: 'create' }],
        reasoning: 'api 契约 → 独立接口任务',
      });
    }
    case 'data':
      return makeDraft({
        taskName: `实现表结构「${name}」`,
        description: `按数据契约「${name}」创建/变更表结构与迁移脚本`,
        inScope: [`${name} 表结构与迁移脚本`], outOfScope: ['业务逻辑改造'],
        complexity: 'simple', hours: 3,
        impactAreas: [{ areaType: 'table', areaKey: name, changeType: 'create' }],
        reasoning: 'data 契约 → 表结构/迁移任务',
      });
    case 'page':
      return makeDraft({
        taskName: `实现页面「${name}」`,
        description: `按页面契约「${name}」实现页面组件与交互`,
        inScope: [`${name} 页面组件`], outOfScope: ['后端接口实现'],
        complexity: 'medium', hours: 6,
        impactAreas: [{ areaType: 'page', areaKey: name, changeType: 'create' }],
        reasoning: 'page 契约 → 页面任务',
      });
    case 'job':
      return makeDraft({
        taskName: `实现定时任务「${name}」`,
        description: `按 Job 契约「${name}」实现定时任务与调度配置`,
        inScope: [`${name} 定时任务`], outOfScope: ['在线接口改动'],
        complexity: 'simple', hours: 4,
        impactAreas: [{ areaType: 'job', areaKey: name, changeType: 'create' }],
        reasoning: 'job 契约 → 定时任务',
      });
    default: // integration
      return makeDraft({
        taskName: `实现联调「${name}」`,
        description: `按集成契约「${name}」实现外部系统对接与联调验证`,
        inScope: [`${name} 集成客户端与配置`], outOfScope: ['对方系统内部实现'],
        complexity: 'medium', hours: 6,
        impactAreas: [
          { areaType: 'class', areaKey: `${name}Client`, changeType: 'create' },
          { areaType: 'config', areaKey: 'application.yml', changeType: 'modify' },
        ],
        reasoning: 'integration 契约 → 联调任务',
      });
  }
}

/** structured_json 中的 impact 信息 → 草案（apis/tables/pages/jobs 数组，元素可为字符串或对象）。 */
function draftsFromStructured(structured: Record<string, unknown>): { drafts: TaskDraft[]; strategy: string } | null {
  const pick = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.map((x) =>
          typeof x === 'string'
            ? x
            : `${(x as Record<string, unknown>).method ?? ''}${(x as Record<string, unknown>).method ? ':' : ''}${
                (x as Record<string, unknown>).path ?? (x as Record<string, unknown>).name ?? ''
              }`,
        ).filter(Boolean)
      : [];
  const apis = pick(structured.apis);
  const tables = pick(structured.tables);
  const pages = pick(structured.pages);
  const jobs = pick(structured.jobs);
  if (!apis.length && !tables.length && !pages.length && !jobs.length) return null;
  const drafts: TaskDraft[] = [];
  for (const t of tables) {
    drafts.push(makeDraft({
      taskName: `实现表结构「${t}」`, description: `创建/变更表 ${t} 结构与迁移脚本`,
      inScope: [`${t} 表结构与迁移脚本`], outOfScope: ['业务逻辑改造'],
      complexity: 'simple', hours: 3,
      impactAreas: [{ areaType: 'table', areaKey: t, changeType: 'create' }],
      reasoning: '设计结构化数据 tables → 表结构任务',
    }));
  }
  for (const a of apis) {
    drafts.push(makeDraft({
      taskName: `实现接口「${a}」`, description: `实现 ${a} 接口，包括参数校验与业务逻辑`,
      inScope: [`${a} 接口实现`], outOfScope: ['其他接口', '前端页面'],
      complexity: 'medium', hours: 6,
      impactAreas: [{ areaType: 'api', areaKey: a, changeType: 'create' }],
      dependencies: tables.map((t) => `实现表结构「${t}」`),
      reasoning: '设计结构化数据 apis → 接口任务（依赖表结构任务）',
    }));
  }
  for (const p of pages) {
    drafts.push(makeDraft({
      taskName: `实现页面「${p}」`, description: `实现页面 ${p} 组件与交互`,
      inScope: [`${p} 页面组件`], outOfScope: ['后端接口实现'],
      complexity: 'medium', hours: 6,
      impactAreas: [{ areaType: 'page', areaKey: p, changeType: 'create' }],
      dependencies: apis.map((a) => `实现接口「${a}」`),
      reasoning: '设计结构化数据 pages → 页面任务（依赖接口任务）',
    }));
  }
  for (const j of jobs) {
    drafts.push(makeDraft({
      taskName: `实现定时任务「${j}」`, description: `实现定时任务 ${j} 与调度配置`,
      inScope: [`${j} 定时任务`], outOfScope: ['在线接口改动'],
      complexity: 'simple', hours: 4,
      impactAreas: [{ areaType: 'job', areaKey: j, changeType: 'create' }],
      reasoning: '设计结构化数据 jobs → 定时任务',
    }));
  }
  const strategy = apis.length ? 'by_api' : tables.length ? 'by_data' : pages.length ? 'by_page' : 'by_layer';
  return { drafts, strategy };
}

splittingRouter.post(
  '/design-docs/:designDocId/suggest-split',
  h(async (req, res) => {
    const body = parseBody(
      z.object({
        strategy: z.enum(['auto', 'by_api', 'by_data', 'by_page', 'by_layer', 'by_feature']).default('auto'),
        maxTaskComplexity: z.enum(['simple', 'medium', 'complex']).optional(),
        preferParallel: z.boolean().default(true),
      }),
      req.body ?? {},
    );
    const design = (
      await getPool().query(`SELECT * FROM design_docs WHERE id = $1 AND deleted_at IS NULL`, [
        pathParam(req, 'designDocId'),
      ])
    ).rows[0];
    if (!design) throw Errors.notFound('设计文档', pathParam(req, 'designDocId'));
    await assertProjectRole(getPool(), req.auth, design.project_id, 'read');

    // 优先读 structured_json 的 impact 信息；无结构化数据则按契约类型生成通用拆分
    let strategy: string;
    let drafts: TaskDraft[];
    const fromStructured = draftsFromStructured((design.structured_json ?? {}) as Record<string, unknown>);
    if (fromStructured) {
      drafts = fromStructured.drafts;
      strategy = fromStructured.strategy;
    } else {
      const contracts = (
        await getPool().query(
          `SELECT * FROM contracts WHERE design_doc_id = $1 AND deleted_at IS NULL AND status <> 'deprecated'
           ORDER BY created_at`,
          [design.id],
        )
      ).rows;
      drafts = contracts.map(draftFromContract);
      // data 契约是其他任务的前置（迁移先行）
      const dataNames = drafts.filter((d) => d.impactAreas.some((a) => a.areaType === 'table')).map((d) => d.taskName);
      for (const d of drafts) {
        if (!d.impactAreas.some((a) => a.areaType === 'table') && dataNames.length) {
          d.dependencies = dataNames;
          d.suggestedDependencies = dataNames;
        }
      }
      strategy = contracts.some((c) => c.contract_type === 'api') ? 'by_api'
        : contracts.some((c) => c.contract_type === 'data') ? 'by_data'
        : 'by_feature';
      if (!drafts.length) {
        drafts = [
          makeDraft({
            taskName: `实现「${design.title}」`,
            description: `按设计文档「${design.title}」完成功能实现`,
            inScope: [`${design.title} 功能实现`], outOfScope: ['设计文档之外的改动'],
            complexity: 'medium', hours: 8,
            impactAreas: [{ areaType: 'path', areaKey: 'src/*', changeType: 'modify' }],
            reasoning: '设计文档无结构化数据与契约，退化为单一实现任务',
          }),
        ];
        strategy = 'by_feature';
      }
    }
    // 外加测试任务（依赖全部实现任务）
    const implNames = drafts.map((d) => d.taskName);
    drafts.push(makeDraft({
      taskName: `测试「${design.title}」`,
      description: `为设计「${design.title}」的全部实现任务编写并执行测试用例`,
      inScope: ['测试用例设计与执行', '失败问题记录'], outOfScope: ['功能实现代码'],
      complexity: 'simple', hours: 4,
      impactAreas: [{ areaType: 'path', areaKey: 'tests/*', changeType: 'create' }],
      dependencies: implNames,
      reasoning: '实现任务之外附加统一测试任务',
    }));

    res.json({
      designDocId: design.id,
      designVersion: design.version,
      strategies: [
        {
          strategy,
          confidence: fromStructured ? 0.9 : 0.8,
          taskCount: drafts.length,
          parallelizable: body.preferParallel && drafts.filter((d) => !d.dependencies.length).length > 1,
          suggestions: drafts,
        },
      ],
      recommended: strategy,
    });
  }),
);

// ---------- 2. 复杂度评估（09 §3；档位对齐 002 迁移 estimated_complexity 枚举） ----------

splittingRouter.post(
  '/tasks/assess-complexity',
  h(async (req, res) => {
    const body = parseBody(
      z.object({
        description: z.string().default(''),
        impactAreas: z.array(impactAreaSchema).default([]),
        estimatedHours: z.number().nonnegative().optional(),
        designDocId: z.string().uuid().optional(),
      }),
      req.body ?? {},
    );
    const count = (type: string) => body.impactAreas.filter((a) => a.areaType === type).length;
    const apiCount = count('api');
    const tableCount = count('table');
    const pageCount = count('page');
    const classCount = count('class');
    const integrationCount = count('job') + count('config');
    // 业务规则数：从描述里数并发/事务/校验等关键词（纯规则，无 LLM）
    const ruleKeywords = ['并发', '事务', '校验', '幂等', '重试', '超时', '回滚', '分布式', '一致性'];
    const businessRuleCount = ruleKeywords.filter((k) => body.description.includes(k)).length;
    const derivedHours =
      apiCount * 4 + tableCount * 2 + pageCount * 4 + classCount * 2 + integrationCount * 6 + businessRuleCount * 1;
    const estimatedHours = body.estimatedHours ?? (derivedHours || 2);
    const score = Math.min(
      100,
      Math.round(
        apiCount * 15 + tableCount * 12 + pageCount * 10 + classCount * 8 + integrationCount * 18 +
          businessRuleCount * 5 + Math.min(30, estimatedHours * 1.5),
      ),
    );
    const overall =
      score < 15 ? 'trivial' : score < 30 ? 'small' : score < 60 ? 'medium' : score < 80 ? 'large' : 'epic';
    const risks: string[] = [];
    if (tableCount > 0) risks.push('涉及表结构变更，注意迁移顺序与回滚');
    if (tableCount > 1) risks.push('多表关联，注意事务一致性');
    if (integrationCount > 0) risks.push('涉及外部集成，外部依赖不可控');
    if (businessRuleCount > 0) risks.push(`描述包含 ${businessRuleCount} 类复杂业务规则关键词`);
    if (overall === 'epic') risks.push('复杂度过高，建议进一步拆分，不建议单个 Agent 完成');

    res.json({
      overall,
      score,
      dimensions: {
        codeLines: Math.round(estimatedHours * 40),
        apiCount,
        tableCount,
        integrationCount,
        businessRuleCount,
        testCaseCount: Math.max(2, apiCount * 3 + tableCount * 2 + pageCount * 2),
      },
      estimatedHours,
      recommendedAgentType: overall === 'epic' ? 'specialist' : overall === 'trivial' || overall === 'small' ? 'junior' : 'senior',
      risks,
    });
  }),
);

// ---------- 3. 优先级公式（09 §4.2 v0.2 归一化版，权重和为 1） ----------

interface PriorityFactors {
  businessValue: number;
  urgency: number;
  riskLevel: number;
  blockingOthers: boolean;
  dependencyCount: number;
  estimatedCost: number;
}

/** 09 §4.2：先归一化到 0-100，再按 0.30/0.25/0.20/0.15/0.10 加权，成本 0.05 惩罚。 */
export function calculatePriorityScore(factors: PriorityFactors): { score: number; level: string } {
  const businessValueN = factors.businessValue * 10;
  const urgencyN = factors.urgency * 10;
  const blockingN = factors.blockingOthers ? 100 : 0;
  const dependencyN = Math.min(factors.dependencyCount * 20, 100);
  const riskN = (10 - factors.riskLevel) * 10;
  const costN = Math.min(factors.estimatedCost, 100);
  const score =
    businessValueN * 0.3 + urgencyN * 0.25 + blockingN * 0.2 + dependencyN * 0.15 + riskN * 0.1 - costN * 0.05;
  const rounded = Math.round(score * 10) / 10;
  const level = rounded >= 80 ? 'critical' : rounded >= 60 ? 'high' : rounded >= 40 ? 'medium' : 'low';
  return { score: rounded, level };
}

const PRIORITY_TO_VALUE: Record<string, number> = { critical: 10, high: 8, medium: 5, low: 3 };
const COMPLEXITY_TO_RISK: Record<string, number> = { trivial: 2, small: 3, medium: 5, large: 7, epic: 9 };

/** 依赖分层并行分组：每层内任务相互无依赖，可并行执行。 */
function parallelGroups(
  taskIds: string[],
  deps: Array<{ sourceTaskId: string; targetTaskId: string }>,
): string[][] {
  const inSet = new Set(taskIds);
  const prereqs = new Map<string, Set<string>>();
  for (const id of taskIds) prereqs.set(id, new Set());
  for (const d of deps) {
    if (inSet.has(d.sourceTaskId) && inSet.has(d.targetTaskId)) prereqs.get(d.sourceTaskId)!.add(d.targetTaskId);
  }
  const groups: string[][] = [];
  const placed = new Set<string>();
  let remaining = taskIds.filter((id) => !placed.has(id));
  while (remaining.length) {
    const layer = remaining.filter((id) => [...prereqs.get(id)!].every((p) => placed.has(p)));
    if (!layer.length) {
      // 环：剩余任务归入最后一组，避免死循环
      groups.push(remaining);
      break;
    }
    groups.push(layer);
    for (const id of layer) placed.add(id);
    remaining = remaining.filter((id) => !placed.has(id));
  }
  return groups;
}

splittingRouter.post(
  '/tasks/prioritize',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'update');
    const body = parseBody(
      z.object({
        taskIds: z.array(z.string().uuid()).min(1),
        context: z
          .object({
            deadline: z.string().optional(),
            availableAgents: z.number().int().optional(),
            preferParallel: z.boolean().optional(),
          })
          .optional(),
      }),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      const tasks = (
        await client.query(`SELECT * FROM tasks WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL FOR UPDATE`, [
          body.taskIds,
        ])
      ).rows;
      if (tasks.length !== new Set(body.taskIds).size) throw Errors.notFound('任务（部分 id 不存在）');
      const projectIds = new Set(tasks.map((t) => t.project_id));
      if (projectIds.size > 1) throw Errors.validation('taskIds 必须属于同一项目');
      const projectId = tasks[0].project_id as string;
      await assertProjectRole(client, req.auth, projectId, 'write');

      const deps = (
        await client.query(
          `SELECT source_task_id, target_task_id, relation_type FROM task_dependencies WHERE project_id = $1`,
          [projectId],
        )
      ).rows.map((d) => ({
        sourceTaskId: d.source_task_id as string,
        targetTaskId: d.target_task_id as string,
        relationType: d.relation_type as string,
      }));
      const dependentCount = (taskId: string) => deps.filter((d) => d.targetTaskId === taskId).length;

      const prioritized = tasks.map((t) => {
        const factors: PriorityFactors = {
          businessValue: PRIORITY_TO_VALUE[t.priority as string] ?? 5,
          urgency: PRIORITY_TO_VALUE[t.priority as string] ?? 5,
          riskLevel: COMPLEXITY_TO_RISK[t.estimated_complexity as string] ?? 5,
          blockingOthers: dependentCount(t.id) > 0,
          dependencyCount: dependentCount(t.id),
          estimatedCost: t.estimated_hours !== null ? Number(t.estimated_hours) : 8,
        };
        const { score, level } = calculatePriorityScore(factors);
        return {
          taskId: t.id as string,
          title: t.title as string,
          priority: {
            score,
            level,
            factors,
            reasoning:
              `归一化加权: ${factors.businessValue * 10}*0.30 + ${factors.urgency * 10}*0.25 + ` +
              `${factors.blockingOthers ? 100 : 0}*0.20 + ${Math.min(factors.dependencyCount * 20, 100)}*0.15 + ` +
              `${(10 - factors.riskLevel) * 10}*0.10 - ${Math.min(factors.estimatedCost, 100)}*0.05 = ${score}`,
            suggestedOrder: 0,
          },
        };
      });
      prioritized.sort((a, b) => b.priority.score - a.priority.score);
      prioritized.forEach((p, i) => {
        p.priority.suggestedOrder = i + 1;
      });
      // 持久化 priority_score（供 /agent/recommended-tasks 按得分排序），写 task.updated 时间线
      for (const p of prioritized) {
        await client.query(`UPDATE tasks SET priority_score = $2, updated_at = now() WHERE id = $1`, [
          p.taskId, p.priority.score,
        ]);
        await writeTimeline(client, req.auth, {
          projectId,
          eventType: 'task.updated',
          targetType: 'task',
          targetId: p.taskId,
          summary: `任务「${p.title}」优先级得分更新为 ${p.priority.score}（${p.priority.level}）`,
          payload: { priorityScore: p.priority.score, priorityLevel: p.priority.level },
        });
      }
      return { prioritized, parallelGroups: parallelGroups(body.taskIds, deps) };
    });
    res.json(result);
  }),
);

// ---------- 4. 依赖图 + 关键路径（09 §5.3） ----------

splittingRouter.get(
  '/features/:featureId/dependency-graph',
  h(async (req, res) => {
    const feature = (
      await getPool().query(`SELECT * FROM features WHERE id = $1 AND deleted_at IS NULL`, [
        pathParam(req, 'featureId'),
      ])
    ).rows[0];
    if (!feature) throw Errors.notFound('功能点', pathParam(req, 'featureId'));
    await assertProjectRole(getPool(), req.auth, feature.project_id, 'read');

    const tasks = (
      await getPool().query(
        `SELECT t.* FROM tasks t
         JOIN feature_tasks ft ON ft.task_id = t.id AND ft.deleted_at IS NULL
         WHERE ft.feature_id = $1 AND t.deleted_at IS NULL ORDER BY t.created_at`,
        [feature.id],
      )
    ).rows;
    const taskIds = tasks.map((t) => t.id as string);
    const inSet = new Set(taskIds);
    const deps = taskIds.length
      ? (
          await getPool().query(
            `SELECT * FROM task_dependencies WHERE source_task_id = ANY($1::uuid[]) AND target_task_id = ANY($1::uuid[])`,
            [taskIds],
          )
        ).rows
      : [];

    // 边方向：from = 前置任务（target_task_id），to = 依赖它的任务（source_task_id）
    const edges = deps.map((d) => ({
      from: d.target_task_id,
      to: d.source_task_id,
      type: d.relation_type,
      reason: d.description ?? null,
    }));
    // 关键路径：DAG 最长路径（节点数最多的链）
    const nextOf = new Map<string, string[]>();
    for (const id of taskIds) nextOf.set(id, []);
    for (const e of edges) if (inSet.has(e.from) && inSet.has(e.to)) nextOf.get(e.from)!.push(e.to);
    const memo = new Map<string, string[]>();
    const longestFrom = (id: string, visiting: Set<string>): string[] => {
      if (memo.has(id)) return memo.get(id)!;
      if (visiting.has(id)) return [id]; // 防环
      visiting.add(id);
      let best: string[] = [];
      for (const next of nextOf.get(id) ?? []) {
        const path = longestFrom(next, visiting);
        if (path.length > best.length) best = path;
      }
      visiting.delete(id);
      const result = [id, ...best];
      memo.set(id, result);
      return result;
    };
    let criticalPath: string[] = [];
    for (const id of taskIds) {
      const path = longestFrom(id, new Set());
      if (path.length > criticalPath.length) criticalPath = path;
    }

    res.json({
      featureId: feature.id,
      nodes: tasks.map((t) => ({
        id: t.id, title: t.title, status: t.status, complexity: t.estimated_complexity ?? null,
      })),
      edges,
      criticalPath,
      parallelizable: parallelGroups(
        taskIds,
        deps.map((d) => ({ sourceTaskId: d.source_task_id, targetTaskId: d.target_task_id })),
      ),
    });
  }),
);

// ---------- 5. 拆分质量检查（09 §8） ----------

splittingRouter.post(
  '/features/:featureId/validate-split',
  h(async (req, res) => {
    const feature = (
      await getPool().query(`SELECT * FROM features WHERE id = $1 AND deleted_at IS NULL`, [
        pathParam(req, 'featureId'),
      ])
    ).rows[0];
    if (!feature) throw Errors.notFound('功能点', pathParam(req, 'featureId'));
    await assertProjectRole(getPool(), req.auth, feature.project_id, 'read');

    const tasks = (
      await getPool().query(
        `SELECT t.* FROM tasks t
         JOIN feature_tasks ft ON ft.task_id = t.id AND ft.deleted_at IS NULL
         WHERE ft.feature_id = $1 AND t.deleted_at IS NULL ORDER BY t.created_at`,
        [feature.id],
      )
    ).rows;
    const taskIds = tasks.map((t) => t.id as string);
    const areas = taskIds.length
      ? (await getPool().query(`SELECT * FROM impact_areas WHERE task_id = ANY($1::uuid[])`, [taskIds])).rows
      : [];
    const deps = taskIds.length
      ? (
          await getPool().query(
            `SELECT source_task_id, target_task_id FROM task_dependencies
             WHERE source_task_id = ANY($1::uuid[]) AND target_task_id = ANY($1::uuid[])`,
            [taskIds],
          )
        ).rows
      : [];
    const hasDependency = (a: string, b: string) =>
      deps.some(
        (d) =>
          (d.source_task_id === a && d.target_task_id === b) || (d.source_task_id === b && d.target_task_id === a),
      );

    interface SplitIssue { type: string; taskId: string; severity: 'error' | 'warning' | 'info'; message: string; suggestion: string }
    const issues: SplitIssue[] = [];
    const hoursOf = new Map<string, number | null>();
    for (const t of tasks) {
      const hours = t.estimated_hours !== null ? Number(t.estimated_hours) : null;
      hoursOf.set(t.id, hours);
      if (hours !== null && hours > 16) {
        issues.push({
          type: 'too_large', taskId: t.id, severity: 'warning',
          message: `任务「${t.title}」预估 ${hours} 小时，超过 16 工作小时（2 个工作日）上限`,
          suggestion: '建议按数据/接口/页面等维度进一步拆分',
        });
      }
      if (hours !== null && hours < 2) {
        issues.push({
          type: 'too_small', taskId: t.id, severity: 'info',
          message: `任务「${t.title}」预估仅 ${hours} 小时，粒度过细`,
          suggestion: '建议与相邻任务合并',
        });
      }
      const boundary = (t.boundary_json ?? {}) as { outOfScope?: unknown[] };
      if (!Array.isArray(boundary.outOfScope) || boundary.outOfScope.length === 0) {
        issues.push({
          type: 'unclear_boundary', taskId: t.id, severity: 'warning',
          message: `任务「${t.title}」缺少 outOfScope 边界声明`,
          suggestion: '补充"不做什么"的边界，降低超范围风险',
        });
      }
    }
    // 同 表/api 写操作无依赖关系 → missing_dependency；完全相同影响范围+变更类型 → duplicate_impact
    const reportedPairs = new Set<string>();
    for (let i = 0; i < areas.length; i += 1) {
      for (let j = i + 1; j < areas.length; j += 1) {
        const a = areas[i];
        const b = areas[j];
        if (a.task_id === b.task_id) continue;
        if (a.area_type !== b.area_type || a.area_key !== b.area_key) continue;
        if (a.change_type === 'read' || b.change_type === 'read') continue;
        const pairKey = [a.task_id, b.task_id].sort().join('|') + `|${a.area_type}:${a.area_key}`;
        if (a.change_type === b.change_type && !reportedPairs.has(`dup:${pairKey}`)) {
          reportedPairs.add(`dup:${pairKey}`);
          issues.push({
            type: 'duplicate_impact', taskId: a.task_id, severity: 'warning',
            message: `两个任务对 ${a.area_type}:${a.area_key} 声明了相同的 ${a.change_type} 变更`,
            suggestion: '确认是否重复拆分，或收敛为一个任务',
          });
        }
        if (['table', 'api'].includes(a.area_type) && !hasDependency(a.task_id, b.task_id) && !reportedPairs.has(`mis:${pairKey}`)) {
          reportedPairs.add(`mis:${pairKey}`);
          issues.push({
            type: 'missing_dependency', taskId: a.task_id, severity: 'error',
            message: `两个任务同时修改 ${a.area_type}:${a.area_key} 但未声明依赖关系`,
            suggestion: '补充 task_dependencies（blocks/depends_on）以固定执行顺序',
          });
        }
      }
    }

    const hourValues = [...hoursOf.values()].filter((v): v is number => v !== null);
    const noPrereq = taskIds.filter((id) => !deps.some((d) => d.source_task_id === id)).length;
    res.json({
      overallQuality: issues.some((i) => i.severity === 'error') ? 'poor' : issues.length ? 'acceptable' : 'good',
      issues,
      metrics: {
        avgTaskSize: hourValues.length
          ? Math.round((hourValues.reduce((s, v) => s + v, 0) / hourValues.length) * 10) / 10
          : 0,
        maxTaskSize: hourValues.length ? Math.max(...hourValues) : 0,
        parallelizableRatio: taskIds.length ? Math.round((noPrereq / taskIds.length) * 100) / 100 : 0,
      },
    });
  }),
);

// ---------- 6. 任务模板（09 §6） ----------

function toTemplate(r: Record<string, unknown>) {
  return {
    id: r.id, key: r.key, name: r.name, category: r.category, description: r.description ?? null,
    goalTemplate: r.goal_template, boundaryTemplate: r.boundary_template ?? {},
    completionCriteriaTemplate: r.completion_criteria_template ?? [],
    impactAreaTemplate: r.impact_area_hints ?? [],
    estimatedHours: r.default_estimated_hours !== null ? Number(r.default_estimated_hours) : null,
    createdAt: r.created_at,
  };
}

splittingRouter.get(
  '/task-templates',
  h(async (req, res) => {
    const p = parsePagination(req);
    const total = (await getPool().query(`SELECT count(*)::int AS n FROM task_templates`)).rows[0].n;
    const rows = (
      await getPool().query(`SELECT * FROM task_templates ORDER BY key LIMIT $1 OFFSET $2`, [p.pageSize, p.offset])
    ).rows;
    res.json(listResponse(rows.map(toTemplate), total, p));
  }),
);

/** {var} 占位符替换。 */
function applyVars(template: string, variables: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => variables[key] ?? `{${key}}`);
}

async function writeTaskVersionSnapshot(
  client: pg.PoolClient,
  row: Record<string, unknown>,
  auth: AuthContext,
  changeSummary: string,
): Promise<void> {
  await client.query(
    `INSERT INTO task_versions (task_id, version, markdown_snapshot, structured_json_snapshot,
       change_summary, created_by_account_id, created_by_api_key_id, created_by_agent_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      row.id, row.version, row.markdown,
      JSON.stringify({
        structuredJson: row.structured_json ?? {},
        goal: row.goal,
        boundary: row.boundary_json ?? {},
        completionCriteria: row.completion_criteria ?? [],
        testRequirements: row.test_requirements_json ?? [],
        deliverables: row.deliverables_json ?? [],
      }),
      changeSummary, auth.accountId, auth.apiKeyId, auth.agentId,
    ],
  );
}

splittingRouter.post(
  '/tasks/from-template',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'create');
    const body = parseBody(
      z.object({
        templateId: z.string().min(1),
        featureId: z.string().uuid(),
        variables: z.record(z.string()).default({}),
        priority: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
      }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'task:from-template', () =>
      withTransaction(async (client) => {
        // templateId 兼容 uuid 与模板 key
        const template = (
          await client.query(
            /^[0-9a-f-]{36}$/i.test(body.templateId)
              ? `SELECT * FROM task_templates WHERE id = $1`
              : `SELECT * FROM task_templates WHERE key = $1`,
            [body.templateId],
          )
        ).rows[0];
        if (!template) throw Errors.notFound('任务模板', body.templateId);
        const feature = (
          await client.query(`SELECT * FROM features WHERE id = $1 AND deleted_at IS NULL`, [body.featureId])
        ).rows[0];
        if (!feature) throw Errors.notFound('功能点', body.featureId);
        await assertProjectRole(client, req.auth, feature.project_id, 'write');

        const goal = applyVars(template.goal_template as string, body.variables);
        const boundaryTemplate = (template.boundary_template ?? {}) as { inScope?: string[]; outOfScope?: string[] };
        const boundary = {
          inScope: (boundaryTemplate.inScope ?? [goal]).map((s) => applyVars(s, body.variables)),
          outOfScope: (boundaryTemplate.outOfScope ?? []).map((s) => applyVars(s, body.variables)),
        };
        const completionCriteria = ((template.completion_criteria_template ?? []) as string[]).map((s) =>
          applyVars(s, body.variables),
        );
        const impactAreas = ((template.impact_area_hints ?? []) as Array<Record<string, string>>).map((a) => ({
          areaType: a.areaType,
          areaKey: applyVars(a.areaKey ?? '', body.variables),
          changeType: a.changeType ?? 'modify',
        }));
        const title = applyVars(`${template.name}: ${goal}`, body.variables);

        const row = (
          await client.query(
            `INSERT INTO tasks (project_id, title, markdown, goal, boundary_json, completion_criteria,
               priority, estimated_hours, created_from_template,
               created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
            [
              feature.project_id, title, `# ${title}\n\n${goal}`, goal,
              JSON.stringify(boundary), JSON.stringify(completionCriteria.length ? completionCriteria : DEFAULT_CRITERIA),
              body.priority, template.default_estimated_hours, template.key,
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        await writeTaskVersionSnapshot(client, row, req.auth, `基于模板 ${template.key} 创建任务契约`);
        await client.query(`INSERT INTO feature_tasks (feature_id, task_id) VALUES ($1,$2)`, [feature.id, row.id]);
        for (const area of impactAreas) {
          if (!area.areaKey) continue;
          await client.query(
            `INSERT INTO impact_areas (project_id, task_id, area_type, area_key, change_type) VALUES ($1,$2,$3,$4,$5)`,
            [feature.project_id, row.id, area.areaType, area.areaKey, area.changeType],
          );
        }
        await writeTimeline(client, req.auth, {
          projectId: feature.project_id,
          eventType: 'task.created',
          targetType: 'task',
          targetId: row.id,
          summary: `基于模板「${template.key}」创建任务「${row.title}」`,
          payload: { templateKey: template.key, featureId: feature.id },
        });
        await recomputeUpstreamStatus(client, req.auth, { taskId: row.id });
        await detectConflicts(client, req.auth, row.id);
        return {
          id: row.id, projectId: row.project_id, title: row.title, goal: row.goal,
          boundary: row.boundary_json, completionCriteria: row.completion_criteria,
          status: row.status, priority: row.priority,
          estimatedHours: row.estimated_hours !== null ? Number(row.estimated_hours) : null,
          createdFromTemplate: row.created_from_template,
          impactAreas, featureIds: [feature.id],
          version: row.version, createdAt: row.created_at,
        };
      }),
    );
    res.status(201).json(result);
  }),
);
