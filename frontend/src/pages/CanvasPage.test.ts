import { describe, expect, it } from 'vitest';
import { canvasProjectionFocusTarget } from '../components/Canvas/canvasWindow';
import {
  drawerTargetFromGraphQuery,
  graphQueryWithDrawerTarget,
  graphRouteCanSyncSelection,
  graphRouteQueryFromHash,
  graphRouteTargetMatchesSelection,
} from './canvasDeepLink';

describe('Canvas drawer deep links', () => {
  it.each([
    ['requirement', 'requirement-a', 'design'],
    ['task', 'task-a', 'verification'],
  ] as const)('round-trips %s workflowStage with canonical query parameters', (entityType, entityId, stage) => {
    const query = graphQueryWithDrawerTarget(new URLSearchParams('keep=1'), {
      entityType,
      entityId,
      workflowStage: stage,
    });

    expect(query.get('ws')).toBe(stage);
    expect(query.get('f')).toBeNull();
    expect(query.get('s')).toBeNull();
    expect(query.get('keep')).toBe('1');
    expect(drawerTargetFromGraphQuery(query)).toMatchObject({ entityType, entityId, workflowStage: stage });
  });

  it('drops unsupported Feature review parameters and rejects a mismatched workflow stage', () => {
    const feature = graphQueryWithDrawerTarget(new URLSearchParams('f=feature-old&s=verification'), {
      entityType: 'feature',
      entityId: 'feature-a',
    });
    expect(feature.get('f')).toBeNull();
    expect(feature.get('s')).toBeNull();
    expect(drawerTargetFromGraphQuery(new URLSearchParams('e=feature:feature-a&f=old&s=verification')))
      .toEqual({ entityType: 'feature', entityId: 'feature-a' });
    expect(drawerTargetFromGraphQuery(new URLSearchParams('e=requirement:r1&ws=acceptance'))?.workflowStage)
      .toBeUndefined();
  });

  it.each([
    ['e=requirement:requirement-a', 'requirement_analysis_phase'],
    ['e=requirement:requirement-a&ws=design', 'requirement_design_phase'],
    ['e=requirement:requirement-a&ws=split', 'task_split_phase'],
    ['e=task:task-a&ws=development', 'task'],
    ['e=task:task-a&ws=verification', 'verification_phase'],
    ['e=task:task-a&ws=acceptance', 'acceptance_phase'],
  ] as const)('keeps the %s drawer fact while focusing %s', (query, projectedType) => {
    const target = drawerTargetFromGraphQuery(new URLSearchParams(query));
    expect(target).not.toBeNull();
    expect(target?.entityType).toMatch(/^(requirement|task)$/);
    expect(canvasProjectionFocusTarget(
      target!.entityType,
      target!.entityId,
      target!.workflowStage,
    )).toEqual({ entityType: projectedType, entityId: target!.entityId });
  });

  it('blocks reverse hash synchronization until an external deep link has hydrated selection', () => {
    const target = drawerTargetFromGraphQuery(
      new URLSearchParams('e=requirement:requirement-a&ws=design'),
    );
    expect(graphRouteTargetMatchesSelection(target, null)).toBe(false);
    expect(graphRouteTargetMatchesSelection(target, {
      entityType: 'requirement',
      entityId: 'requirement-a',
      workflowStage: 'analysis',
    })).toBe(false);
    expect(graphRouteTargetMatchesSelection(target, {
      entityType: 'requirement',
      entityId: 'requirement-a',
      workflowStage: 'design',
    })).toBe(true);

    const query = 'e=requirement%3Arequirement-a&ws=design';
    expect(graphRouteQueryFromHash(`#/graph?${query}`)).toBe(query);
    expect(graphRouteQueryFromHash('#/requirements')).toBeNull();
    expect(graphRouteCanSyncSelection(`#/graph?${query}`, '', '')).toBe(false);
    expect(graphRouteCanSyncSelection(`#/graph?${query}`, query, null)).toBe(false);
    expect(graphRouteCanSyncSelection(`#/graph?${query}`, query, query)).toBe(true);
  });

  it('does not treat a plain graph route as hydrated while a stale drawer target is selected', () => {
    expect(graphRouteTargetMatchesSelection(null, {
      entityType: 'requirement',
      entityId: 'requirement-a',
      workflowStage: 'split',
    })).toBe(false);
    expect(graphRouteTargetMatchesSelection(null, null)).toBe(true);
  });
});
