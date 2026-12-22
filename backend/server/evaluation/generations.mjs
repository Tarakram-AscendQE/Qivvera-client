/**
 * Generations of obligations (docs/obligation-generations.md): an evaluation is one generation of the obligations for a change at one
 * commit. The Author may generate again while nothing was sent for review, keep every generation, and choose which one is active. Only
 * the active generation takes review actions, new obligations, speculation decisions or a freeze; the others are kept and read-only.
 */
import { InputError } from '../workflow-input.mjs';

export function requireActive(evaluation) {
    if (evaluation.is_active === false)
        throw new InputError('GENERATION_NOT_ACTIVE', 'This is not the active generation of obligations for this change. Make it the active one first.', 409);
}
