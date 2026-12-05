/** Shared stand-ins for the obligation-workflow tests: a registration body and a fake internet for GitHub, Jira, Xray, OpenRouter. */
export const SHA = 'a3f19c0'.padEnd(40, '0');
export const SECRETS = {
  dev: 'github_pat_DEVELOPMENTTOKEN0000000001', pol: 'github_pat_POLICIESTOKEN00000000000002', aut: 'github_pat_AUTOMATIONTOKEN0000000003',
  jira: 'ATATT3xFfGF0JIRASECRET0123456789', xid: 'XRAYCLIENTID0123456789AB', xsecret: 'xraysecretvalue0123456789abcdef', or: 'sk-or-v1-openroutersecret0123456789'
};
export const body = (over = {}) => ({
  development: { repositoryUrl: 'https://github.com/acme/app', token: SECRETS.dev },
  policies: { repositoryUrl: 'https://github.com/acme/policies', token: SECRETS.pol },
  automation: { repositoryUrl: 'https://github.com/acme/verifiers', token: SECRETS.aut },
  jira: { siteUrl: 'https://acme-team.atlassian.net', email: 'Reader@Acme.example', apiToken: SECRETS.jira, projectKeys: ['VP', 'INC'],
    mapping: { incidentTypes: ['Incident'], acceptanceCriteriaField: 'customfield_10034' } },
  xray: { region: 'eu', clientId: SECRETS.xid, clientSecret: SECRETS.xsecret },
  openrouter: { apiKey: SECRETS.or, defaultModel: 'anthropic/claude-sonnet-4.5' },
  ...over
});

export const json = (status, value, headers = {}) => new Response(value === undefined ? '' : JSON.stringify(value), { status, headers });

/** A fake internet: routes by method + URL, records every request, and answers like the real services. */
export function fakeNet(overrides = {}) {
  const calls = [];
  const repo = name => ({ id: { app: 1, policies: 2, verifiers: 3 }[name], full_name: `acme/${name}`, default_branch: 'main' });
  const routes = {
    'GET https://api.github.com/repos/acme/app': () => json(200, repo('app')),
    'GET https://api.github.com/repos/acme/policies': () => json(200, repo('policies')),
    'GET https://api.github.com/repos/acme/verifiers': () => json(200, repo('verifiers')),
    'GET https://api.github.com/repos/acme/app/git/ref/heads/main': () => json(200, { object: { sha: SHA } }),
    'GET https://api.github.com/repos/acme/policies/git/ref/heads/main': () => json(200, { object: { sha: SHA } }),
    'GET https://api.github.com/repos/acme/verifiers/git/ref/heads/main': () => json(200, { object: { sha: SHA } }),
    'GET https://api.github.com/repos/acme/app/pulls?state=open&per_page=1': () => json(200, []),
    [`GET https://api.github.com/repos/acme/policies/contents/.qivvera/rules-snapshot.json?ref=${SHA}`]: () => json(404, { message: 'Not Found' }),
    'GET https://acme-team.atlassian.net/rest/api/3/myself': () => json(200, { accountId: '5b10', active: true }),
    'GET https://acme-team.atlassian.net/rest/api/3/project/VP': () => json(200, { key: 'VP', issueTypes: [{ name: 'Story' }, { name: 'Bug' }] }),
    'GET https://acme-team.atlassian.net/rest/api/3/project/INC': () => json(200, { key: 'INC', issueTypes: [{ name: 'Incident' }] }),
    'GET https://acme-team.atlassian.net/rest/api/3/field': () => json(200, [{ id: 'customfield_10034' }, { id: 'priority' }]),
    'POST https://eu.xray.cloud.getxray.app/api/v2/authenticate': () => json(200, 'xray-bearer-token-0123456789abcdef'),
    'POST https://eu.xray.cloud.getxray.app/api/v2/graphql': () => json(200, { data: { getTests: { total: 11 } } }),
    'GET https://openrouter.ai/api/v1/key': () => json(200, { data: { label: 'sk-or-v1-0e6...', limit: null, limit_remaining: null, is_free_tier: false } }),
    ...overrides
  };
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    // Exact routes first; a '*' override answers anything else (for URLs with query strings).
    const route = routes[`${init.method} ${url}`] ?? (routes['*'] ? i => routes['*'](url, i) : null);
    if (!route) return json(599, { message: 'unexpected request ' + init.method + ' ' + url });
    return route(init);
  };
  return { fetchFn, calls };
}


/** Every secret above that appears in the text (expected: none). */
export const leaks = text => Object.values(SECRETS).filter(s => text.includes(s));
