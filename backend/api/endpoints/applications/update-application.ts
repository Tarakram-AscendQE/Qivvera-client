import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * PATCH /api/applications/:applicationId — the Edit application form's name and description ({ name, description }).
 * 200 with { application }. 400 for invalid input, 403 unless an Author on the application, 404 for an unknown
 * application (or another tenant's), 409 DUPLICATE_APPLICATION or APPLICATION_ARCHIVED. Its integrations change
 * through PATCH /api/applications/:applicationId/integrations.
 */
export const updateApplication = defineEndpoint({
  params: idParams('applicationId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.updateApplication(params.applicationId, await readBody(), session));
  }
});
