/**
 * Start steps: how one application is installed, built and started, and what its tests need
 * (spec/verification-workflow/SPEC-execution-worker.md). Plain data that an Author approves; the commands run only inside containers.
 *
 * The values of `environment` may hold these names, which the worker fills in for each run. A command reads them from there ($NAME):
 *   {{commit}} {{commit_short}}   the pull request's commit, whole or its first 7 characters
 *   {{database_url}}              the run's empty database
 *   {{log_file}}                  a file the application may write its log to, and the tests may read
 *   {{app_url}}                   where the tests reach the application
 */
import { InputError } from '../errors.mjs';
import { holdsToken } from './tokens.mjs';

export const STEPS_FORMAT = 'qivvera.start-steps/1';
/** Images Qivvera knows. A repository or a model can choose one of these, never name another. */
export const NODE_IMAGES = { 20: 'node:20-bookworm-slim', 22: 'node:22-bookworm-slim', 24: 'node:24-bookworm-slim' };
export const DATABASE_IMAGES = { 'postgres:15': 'postgres:15-alpine', 'postgres:16': 'postgres:16-alpine', 'postgres:17': 'postgres:17-alpine' };
export const PLACEHOLDERS = ['commit', 'commit_short', 'database_url', 'log_file', 'app_url'];

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
/** Names that change how programs start or load code; an application's own settings never need them here. */
const RESERVED = /^(QIVVERA_|LD_|DYLD_|DOCKER_|GIT_CONFIG|GIT_SSH|NPM_CONFIG_|npm_config_|NODE_OPTIONS$|PATH$|HOME$)/;
const PATH = /^\/[A-Za-z0-9._~/-]{0,200}$/;
const plain = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max && !/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value);

function exactly(value, name, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(name, 'an object.');
    const unknown = Object.keys(value).find(k => !keys.includes(k)), missing = keys.find(k => !Object.hasOwn(value, k));
    if (unknown || missing) throw invalid(name, unknown ? `"${unknown.slice(0, 50)}" is not known here.` : `"${missing}" is missing.`);
}
const invalid = (field, why) => new InputError('START_STEPS_INVALID', `Start steps, ${field}: ${why}`);

function commands(value, name, { least }) {
    if (!Array.isArray(value) || value.length < least || value.length > 10 || !value.every(c => plain(c, 500))) throw invalid(name, `${least} to 10 commands, each on one line of at most 500 characters.`);
    return value.map(c => command(c, name));
}
/** Only values are filled in, so a name in a command would reach the shell as it stands. */
function command(value, name) {
    if (value.includes('{{')) throw invalid(name, 'a command cannot hold {{…}}. Put it in the environment, and use it here as $NAME.');
    return value.trim();
}
function settings(value, name) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 50) throw invalid(name, 'at most 50 names with their values.');
    for (const [key, content] of Object.entries(value)) {
        if (!NAME.test(key) || RESERVED.test(key)) throw invalid(name, `"${key.slice(0, 100)}" cannot be set here.`);
        if (typeof content !== 'string' || content.length > 1000 || /[\u0000-\u001f\u007f]/.test(content)) throw invalid(name, `the value of ${key} must be one line of at most 1000 characters.`);
        const unknown = [...content.matchAll(/\{\{([^}]*)\}\}/g)].map(m => m[1]).find(p => !PLACEHOLDERS.includes(p));
        if (unknown !== undefined) throw invalid(name, `{{${unknown.slice(0, 50)}}} in ${key} is not known. Use ${PLACEHOLDERS.map(p => `{{${p}}}`).join(', ')}.`);
    }
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The steps, checked and in one fixed form; anything unknown refuses them. */
export function startSteps(input) {
    exactly(input, 'the whole', ['format', 'application', 'tests']);
    if (input.format !== STEPS_FORMAT) throw invalid('format', `must be ${STEPS_FORMAT}.`);
    const a = input.application, t = input.tests;
    exactly(a, 'application', ['node', 'install', 'database', 'prepare', 'start', 'port', 'healthPath', 'versionPath', 'environment']);
    exactly(t, 'tests', ['install', 'environment']);
    if (!Object.hasOwn(NODE_IMAGES, String(a.node)) || typeof a.node !== 'number') throw invalid('application.node', `one of ${Object.keys(NODE_IMAGES).join(', ')}.`);
    if (a.database !== null && (typeof a.database !== 'string' || !Object.hasOwn(DATABASE_IMAGES, a.database))) throw invalid('application.database', `null, or one of ${Object.keys(DATABASE_IMAGES).join(', ')}.`);
    if (!plain(a.start, 500)) throw invalid('application.start', 'one command on one line.');
    if (!Number.isInteger(a.port) || a.port < 1024 || a.port > 65535) throw invalid('application.port', 'a number from 1024 to 65535.');
    for (const key of ['healthPath', 'versionPath']) if (typeof a[key] !== 'string' || !PATH.test(a[key])) throw invalid(`application.${key}`, 'a path that starts with /.');
    const environment = settings(a.environment, 'application.environment');
    if (a.database === null && Object.values(environment).some(v => v.includes('{{database_url}}'))) throw invalid('application.environment', '{{database_url}} needs a database.');
    return { format: STEPS_FORMAT,
        application: { node: a.node, install: commands(a.install, 'application.install', { least: 1 }), database: a.database, prepare: commands(a.prepare, 'application.prepare', { least: 0 }),
            start: command(a.start, 'application.start'), port: a.port, healthPath: a.healthPath, versionPath: a.versionPath, environment },
        tests: { install: commands(t.install, 'tests.install', { least: 1 }), environment: settings(t.environment, 'tests.environment') } };
}

/** Refuses steps that somebody put a password or token into. Asked when they are written, not each time they are used. */
export function refuseTokens({ application: a, tests: t }) {
    const places = { 'application.install': a.install, 'application.prepare': a.prepare, 'application.start': [a.start], 'tests.install': t.install,
        ...Object.fromEntries([['application', a], ['tests', t]].flatMap(([name, part]) => Object.entries(part.environment).map(([key, value]) => [`${name}.environment, ${key}`, [value]]))) };
    const found = Object.keys(places).find(place => places[place].some(holdsToken));
    if (found) throw new InputError('START_STEPS_SECRET', `Start steps, ${found}: this looks like a password or an access token. Everyone with a role on this application can read the start steps, so use test values only.`);
}

/** A set of names and values with this run's own values filled in. */
export const filledIn = (environment, values) => Object.fromEntries(Object.entries(environment).map(([key, content]) => [key, content.replace(/\{\{([^}]*)\}\}/g, (_, name) => values[name])]));
