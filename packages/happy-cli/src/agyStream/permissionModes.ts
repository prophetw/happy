import type { Metadata, PermissionMode } from '@/api/types';

const acpPermissionModes = {
  default: 'default',
  auto: 'auto',
  acceptEdits: 'accept-edits',
  bypassPermissions: 'default',
  yolo: 'default',
  plan: 'plan',
} as const;

export function nativeAgyPermissionMode(mode: PermissionMode): string | undefined {
  return Object.hasOwn(acpPermissionModes, mode) ? acpPermissionModes[mode as keyof typeof acpPermissionModes] : undefined;
}

export function unsupportedAgyPermission(mode: string | undefined): string | undefined {
  if (mode === 'read-only' || mode === 'safe-yolo') {
    return `AGY cannot enforce permission mode "${mode}". Choose a supported mode or an agent that enforces it.`;
  }
  return undefined;
}

export function allowsAgyStreamJsonTools(mode: PermissionMode): boolean {
  return mode === 'bypassPermissions' || mode === 'yolo';
}

export const agyStreamJsonPermissionError =
  'AGY stream-json cannot enforce approval permissions. Use an ACP session, or explicitly select full tool access.';

export function savedAgyAcpPermissionMode(metadata: Pick<Metadata, 'agyAcpPermissionMode' | 'currentOperatingModeCode'>): PermissionMode | undefined {
  if (metadata.agyAcpPermissionMode !== undefined) {
    return nativeAgyPermissionMode(metadata.agyAcpPermissionMode) ? metadata.agyAcpPermissionMode : undefined;
  }
  // Older ACP records store only the native mode. Native 'default' does not
  // distinguish Happy's approval mode from bypass, so require approvals.
  switch (metadata.currentOperatingModeCode) {
    case 'default': return 'default';
    case 'auto': return 'auto';
    case 'accept-edits': return 'acceptEdits';
    case 'plan': return 'plan';
    default: return undefined;
  }
}
