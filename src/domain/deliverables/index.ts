import type { Task, TaskKind } from '../types.ts';
import { ADVISORY } from './advisory.ts';
import { CODE } from './code.ts';
import { DASHBOARD } from './dashboard.ts';
import type { Deliverable } from './shared.ts';

export type { Deliverable, PlanStep, PromptInput } from './shared.ts';

export const DELIVERABLES: Record<TaskKind, Deliverable> = { code: CODE, dashboard: DASHBOARD, advisory: ADVISORY };

export const deliverableOf = (task: Task): Deliverable => DELIVERABLES[task.kind ?? 'code'];
