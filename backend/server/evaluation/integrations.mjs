/**
 * The integrations an author enters when registering an application (spec/obligation-workflow: P-14, P-19, P-22),
 * and the live checks run before anything is saved.
 *
 *   GITHUB_DEVELOPMENT  repository, default branch head, open pull requests   (Metadata, Contents, Pull requests: read)
 *   GITHUB_POLICIES     repository, default branch head, rules snapshot found? (Metadata, Contents: read)
 *   GITHUB_AUTOMATION   repository, default branch head                       (Metadata, Contents: read)
 *   JIRA                account, each project, mapped issue types and fields   (Browse projects)
 *   XRAY                client credentials, one test query on those projects
 *   OPENROUTER          the key, and that it still has credit
 *
 * Rules:
 * - Every request goes to one fixed host, is refused if it redirects, has a timeout and a response size cap.
 *   The Jira host is the only one the author types, so it must be exactly https://<name>.atlassian.net.
 * - Malformed input is refused with a 400 before any request is made.
 * - Each check returns a result naming the integration and what to fix. No secret is ever part of a result, a
 *   config, an error message or a log line; secrets are returned separately, only for encryption.
 */
import { createHash } from 'node:crypto';
import { InputError, fields, text } from '../workflow-input.mjs';
import { githubRequester, repositoryName, validToken } from '../pr-assurance/github.mjs';
import { parseRepositoryUrl } from '../pr-assurance/connect.mjs';

export const KINDS = Object.freeze(['GITHUB_DEVELOPMENT', 'GITHUB_POLICIES', 'GITHUB_AUTOMATION', 'JIRA', 'XRAY', 'OPENROUTER']);
/** Request body section → kind, and the label people see. */
export const SECTIONS = Object.freeze({
    development: { kind: 'GITHUB_DEVELOPMENT', label: 'Development repository' },
    policies: { kind: 'GITHUB_POLICIES', label: 'Policies repository' },
    automation: { kind: 'GITHUB_AUTOMATION', label: 'Automation repository' },
    jira: { kind: 'JIRA', label: 'Jira Cloud' },
    xray: { kind: 'XRAY', label: 'Xray Cloud' },
    openrouter: { kind: 'OPENROUTER', label: 'OpenRouter' },
});
/**
 * Sections registration may leave out. Xray only feeds the XRAY index, which is skipped as XRAY_NOT_CONFIGURED when
 * there is no connection, and PR evaluation never needs it; not every team has Xray Cloud. Sent at all, a section is
 * checked in full.
 */
export const OPTIONAL_SECTIONS = Object.freeze(['xray']);
const LABEL = Object.freeze(Object.fromEntries(Object.values(SECTIONS).map(s => [s.kind, s.label])));
const XRAY_HOSTS = Object.freeze({ global: 'xray.cloud.getxray.app', us: 'us.xray.cloud.getxray.app', eu: 'eu.xray.cloud.getxray.app', au: 'au.xray.cloud.getxray.app' });
const OPENROUTER = 'https://openrouter.ai/api/v1';
const RULES_FILE = '.qivvera/rules-snapshot.json';
const MAX_BYTES = 1024 * 1024;
const fail = (code, message, status = 400) => { throw new InputError(code, message, status); };

// ---------- Input ----------

const JIRA_SITE = /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.atlassian\.net\/?$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;
const FIELD_ID = /^(customfield_\d{1,10}|priority|description|environment)$/;
const SECRET = /^[\x21-\x7e]{16,1024}$/;            // printable ASCII, no spaces
const XRAY_CLIENT = /^[A-Za-z0-9_-]{8,256}$/;
const OPENROUTER_KEY = /^sk-or-[A-Za-z0-9_-]{8,256}$/;
const MODEL = /^[a-z0-9][a-z0-9._-]{0,60}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,100}$/;
const ISSUE_TYPE = /^[^\x00-\x1f"\\]{1,60}$/;

function section(input, key, allowed) {
    const value = input[key];
    fields(value, allowed);
    return value;
}
function secret(value, label, pattern, hint) {
    const v = typeof value === 'string' ? value.trim() : '';
    if (!pattern.test(v)) fail('INVALID_SECRET', `${label}: ${hint}`);
    return v;
}
function list(value, label, max, pattern, hint) {
    if (!Array.isArray(value) || value.length < 1 || value.length > max) fail('INVALID_FIELD', `${label}: enter 1–${max} values.`);
    const out = value.map(v => (typeof v === 'string' ? v.trim() : ''));
    if (out.some(v => !pattern.test(v))) fail('INVALID_FIELD', `${label}: ${hint}`);
    if (new Set(out).size !== out.length) fail('INVALID_FIELD', `${label}: each value once.`);
    return out;
}

/** https://<name>.atlassian.net, lower case, nothing else (no path, port, credentials or other host). */
export function jiraSite(value) {
    const raw = text(value, 'Jira site', 200).toLowerCase();
    if (!JIRA_SITE.test(raw)) fail('INVALID_JIRA_SITE', 'Jira site: enter your Jira Cloud address, such as https://your-team.atlassian.net.');
    return raw.replace(/\/$/, '');
}

// A relative path to an OpenAPI/Swagger file in the repository: no leading slash, no '.' or '..' segment.
const API_SPEC_PATH = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:ya?ml|json)$/;

