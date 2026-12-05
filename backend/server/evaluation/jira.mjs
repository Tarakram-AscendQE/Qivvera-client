/**
 * Reading Jira Cloud for change capture: search issues to import, and read one issue into a change snapshot.
 *
 * - Only the application's own Jira site (checked at registration: https://<name>.atlassian.net) and only its
 *   configured projects. Every JQL query is scoped to those projects; text is quoted with \ and " escaped.
 * - Requests: fixed host, no redirects, a timeout, a size cap (fixedHostRequester). Fields are always named.
 * - Issue text (description, acceptance criteria) is untrusted data of unknown shape: converted to plain text
 *   with depth and size caps, never thrown on, never treated as HTML or instructions.
 * - Everything that becomes part of a change is cut to the limits a change accepts here, at preview time, with a
 *   visible marker and a note, so confirming a preview never fails on length.
 */
import { createHash } from 'node:crypto';
import { InputError } from '../workflow-input.mjs';
import { fixedHostRequester } from './integrations.mjs';

export const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,9}-[1-9][0-9]{0,8}$/;
export const LIMITS = Object.freeze({ title: 160, intent: 4000, components: 20, component: 60, criteria: 30, criterion: 500, links: 50, query: 100, results: 20 });
const fail = (code, message, status = 400) => { throw new InputError(code, message, status); };

