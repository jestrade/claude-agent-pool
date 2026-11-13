import type { Effort, ModelTier } from './types.ts';

/** Del más barato al más caro. El sistema nunca sube más allá del último por su cuenta. */
export const LADDER: readonly ModelTier[] = ['haiku', 'sonnet', 'opus'];
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high'];

export function isModelTier(v: unknown): v is ModelTier {
  return typeof v === 'string' && (LADDER as readonly string[]).includes(v);
}

export function isEffort(v: unknown): v is Effort {
  return typeof v === 'string' && (EFFORTS as readonly string[]).includes(v);
}

/** Siguiente nivel de la escalera, o null si ya está en el más alto. */
export function nextTier(model: ModelTier): ModelTier | null {
  const i = LADDER.indexOf(model);
  return i < LADDER.length - 1 ? LADDER[i + 1]! : null;
}