/**
 * Instead of a path, the author may upload the OpenAPI document or paste its text. It is stored with the development
 * integration and indexed like the repository file. Its text is kept exactly as given (never normalised), and it is
 * never part of a result or a view: only its source, name, version, size and blob SHA are.
 */
export const API_SPEC_MAX_BYTES = 512 * 1024;
// JSON escaping can grow the text; the agents service accepts at most 1 MB per request, sources included.
const API_SPEC_MAX_ESCAPED = 768 * 1024;
const API_SPEC_NAME = /^[^\x00-\x1f/\\:*?"<>|]{1,200}\.(?:ya?ml|json)$/i;
// A top-level `openapi:` or `swagger:` key, in YAML or JSON (also minified JSON).
const OPENAPI_DECLARATION = /(?:^|[{,])[ \t]*["']?(openapi|swagger)["']?[ \t]*:[ \t]*["']?([0-9]+(?:\.[0-9]+){0,2})/m;

/** 'OpenAPI 3.0.3' or 'Swagger 2.0' when the text declares it, else null. */
export function apiSpecVersion(text) {
    const match = OPENAPI_DECLARATION.exec(text);
    return match ? `${match[1] === 'swagger' ? 'Swagger' : 'OpenAPI'} ${match[2]}` : null;
}

/** The SHA-1 GitHub would give this text as a file (a git blob): the document's identity for indexing. */
export function apiSpecBlobSha(text) {
    return createHash('sha1').update(`blob ${Buffer.byteLength(text, 'utf8')}\0`).update(text, 'utf8').digest('hex');
}

function apiSpecInput(value, label) {
    fields(value, ['source', 'name', 'text']);
    const what = `${label} API description`;
    if (value.source !== 'UPLOAD' && value.source !== 'TEXT') fail('INVALID_FIELD', `${what}: send an uploaded file or pasted text.`);
    let name = null;
    if (value.source === 'UPLOAD') {
        name = typeof value.name === 'string' ? value.name.trim() : '';
        if (!API_SPEC_NAME.test(name)) fail('INVALID_FIELD', `${what}: upload a .yaml, .yml or .json file.`);
    } else if (value.name !== undefined && value.name !== null) fail('INVALID_FIELD', `${what}: pasted text has no file name.`);
    const text = typeof value.text === 'string' ? value.text : '';
    if (!text.trim()) fail('INVALID_FIELD', `${what}: the document is empty.`);
    if (Buffer.byteLength(text, 'utf8') > API_SPEC_MAX_BYTES || JSON.stringify(text).length > API_SPEC_MAX_ESCAPED)
        fail('API_SPEC_TOO_LARGE', `${what}: the document is larger than 512 KB.`);
    if (text.includes('\0') || text.includes('�')) fail('INVALID_FIELD', `${what}: the document must be UTF-8 text.`);
    const version = apiSpecVersion(text);
    if (!version) fail('API_SPEC_NOT_OPENAPI', `${what}: this is not an OpenAPI document. It must declare openapi: or swagger: at the top level.`);
    return { source: value.source, name, text, version };
}

function githubInput(value, label, { apiSpec = false } = {}) {
    fields(value, apiSpec ? ['repositoryUrl', 'token', 'apiSpecPath', 'apiSpec'] : ['repositoryUrl', 'token']);
    const token = typeof value.token === 'string' ? value.token.trim() : '';
    if (!validToken(token)) fail('INVALID_GITHUB_TOKEN', `${label}: enter a GitHub personal access token. It starts with github_pat_ or ghp_ and has no spaces.`);
    const out = { repository: parseRepositoryUrl(value.repositoryUrl, `${label} URL`), token };
    const spec = typeof value.apiSpecPath === 'string' ? value.apiSpecPath.trim() : value.apiSpecPath;
    const hasPath = spec !== undefined && spec !== null && spec !== '';
    const hasDocument = value.apiSpec !== undefined && value.apiSpec !== null;
    if (hasPath && hasDocument) fail('INVALID_FIELD', `${label} API description: give a path in the repository or a document, not both.`);
    if (hasPath) {
        if (typeof spec !== 'string' || spec.length > 300 || !API_SPEC_PATH.test(spec))
            fail('INVALID_FIELD', `${label} API description: a path in the repository such as docs/openapi.yaml (.yaml, .yml or .json).`);
        out.apiSpecPath = spec;
    }
    if (hasDocument) out.apiSpec = apiSpecInput(value.apiSpec, label);
    return out;
}

function jiraInput(value) {
    fields(value, ['siteUrl', 'email', 'apiToken', 'projectKeys', 'mapping']);
    const email = text(value.email, 'Jira account email', 254).toLowerCase();
    if (!EMAIL.test(email)) fail('INVALID_FIELD', 'Jira account email: enter the email of the Jira account the token belongs to.');
    fields(value.mapping ?? {}, ['storyTypes', 'bugTypes', 'incidentTypes', 'acceptanceCriteriaField', 'severityField', 'rootCauseField']);
    const m = value.mapping ?? {};
    const types = (v, label, fallback) => list(v ?? fallback, `Jira ${label} issue types`, 10, ISSUE_TYPE, 'use the issue type names as Jira shows them.');
    const field = (v, label) => {
        if (v === undefined || v === null || v === '') return null;
        if (typeof v !== 'string' || !FIELD_ID.test(v.trim())) fail('INVALID_FIELD', `Jira ${label} field: use a field id such as customfield_10034.`);
        return v.trim();
    };
    return {
        site: jiraSite(value.siteUrl), email,
        apiToken: secret(value.apiToken, 'Jira API token', SECRET, 'paste the API token from id.atlassian.com, without spaces.'),
        projectKeys: list(value.projectKeys, 'Jira projects', 10, PROJECT_KEY, 'use project keys such as VP or INC.'),
        mapping: {
            storyTypes: types(m.storyTypes, 'story', ['Story']), bugTypes: types(m.bugTypes, 'bug', ['Bug']),
            incidentTypes: types(m.incidentTypes, 'incident', ['Incident']),
            acceptanceCriteriaField: field(m.acceptanceCriteriaField, 'acceptance criteria'),
            severityField: field(m.severityField, 'severity'), rootCauseField: field(m.rootCauseField, 'root cause'),
        },
    };
}

function xrayInput(value) {
    fields(value, ['region', 'clientId', 'clientSecret']);
    const region = value.region ?? 'global';
    if (!Object.hasOwn(XRAY_HOSTS, region)) fail('INVALID_FIELD', 'Xray region: choose global, us, eu or au, as shown in your Xray API key settings.');
    return {
        region,
        clientId: secret(value.clientId, 'Xray client ID', XRAY_CLIENT, 'paste the client ID from Xray → API Keys.'),
        clientSecret: secret(value.clientSecret, 'Xray client secret', XRAY_CLIENT, 'paste the client secret from Xray → API Keys.'),
    };
}

function openrouterInput(value) {
    fields(value, ['apiKey', 'defaultModel']);
    const model = text(value.defaultModel, 'OpenRouter model', 160);
    if (!MODEL.test(model)) fail('INVALID_FIELD', 'OpenRouter model: use a model id such as anthropic/claude-sonnet-4.5.');
    return { apiKey: secret(value.apiKey, 'OpenRouter API key', OPENROUTER_KEY, 'paste a key that starts with sk-or-.'), defaultModel: model };
}

/**
 * The request body, validated. `partial` allows only some sections (replacing one credential later);
 * registration sends every section except the optional ones (OPTIONAL_SECTIONS). Unknown sections are refused.
 */
export function integrationsInput(input, { partial = false } = {}) {
    fields(input, Object.keys(SECTIONS));
    const present = Object.keys(SECTIONS).filter(k => input[k] !== undefined);
    const required = Object.keys(SECTIONS).filter(k => !OPTIONAL_SECTIONS.includes(k));
    if (!partial && !required.every(k => present.includes(k))) {
        const optional = OPTIONAL_SECTIONS.map(k => SECTIONS[k].label).join(', ');
        fail('INTEGRATIONS_INCOMPLETE', `Registration needs all of: ${required.map(k => SECTIONS[k].label).join(', ')}. ${optional} is optional.`);
    }
    if (!present.length) fail('INTEGRATIONS_INCOMPLETE', 'Send at least one integration.');
    const out = {};
    for (const key of present) {
        if (['development', 'policies', 'automation'].includes(key)) out[SECTIONS[key].kind] = githubInput(input[key], SECTIONS[key].label, { apiSpec: key === 'development' });
        if (key === 'jira') out.JIRA = jiraInput(input.jira);
        if (key === 'xray') out.XRAY = xrayInput(input.xray);
        if (key === 'openrouter') out.OPENROUTER = openrouterInput(input.openrouter);
    }
    return out;
}

const isBlank = value => value === undefined || value === null || (typeof value === 'string' && !value.trim());
const sameRepository = (value, config) => parseRepositoryUrl(value.repositoryUrl, 'Repository URL').toLowerCase() === String(config.repository).toLowerCase();
/** Sections whose saved secret an edit may keep, the secret's field and name, and what "the same destination" means. */
const KEEPABLE = Object.freeze({
    development: { secret: 'token', name: 'token', destination: 'repository', same: sameRepository },
    policies: { secret: 'token', name: 'token', destination: 'repository', same: sameRepository },
    automation: { secret: 'token', name: 'token', destination: 'repository', same: sameRepository },
    jira: { secret: 'apiToken', name: 'API token', destination: 'site or account',
        same: (value, config) => jiraSite(value.siteUrl) === config.siteUrl && typeof value.email === 'string' && value.email.trim().toLowerCase() === config.email },
    openrouter: { secret: 'apiKey', name: 'API key', destination: 'service', same: () => true },   // one fixed host
});

/**
 * The edit form leaves a secret empty to keep the saved one. That is allowed only for the same destination: the same
 * repository, the same Jira site and account, OpenRouter's one fixed host. A changed destination needs its secret
 * again (SECRET_REQUIRED, before any outside call), so a saved secret is never sent anywhere new. Xray is not kept:
 * its client ID is part of its key and is never shown back. A development section sent without an API description
 * keeps the saved one for the same repository, so replacing a token never drops it.
 * `saved[kind]` is { config, open } for each stored integration; `open()` decrypts the secret only when it is needed
 * and throws when it cannot. Returns a new body for integrationsInput; the given one is not changed.
 */
export function withSavedSecrets(input, saved) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
    const out = { ...input };
    for (const [key, rule] of Object.entries(KEEPABLE)) {
        const value = out[key], entry = saved[SECTIONS[key].kind];
        if (!entry || !value || typeof value !== 'object' || Array.isArray(value)) continue;
        const same = rule.same(value, entry.config), next = { ...value };
        if (isBlank(value[rule.secret])) {
            if (!same) fail('SECRET_REQUIRED', `${SECTIONS[key].label}: the ${rule.destination} changed, so enter its ${rule.name} again.`);
            next[rule.secret] = entry.open();
        }
        const spec = entry.config.apiSpec;
        if (key === 'development' && same && isBlank(value.apiSpec) && isBlank(value.apiSpecPath)) {
            if (spec?.text) next.apiSpec = { source: spec.source, ...(spec.source === 'UPLOAD' ? { name: spec.name } : {}), text: spec.text };
            else if (entry.config.apiSpecPath) next.apiSpecPath = entry.config.apiSpecPath;
        }
        out[key] = next;
    }
    return out;
}

// ---------- Fixed-host requests (Jira, Xray, OpenRouter; GitHub uses githubRequester) ----------

export function fixedHostRequester({ host, fetchFn, timeoutMs, service, headers }) {
    return async function call(method, path, { body, auth } = {}) {
        const url = new URL(path, `https://${host}`);
        if (url.hostname !== host || url.protocol !== 'https:') throw new Error('FIXED_HOST_VIOLATION');
        let response;
        try {
            response = await fetchFn(url.toString(), {
                method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
                headers: { Accept: 'application/json', 'User-Agent': 'Qivvera', ...headers, ...(auth ? { Authorization: auth } : {}),
                    ...(body ? { 'Content-Type': 'application/json' } : {}) },
                ...(body ? { body: JSON.stringify(body) } : {}),
            });
        } catch { fail(`${service}_UNAVAILABLE`, 'could not be reached in time. Try again shortly.', 503); }
        const { status } = response;
        if (status >= 300 && status < 400) { await response.body?.cancel(); fail(`${service}_REDIRECT_REFUSED`, 'answered with a redirect, which Qivvera does not follow. Check the address.'); }
        const raw = await response.text();
        if (raw.length > MAX_BYTES) fail(`${service}_RESPONSE_TOO_LARGE`, 'returned more data than expected.', 502);
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = undefined; }
        return { status, json, retryAfter: response.headers?.get?.('retry-after') ?? null };
    };
}
function unexpected(service, status) {
    if (status === 429) fail(`${service}_RATE_LIMITED`, 'is limiting requests right now. Try again in a minute.', 429);
    fail(`${service}_UNAVAILABLE`, `answered ${status}. Try again shortly.`, 503);
}

