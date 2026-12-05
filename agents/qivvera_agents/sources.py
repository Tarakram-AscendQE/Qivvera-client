"""Read-only sources for the RAG collections: Jira Cloud issues, Xray Cloud tests and the development repository's
OpenAPI file. Fixed hosts only (outbound.py). Text from these sources is untrusted data: it is size-capped, never
executed, and only ever stored as text and embedded.
"""
from __future__ import annotations

import base64
import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone

import httpx
import yaml

from .outbound import FixedHostClient, UpstreamError
from .policygraph import PolicyFileError, load_yaml

ISSUE_KEY = re.compile(r'^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,9}$')
PROJECT_KEY = re.compile(r'^[A-Z][A-Z0-9_]{1,9}$')
FIELD_ID = re.compile(r'^(?:customfield_[0-9]{1,10}|[a-z][A-Za-z0-9_]{0,40})$')
XRAY_HOSTS = {'global': 'xray.cloud.getxray.app', 'us': 'us.xray.cloud.getxray.app', 'eu': 'eu.xray.cloud.getxray.app', 'au': 'au.xray.cloud.getxray.app'}
MAX_ISSUES = 5000
METHODS = ('get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace')


def iso(value) -> str | None:
    """A Jira/Xray timestamp as UTC ISO-8601 with milliseconds, or None."""
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        try:
            parsed = datetime.strptime(value, '%Y-%m-%dT%H:%M:%S.%f%z')
        except ValueError:
            return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def adf_text(node, depth: int = 0, limit: int = 20000) -> str:
    """Atlassian Document Format to plain text, depth- and size-capped."""
    if depth > 40 or node is None:
        return ''
    if isinstance(node, str):
        return node[:limit]
    if isinstance(node, list):
        return ''.join(adf_text(n, depth + 1, limit) for n in node)[:limit]
    if not isinstance(node, dict):
        return ''
    if node.get('type') == 'text':
        return str(node.get('text', ''))[:limit]
    inner = adf_text(node.get('content'), depth + 1, limit)
    block = node.get('type') in ('paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote', 'tableRow')
    return (inner + '\n') if block else inner


def _text(value, limit: int) -> str:
    if isinstance(value, dict) and value.get('type') == 'doc':
        return adf_text(value)[:limit].strip()
    if isinstance(value, dict):
        return str(value.get('value') or value.get('name') or '')[:limit]
    return ('' if value is None else str(value))[:limit].strip()


@dataclass
class JiraConfig:
    site: str
    email: str
    project_keys: list[str]
    story_types: list[str]
    bug_types: list[str]
    incident_types: list[str]
    acceptance_field: str | None = None
    severity_field: str | None = None
    root_cause_field: str | None = None

    def __post_init__(self):
        if not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net', self.site):
            raise ValueError('Jira site must be <name>.atlassian.net.')
        if not self.project_keys or not all(PROJECT_KEY.fullmatch(k) for k in self.project_keys):
            raise ValueError('Jira project keys are not valid.')
        for f in (self.acceptance_field, self.severity_field, self.root_cause_field):
            if f is not None and not FIELD_ID.fullmatch(f):
                raise ValueError('A Jira field id is not valid.')
        for t in self.story_types + self.bug_types + self.incident_types:
            if not isinstance(t, str) or not 0 < len(t) <= 100 or '"' in t or '\\' in t:
                raise ValueError('A Jira issue type is not valid.')


@dataclass
class Issue:
    collection: str        # stories | bugs | incidents
    row: dict


def _jql_quote(value: str) -> str:
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'


