/**
 * What looks like a password or an access token in text that people or programs wrote. A log has it masked (run-log.mjs); start steps with one
 * are refused (start-steps.mjs), because everyone with a role on the application can read them.
 */
const TOKENS = [
    [/\b(gh[pousr]_|github_pat_|glpat-|sk-|xox[a-z]-|npm_)[A-Za-z0-9_-]{16,}/g, '$1***'],
    [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '$1***'],
    [/\bAIza[A-Za-z0-9_-]{35}/g, 'AIza***'],
    [/\b(Bearer|Basic) [A-Za-z0-9._~+/=-]{16,}/g, '$1 ***'],
    [/(:\/\/[^\s/:@]{1,200}:)[^\s/@]{1,500}@/g, '$1***@'],
    [/(-----BEGIN [A-Z ]*PRIVATE KEY-----)(?:(?!-----END)[\s\S]){1,10000}/g, '$1***'],
];

export const masked = text => TOKENS.reduce((t, [pattern, mask]) => t.replace(pattern, mask), text);
export const holdsToken = text => masked(text) !== text;
