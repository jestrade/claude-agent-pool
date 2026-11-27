import type { DirectorChat } from '../../application/director-chat.ts';
import type { Pool } from '../../application/pool/pool.ts';
import type { BillingSource } from '../../integrations/billing/source.ts';
import type { UsageSource } from '../../integrations/claude-usage/source.ts';
import type { ClickUpSync } from '../../integrations/clickup.ts';
import type { GmailSettings } from '../../integrations/gmail/settings.ts';
import type { WhatsAppSettings } from '../../integrations/whatsapp/settings.ts';
import type { LinksStore } from '../../infrastructure/links.ts';
import type { EventHub } from './events.ts';

/** What the routes work with. Built once, in server.ts. */
export interface AppContext {
  pool: Pool;
  hub: EventHub;
  chat: DirectorChat;
  whatsapp: WhatsAppSettings;
  gmail: GmailSettings;
  /** The links of the Projects live tab, kept in data/links.json. */
  links: LinksStore;
  clickUp: ClickUpSync | null;
  /** Where the project costs come from; null until BILLING_TABLE is set. */
  billing: BillingSource | null;
  /** Where the Claude Code sessions (models, tokens, cost) come from. */
  claudeUsage: UsageSource;
  /** The folders where the user's projects live; the first one is where new projects are created. */
  projectDirs: string[];
  /** Registered projects plus the repositories found in the projects folders. */
  allProjects(): string[];
}
