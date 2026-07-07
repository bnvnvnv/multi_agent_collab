/**
 * 详情抽屉：按 entityType + entityId 拉取详情，渲染完整 Markdown（react-markdown）；
 * 支持进入编辑态（画布双击直达）；底部为"版本历史/提交记录"区块。
 * "为什么红"链路（P0-8）：
 * - test_run：结果 + 失败原因/复现命令 + logs（经 GET /tasks/{taskId}/test-runs 取单条）；
 * - review：结论 + 意见（经 GET /reviews?targetType&targetId 取单条）；
 * - issue：severity / 描述 / reproduceCommand / 解决记录（GET /issues/{id}）；
 * - changeset：分支 / 变更文件 / CI 与评审状态（经 GET /tasks/{taskId}/changesets 取单条）；
 * - 任务抽屉附"关联问题 / 最近测试 / 最近评审"三个区块，红色项置顶、点击切换抽屉目标。
 * 键盘（P1）：Esc 关闭；打开时焦点落在关闭按钮。
 */
import { useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import Markdown from 'react-markdown';
import * as api from '../../api/client';
import type { Issue, Review, TestRun } from '../../api/types';
import { useCanvasStore, type DrawerMode } from '../../state/canvas';
import { statusTone } from '../../utils/status';
import { formatRelative } from '../../utils/time';
import { entityIcon, entityLabel } from '../Canvas/canvasMapping';
import StatusBadge from '../StatusBadge/StatusBadge';
import TimelinePanel from '../Timeline/TimelinePanel';
import ActionBar from './ActionBar';
import MarkdownEditor from './MarkdownEditor';

export interface DetailDrawerProps {
  entityType: string;
  entityId: string;
  /** 画布节点双击时传 'edit' 直接进入编辑态 */
  initialMode?: DrawerMode;
  /** 无详情接口实体的兜底展示信息（来自画布节点数据） */
  fallbackLabel?: string;
  fallbackStatus?: string;
  /** 关联任务 id（test_run/review/changeset 经任务列表接口取单条） */
  taskId?: string;
  onClose: () => void;
}

/** 状态行说明（P0-7 定位声明） */
const STATUS_TOOLTIP = '状态主要由协作 Agent 通过 API 推进，界面提供人工干预入口';

/* ------------------------- 交付链路对象详情区块 ------------------------- */

function TestRunDetail({ run }: { run: TestRun }) {
  return (
    <>
      <section className="drawer__section">
        <h4>执行结果</h4>
        <div className="drawer__kv">
          <StatusBadge status={run.status} />
          {run.environment && <span className="drawer__meta-item">环境：{run.environment}</span>}
          {run.executedAt && <span className="drawer__meta-item">执行于 {formatRelative(run.executedAt)}</span>}
        </div>
        {run.actualResult && <p className="drawer__summary">实际结果：{run.actualResult}</p>}
      </section>
      {run.failureReason && (
        <section className="drawer__section">
          <h4>失败原因</h4>
          <pre className="drawer__code drawer__code--danger">{run.failureReason}</pre>
        </section>
      )}
      {run.reproduceCommand && (
        <section className="drawer__section">
          <h4>复现命令</h4>
          <pre className="drawer__code">{run.reproduceCommand}</pre>
        </section>
      )}
      {run.logs && (
        <section className="drawer__section">
          <h4>执行日志</h4>
          <pre className="drawer__code drawer__code--logs">{run.logs}</pre>
        </section>
      )}
    </>
  );
}

function ReviewDetail({ review }: { review: Review }) {
  return (
    <section className="drawer__section">
      <h4>评审结论</h4>
      <div className="drawer__kv">
        <StatusBadge status={review.status} />
        {review.targetVersion != null && <span className="drawer__meta-item">目标版本 v{review.targetVersion}</span>}
        {review.createdAt && <span className="drawer__meta-item">{formatRelative(review.createdAt)}</span>}
      </div>
      {review.comments ? (
        <div className="markdown-body"><Markdown>{review.comments}</Markdown></div>
      ) : (
        <p className="drawer__summary">（无评审意见）</p>
      )}
    </section>
  );
}

function IssueDetail({ issue, onOpenTarget }: { issue: Issue; onOpenTarget: (t: string, id: string) => void }) {
  return (
    <>
      <section className="drawer__section">
        <h4>问题信息</h4>
        <div className="drawer__kv">
          <StatusBadge status={issue.status} />
          <span className="chip">严重度：{issue.severity}</span>
          {issue.createdAt && <span className="drawer__meta-item">创建于 {formatRelative(issue.createdAt)}</span>}
        </div>
        {issue.description && <pre className="drawer__code drawer__code--danger">{issue.description}</pre>}
      </section>
      {typeof issue.metadata?.reproduceCommand === 'string' && issue.metadata.reproduceCommand && (
        <section className="drawer__section">
          <h4>复现命令</h4>
          <pre className="drawer__code">{String(issue.metadata.reproduceCommand)}</pre>
        </section>
      )}
      {typeof issue.metadata?.resolution === 'string' && issue.metadata.resolution && (
        <section className="drawer__section">
          <h4>解决记录</h4>
          <div className="markdown-body"><Markdown>{String(issue.metadata.resolution)}</Markdown></div>
        </section>
      )}
      {issue.links && issue.links.length > 0 && (
        <section className="drawer__section">
          <h4>关联对象</h4>
          <ul className="drawer__list">
            {issue.links.map((l, i) => (
              <li key={i}>
                <button className="drawer__link" onClick={() => onOpenTarget(l.targetType, l.targetId)}>
                  {entityLabel(l.targetType)} {l.targetId.slice(0, 8)}…
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

/* ---------------------- 任务抽屉的关联三区块（P0-8） ---------------------- */

function TaskRelatedSections({ taskId, projectId }: { taskId: string; projectId?: string }) {
  const openDrawer = useCanvasStore((s) => s.openDrawer);

  const runsQuery = useQuery({
    queryKey: ['task-related', taskId, 'test-runs'],
    queryFn: () => api.listTestRuns(taskId),
  });
  const reviewsQuery = useQuery({
    queryKey: ['task-related', taskId, 'reviews'],
    queryFn: () => api.listReviews('task', taskId),
  });
  // 关联问题：项目 Issue 列表 + 按来源（本任务的 test_run / 本任务）关联过滤
  const issuesQuery = useQuery({
    queryKey: ['task-related', taskId, 'issues', projectId ?? null],
    queryFn: () => api.listIssues({ projectId: projectId!, pageSize: 100 }),
    enabled: !!projectId,
  });

  const runs = runsQuery.data?.items ?? [];
  const reviews = reviewsQuery.data?.items ?? [];
  const runIds = new Set(runs.map((r) => r.id));
  const issues = (issuesQuery.data?.items ?? []).filter(
    (i) => (i.sourceId && runIds.has(i.sourceId)) || i.sourceId === taskId,
  );

  /** 红色项置顶排序 */
  const redFirst = <T extends { status: string }>(items: T[]): T[] =>
    [...items].sort((a, b) => Number(statusTone(b.status) === 'red') - Number(statusTone(a.status) === 'red'));

  return (
    <>
      <section className="drawer__section">
        <h4>关联问题（{issues.length}）</h4>
        {issues.length === 0 && <div className="drawer__hint">暂无关联问题</div>}
        <ul className="drawer__related-list">
          {redFirst(issues).slice(0, 8).map((i) => (
            <li key={i.id}>
              <button
                className="drawer__related-item"
                onClick={() => openDrawer({ entityType: 'issue', entityId: i.id, label: i.title, status: i.status, taskId })}
              >
                <StatusBadge status={i.status} size="small" />
                <span className="drawer__related-title">{i.title}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
      <section className="drawer__section">
        <h4>最近测试（{runs.length}）</h4>
        {runs.length === 0 && <div className="drawer__hint">暂无测试执行</div>}
        <ul className="drawer__related-list">
          {redFirst(runs).slice(0, 5).map((r) => (
            <li key={r.id}>
              <button
                className="drawer__related-item"
                onClick={() => openDrawer({ entityType: 'test_run', entityId: r.id, label: `测试执行 ${r.id.slice(0, 8)}`, status: r.status, taskId })}
              >
                <StatusBadge status={r.status} size="small" />
                <span className="drawer__related-title">{r.failureReason || r.actualResult || `执行 ${r.id.slice(0, 8)}…`}</span>
                {r.executedAt && <span className="drawer__related-time">{formatRelative(r.executedAt)}</span>}
              </button>
            </li>
          ))}
        </ul>
      </section>
      <section className="drawer__section">
        <h4>最近评审（{reviews.length}）</h4>
        {reviews.length === 0 && <div className="drawer__hint">暂无评审记录</div>}
        <ul className="drawer__related-list">
          {redFirst(reviews).slice(0, 5).map((rv) => (
            <li key={rv.id}>
              <button
                className="drawer__related-item"
                onClick={() => openDrawer({ entityType: 'review', entityId: rv.id, label: `评审 ${rv.id.slice(0, 8)}`, status: rv.status, taskId })}
              >
                <StatusBadge status={rv.status} size="small" />
                <span className="drawer__related-title">{rv.comments || `评审 ${rv.id.slice(0, 8)}…`}</span>
                {rv.createdAt && <span className="drawer__related-time">{formatRelative(rv.createdAt)}</span>}
              </button>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

/* -------------------------------- 主组件 -------------------------------- */

export default function DetailDrawer({
  entityType,
  entityId,
  fallbackLabel,
  fallbackStatus,
  taskId,
  onClose,
}: DetailDrawerProps) {
  const mode = useCanvasStore((s) => s.drawerMode);
  const setMode = useCanvasStore((s) => s.setDrawerMode);
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const type = api.normalizeEntityType(entityType);
  const editable = api.isEditableEntity(entityType);

  // Esc 关闭 + 打开时焦点落在关闭按钮（P1 键盘可达性）
  useEffect(() => {
    closeBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, entityId]);

  const { data: detail, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['entity', type, entityId],
    queryFn: () => api.getEntityDetail(entityType, entityId),
    enabled: editable,
  });

  // issue：独立详情接口（含 links）
  const issueQuery = useQuery({
    queryKey: ['issue', entityId],
    queryFn: () => api.getIssue(entityId),
    enabled: type === 'issue',
  });

  // test_run / changeset：经任务列表接口取单条（需关联 taskId）
  const runsQuery = useQuery({
    queryKey: ['task-related', taskId ?? '', 'test-runs'],
    queryFn: () => api.listTestRuns(taskId!),
    enabled: type === 'test_run' && !!taskId,
  });
  const changesetsQuery = useQuery({
    queryKey: ['task-related', taskId ?? '', 'changesets'],
    queryFn: () => api.listChangesets(taskId!),
    enabled: type === 'changeset' && !!taskId,
  });
  // review：先查任务评审，未命中再查该任务变更集的评审
  const reviewsQuery = useQuery({
    queryKey: ['task-related', taskId ?? '', 'review-lookup', entityId],
    queryFn: async () => {
      const taskReviews = await api.listReviews('task', taskId!);
      if (taskReviews.items.some((r) => r.id === entityId)) return taskReviews.items;
      const changesets = await api.listChangesets(taskId!, 5);
      const nested = await Promise.all(changesets.items.map((cs) => api.listReviews('changeset', cs.id)));
      return [...taskReviews.items, ...nested.flatMap((n) => n.items)];
    },
    enabled: type === 'review' && !!taskId,
  });

  const testRun = type === 'test_run' ? runsQuery.data?.items.find((r) => r.id === entityId) : undefined;
  const review = type === 'review' ? reviewsQuery.data?.find((r) => r.id === entityId) : undefined;
  const changeset = type === 'changeset' ? changesetsQuery.data?.items.find((c) => c.id === entityId) : undefined;
  const issue = issueQuery.data;

  const title = detail?.title ?? issue?.title ?? fallbackLabel ?? entityId;
  const status =
    detail?.status ?? issue?.status ?? testRun?.status ?? review?.status ?? changeset?.status ?? fallbackStatus;

  return (
    <aside className="drawer" aria-label="详情抽屉">
      <header className="drawer__header">
        <span className="drawer__icon" aria-hidden="true">{entityIcon(entityType)}</span>
        <div className="drawer__head-main">
          <div className="drawer__type">{entityLabel(entityType)}</div>
          <h3 className="drawer__title" title={title}>{title}</h3>
        </div>
        <button ref={closeBtnRef} className="btn btn--sm drawer__close" onClick={onClose} aria-label="关闭抽屉">✕</button>
      </header>

      <div className="drawer__meta">
        {/* 状态定位说明 tooltip：状态由 Agent 推进，界面是人工干预入口 */}
        <span title={STATUS_TOOLTIP} className="drawer__status-wrap">
          <StatusBadge status={status} />
          <span className="drawer__status-help" aria-label={STATUS_TOOLTIP}>?</span>
        </span>
        {detail && <span className="drawer__meta-item">版本 v{detail.version}</span>}
        {detail?.priority && <span className="drawer__meta-item">优先级：{detail.priority}</span>}
        {detail?.updatedAt && <span className="drawer__meta-item">更新于 {formatRelative(detail.updatedAt)}</span>}
      </div>

      {/* 合法动作按钮（P0-7）：requirement/design/task/issue */}
      {status && (
        <ActionBar entityType={type} entityId={entityId} status={status} version={detail?.version} />
      )}

      <div className="drawer__body">
        {editable ? (
          <>
            {isLoading && <div className="drawer__hint">详情加载中…</div>}
            {isError && (
              <div className="drawer__hint">
                详情加载失败：{error instanceof Error ? error.message : '未知错误'}
                <button className="btn btn--sm" onClick={() => refetch()}>重试</button>
              </div>
            )}
            {/* 不以 version 为 key（R2 P0-6）：编辑期间服务端出新版会触发 refetch，
                若按版本重挂会静默清掉草稿、并让 409 冲突面板永远没机会出场；
                content/version 仅作挂载初始值，版本冲突统一由保存路径处理 */}
            {detail && mode === 'edit' && (
              <MarkdownEditor
                key={entityId}
                entityType={entityType}
                entityId={entityId}
                content={detail.markdown ?? ''}
                version={detail.version}
                onSaved={() => setMode('view')}
                onCancel={() => setMode('view')}
              />
            )}
            {detail && mode === 'view' && (
              <>
                <div className="drawer__section-head">
                  <h4>内容</h4>
                  <button className="btn btn--sm" onClick={() => setMode('edit')}>编辑</button>
                </div>
                {detail.summary && <p className="drawer__summary">{detail.summary}</p>}
                {/* 完整 Markdown 只在抽屉内渲染（画布节点只显示摘要） */}
                <div className="markdown-body" onDoubleClick={() => setMode('edit')} title="双击进入编辑">
                  <Markdown>{detail.markdown || '（暂无内容，双击此处开始编辑）'}</Markdown>
                </div>
                {/* 任务专属结构化字段 */}
                {detail.goal && (
                  <section className="drawer__section">
                    <h4>任务目标</h4>
                    <p>{detail.goal}</p>
                  </section>
                )}
                {detail.completionCriteria && detail.completionCriteria.length > 0 && (
                  <section className="drawer__section">
                    <h4>完成标准</h4>
                    <ul className="drawer__list">
                      {detail.completionCriteria.map((c, i) => <li key={i}>{c}</li>)}
                    </ul>
                  </section>
                )}
                {detail.boundary && Object.keys(detail.boundary).length > 0 && (
                  <section className="drawer__section">
                    <h4>任务边界</h4>
                    <pre className="drawer__code">{JSON.stringify(detail.boundary, null, 2)}</pre>
                  </section>
                )}
                {/* 任务：关联问题 / 最近测试 / 最近评审（红色项置顶，点击切换抽屉目标） */}
                {type === 'task' && <TaskRelatedSections taskId={entityId} projectId={detail.projectId} />}
              </>
            )}
          </>
        ) : type === 'issue' ? (
          <>
            {issueQuery.isLoading && <div className="drawer__hint">问题详情加载中…</div>}
            {issueQuery.isError && (
              <div className="drawer__hint">
                问题详情加载失败：{issueQuery.error instanceof Error ? issueQuery.error.message : '未知错误'}
                <button className="btn btn--sm" onClick={() => issueQuery.refetch()}>重试</button>
              </div>
            )}
            {issue && (
              <IssueDetail
                issue={issue}
                onOpenTarget={(t, id) =>
                  openDrawer({ entityType: t, entityId: id, taskId: t === 'task' ? id : taskId })
                }
              />
            )}
          </>
        ) : type === 'test_run' ? (
          testRun ? <TestRunDetail run={testRun} /> : (
            <div className="drawer__hint">
              {taskId ? (runsQuery.isLoading ? '测试执行加载中…' : '未找到该测试执行记录') : '缺少关联任务信息，无法拉取测试执行详情'}
            </div>
          )
        ) : type === 'review' ? (
          review ? <ReviewDetail review={review} /> : (
            <div className="drawer__hint">
              {taskId ? (reviewsQuery.isLoading ? '评审详情加载中…' : '未找到该评审记录') : '缺少关联任务信息，无法拉取评审详情'}
            </div>
          )
        ) : type === 'changeset' ? (
          changeset ? (
            <>
              <section className="drawer__section">
                <h4>变更集</h4>
                <div className="drawer__kv">
                  <StatusBadge status={changeset.status} />
                  {changeset.reviewStatus && <span className="drawer__meta-item">评审：{changeset.reviewStatus}</span>}
                  {changeset.ciStatus && <span className="drawer__meta-item">CI：{changeset.ciStatus}</span>}
                </div>
                {changeset.branch && <p className="drawer__summary">分支：{changeset.branch}</p>}
                {changeset.diffSummary && <pre className="drawer__code">{changeset.diffSummary}</pre>}
              </section>
              {changeset.changedFiles && changeset.changedFiles.length > 0 && (
                <section className="drawer__section">
                  <h4>变更文件（{changeset.changedFiles.length}）</h4>
                  <pre className="drawer__code">{changeset.changedFiles.join('\n')}</pre>
                </section>
              )}
            </>
          ) : (
            <div className="drawer__hint">
              {taskId ? (changesetsQuery.isLoading ? '变更集加载中…' : '未找到该变更集') : '缺少关联任务信息，无法拉取变更集详情'}
            </div>
          )
        ) : (
          <div className="drawer__hint">
            该实体类型（{entityLabel(entityType)}）暂未接入详情接口，以下为其相关时间线。
          </div>
        )}

        {/* 版本历史 / 提交记录（所有详情抽屉通用区块，按对象过滤时间线） */}
        <section className="drawer__section">
          <h4>版本历史 / 提交记录</h4>
          <TimelinePanel targetType={entityType} targetId={entityId} pageSize={10} />
        </section>
      </div>
    </aside>
  );
}