// ---------- Checks ----------

async function checkGitHub(kind, { repository, token, apiSpecPath, apiSpec }, { fetchFn, timeoutMs }) {
    const call = githubRequester({ token, fetchFn, timeoutMs });
    const { path } = repositoryName(repository);
    const raw = await call('GET', path, { missing: true, permission: `Metadata: read on ${repository}` });
    if (!raw) fail('GITHUB_REPOSITORY_INACCESSIBLE', `${repository} was not found, or this token has no access to it. Check the URL and the repositories the token may use.`);
    if (!Number.isSafeInteger(raw.id) || raw.id < 1 || String(raw.full_name).toLowerCase() !== repository.toLowerCase() || typeof raw.default_branch !== 'string')
        fail('GITHUB_REPOSITORY_MISMATCH', 'GitHub answered for a different repository. If it was renamed or moved, use its current URL.');
    const branch = raw.default_branch.split('/').map(encodeURIComponent).join('/');
    const ref = await call('GET', `${path}/git/ref/heads/${branch}`, { missing: true, permission: `Contents: read on ${raw.full_name}` });
    const head = ref?.object?.sha;
    if (typeof head !== 'string' || !/^[0-9a-f]{40}$/.test(head))
        fail('GITHUB_REPOSITORY_EMPTY', `${raw.full_name} has no commit on its default branch, or the token lacks Contents: read on it.`);
    const details = { repository: raw.full_name, repositoryId: raw.id, defaultBranch: raw.default_branch, checkedCommit: head };
    if (kind === 'GITHUB_DEVELOPMENT') await call('GET', `${path}/pulls?state=open&per_page=1`, { permission: `Pull requests: read on ${raw.full_name}` });
    if (kind === 'GITHUB_DEVELOPMENT' && apiSpecPath) {
        // The API description is indexed from the default branch only (spec §2); it must exist there now.
        const file = await call('GET', `${path}/contents/${apiSpecPath.split('/').map(encodeURIComponent).join('/')}?ref=${head}`, { missing: true, permission: `Contents: read on ${raw.full_name}` });
        if (!file || file.type !== 'file') fail('API_SPEC_NOT_FOUND', `${apiSpecPath} is not a file on ${raw.full_name}'s default branch.`);
        details.apiSpecPath = apiSpecPath;
    }
    if (kind === 'GITHUB_DEVELOPMENT' && apiSpec) {
        // An uploaded or pasted document was checked when the input was read; nothing to ask GitHub. The text is kept
        // for storage and indexing, and publicDetails() leaves it out of every result and view.
        details.apiSpec = { source: apiSpec.source, name: apiSpec.name, version: apiSpec.version,
            bytes: Buffer.byteLength(apiSpec.text, 'utf8'), blobSha: apiSpecBlobSha(apiSpec.text), text: apiSpec.text };
    }
    if (kind === 'GITHUB_POLICIES') {
        const rules = await call('GET', `${path}/contents/${RULES_FILE}?ref=${head}`, { missing: true, accept: 'application/vnd.github.raw+json', permission: `Contents: read on ${raw.full_name}` });
        details.rulesSnapshot = rules ? 'FOUND' : 'NOT_FOUND';
    }
    return { config: details, secret: token, note: kind === 'GITHUB_AUTOMATION' ? 'Actions write access is confirmed on the first verification run.' : null };
}

