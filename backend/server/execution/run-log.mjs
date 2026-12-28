/**
 * What the programs of a run printed, as it is stored and shown: the end of it, as plain text. It comes from code that Qivvera does not
 * control, so it is cleaned here and only ever shown as text.
 *
 * Qivvera's own tokens never enter a container, so none can be printed there. What looks like one (a key somebody committed) is masked all the
 * same, and so is what looks like a bank account number, as in the facts (runner/shared.mjs).
 */
import { masked } from './tokens.mjs';

export const LOG_LIMIT = 20_000;

const ESCAPES = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
const ACCOUNT = /\b\d{9,18}\b/g;

export function cleaned(text) {
    // A progress line that rewrites itself keeps only its last state.
    const plain = text.replace(ESCAPES, '').replace(/\r\n/g, '\n').replace(/[^\n]*\r/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').toWellFormed();
    return masked(plain).replace(ACCOUNT, n => `**** ${n.slice(-4)}`);
}

export function createRunLog(limit = LOG_LIMIT) {
    let kept = '';
    return {
        add(text) {
            kept += text;
            if (kept.length > 8 * limit) kept = kept.slice(-4 * limit);
        },
        /** At most `limit` characters; when something was left out, it starts with a whole line. */
        text() {
            const all = cleaned(kept);
            if (all.length <= limit) return all.trim();
            const end = all.slice(-(limit - 40)), line = end.indexOf('\n');
            return `(only the end is kept)\n${line >= 0 && line < end.length - 1 ? end.slice(line + 1) : end}`.trim();
        },
    };
}
