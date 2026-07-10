/**
 * 详情抽屉操作栏：按实体类型 + 当前状态渲染合法的人工干预动作按钮。
 * 状态主要由协作 Agent 通过 API 推进，这里是人工兜底入口（P0-7）。
 * 所有动作失败统一走 toastApiError（code + message）；complete 失败时把
 * missingConditions 翻译成中文逐项提示。
 */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import * as api from '../../api/client';
import { ApiError } from '../../api/client';
import { toast, toastApiError } from '../../state/ui';

export interface ActionBarProps {
  /** 规范化后的实体类型（requirement/design/task/issue） */
  entityType: string;
  entityId: string;
  status: string;
  /** 打回评审需要目标当前版本号 */
  version?: number;
}

/** complete 裁决缺失条件 → 中文 */
const MISSING_CONDITION_LABELS: Record<string, string> = {
  has_valid_changeset: '缺少有效的变更集',
  code_review_approved: '代码评审未通过',
  required_tests_passed: '必测用例未全部通过',
  critical_high_issues_closed: '存在未关闭的严重/高危问题',
  hard_dependencies_done: '存在未完成的依赖任务',
  ci_passed: 'CI 验证未通过（等待独立 CI Runner 回报）',
  machine_acceptance_passed: '机器验收未通过（必测用例需由 Acceptance Runner 按契约执行）',
};

function missingConditionsText(err: ApiError): string | null {
  const list = err.details?.missingConditions;
  if (!Array.isArray(list) || list.length === 0) return null;
  return list.map((c) => MISSING_CONDITION_LABELS[String(c)] ?? String(c)).join('；');
}

/** 评审打回目标类型（POST /reviews 的 targetType 枚举） */
function reviewTargetType(entityType: string): string {
  return entityType === 'design' ? 'design_doc' : entityType;
}

