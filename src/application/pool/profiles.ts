import type { Role } from '../../domain/roles.ts';
import type { AgentProfile, Store } from '../../infrastructure/db.ts';

const DEFAULT_NAMES: Record<string, string> = {
  director: 'Dana',
  prioritizer: 'Pablo',
  analyst: 'Ana',
  researcher: 'Remy',
  architect: 'Ariel',
  designer: 'Dalia',
  developer: 'Dario',
  tester: 'Tess',
  reviewer: 'Rita',
  security: 'Sam',
  documenter: 'Dora',
  integrator: 'Iris',
  dashboard: 'Dani',
  publisher: 'Paula',
  pmo: 'Marta',
  process: 'Nora',
  metrics: 'Hugo',
};

/** Each role's default pixel-art character (public/office/characters). */
const DEFAULT_AVATARS: Record<string, string> = {
  director: 'char_23',
  prioritizer: 'char_09',
  analyst: 'char_13',
  researcher: 'char_21',
  architect: 'char_16',
  designer: 'char_06',
  developer: 'char_20',
  tester: 'char_15',
  reviewer: 'char_03',
  security: 'char_18',
  documenter: 'char_17',
  integrator: 'char_14',
  dashboard: 'char_11',
  publisher: 'char_08',
  pmo: 'char_04',
  process: 'char_05',
  metrics: 'char_07',
};

/** Each agent's name, character and description: what the user saved, or the default. */
export function profilesOf(roles: Map<string, Role>, store: Store): Record<string, AgentProfile> {
  const saved = store.profiles();
  const out: Record<string, AgentProfile> = {};
  for (const role of roles.values()) {
    out[role.name] = saved[role.name] ?? {
      name: DEFAULT_NAMES[role.name] ?? role.title,
      avatar: DEFAULT_AVATARS[role.name] ?? 'char_01',
      description: role.description,
    };
  }
  return out;
}