class JiraSource:
    def __init__(self, config: JiraConfig, api_token: str, *, transport: httpx.BaseTransport | None = None):
        self.config = config
        auth = base64.b64encode(f'{config.email}:{api_token}'.encode()).decode()
        self._client = FixedHostClient(config.site, service='Jira', timeout=30.0, max_bytes=16 * 1_048_576, transport=transport,
                                       headers={'Authorization': f'Basic {auth}', 'Accept': 'application/json'})

    def close(self):
        self._client.close()

    def jql(self, updated_since: str | None) -> str:
        c = self.config
        types = c.story_types + c.bug_types + c.incident_types
        clauses = [f"project in ({','.join(_jql_quote(k) for k in c.project_keys)})", f"issuetype in ({','.join(_jql_quote(t) for t in types)})"]
        if updated_since:
            # JQL dates are read in the Jira user's time zone: go back a day and let digests skip unchanged issues.
            since = datetime.fromisoformat(updated_since.replace('Z', '+00:00'))
            day_before = datetime.fromtimestamp(since.timestamp() - 86400, timezone.utc).strftime('%Y-%m-%d')
            clauses.append(f'updated >= {_jql_quote(day_before)}')
        else:
            clauses.append('updated >= -730d')
        return ' AND '.join(clauses) + ' ORDER BY updated ASC'

    def issues(self, updated_since: str | None) -> tuple[list[Issue], bool]:
        """(issues, truncated). Classified by the registration's issue-type mapping."""
        c = self.config
        wanted = ['summary', 'issuetype', 'status', 'components', 'updated', 'description', 'issuelinks', 'resolution', 'resolutiondate',
                  'priority', 'created'] + [f for f in (c.acceptance_field, c.severity_field, c.root_cause_field) if f]
        out, token = [], None
        while True:
            body = self._client.request('POST', '/rest/api/3/search/jql', json_body={
                'jql': self.jql(updated_since), 'fields': wanted, 'maxResults': 100, **({'nextPageToken': token} if token else {})})
            if not isinstance(body, dict) or not isinstance(body.get('issues'), list):
                raise UpstreamError('JIRA_INVALID_RESPONSE', 'Jira returned an unreadable search answer.')
            for raw in body['issues']:
                issue = self._issue(raw)
                if issue:
                    out.append(issue)
            token = body.get('nextPageToken')
            if not token or body.get('isLast') is True:
                return out, False
            if len(out) >= MAX_ISSUES:
                return out, True

    def in_projects(self, key: str) -> bool:
        return isinstance(key, str) and bool(ISSUE_KEY.fullmatch(key)) and key.split('-')[0] in self.config.project_keys

    def get_issue(self, key: str) -> dict | None:
        """One issue of the application's projects, as plain text fields; None when Jira has no such issue."""
        if not self.in_projects(key):
            raise ValueError('The issue key is not in this application\'s Jira projects.')
        c = self.config
        wanted = ['summary', 'issuetype', 'status', 'components', 'updated', 'description', 'issuelinks', 'resolution', 'resolutiondate',
                  'priority', 'created'] + [f for f in (c.acceptance_field, c.severity_field, c.root_cause_field) if f]
        raw = self._client.request('GET', f'/rest/api/3/issue/{key}', params={'fields': ','.join(wanted)}, missing_ok=True)
        if raw is None:
            return None
        f = raw.get('fields') or {}
        issue = self._issue(raw)
        links = sorted({(l.get('outwardIssue') or l.get('inwardIssue') or {}).get('key') for l in f.get('issuelinks') or [] if isinstance(l, dict)} - {None})
        return {'key': key, 'type': _text(f.get('issuetype'), 100), 'status': _text(f.get('status'), 100), 'summary': _text(f.get('summary'), 1000),
                'description': _text(f.get('description'), 12000), 'updated': iso(f.get('updated')),
                'acceptanceCriteria': _text(f.get(c.acceptance_field), 10000) if c.acceptance_field else '',
                'components': sorted({_text(x, 200) for x in f.get('components') or [] if _text(x, 200)}), 'linkedKeys': [k for k in links if isinstance(k, str)],
                'resolution': _text(f.get('resolution'), 200) or None, 'kind': issue.collection if issue else None}

    def search(self, text: str, limit: int = 20) -> list[dict]:
        """Issues of the application's projects whose text matches; the search text is quoted, never JQL."""
        if not isinstance(text, str) or not text.strip() or len(text) > 200:
            raise ValueError('Search text: 1-200 characters.')
        projects = ','.join(_jql_quote(k) for k in self.config.project_keys)
        jql = f'project in ({projects}) AND text ~ {_jql_quote(text.strip())} ORDER BY updated DESC'
        body = self._client.request('POST', '/rest/api/3/search/jql', json_body={'jql': jql, 'fields': ['summary', 'issuetype', 'status', 'updated'],
                                                                                 'maxResults': max(1, min(int(limit), 50))})
        out = []
        for raw in (body or {}).get('issues') or []:
            if isinstance(raw, dict) and self.in_projects(raw.get('key', '')):
                f = raw.get('fields') or {}
                out.append({'key': raw['key'], 'type': _text(f.get('issuetype'), 100), 'status': _text(f.get('status'), 100),
                            'summary': _text(f.get('summary'), 1000), 'updated': iso(f.get('updated'))})
        return out

    def _issue(self, raw) -> Issue | None:
        c = self.config
        if not isinstance(raw, dict) or not isinstance(raw.get('key'), str) or not ISSUE_KEY.fullmatch(raw['key']):
            return None
        f = raw.get('fields') or {}
        issue_type = _text(f.get('issuetype'), 100)
        collection = 'incidents' if issue_type in c.incident_types else 'bugs' if issue_type in c.bug_types else 'stories' if issue_type in c.story_types else None
        updated = iso(f.get('updated'))
        if collection is None or updated is None:
            return None
        links = sorted({(l.get('outwardIssue') or l.get('inwardIssue') or {}).get('key') for l in f.get('issuelinks') or [] if isinstance(l, dict)} - {None})
        row = {'issue_key': raw['key'], 'issue_type': issue_type, 'issue_updated': updated, 'summary': _text(f.get('summary'), 1000),
               'status': _text(f.get('status'), 100) or 'Unknown',
               'components': sorted({_text(x, 200) for x in f.get('components') or [] if _text(x, 200)})[:50],
               'linked_keys': [k for k in links if isinstance(k, str) and ISSUE_KEY.fullmatch(k)][:100]}
        description = _text(f.get('description'), 12000)
        parts = [f"{raw['key']} ({issue_type}, {row['status']}): {row['summary']}", description]
        if collection == 'stories':
            row['acceptance_criteria'] = _text(f.get(c.acceptance_field), 10000) if c.acceptance_field else ''
            parts.append('Acceptance criteria: ' + row['acceptance_criteria'] if row['acceptance_criteria'] else '')
        elif collection == 'bugs':
            row.update({'severity': _text(f.get(c.severity_field), 100) if c.severity_field else _text(f.get('priority'), 100) or None,
                        'root_cause': (_text(f.get(c.root_cause_field), 10000) or None) if c.root_cause_field else None,
                        'resolution': _text(f.get('resolution'), 200) or None, 'resolved_at': iso(f.get('resolutiondate'))})
            parts += [f"Root cause: {row['root_cause']}" if row['root_cause'] else '', f"Resolution: {row['resolution']}" if row['resolution'] else '']
        else:
            row.update({'impact': (_text(f.get(c.severity_field), 10000) or None) if c.severity_field else None,
                        'rca': (_text(f.get(c.root_cause_field), 10000) or None) if c.root_cause_field else None,
                        'preventive_actions': None, 'occurred_at': iso(f.get('created'))})
            parts.append(f"Root cause analysis: {row['rca']}" if row['rca'] else '')
        if row['components']:
            parts.append('Components: ' + ', '.join(row['components']))
        row['content'] = '\n'.join(p for p in parts if p)[:20000]
        return Issue(collection, row)


