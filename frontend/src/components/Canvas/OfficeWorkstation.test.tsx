import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import OfficeWorkstation, { workerPresentationState } from './OfficeWorkstation';

describe('OfficeWorkstation', () => {
  it('keeps persisted completion visible and lets the transition override other states', () => {
    expect(workerPresentationState('celebrate', false)).toBe('celebrate');
    expect(workerPresentationState('idle', true)).toBe('celebrate');
    expect(workerPresentationState('error', false)).toBe('error');
  });

  it('renders a complete seated Agent scene with legs, chair, desk, monitor and keyboard', () => {
    const markup = renderToStaticMarkup(
      <OfficeWorkstation
        worker={{ agentId: 'agent-a', name: '测试 Agent', role: 'test', state: 'busy' }}
      />,
    );

    expect(markup).toContain('data-worker-state="busy"');
    expect(markup).toContain('viewBox="0 0 120 88"');
    expect(markup).toContain('office-seat__chair');
    expect(markup).toContain('office-seat__legs');
    expect(markup).toContain('office-seat__desktop');
    expect(markup).toContain('office-seat__monitor');
    expect(markup).toContain('office-seat__keyboard');
    expect(markup).toContain('office-seat__person');
    expect(markup).toContain('office-seat__head');
    expect(markup).toContain('office-seat__screen-code');
    expect(markup).toContain('office-seat__arm--front');
    expect(markup).toContain('office-seat--busy');
    expect(markup).toContain('测试 Agent');
    expect(markup).toContain('工作中');
  });

  it.each(['idle', 'busy', 'error', 'celebrate'] as const)('exposes the %s state without losing the full workstation', (state) => {
    const markup = renderToStaticMarkup(
      <OfficeWorkstation worker={{ agentId: null, name: 'Agent', role: 'dev', state }} />,
    );
    expect(markup).toContain(`data-worker-state="${state}"`);
    expect(markup).toContain(`office-seat--${state}`);
    expect(markup).toContain('office-seat__screen');
    expect(markup).toContain('office-seat__chair');
  });

  it('separates persisted completion styling from the one-shot transition animation', () => {
    const persisted = renderToStaticMarkup(
      <OfficeWorkstation worker={{ agentId: null, name: '已完成', role: 'dev', state: 'celebrate' }} />,
    );
    const transitioning = renderToStaticMarkup(
      <OfficeWorkstation
        worker={{ agentId: null, name: '已完成', role: 'dev', state: 'celebrate' }}
        celebrating
      />,
    );
    expect(persisted).toContain('office-seat--celebrate');
    expect(persisted).not.toContain('is-celebrating');
    expect(transitioning).toContain('is-celebrating');
  });
});
