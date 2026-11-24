import type { NotificationChannel } from '../channel.ts';
import { sendWhatsApp } from './client.ts';
import { formatEvent } from './messages.ts';
import type { WhatsAppSettings } from './settings.ts';

/** Sends each event as a WhatsApp message, with the settings as they are at that moment. */
export function whatsappChannel(settings: WhatsAppSettings): NotificationChannel {
  return {
    notify(event) {
      void sendWhatsApp(settings.config(), formatEvent(event));
    },
  };
}