async function checkJira({ site, email, apiToken, projectKeys, mapping }, { fetchFn, timeoutMs }) {
    const call = fixedHostRequester({ host: new URL(site).hostname, fetchFn, timeoutMs, service: 'JIRA' });
    const auth = `Basic ${Buffer.from(`${email}:${apiToken}`).toString('base64')}`;
    const me = await call('GET', '/rest/api/3/myself', { auth });
    if (me.status === 401) fail('JIRA_CREDENTIALS_REJECTED', 'rejected this email and API token. Check both, or create a new token at id.atlassian.com.');
    if (me.status === 403) fail('JIRA_ACCESS_REFUSED', 'refused this account. It may need to sign in to Jira once in a browser to clear a login challenge.');
    if (me.status !== 200 || typeof me.json?.accountId !== 'string') unexpected('JIRA', me.status);
    if (me.json.active === false) fail('JIRA_ACCOUNT_INACTIVE', 'says this account is deactivated.');
    const issueTypes = new Set();
    for (const key of projectKeys) {
        const project = await call('GET', `/rest/api/3/project/${encodeURIComponent(key)}`, { auth });
        if (project.status === 404 || project.status === 403) fail('JIRA_PROJECT_INACCESSIBLE', `project ${key} was not found, or this account cannot browse it. Give it Browse projects on ${key}.`);
        if (project.status !== 200) unexpected('JIRA', project.status);
        for (const t of Array.isArray(project.json?.issueTypes) ? project.json.issueTypes : []) if (typeof t?.name === 'string') issueTypes.add(t.name);
    }
    const missingTypes = [...mapping.storyTypes, ...mapping.bugTypes, ...mapping.incidentTypes].filter(t => !issueTypes.has(t));
    if (missingTypes.length) fail('JIRA_ISSUE_TYPE_UNKNOWN', `has no issue type ${missingTypes.map(t => `"${t}"`).join(', ')} in projects ${projectKeys.join(', ')}. Use the names Jira shows.`);
    const wanted = [mapping.acceptanceCriteriaField, mapping.severityField, mapping.rootCauseField].filter(Boolean);
    if (wanted.length) {
        const all = await call('GET', '/rest/api/3/field', { auth });
        if (all.status !== 200 || !Array.isArray(all.json)) unexpected('JIRA', all.status);
        const ids = new Set(all.json.map(f => f?.id));
        const missing = wanted.filter(id => !ids.has(id));
        if (missing.length) fail('JIRA_FIELD_UNKNOWN', `has no field ${missing.join(', ')}. Check the field ids in Jira's field settings.`);
    }
    return { config: { siteUrl: site, email, accountId: me.json.accountId, projectKeys, mapping }, secret: apiToken, note: null };
}