class XraySource:
    def __init__(self, region: str, client_id: str, client_secret: str, *, transport: httpx.BaseTransport | None = None):
        if region not in XRAY_HOSTS:
            raise ValueError('Xray region must be global, us, eu or au.')
        self._client_id, self._client_secret, self._transport = client_id, client_secret, transport
        self._host = XRAY_HOSTS[region]
        self._client = FixedHostClient(self._host, service='Xray', timeout=30.0, max_bytes=16 * 1_048_576, transport=transport)

    def close(self):
        self._client.close()

    def tests(self, project_keys: list[str], modified_since: str | None) -> list[dict]:
        if not project_keys or not all(PROJECT_KEY.fullmatch(k) for k in project_keys):
            raise ValueError('Jira project keys are not valid.')
        token = self._client.request('POST', '/api/v2/authenticate', json_body={'client_id': self._client_id, 'client_secret': self._client_secret})
        if not isinstance(token, str) or len(token) < 20:
            raise UpstreamError('XRAY_INVALID_RESPONSE', 'Xray did not return a token.')
        jql = f"project in ({','.join(_jql_quote(k) for k in project_keys)})"
        rows, start = [], 0
        with FixedHostClient(self._host, service='Xray', timeout=30.0, max_bytes=16 * 1_048_576, transport=self._transport,
                             headers={'Authorization': f'Bearer {token}'}) as client:
            while True:
                args = f'jql: {json.dumps(jql)}, limit: 100, start: {start}' + (f', modifiedSince: {json.dumps(modified_since)}' if modified_since else '')
                query = ('{ getTests(' + args + ') { total start results { issueId testType { name } lastModified '
                         'steps { action data result } jira(fields: ["key", "summary", "updated", "issuelinks"]) } } }')
                body = client.request('POST', '/api/v2/graphql', json_body={'query': query})
                if not isinstance(body, dict) or body.get('errors') or not isinstance((body.get('data') or {}).get('getTests'), dict):
                    raise UpstreamError('XRAY_QUERY_FAILED', 'Xray could not list the tests.')
                page = body['data']['getTests']
                for raw in page.get('results') or []:
                    if (row := self._test(raw)) is not None:
                        rows.append(row)
                start += 100
                if start >= int(page.get('total') or 0) or not page.get('results') or len(rows) >= MAX_ISSUES:
                    return rows

    def _graphql(self, query: str) -> dict:
        token = self._client.request('POST', '/api/v2/authenticate', json_body={'client_id': self._client_id, 'client_secret': self._client_secret})
        if not isinstance(token, str) or len(token) < 20:
            raise UpstreamError('XRAY_INVALID_RESPONSE', 'Xray did not return a token.')
        with FixedHostClient(self._host, service='Xray', timeout=30.0, max_bytes=16 * 1_048_576, transport=self._transport,
                             headers={'Authorization': f'Bearer {token}'}) as client:
            body = client.request('POST', '/api/v2/graphql', json_body={'query': query})
        if not isinstance(body, dict) or body.get('errors') or not isinstance(body.get('data'), dict):
            raise UpstreamError('XRAY_QUERY_FAILED', 'Xray could not answer the query.')
        return body['data']

    def get_test(self, key: str, project_keys: list[str], *, runs: int = 0) -> dict | None:
        """One test of the application's projects with its steps, and optionally its latest runs."""
        if not isinstance(key, str) or not ISSUE_KEY.fullmatch(key) or key.split('-')[0] not in project_keys:
            raise ValueError('The test key is not in this application\'s Jira projects.')
        run_part = (' testRuns(limit: %d) { results { status { name } startedOn finishedOn testExecution { jira(fields: ["key"]) } } }' % max(1, min(runs, 20))) if runs else ''
        data = self._graphql('{ getTests(jql: %s, limit: 1) { results { issueId testType { name } lastModified steps { action data result } '
                             'jira(fields: ["key", "summary", "updated", "issuelinks"])%s } } }' % (json.dumps(f'key = {_jql_quote(key)}'), run_part))
        results = ((data.get('getTests') or {}).get('results') or [])
        if not results:
            return None
        test = self._test(results[0])
        if test is None or test['test_key'] != key:
            return None
        out = {'key': key, 'type': test['test_type'], 'summary': test['summary'], 'steps': test['steps'], 'linkedIssueKeys': test['linked_issue_keys'],
               'updated': test['test_updated']}
        if runs:
            out['runs'] = [{'status': _text((r.get('status') or {}).get('name'), 50), 'startedOn': iso(r.get('startedOn')), 'finishedOn': iso(r.get('finishedOn')),
                            'execution': ((r.get('testExecution') or {}).get('jira') or {}).get('key')}
                           for r in ((results[0].get('testRuns') or {}).get('results') or []) if isinstance(r, dict)]
        return out

    @staticmethod
    def _test(raw) -> dict | None:
        jira = raw.get('jira') if isinstance(raw, dict) else None
        if not isinstance(jira, dict) or not isinstance(jira.get('key'), str) or not ISSUE_KEY.fullmatch(jira['key']):
            return None
        steps = [s for s in raw.get('steps') or [] if isinstance(s, dict)][:200]
        steps_text = '\n'.join(f"{i + 1}. {_text(s.get('action'), 1000)} | data: {_text(s.get('data'), 500)} | expected: {_text(s.get('result'), 1000)}"
                               for i, s in enumerate(steps))[:20000]
        links = sorted({(l.get('outwardIssue') or l.get('inwardIssue') or {}).get('key') for l in jira.get('issuelinks') or [] if isinstance(l, dict)} - {None})
        updated = iso(raw.get('lastModified')) or iso(jira.get('updated'))
        if updated is None:
            return None
        row = {'test_key': jira['key'], 'test_type': _text((raw.get('testType') or {}).get('name'), 100) or 'Manual',
               'summary': _text(jira.get('summary'), 1000), 'steps': steps_text,
               'linked_issue_keys': [k for k in links if isinstance(k, str) and ISSUE_KEY.fullmatch(k)][:100],
               'last_run_status': None, 'last_run_at': None, 'test_updated': updated}
        row['content'] = f"{row['test_key']} ({row['test_type']}): {row['summary']}\n{steps_text}"[:20000]
        return row


