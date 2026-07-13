import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import ActionBar from './ActionBar';

function renderActionBar(entityType: string, status: string): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ActionBar entityType={entityType} entityId="entity-a" status={status} />
    </QueryClientProvider>,
  );
}

describe('ActionBar workflow ownership', () => {
  it('does not expose generic Requirement review actions owned by WorkflowStageReviewPanel', () => {
    expect(renderActionBar('requirement', 'draft')).not.toContain('提交评审');
    expect(renderActionBar('requirement', 'submitted_for_review')).not.toContain('>通过<');
  });

  it('does not expose direct Task completion in any delivery state', () => {
    for (const status of ['in_progress', 'changeset_submitted', 'code_reviewing', 'testing', 'passed', 'ci_passed']) {
      expect(renderActionBar('task', status), status).not.toContain('标记完成');
    }
  });

  it('keeps ordinary DesignDoc and Contract review actions', () => {
    expect(renderActionBar('design', 'draft')).toContain('提交评审');
    expect(renderActionBar('contract', 'submitted_for_review')).toContain('>通过<');
  });
});
