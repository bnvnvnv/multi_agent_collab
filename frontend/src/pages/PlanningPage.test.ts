import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Feature } from '../api/types';
import {
  buildFeatureCreateInput,
  featureAcceptanceCriteriaPayload,
  TaskForm,
  taskFeatureIdsPayload,
} from './PlanningPage';

describe('PlanningPage Feature acceptance criteria', () => {
  it('creates one deterministic, Requirement-traceable id for every non-empty criterion', () => {
    const requirementId = '11111111-2222-4333-8444-555555555555';
    const markdown = `
      - 支付成功后展示订单号

      2. 退款失败时保留原始错误码
      支持键盘确认
      - 支付成功后展示订单号
    `;

    const first = featureAcceptanceCriteriaPayload(markdown, requirementId);
    const second = featureAcceptanceCriteriaPayload(markdown, requirementId);

    expect(first).toEqual(second);
    expect(first.acceptanceCriteria).toEqual([
      '支付成功后展示订单号',
      '退款失败时保留原始错误码',
      '支持键盘确认',
      '支付成功后展示订单号',
    ]);
    expect(first.acceptanceCriteriaIds).toHaveLength(first.acceptanceCriteria.length);
    expect(first.acceptanceCriteriaIds.every((id) => id.startsWith(`REQ-${requirementId}:AC-`))).toBe(true);
    expect(new Set(first.acceptanceCriteriaIds).size).toBe(first.acceptanceCriteriaIds.length);
    expect(first.acceptanceCriteriaIds[3]).toBe(`${first.acceptanceCriteriaIds[0]}-2`);
  });

  it('submits ids beside the structured acceptance criteria in the create payload', () => {
    const payload = buildFeatureCreateInput({
      projectId: 'project-a',
      requirementId: 'requirement-a',
      title: '  支付确认  ',
      summary: '  支付完成反馈  ',
      markdown: '- 返回订单号\n- 失败可重试',
    });

    expect(payload).toMatchObject({
      projectId: 'project-a',
      requirementIds: ['requirement-a'],
      title: '支付确认',
      summary: '支付完成反馈',
      structuredJson: { acceptanceCriteria: ['返回订单号', '失败可重试'] },
    });
    expect(payload.acceptanceCriteriaIds).toHaveLength(2);
    expect(payload.acceptanceCriteriaIds).not.toContain('');
  });

  it('keeps an id stable across Markdown bullet and whitespace-only formatting changes', () => {
    const plain = featureAcceptanceCriteriaPayload('支付成功后  展示订单号', 'requirement-a');
    const bullet = featureAcceptanceCriteriaPayload('  - 支付成功后 展示订单号  ', 'requirement-a');

    expect(plain).toEqual(bullet);
  });
});

describe('PlanningPage Task Feature coverage', () => {
  it('keeps every selected Feature exactly once in the Task contract payload', () => {
    expect(taskFeatureIdsPayload([
      ' feature-checkout ',
      'feature-payment',
      'feature-checkout',
      '',
    ])).toEqual(['feature-checkout', 'feature-payment']);
  });

  it('renders every Requirement Feature as an explicit multi-select option', () => {
    const features: Feature[] = [
      { id: 'feature-checkout', seq: 12, projectId: 'project-a', title: '结算入口', status: 'ready', version: 1 },
      { id: 'feature-payment', seq: 13, projectId: 'project-a', title: '支付确认', status: 'ready', version: 1 },
    ];
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const markup = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(TaskForm, {
          projectId: 'project-a',
          requirementId: 'requirement-a',
          features,
          initialFeatureId: 'feature-checkout',
          contracts: [],
          existingTasks: [],
          importedDraft: null,
          onCreated: () => undefined,
        }),
      ),
    );

    expect(markup).toContain('data-testid="task-feature-coverage"');
    expect(markup).toContain('FEAT-12 · 结算入口');
    expect(markup).toContain('FEAT-13 · 支付确认');
    expect(markup.match(/type="checkbox"/g)).toHaveLength(2);
    expect(markup.match(/checked=""/g)).toHaveLength(1);
  });
});