def openapi_operations(text: str, spec_path: str) -> list[dict]:
    """One row per operation of an OpenAPI/Swagger document (YAML or JSON). $refs are named, not expanded."""
    try:
        doc = load_yaml(text) if not spec_path.endswith('.json') else json.loads(text)
    except (PolicyFileError, yaml.YAMLError, ValueError) as error:
        raise UpstreamError('API_SPEC_UNREADABLE', 'The API description file is not readable YAML or JSON.') from error
    if not isinstance(doc, dict) or not isinstance(doc.get('paths'), dict):
        raise UpstreamError('API_SPEC_UNREADABLE', 'The API description file has no paths.')
    rows = []
    for path, item in doc['paths'].items():
        if not isinstance(path, str) or not path.startswith('/') or not isinstance(item, dict):
            continue
        for method in METHODS:
            op = item.get(method)
            if not isinstance(op, dict):
                continue
            summary = _text(op.get('summary') or op.get('description'), 2000)
            def brief(value, limit):
                return json.dumps(value, ensure_ascii=False, default=str)[:limit] if value is not None else ''
            content = '\n'.join(x for x in [
                f'{method.upper()} {path}: {summary}', _text(op.get('description'), 4000) if op.get('summary') else '',
                'Parameters: ' + brief((item.get('parameters') or []) + (op.get('parameters') or []), 4000) if (item.get('parameters') or op.get('parameters')) else '',
                'Request body: ' + brief(op.get('requestBody'), 4000) if op.get('requestBody') else '',
                'Responses: ' + brief(op.get('responses'), 5000) if op.get('responses') else '',
                'Security: ' + brief(op.get('security', doc.get('security')), 1000) if op.get('security', doc.get('security')) is not None else '',
                'Tags: ' + ', '.join(str(t) for t in op.get('tags') or []) if op.get('tags') else ''] if x)[:20000]
            rows.append({'method': method.upper(), 'path': path[:2000], 'operation_id': _text(op.get('operationId'), 300) or None,
                         'summary': summary, 'content': content})
    return rows
