/**
 * 抽屉"证据"页签（UI 设计系统 §5.4，产品决策 D2 可审核/可回溯）：
 * 任务交付证据链按变更集分组、时间倒序——ChangeSet（commits）→ CI 结论 →
 * 测试执行（含机器证据标记）→ 评审结论；关联 Issue 单独一节（走 §9.2 专用接口，
 * 评审打回/CI 失败自动建的 Issue 不再断链）。done 任务顶部渲染"完成依据"摘要卡。
 */
import { useQuery } from '@tanstack/react-query';
import { BadgeCheck, Bot, GitCommitHorizontal } from 'lucide-react';
import * as api from '../../api/client';
import type { ChangeSet, Review, TestRun } from '../../api/types';
import { useCanvasStore } from '../../state/canvas';
import { statusLabel, statusTone } from '../../utils/status';
import { formatRelative } from '../../utils/time';
import { PrioBadge, RefBadge } from '../RefBadge';
import StatusBadge from '../StatusBadge/StatusBadge';

/** Issue 已了结口径（与后端 complete 裁决一致） */
const ISSUE_SETTLED = new Set(['closed', 'wont_fix', 'duplicate', 'invalid']);
const ISSUE_SOURCE_LABELS: Record<string, string> = {
  review: '评审打回', test_run: '测试失败', ci_run: 'CI 失败',
  conflict: '冲突', escalation: '自动升级', manual: '人工创建',
};
const STAGE_LABELS: Record<string, string> = {
  development: '代码编写',
  verification: '测试',
  acceptance: '验收',
};

export function taskStageReviews(reviews: Review[], taskId: string): Review[] {
  return reviews.filter((review) => (
    review.targetType === 'task' && review.targetId === taskId && Boolean(review.targetStage)
  ));
}

export function hasApprovedDevelopmentReview(
  taskId: string,
  reviews: Review[],
): boolean {
  return reviews.some((review) => (
    review.status === 'approved'
    && review.targetType === 'task'
    && review.targetId === taskId
    && review.targetStage === 'development'
  ));
}

