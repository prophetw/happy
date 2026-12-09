import type { Metadata } from '@/api/types';
import type { SessionConfigOption, SessionModeState, SessionModelState } from '@agentclientprotocol/sdk';

type SupportedCategory = 'mode' | 'model' | 'thought_level';

const SUPPORTED_CATEGORIES = new Set<SupportedCategory>(['mode', 'model', 'thought_level']);

type MetadataOption = {
  code: string;
  value: string;
  description?: string | null;
};

export type AcpSessionConfigSnapshot = {
  configOptions?: SessionConfigOption[] | null;
  modes?: SessionModeState | null;
  models?: SessionModelState | null;
  currentModeId?: string | null;
};

type AcpMetadata = Pick<Metadata, 'models' | 'currentModelCode' | 'operatingModes'
  | 'currentOperatingModeCode' | 'thoughtLevels' | 'currentThoughtLevelCode'>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function isOptionValue(value: unknown): value is { value: string; name: string; description?: string | null } {
  if (!isRecord(value)) {
    return false;
  }
  return typeof value.value === 'string' && typeof value.name === 'string';
}

function isOptionGroup(value: unknown): value is { options: unknown[] } {
  if (!isRecord(value)) {
    return false;
  }
  return Array.isArray(value.options);
}

export function flattenConfigSelectOptions(options: unknown): MetadataOption[] {
  if (!Array.isArray(options)) {
    return [];
  }

  const flattened: MetadataOption[] = [];

  for (const entry of options) {
    if (isOptionValue(entry)) {
      flattened.push({
        code: entry.value,
        value: entry.name,
        ...(entry.description !== undefined ? { description: entry.description } : {}),
      });
      continue;
    }

    if (isOptionGroup(entry)) {
      for (const grouped of entry.options) {
        if (!isOptionValue(grouped)) {
          continue;
        }
        flattened.push({
          code: grouped.value,
          value: grouped.name,
          ...(grouped.description !== undefined ? { description: grouped.description } : {}),
        });
      }
    }
  }

  return flattened;
}

function findConfigOptionByCategory(
  configOptions: SessionConfigOption[],
  category: SupportedCategory,
): SessionConfigOption | null {
  for (const option of configOptions) {
    if (option.type !== 'select') {
      continue;
    }
    if (option.category !== category) {
      continue;
    }
    return option;
  }
  return null;
}

function applyConfigCategory(
  metadata: AcpMetadata,
  option: SessionConfigOption | null,
  kind: SupportedCategory,
): void {
  if (!option) {
    if (kind === 'model') {
      delete metadata.models;
      delete metadata.currentModelCode;
    } else if (kind === 'mode') {
      delete metadata.operatingModes;
      delete metadata.currentOperatingModeCode;
    } else if (kind === 'thought_level') {
      delete metadata.thoughtLevels;
      delete metadata.currentThoughtLevelCode;
    }
    return;
  }

  const values = flattenConfigSelectOptions(option.options);
  const currentCode = option.currentValue;

  if (kind === 'model') {
    metadata.models = values;
    metadata.currentModelCode = currentCode;
    return;
  }

  if (kind === 'mode') {
    metadata.operatingModes = values;
    metadata.currentOperatingModeCode = currentCode;
    return;
  }

  metadata.thoughtLevels = values;
  metadata.currentThoughtLevelCode = currentCode;
}

/**
 * Flatten the `model`-category select option into the wire shape the app's
 * model picker consumes (`metadata.models` options). Shared by the live
 * session path and the daemon's pre-spawn dsh catalog probe, so the two can
 * never disagree about how grouped options flatten.
 *
 * Returns null when the config options carry no model selector.
 */
export function extractModelCatalogFromConfigOptions(
  configOptions: SessionConfigOption[],
): { options: MetadataOption[]; currentCode: string | null } | null {
  const modelOption = findConfigOptionByCategory(configOptions, 'model');
  if (!modelOption) {
    return null;
  }
  return {
    options: flattenConfigSelectOptions(modelOption.options),
    currentCode: modelOption.currentValue ?? null,
  };
}

export function extractConfigOptionsFromPayload(payload: unknown): SessionConfigOption[] | null {
  if (Array.isArray(payload)) {
    return payload as SessionConfigOption[];
  }
  if (isRecord(payload) && Array.isArray(payload.configOptions)) {
    return payload.configOptions as SessionConfigOption[];
  }
  return null;
}

export function extractModeStateFromPayload(payload: unknown): SessionModeState | null {
  if (!isRecord(payload)) {
    return null;
  }
  if (!Array.isArray(payload.availableModes)) {
    return null;
  }
  if (typeof payload.currentModeId !== 'string') {
    return null;
  }
  return payload as SessionModeState;
}

export function extractModelStateFromPayload(payload: unknown): SessionModelState | null {
  if (!isRecord(payload)) {
    return null;
  }
  if (!Array.isArray(payload.availableModels)) {
    return null;
  }
  if (typeof payload.currentModelId !== 'string') {
    return null;
  }
  return payload as SessionModelState;
}

export function extractCurrentModeIdFromPayload(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return null;
  }
  if (typeof payload.currentModeId !== 'string') {
    return null;
  }
  return payload.currentModeId;
}

export function mergeAcpSessionConfigIntoMetadata<T extends AcpMetadata>(metadata: T, snapshot: AcpSessionConfigSnapshot): T & AcpMetadata {
  const next: T & AcpMetadata = { ...metadata };

  let hasModeFromConfig = false;
  let hasModelFromConfig = false;

  if (Array.isArray(snapshot.configOptions)) {
    const filtered = snapshot.configOptions.filter(
      (option) => option.type === 'select' && typeof option.category === 'string' && SUPPORTED_CATEGORIES.has(option.category as SupportedCategory),
    );

    const modeOption = findConfigOptionByCategory(filtered, 'mode');
    const modelOption = findConfigOptionByCategory(filtered, 'model');
    const thoughtLevelOption = findConfigOptionByCategory(filtered, 'thought_level');

    hasModeFromConfig = modeOption !== null;
    hasModelFromConfig = modelOption !== null;

    applyConfigCategory(next, modeOption, 'mode');
    applyConfigCategory(next, modelOption, 'model');
    applyConfigCategory(next, thoughtLevelOption, 'thought_level');
  }

  if (!hasModelFromConfig && snapshot.models) {
    next.models = snapshot.models.availableModels.map((model) => ({
      code: model.modelId,
      value: model.name,
      ...(model.description !== undefined ? { description: model.description } : {}),
    }));
    next.currentModelCode = snapshot.models.currentModelId;
  }

  if (!hasModeFromConfig && snapshot.modes) {
    next.operatingModes = snapshot.modes.availableModes.map((mode) => ({
      code: mode.id,
      value: mode.name,
      ...(mode.description !== undefined ? { description: mode.description } : {}),
    }));
    next.currentOperatingModeCode = snapshot.modes.currentModeId;
  }

  if (snapshot.currentModeId) {
    next.currentOperatingModeCode = snapshot.currentModeId;
  }

  return next;
}

export function codeBuddyNativeEfforts(meta: Record<string, unknown> | null | undefined): string[] | undefined {
  if (!Array.isArray(meta?.effortOptions)) return undefined;
  return [...new Set(flattenConfigSelectOptions(meta.effortOptions).map(option => option.code)
    .filter(code => /^[A-Za-z0-9_.:\[\]-]{1,128}$/.test(code)))].slice(0, 32);
}