async function checkXray({ region, clientId, clientSecret }, { fetchFn, timeoutMs }, projectKeys) {
    const call = fixedHostRequester({ host: XRAY_HOSTS[region], fetchFn, timeoutMs, service: 'XRAY' });
    const auth = await call('POST', '/api/v2/authenticate', { body: { client_id: clientId, client_secret: clientSecret } });
    if (auth.status === 401 || auth.status === 400) fail('XRAY_CREDENTIALS_REJECTED', 'rejected this client ID and secret. Create a new API key in Xray → API Keys.');
    if (auth.status !== 200 || typeof auth.json !== 'string' || auth.json.length < 20) unexpected('XRAY', auth.status);
    const token = auth.json;
    if (projectKeys?.length) {
        // Keys are validated (^[A-Z][A-Z0-9_]{1,9}$), so they are safe inside the JQL string.
        const jql = `project in (${projectKeys.map(k => `"${k}"`).join(',')})`;
        const q = await call('POST', '/api/v2/graphql', { auth: `Bearer ${token}`, body: { query: `{ getTests(jql: ${JSON.stringify(jql)}, limit: 1) { total } }` } });
        if (q.status === 401 || q.status === 403) fail('XRAY_ACCESS_REFUSED', `cannot read tests in projects ${projectKeys.join(', ')} with this key.`);
        if (q.status !== 200) unexpected('XRAY', q.status);
        if (Array.isArray(q.json?.errors) && q.json.errors.length) {
            const reason = String(q.json.errors[0]?.message ?? 'no reason given').replace(/\s+/g, ' ').slice(0, 200);
            fail('XRAY_QUERY_FAILED', `could not read tests in projects ${projectKeys.join(', ')}: ${reason}`);
        }
        if (typeof q.json?.data?.getTests?.total !== 'number') unexpected('XRAY', q.status);
    }
    return { config: { region, clientId }, secret: clientSecret, note: null };
}

