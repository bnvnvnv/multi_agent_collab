import { createContext } from 'react';
import type { DrawerMode, DrawerTarget } from '../../state/canvas';
import { drawerTargetFor, type EntityFlowNode } from './canvasMapping';

export type CanvasNodeActivationHandler = (
  node: Pick<EntityFlowNode, 'id' | 'data'>,
  mode: DrawerMode,
) => void;

export interface CanvasNodeActivation {
  selectedNodeId: string;
  railPhase: EntityFlowNode['data']['phase'] | null;
  drawerTarget: DrawerTarget;
  drawerMode: DrawerMode;
}

/** Mouse and keyboard activation must produce exactly the same canvas and Drawer state. */
export function resolveCanvasNodeActivation(
  node: Pick<EntityFlowNode, 'id' | 'data'>,
  mode: DrawerMode,
): CanvasNodeActivation {
  return {
    selectedNodeId: node.id,
    railPhase: node.data.phase ?? null,
    drawerTarget: drawerTargetFor(node.data),
    drawerMode: mode,
  };
}

export function isCanvasNodeActivationKey(key: string): boolean {
  return key === 'Enter' || key === ' ';
}

export const CanvasNodeActivationContext = createContext<CanvasNodeActivationHandler | null>(null);
