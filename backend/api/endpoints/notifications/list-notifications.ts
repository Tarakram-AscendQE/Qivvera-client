import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';

/** GET /api/notifications — the signed-in person's own notifications (newest 50) and how many are unread. */
export const listNotifications = defineEndpoint({
  async handle({ services: { evaluation }, session }) {
    return reply(await evaluation!.notifications(session));
  }
});