async function checkOpenRouter({ apiKey, defaultModel }, { fetchFn, timeoutMs }) {
    const call = fixedHostRequester({ host: new URL(OPENROUTER).hostname, fetchFn, timeoutMs, service: 'OPENROUTER' });
    const res = await call('GET', '/api/v1/key', { auth: `Bearer ${apiKey}` });
    if (res.status === 401 || res.status === 403) fail('OPENROUTER_KEY_REJECTED', 'rejected this key. Check it, or create a new one in OpenRouter → Keys.');
    if (res.status !== 200 || typeof res.json?.data !== 'object' || res.json.data === null) unexpected('OPENROUTER', res.status);
    const remaining = res.json.data.limit_remaining;
    if (typeof remaining === 'number' && remaining <= 0) fail('OPENROUTER_LIMIT_REACHED', 'says this key has no credit left. Raise its limit or add credit.');
    return { config: { defaultModel, freeTier: res.json.data.is_free_tier === true }, secret: apiKey, note: null };
}

/**
 * What the browser may see of an integration's stored config. The Xray client ID is half of a credential pair,
 * so only its last four characters are shown.
 */
export function publicDetails(kind, config) {
    if (!config) return null;
    if (config.apiSpec) {
        // The uploaded or pasted document itself never goes back to the browser.
        const { text: _text, ...apiSpec } = config.apiSpec;
        return { ...config, apiSpec };
    }
    if (kind !== 'XRAY') return config;
    const { clientId, ...rest } = config;
    return { ...rest, clientIdEnding: typeof clientId === 'string' ? clientId.slice(-4) : null };
}

