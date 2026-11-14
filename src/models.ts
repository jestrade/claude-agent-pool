import type { Effort, ModelTier } from './types.ts';

/** Cheapest to most expensive. The system never escalates past the last one on its own. */
export const LADDER: readonly ModelTier[] = ['haiku', 'sonnet', 'opus'];
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high'];

export function isModelTier(v: unknown): v is ModelTier {
  return typeof v === 'string' && (LADDER as readonly string[]).includes(v);
}

export function isEffort(v: unknown): v is Effort {
  return typeof v === 'string' && (EFFORTS as readonly string[]).includes(v);
}

/** The next tier up the ladder, or null at the top. */
export function nextTier(model: ModelTier): ModelTier | null {
  const i = LADDER.indexOf(model);
  return i < LADDER.length - 1 ? LADDER[i + 1]! : null;
}