/** A JQL string literal: \ and " escaped, so the value can never close the quotes. */
export function jqlString(value) {
    return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Plain text from Atlassian Document Format (or a plain string). Unknown nodes are walked, never trusted. */
export function adfToText(node, { maxDepth = 40, maxChars = 20000 } = {}) {
    if (typeof node === 'string') return node.slice(0, maxChars);
    const out = [];
    let size = 0, truncated = false;
    const push = text => {
        if (truncated || !text) return;
        if (size + text.length > maxChars) { out.push(text.slice(0, maxChars - size)); size = maxChars; truncated = true; return; }
        out.push(text); size += text.length;
    };
    const BLOCKS = new Set(['paragraph', 'heading', 'blockquote', 'codeBlock', 'rule', 'panel', 'table', 'tableRow', 'mediaSingle', 'expand']);
    function walk(n, depth, listPrefix) {
        if (truncated || !n || typeof n !== 'object' || depth > maxDepth) return;
        if (Array.isArray(n)) { for (const child of n) walk(child, depth + 1, listPrefix); return; }
        const type = typeof n.type === 'string' ? n.type : '';
        if (type === 'text' && typeof n.text === 'string') return push(n.text);
        if (type === 'hardBreak') return push('\n');
        if (type === 'mention' || type === 'emoji' || type === 'status' || type === 'date') {
            const attrs = n.attrs && typeof n.attrs === 'object' ? n.attrs : {};
            return push(typeof attrs.text === 'string' ? attrs.text : typeof attrs.shortName === 'string' ? attrs.shortName : '');
        }
        if (type === 'inlineCard' || type === 'blockCard') return push(typeof n.attrs?.url === 'string' ? n.attrs.url : '');
        if (type === 'listItem') { push(listPrefix); walk(n.content, depth + 1, listPrefix); return push('\n'); }
        const prefix = type === 'orderedList' ? '1. ' : type === 'bulletList' ? '- ' : listPrefix;
        walk(n.content, depth + 1, prefix);
        if (BLOCKS.has(type)) push('\n');
    }
    walk(node, 0, '- ');
    return out.join('').replace(/\n{3,}/g, '\n\n').trim();
}

/** Acceptance criteria from a string, ADF or array field: one criterion per non-empty line, bullets removed. */
export function criteriaFrom(value) {
    let text;
    if (value === null || value === undefined) return { items: [], unreadable: false };
    if (typeof value === 'string' || (value && typeof value === 'object' && !Array.isArray(value))) text = adfToText(value);
    else if (Array.isArray(value)) text = value.map(v => (typeof v === 'string' ? v : v && typeof v === 'object' ? adfToText(v) : '')).join('\n');
    else return { items: [], unreadable: true };
    const items = text.split('\n').map(l => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim()).filter(Boolean);
    return { items, unreadable: false };
}

const cut = (value, max, notes, what) => {
    if (value.length <= max) return value;
    notes.push(`${what} was longer than ${max} characters and was shortened.`);
    return value.slice(0, max - 1) + '…';
};

/**
 * The change Qivvera would create from this issue. `config` is the stored Jira config (site, projects, mapping).
 * Moved issues: Jira may answer for a different key; it is accepted only inside the configured projects.
 */
export function issueSnapshot(issue, config) {
    const f = issue?.fields && typeof issue.fields === 'object' ? issue.fields : {};
    const key = typeof issue?.key === 'string' ? issue.key : '';
    const project = typeof f.project?.key === 'string' ? f.project.key : key.split('-')[0];
    if (!ISSUE_KEY.test(key) || !config.projectKeys.includes(project))
        fail('JIRA_ISSUE_OUTSIDE_PROJECTS', `This issue is not in the application's Jira projects (${config.projectKeys.join(', ')}).`, 400);
    if (typeof f.updated !== 'string' || !f.updated) fail('JIRA_UNEXPECTED_RESPONSE', 'Jira returned an issue without its last-updated time.', 502);
    const notes = [];
    const type = typeof f.issuetype?.name === 'string' ? f.issuetype.name : '';
    const m = config.mapping;
    const changeType = m.storyTypes.includes(type) ? 'FEATURE' : (m.bugTypes.includes(type) || m.incidentTypes.includes(type)) ? 'BUG_FIX' : 'OTHER';
    const components = (Array.isArray(f.components) ? f.components : []).map(c => (typeof c?.name === 'string' ? c.name.trim() : '')).filter(Boolean);
    if (components.length > LIMITS.components) notes.push(`Only the first ${LIMITS.components} components were kept.`);
    const criteria = m.acceptanceCriteriaField ? criteriaFrom(f[m.acceptanceCriteriaField]) : { items: [], unreadable: false };
    if (criteria.unreadable) notes.push(`The acceptance-criteria field ${m.acceptanceCriteriaField} has a format Qivvera cannot read, so it was left out.`);
    if (criteria.items.length > LIMITS.criteria) notes.push(`Only the first ${LIMITS.criteria} acceptance criteria were kept.`);
    const linked = [];
    for (const link of Array.isArray(f.issuelinks) ? f.issuelinks : []) {
        for (const other of [link?.outwardIssue?.key, link?.inwardIssue?.key]) if (typeof other === 'string' && ISSUE_KEY.test(other) && !linked.includes(other)) linked.push(other);
    }
    if (linked.length > LIMITS.links) notes.push(`Only the first ${LIMITS.links} linked issues were kept.`);
    const summary = typeof f.summary === 'string' && f.summary.trim() ? f.summary.trim() : key;
    return {
        issueKey: key, issueUpdated: f.updated, url: `${config.siteUrl}/browse/${key}`, issueType: type,
        title: cut(summary, LIMITS.title, notes, 'The summary'),
        intent: cut(adfToText(f.description ?? ''), LIMITS.intent, notes, 'The description'),
        changeType,
        components: components.slice(0, LIMITS.components).map(c => cut(c, LIMITS.component, notes, `Component "${c.slice(0, 20)}"`)),
        acceptanceCriteria: criteria.items.slice(0, LIMITS.criteria).map((c, i) => cut(c, LIMITS.criterion, notes, `Acceptance criterion ${i + 1}`)),
        linkedIssueKeys: linked.slice(0, LIMITS.links),
        notes,
    };
}

/** Canonical digest of a snapshot (keys sorted), as stored with the preview and the import. */
export function snapshotDigest(snapshot) {
    const canonical = value => Array.isArray(value) ? value.map(canonical)
        : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
    return `sha256:${createHash('sha256').update(JSON.stringify(canonical(snapshot))).digest('hex')}`;
}

/** One application's Jira: its site, credentials and configured projects and mapping. */
export function jiraReader({ config, apiToken, fetchFn = fetch, timeoutMs = 8000 }) {
    const raw = fixedHostRequester({ host: new URL(config.siteUrl).hostname, fetchFn, timeoutMs, service: 'JIRA' });
    // Transport messages start lower case for a label to precede them; here the label is Jira.
    const call = async (...args) => {
        try { return await raw(...args); }
        catch (error) { if (error instanceof InputError && /^[a-z]/.test(error.message)) error.message = `Jira ${error.message}`; throw error; }
    };
    const auth = `Basic ${Buffer.from(`${config.email}:${apiToken}`).toString('base64')}`;
    const projects = `project in (${config.projectKeys.map(jqlString).join(',')})`;
    function refused(status) {
        if (status === 401) fail('JIRA_CREDENTIALS_REJECTED', 'Jira rejected the saved email and API token. Update them in the application\'s integrations.', 409);
        if (status === 403) fail('JIRA_ACCESS_REFUSED', 'Jira refused the saved account. It may need to sign in to Jira once in a browser.', 409);
        if (status === 429) fail('JIRA_RATE_LIMITED', 'Jira is limiting requests right now. Try again in a minute.', 429);
    }
    return {
        /** Up to 20 issues of the configured projects: an issue key, or words in the issue text. */
        async search(query) {
            const q = typeof query === 'string' ? query.trim() : '';
            if (!q || q.length > LIMITS.query || /[\x00-\x1f]/.test(q)) fail('INVALID_FIELD', `Search: enter an issue key or 1–${LIMITS.query} characters.`);
            const jql = ISSUE_KEY.test(q.toUpperCase()) ? `${projects} AND key = ${jqlString(q.toUpperCase())}` : `${projects} AND text ~ ${jqlString(q)} ORDER BY updated DESC`;
            const params = new URLSearchParams({ jql, maxResults: String(LIMITS.results), fields: 'summary,issuetype,status,updated,project' });
            const res = await call('GET', `/rest/api/3/search/jql?${params}`, { auth });
            refused(res.status);
            if (res.status === 400) fail('JIRA_QUERY_INVALID', 'Jira could not search for that text. Try other words or an issue key.');
            if (res.status !== 200 || !Array.isArray(res.json?.issues)) fail('JIRA_UNAVAILABLE', `Jira answered ${res.status}. Try again shortly.`, 503);
            return res.json.issues.slice(0, LIMITS.results).filter(i => typeof i?.key === 'string' && ISSUE_KEY.test(i.key)).map(i => ({
                key: i.key, summary: typeof i.fields?.summary === 'string' ? i.fields.summary.slice(0, 300) : '',
                type: typeof i.fields?.issuetype?.name === 'string' ? i.fields.issuetype.name : '',
                status: typeof i.fields?.status?.name === 'string' ? i.fields.status.name : '',
                updated: typeof i.fields?.updated === 'string' ? i.fields.updated : null,
            }));
        },
        /** One issue as a change snapshot. */
        async issue(key) {
            if (typeof key !== 'string' || !ISSUE_KEY.test(key)) fail('INVALID_FIELD', 'Issue key: use a key such as VP-184.');
            const fields = ['summary', 'description', 'issuetype', 'components', 'issuelinks', 'status', 'updated', 'project', config.mapping.acceptanceCriteriaField].filter(Boolean);
            const res = await call('GET', `/rest/api/3/issue/${encodeURIComponent(key)}?${new URLSearchParams({ fields: fields.join(',') })}`, { auth });
            refused(res.status);
            if (res.status === 404) fail('JIRA_ISSUE_NOT_FOUND', `Jira has no issue ${key}, or the saved account cannot see it.`, 404);
            if (res.status !== 200 || !res.json || typeof res.json !== 'object') fail('JIRA_UNAVAILABLE', `Jira answered ${res.status}. Try again shortly.`, 503);
            return issueSnapshot(res.json, config);
        },
    };
}