/**
 * Runs every check in parallel and never throws for a failed check: each integration gets a result.
 * Returns { ok, results: [{ kind, label, ok, code, message, note, details }], checked: { [kind]: { config, secret } } }.
 * `checked` holds secrets and must only be handed to encryption; `results` is safe to return to the browser.
 */
export async function checkIntegrations(input, { fetchFn = fetch, timeoutMs = 8000, xrayProjectKeys } = {}) {
    const options = { fetchFn, timeoutMs };
    // Xray is checked against the Jira projects being saved, or the stored ones when only Xray is replaced.
    const projectKeys = input.JIRA?.projectKeys ?? xrayProjectKeys;
    const run = {
        GITHUB_DEVELOPMENT: v => checkGitHub('GITHUB_DEVELOPMENT', v, options),
        GITHUB_POLICIES: v => checkGitHub('GITHUB_POLICIES', v, options),
        GITHUB_AUTOMATION: v => checkGitHub('GITHUB_AUTOMATION', v, options),
        JIRA: v => checkJira(v, options),
        XRAY: v => checkXray(v, options, projectKeys),
        OPENROUTER: v => checkOpenRouter(v, options),
    };
    const kinds = KINDS.filter(k => input[k]);
    const settled = await Promise.all(kinds.map(async kind => {
        try { return { kind, value: await run[kind](input[kind]) }; }
        catch (error) {
            if (!(error instanceof InputError)) return { kind, error: { code: `${kind}_CHECK_FAILED`, message: 'could not be checked. Try again shortly.' } };
            const label = LABEL[kind];
            // GitHub messages already name the repository; the others start lower case and follow the label.
            const message = kind.startsWith('GITHUB_') ? `${label}: ${error.message}` : `${label} ${error.message}`;
            return { kind, error: { code: error.code, message } };
        }
    }));
    const results = settled.map(({ kind, value, error }) => ({
        kind, label: LABEL[kind], ok: !error, code: error?.code ?? 'OK',
        message: error?.message ?? `${LABEL[kind]}: access confirmed.`, note: value?.note ?? null, details: publicDetails(kind, value?.config),
    }));
    const checked = Object.fromEntries(settled.filter(s => s.value).map(({ kind, value }) => [kind, { config: value.config, secret: value.secret }]));
    return { ok: results.every(r => r.ok), results, checked };
}