export default function ActionBar({ entityType, entityId, status, version }: ActionBarProps) {
  const queryClient = useQueryClient();
  const s = (status ?? '').toLowerCase();
  /** 打回意见输入区是否展开 */
  const [rejecting, setRejecting] = useState(false);
  const [comments, setComments] = useState('');
  /** Issue 解决说明输入区 */
  const [resolving, setResolving] = useState(false);
  const [resolution, setResolution] = useState('');
  /** 重新打开（D2 可重做）/ 人工暂停（§9.6）的原因输入区 */
  const [reopening, setReopening] = useState(false);
  const [reopenReason, setReopenReason] = useState('');
  const [pausing, setPausing] = useState(false);
  const [pauseReason, setPauseReason] = useState('');

  /** 动作成功后：失效详情/画布/时间线/任务池，一律以后端为准 */
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['entity'] });
    queryClient.invalidateQueries({ queryKey: ['canvas'] });
    queryClient.invalidateQueries({ queryKey: ['timeline'] });
    queryClient.invalidateQueries({ queryKey: ['requirements'] });
    queryClient.invalidateQueries({ queryKey: ['task-related', entityId] });
    queryClient.invalidateQueries({ queryKey: ['issue', entityId] });
    queryClient.invalidateQueries({ queryKey: ['work-queue'] });
    queryClient.invalidateQueries({ queryKey: ['project-stats'] });
  };

  const action = useMutation({
    mutationFn: (input: { label: string; run: () => Promise<unknown> }) => input.run(),
    onSuccess: (_data, input) => {
      toast(`「${input.label}」已执行`, 'success');
      setRejecting(false);
      setResolving(false);
      setReopening(false);
      setPausing(false);
      setComments('');
      setResolution('');
      setReopenReason('');
      setPauseReason('');
      invalidate();
    },
    onError: (err, input) => {
      // complete 裁决失败：missingConditions 逐项中文化
      if (err instanceof ApiError) {
        const missing = missingConditionsText(err);
        if (missing) {
          toast(`${input.label}失败：${missing}`, 'error');
          return;
        }
      }
      toastApiError(err, `${input.label}失败`);
    },
  });

  const busy = action.isPending;
  const run = (label: string, fn: () => Promise<unknown>) => action.mutate({ label, run: fn });

  /** 按实体类型 + 状态收集按钮/提示 */
  const buttons: React.ReactNode[] = [];
  const hints: string[] = [];

  if (entityType === 'requirement' || entityType === 'design' || entityType === 'task') {
    if (s === 'draft' || s === 'changes_requested' || s === 'clarifying') {
      buttons.push(
        <button key="submit" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('提交评审', () => api.submitEntityReview(entityType, entityId))}>
          提交评审
        </button>,
      );
    }
    if (s === 'submitted_for_review') {
      buttons.push(
        <button key="approve" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('评审通过', () => api.approveEntity(entityType, entityId))}>
          通过
        </button>,
        <button key="reject" className="btn btn--sm btn--danger" disabled={busy}
          onClick={() => setRejecting((v) => !v)}>
          打回
        </button>,
      );
    }
  }

  // 重新打开（UI 重设计 §9.5，D2 可重做）：done 的需求/功能点/任务回到工作态
  if ((entityType === 'requirement' || entityType === 'feature' || entityType === 'task') && s === 'done') {
    buttons.push(
      <button key="reopen" className="btn btn--sm" disabled={busy} onClick={() => setReopening((v) => !v)}>
        重新打开
      </button>,
    );
  }

  if (entityType === 'design' && s === 'approved') {
    buttons.push(
      <button key="freeze" className="btn btn--sm" disabled={busy}
        onClick={() => run('冻结设计', () => api.freezeDesignDoc(entityId))}>
        冻结
      </button>,
    );
  }

  if (entityType === 'task') {
    if (s === 'ready') {
      buttons.push(
        <button key="claim" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('认领任务', () => api.claimTask(entityId))}>
          认领
        </button>,
      );
    }
    if (s === 'claimed') {
      buttons.push(
        <button key="start" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('开始开发', () => api.startTask(entityId))}>
          开始
        </button>,
      );
    }
    // 释放：claimed/in_progress 的人工放弃入口（任务回 ready，可被他人重新领取）
    if (s === 'claimed' || s === 'in_progress') {
      buttons.push(
        <button key="release" className="btn btn--sm" disabled={busy}
          onClick={() => {
            if (window.confirm('释放任务将清空当前领取与租约，任务回到 ready。确定释放吗？')) {
              run('释放任务', () => api.releaseTask(entityId));
            }
          }}>
          释放任务
        </button>,
      );
    }
    // 人工暂停（UI 重设计 §9.6）：交付链路中的任务可被协调者按下暂停键
    if (['ready', 'claimed', 'in_progress', 'changeset_submitted', 'ci_running', 'code_reviewing', 'testing', 'test_failed', 'review_failed'].includes(s)) {
      buttons.push(
        <button key="block" className="btn btn--sm" disabled={busy} onClick={() => setPausing((v) => !v)}>
          暂停
        </button>,
      );
    }
    // blocked / context_stale 的人工出口（此前后端有端点、前端无入口，只能看不能解）
    if (s === 'blocked') {
      buttons.push(
        <button key="unblock" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('解除阻塞', () => api.unblockTask(entityId))}>
          解除阻塞
        </button>,
      );
      hints.push('解除前请确认阻塞原因已消除（依赖已完成 / 升级问题已了结）');
    }
    if (s === 'context_stale') {
      buttons.push(
        <button key="refresh-ctx" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('刷新上下文', () => api.refreshTaskContext(entityId))}>
          确认新上下文并恢复
        </button>,
      );
      hints.push('上游需求/设计/契约已变更：请先查看最新内容，确认无冲突后再恢复任务');
    }
    if (s === 'test_failed' || s === 'review_failed') {
      hints.push('等待 Agent 修复（测试/评审未通过由负责 Agent 提交新变更集修复）');
    }
    // 交付期状态：complete 由服务端裁决（缺条件时 409 并列出 missingConditions）
    if (['in_progress', 'changeset_submitted', 'code_reviewing', 'testing', 'passed', 'ci_passed'].includes(s)) {
      buttons.push(
        <button key="complete" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('标记完成', () => api.completeTask(entityId))}>
          标记完成
        </button>,
      );
    }
  }

  if (entityType === 'issue') {
    if (s === 'open' || s === 'fixing') {
      buttons.push(
        <button key="resolve" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => setResolving((v) => !v)}>
          标记已解决
        </button>,
        <button key="wontfix" className="btn btn--sm" disabled={busy}
          onClick={() => {
            if (window.confirm('确认以"不修复（wont_fix）"关闭该问题？关闭后不再阻塞任务完成。')) {
              run('不修复关闭', () => api.closeIssue(entityId, { reason: 'wont_fix' }));
            }
          }}>
          不修复关闭
        </button>,
      );
    }
    if (s === 'resolved') {
      buttons.push(
        <button key="verify-pass" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('验证通过', () => api.verifyIssue(entityId, true))}>
          验证通过
        </button>,
        <button key="verify-fail" className="btn btn--sm btn--danger" disabled={busy}
          onClick={() => run('验证不通过', () => api.verifyIssue(entityId, false))}>
          验证不通过
        </button>,
      );
    }
    // verified → closed：complete 的"已了结"口径不含 verified，人类必须能走完 close 这步
    if (s === 'verified') {
      buttons.push(
        <button key="close" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('关闭问题', () => api.closeIssue(entityId))}>
          关闭问题
        </button>,
      );
      hints.push('验证已通过：关闭后该问题不再计入任务完成的阻塞条件');
    }
  }

  if (buttons.length === 0 && hints.length === 0) return null;

  return (
    <section className="drawer__actions">
      {buttons.length > 0 && <div className="drawer__actions-row">{buttons}</div>}
      {hints.map((h, i) => (
        <div key={i} className="drawer__actions-hint">{h}</div>
      ))}

      {/* 打回：需填写评审意见（POST /reviews changes_requested） */}
      {rejecting && (
        <div className="drawer__actions-form">
          <textarea
            className="input form-textarea drawer__actions-textarea"
            placeholder="打回意见（必填）：说明需要修改的内容…"
            value={comments}
            onChange={(e) => setComments(e.target.value)}
          />
          <div className="drawer__actions-row">
            <button
              className="btn btn--sm btn--danger"
              disabled={busy || !comments.trim() || version === undefined}
              onClick={() =>
                run('打回', () =>
                  api.requestChanges({
                    targetType: reviewTargetType(entityType),
                    targetId: entityId,
                    targetVersion: version!,
                    comments: comments.trim(),
                  }),
                )
              }
            >
              确认打回
            </button>
            <button className="btn btn--sm" disabled={busy} onClick={() => setRejecting(false)}>取消</button>
          </div>
        </div>
      )}

      {/* 重新打开：原因入时间线（D2 可审核）；任务重开会作废旧变更集证据链 */}
      {reopening && (
        <div className="drawer__actions-form">
          <textarea
            className="input form-textarea drawer__actions-textarea"
            placeholder={
              entityType === 'task'
                ? '重开原因（建议填写）：重开将作废现有变更集证据链，任务回到就绪待领取…'
                : '重开原因（建议填写）：说明为什么需要重做…'
            }
            value={reopenReason}
            onChange={(e) => setReopenReason(e.target.value)}
          />
          <div className="drawer__actions-row">
            <button
              className="btn btn--sm btn--danger"
              disabled={busy}
              onClick={() => run('重新打开', () => api.reopenEntity(entityType, entityId, reopenReason.trim() || undefined))}
            >
              确认重开
            </button>
            <button className="btn btn--sm" disabled={busy} onClick={() => setReopening(false)}>取消</button>
          </div>
        </div>
      )}

      {/* 人工暂停：原因入时间线；租约保持，解除后原持有者继续 */}
      {pausing && (
        <div className="drawer__actions-form">
          <textarea
            className="input form-textarea drawer__actions-textarea"
            placeholder="暂停原因（建议填写）：如 等待合规确认 / 上游接口未定…"
            value={pauseReason}
            onChange={(e) => setPauseReason(e.target.value)}
          />
          <div className="drawer__actions-row">
            <button
              className="btn btn--sm btn--danger"
              disabled={busy}
              onClick={() => run('暂停任务', () => api.blockTask(entityId, pauseReason.trim() || undefined))}
            >
              确认暂停
            </button>
            <button className="btn btn--sm" disabled={busy} onClick={() => setPausing(false)}>取消</button>
          </div>
        </div>
      )}

      {/* Issue 解决：需填写 resolution 说明 */}
      {resolving && (
        <div className="drawer__actions-form">
          <textarea
            className="input form-textarea drawer__actions-textarea"
            placeholder="解决说明（必填）：如何修复的、验证方式…"
            value={resolution}
            onChange={(e) => setResolution(e.target.value)}
          />
          <div className="drawer__actions-row">
            <button
              className="btn btn--sm btn--primary"
              disabled={busy || !resolution.trim()}
              onClick={() => run('标记已解决', () => api.resolveIssue(entityId, resolution.trim()))}
            >
              确认解决
            </button>
            <button className="btn btn--sm" disabled={busy} onClick={() => setResolving(false)}>取消</button>
          </div>
        </div>
      )}
    </section>
  );
}
