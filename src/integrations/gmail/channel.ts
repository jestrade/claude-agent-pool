import type { NotificationChannel } from '../channel.ts';
import { type Connect, sendGmail } from './client.ts';
import { formatEmail } from './messages.ts';
import type { GmailSettings } from './settings.ts';

/** Sends each event as an email, with the settings as they are at that moment. */
export function gmailChannel(settings: GmailSettings, connect?: Connect): NotificationChannel {
  return {
    notify(event) {
      void sendGmail(settings.config(), formatEmail(event), connect);
    },
  };
}
