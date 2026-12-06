import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** POST /api/notifications/:notificationId/read — marks one of the signed-in person's own notifications read. */
export const readNotification = defineEndpoint({
  params: idParams('notificationId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.markNotificationRead(params.notificationId, session));
  }
});
