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

  /** 动作成功后：失效详情/画布/时间线，一律以后端为准 */
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['entity'] });
    queryClient.invalidateQueries({ queryKey: ['canvas'] });
    queryClient.invalidateQueries({ queryKey: ['timeline'] });
    queryClient.invalidateQueries({ queryKey: ['requirements'] });
    queryClient.invalidateQueries({ queryKey: ['task-related', entityId] });
    queryClient.invalidateQueries({ queryKey: ['issue', entityId] });
  };

  const action = useMutation({
    mutationFn: (input: { label: string; run: () => Promise<unknown> }) => input.run(),
    onSuccess: (_data, input) => {
      toast(`「${input.label}」已执行`, 'success');
      setRejecting(false);
      setResolving(false);
      setComments('');
      setResolution('');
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