export default function EvidenceChain({ taskId, taskStatus }: { taskId: string; taskStatus?: string }) {
  const openDrawer = useCanvasStore((s) => s.openDrawer);

  const changesets = useQuery({
    queryKey: ['task-related', taskId, 'changesets'],
    queryFn: () => api.listChangesets(taskId),
  });
  const runs = useQuery({
    queryKey: ['task-related', taskId, 'test-runs'],
    queryFn: () => api.listTestRuns(taskId, 50),
  });
  const issues = useQuery({
    queryKey: ['task-related', taskId, 'issues'],
    queryFn: () => api.listTaskIssues(taskId),
  });
  // 评审：任务级 + 各变更集级合并（与 review 抽屉的取数口径一致）
  const reviews = useQuery({
    queryKey: ['task-related', taskId, 'all-reviews'],
    queryFn: async () => {
      const taskReviews = await api.listReviews('task', taskId, 100);
      const csList = await api.listChangesets(taskId, 10);
      const nested = await Promise.all(csList.items.map((cs) => api.listReviews('changeset', cs.id)));
      return [...taskReviews.items, ...nested.flatMap((n) => n.items)];
    },
  });

  if (changesets.isLoading || runs.isLoading || issues.isLoading || reviews.isLoading) {
    return <div className="drawer__hint">证据链加载中…</div>;
  }

  const csItems = changesets.data?.items ?? [];
  const runItems = runs.data?.items ?? [];
  const reviewItems = reviews.data ?? [];
  const stageReviews = taskStageReviews(reviewItems, taskId);
  const issueItems = issues.data?.items ?? [];
  const active = csItems.find((c) => c.status !== 'superseded');

  return (
    <>
      {taskStatus === 'done' && (
        <DoneBasis
          taskId={taskId}
          active={active}
          runs={runItems}
          reviews={reviewItems}
          openIssues={issueItems.filter((i) => !ISSUE_SETTLED.has(i.status)).length}
        />
      )}

      {csItems.length === 0 && <div className="drawer__hint">尚未提交变更集——证据链从第一次提交开始生长</div>}
      {csItems.map((cs) => (
        <ChangesetGroup
          key={cs.id}
          cs={cs}
          taskId={taskId}
          runs={runItems.filter((r) => r.changesetId === cs.id)}
          reviews={reviewItems.filter((r) => r.targetType === 'changeset' && r.targetId === cs.id)}
        />
      ))}

      <section className="drawer__section">
        <h4>阶段对抗审核（{stageReviews.length}）</h4>
        {stageReviews.length === 0 && <div className="drawer__hint">尚无阶段审核结论</div>}
        <ul className="drawer__related-list">
          {stageReviews.map((review) => (
            <li key={review.id}>
              <button
                className={`drawer__related-item${statusTone(review.status) === 'red' ? ' is-red' : ''}`}
                onClick={() => openDrawer({
                  entityType: 'review',
                  entityId: review.id,
                  label: `${STAGE_LABELS[String(review.targetStage)] ?? String(review.targetStage)}审核`,
                  status: review.status,
                  taskId,
                })}
              >
                <StatusBadge status={review.status} size="small" />
                <span className="drawer__related-title">
                  {STAGE_LABELS[String(review.targetStage)] ?? String(review.targetStage)} · {review.comments || statusLabel(review.status)}
                </span>
                {review.createdAt && <span className="drawer__related-time">{formatRelative(review.createdAt)}</span>}
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="drawer__section">
        <h4>关联问题（{issueItems.length}）</h4>
        {issueItems.length === 0 && <div className="drawer__hint">暂无关联问题</div>}
        <ul className="drawer__related-list">
          {issueItems.map((i) => (
            <li key={i.id}>
              <button
                className="drawer__related-item"
                onClick={() => openDrawer({ entityType: 'issue', entityId: i.id, label: i.title, status: i.status, taskId })}
              >
                <RefBadge entityType="issue" seq={i.seq} />
                <StatusBadge status={i.status} size="small" />
                <PrioBadge priority={i.severity} />
                <span className="drawer__related-title">{i.title}</span>
                <span className="drawer__related-time">{ISSUE_SOURCE_LABELS[i.sourceType ?? ''] ?? i.sourceType}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

/** done 任务的完成依据摘要（前端按同批查询汇总，与服务端 complete 裁决同口径） */
function DoneBasis({
  taskId, active, runs, reviews, openIssues,
}: { taskId: string; active?: ChangeSet; runs: TestRun[]; reviews: Review[]; openIssues: number }) {
  const approved = hasApprovedDevelopmentReview(taskId, reviews);
  const activeRuns = runs.filter((r) => r.changesetId === active?.id);
  const passedRuns = activeRuns.filter((r) => r.status === 'passed').length;
  const checks: Array<{ ok: boolean; text: string }> = [
    { ok: !!active, text: active ? `有效变更集 CS-${active.seq ?? '?'}（${active.branch ?? '未记录分支'}）` : '缺少有效变更集' },
    { ok: approved, text: approved ? '代码编写审核已通过' : '未找到通过的代码编写审核' },
    { ok: passedRuns > 0, text: `测试执行通过 ${passedRuns} 条` },
    { ok: openIssues === 0, text: openIssues === 0 ? '关联问题已全部了结' : `仍有 ${openIssues} 个未了结问题` },
  ];
  return (
    <section className="drawer__section done-basis">
      <h4><BadgeCheck /> 完成依据</h4>
      <ul className="done-basis__list">
        {checks.map((c, i) => (
          <li key={i} className={c.ok ? 'is-ok' : 'is-warn'}>{c.ok ? '✓' : '△'} {c.text}</li>
        ))}
      </ul>
    </section>
  );
}

/** 单个变更集的证据分组：commits → CI → 测试 → 历史兼容评审。 */
function ChangesetGroup({ cs, taskId, runs, reviews }: { cs: ChangeSet; taskId: string; runs: TestRun[]; reviews: Review[] }) {
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const superseded = cs.status === 'superseded';
  return (
    <section className={`drawer__section evi-group${superseded ? ' is-superseded' : ''}`}>
      <h4 className="evi-group__head">
        <button
          className="drawer__link"
          onClick={() => openDrawer({ entityType: 'changeset', entityId: cs.id, taskId, label: cs.diffSummary ?? undefined, status: cs.status })}
        >
          <RefBadge entityType="changeset" seq={cs.seq} />
        </button>
        <StatusBadge status={cs.status} size="small" />
        {cs.branch && <code className="evi-group__branch">{cs.branch}</code>}
        {cs.submittedAt && <span className="drawer__related-time">{formatRelative(cs.submittedAt)}</span>}
        {superseded && <span className="drawer__meta-item">（已被新提交替代）</span>}
      </h4>
      {cs.diffSummary && <p className="drawer__summary">{cs.diffSummary}</p>}

      {(cs.commits ?? []).length > 0 && (
        <ul className="evi-commits">
          {(cs.commits ?? []).map((c) => (
            <li key={c.sha}>
              <GitCommitHorizontal />
              <code className="num">{c.sha.slice(0, 8)}</code>
              <span className="evi-commits__msg">{c.message ?? ''}</span>
            </li>
          ))}
        </ul>
      )}

      {cs.ciStatus && (
        <div className="evi-line">
          <span className="evi-line__k">CI</span>
          <StatusBadge status={cs.ciStatus} size="small" />
        </div>
      )}

      {runs.length > 0 && (
        <div className="evi-line evi-line--col">
          <span className="evi-line__k">测试执行（{runs.length}）</span>
          <ul className="drawer__related-list">
            {runs.map((r) => (
              <li key={r.id}>
                <button
                  className="drawer__related-item"
                  onClick={() => openDrawer({ entityType: 'test_run', entityId: r.id, label: `测试执行`, status: r.status, taskId })}
                >
                  <StatusBadge status={r.status} size="small" />
                  <span className="drawer__related-title">{r.failureReason || r.actualResult || `执行 ${r.id.slice(0, 8)}…`}</span>
                  {r.executedCommitSha && r.machineEvidence && (
                    <span className="evi-machine" title={`机器证据：按 commit ${r.executedCommitSha.slice(0, 8)} 执行`}>
                      <Bot /> 机器
                    </span>
                  )}
                  {r.executedAt && <span className="drawer__related-time">{formatRelative(r.executedAt)}</span>}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {reviews.length > 0 && (
        <div className="evi-line evi-line--col">
          <span className="evi-line__k">历史兼容评审（{reviews.length}）</span>
          <ul className="drawer__related-list">
            {reviews.map((rv) => (
              <li key={rv.id}>
                <button
                  className={`drawer__related-item${statusTone(rv.status) === 'red' ? ' is-red' : ''}`}
                  onClick={() => openDrawer({ entityType: 'review', entityId: rv.id, label: '历史 ChangeSet 评审', status: rv.status, taskId })}
                >
                  <StatusBadge status={rv.status} size="small" />
                  <span className="drawer__related-title">{rv.comments || statusLabel(rv.status)}</span>
                  {rv.createdAt && <span className="drawer__related-time">{formatRelative(rv.createdAt)}</span>}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
