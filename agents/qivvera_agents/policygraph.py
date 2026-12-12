"""The policy graph (spec §2, DATA-MODEL §6): an application's policies repository at one commit, in the tenant's
Neo4j under graph 'policies'. Rebuilt only when the policies commit moves; the evidence ledger keeps the exact text
each evaluation used, so replacing the graph never changes an old evaluation.

Read from the repository:
- policies/**/*.yaml|yml: a document with a string `id` and `title` is a Policy. Known fields become properties;
  `obligations` become Obligation nodes; `appliesTo` (or `applies_to`) entries for components, apis, dataClasses
  and risks become APPLIES_TO relationships. Any other appliesTo content is kept as JSON text, never guessed at.
- .qivvera/rules-snapshot.json, if present: its profile and disposition rules (Profile, Rule) and which policies
  that profile selects.

Repository text is untrusted: YAML is loaded safely with aliases refused (they can expand without bound), files and
values are size-capped, and nothing is executed.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field

import yaml
from neo4j import Driver

from .github import GitHubReader

GRAPH = 'policies'
MAX_POLICY_FILES = 500
MAX_YAML_BYTES = 256 * 1024
POLICY_PATH = re.compile(r'^policies/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+\.ya?ml$')
SNAPSHOT_PATH = '.qivvera/rules-snapshot.json'
TARGETS = {'components': ('Component', 'name'), 'apis': ('Api', 'name'), 'endpoints': ('Api', 'name'),
           'dataClasses': ('DataClass', 'name'), 'data_classes': ('DataClass', 'name'), 'risks': ('Risk', 'name')}


class PolicyFileError(ValueError):
    pass


def is_policy_path(path: str) -> bool:
    """policies/…/*.yaml|yml, with no '.' or '..' segment."""
    return bool(POLICY_PATH.fullmatch(path)) and not any(part in ('.', '..') for part in path.split('/'))


def _short(value, limit: int = 2000) -> str | None:
    if value is None:
        return None
    return (value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str))[:limit]


def load_yaml(text: str):
    """yaml.safe_load, refusing aliases and oversized files."""
    if len(text.encode()) > MAX_YAML_BYTES:
        raise PolicyFileError('The file is larger than 256 KB.')
    for event in yaml.parse(text, Loader=yaml.SafeLoader):
        if isinstance(event, yaml.AliasEvent):
            raise PolicyFileError('YAML aliases are not accepted.')
    return yaml.safe_load(text)


@dataclass
class PolicyFacts:
    policies: list[dict] = field(default_factory=list)
    obligations: list[dict] = field(default_factory=list)
    targets: list[dict] = field(default_factory=list)
    profile: dict | None = None
    rules: list[dict] = field(default_factory=list)
    selected: list[str] = field(default_factory=list)
    refused: list[dict] = field(default_factory=list)   # {file, reason}


def read_policies(files: dict[str, tuple[str, bytes]], commit_sha: str) -> PolicyFacts:
    """files: path → (blob sha, content). Pure: no network, no database."""
    facts = PolicyFacts()
    seen: set[str] = set()
    for path in sorted(files):
        blob, content = files[path]
        if not is_policy_path(path):
            continue
        try:
            doc = load_yaml(content.decode('utf-8'))
        except (UnicodeDecodeError, yaml.YAMLError, PolicyFileError) as error:
            facts.refused.append({'file': path, 'reason': str(error)[:200] if isinstance(error, PolicyFileError) else 'Not readable YAML.'})
            continue
        if not isinstance(doc, dict) or not isinstance(doc.get('id'), str) or not isinstance(doc.get('title'), str):
            continue   # not a policy document (for example a shared fragment)
        policy_id = doc['id'][:100]
        if policy_id in seen:
            facts.refused.append({'file': path, 'reason': f'Policy id {policy_id} appears in more than one file.'})
            continue
        seen.add(policy_id)
        exceptions = doc.get('exceptions')
        facts.policies.append({'policyId': policy_id, 'title': doc['title'][:500], 'version': _short(doc.get('version'), 50),
                               'authority': _short(doc.get('authority'), 100), 'owner': _short(doc.get('owner'), 200),
                               'severity': _short(doc.get('severity'), 50), 'text': _short(doc.get('rule'), 10000) or '',
                               'exceptionsAllowed': isinstance(exceptions, dict) and exceptions.get('allowed') is True,
                               'file': path, 'blobSha': blob, 'commitSha': commit_sha,
                               'appliesTo': _short(doc.get('appliesTo', doc.get('applies_to')), 5000)})
        for item in doc.get('obligations') or []:
            if isinstance(item, dict) and isinstance(item.get('id'), str) and isinstance(item.get('statement'), str):
                facts.obligations.append({'policyId': policy_id, 'obligationId': item['id'][:100], 'statement': item['statement'][:4000],
                                          'verifier': _short(item.get('verifier'), 100), 'check': _short(item.get('check'), 200)})
        applies = doc.get('appliesTo', doc.get('applies_to'))
        if isinstance(applies, dict):
            for key, (label, _) in TARGETS.items():
                for value in applies.get(key) or []:
                    if isinstance(value, (str, int)) and str(value).strip():
                        facts.targets.append({'policyId': policy_id, 'label': label, 'name': str(value).strip()[:300]})
        if len(facts.policies) >= MAX_POLICY_FILES:
            break
    snapshot = files.get(SNAPSHOT_PATH)
    if snapshot is not None:
        try:
            doc = json.loads(snapshot[1].decode('utf-8'))
            profile = doc.get('profile') or {}
            if doc.get('kind') == 'qivvera.rules-snapshot/v1' and isinstance(profile.get('id'), str):
                facts.profile = {'profileId': profile['id'][:100], 'title': _short(profile.get('title'), 500), 'file': _short(profile.get('file'), 500)}
                facts.rules = [{'ruleId': f"{profile['id'][:100]}#{i + 1}", 'appliesWhen': _short(rule.get('when'), 1000), 'result': _short(rule.get('result'), 50)}
                               for i, rule in enumerate(profile.get('rules') or []) if isinstance(rule, dict)]
                facts.selected = [p['id'][:100] for p in doc.get('policies') or [] if isinstance(p, dict) and isinstance(p.get('id'), str)]
        except (UnicodeDecodeError, ValueError, AttributeError):
            facts.refused.append({'file': SNAPSHOT_PATH, 'reason': 'Not a readable rules snapshot.'})
    return facts


def policy_graph_exists(driver: Driver, application_id: str, commit_sha: str, database: str = 'neo4j') -> bool:
    """Whether this commit's graph is there. Its marker is written in the same transaction as the policies, so a
    repository with no policies still has one."""
    with driver.session(database=database) as session:
        return session.run('MATCH (g:PolicyGraph {applicationId: $app, graph: $graph, commitSha: $commit}) RETURN count(g) > 0 AS any',
                           app=application_id, graph=GRAPH, commit=commit_sha).single()['any']


def write_policy_graph(driver: Driver, application_id: str, facts: PolicyFacts, commit_sha: str, database: str = 'neo4j') -> None:
    params = {'app': application_id, 'graph': GRAPH}
    with driver.session(database=database) as session:
        session.run('CREATE INDEX policy_id IF NOT EXISTS FOR (n:Policy) ON (n.applicationId, n.policyId)').consume()
        session.run('MATCH (n {applicationId: $app, graph: $graph}) CALL (n) { DETACH DELETE n } IN TRANSACTIONS OF 2000 ROWS', **params).consume()

        def tx(work):
            work.run('CREATE (:PolicyGraph {applicationId: $app, graph: $graph, commitSha: $commit, policies: $n})', commit=commit_sha, n=len(facts.policies), **params).consume()
            work.run('UNWIND $rows AS r CREATE (p:Policy {applicationId: $app, graph: $graph}) SET p += r', rows=facts.policies, **params).consume()
            work.run('UNWIND $rows AS r MATCH (p:Policy {applicationId: $app, graph: $graph, policyId: r.policyId}) '
                     'CREATE (p)-[:REQUIRES]->(:Obligation {applicationId: $app, graph: $graph, policyId: r.policyId, obligationId: r.obligationId, '
                     'statement: r.statement, verifier: r.verifier, check: r.check})', rows=facts.obligations, **params).consume()
            for label in sorted({t['label'] for t in facts.targets}):
                rows = [t for t in facts.targets if t['label'] == label]
                work.run(f'UNWIND $rows AS r MATCH (p:Policy {{applicationId: $app, graph: $graph, policyId: r.policyId}}) '
                         f'MERGE (t:{label} {{applicationId: $app, graph: $graph, name: r.name}}) MERGE (p)-[:APPLIES_TO]->(t)', rows=rows, **params).consume()
            if facts.profile:
                work.run('CREATE (pr:Profile {applicationId: $app, graph: $graph}) SET pr += $profile '
                         'WITH pr UNWIND $rules AS r CREATE (pr)-[:HAS_RULE]->(:Rule {applicationId: $app, graph: $graph, ruleId: r.ruleId, appliesWhen: r.appliesWhen, result: r.result})',
                         profile=facts.profile, rules=facts.rules, **params).consume()
                work.run('MATCH (pr:Profile {applicationId: $app, graph: $graph}) UNWIND $ids AS id '
                         'MATCH (p:Policy {applicationId: $app, graph: $graph, policyId: id}) CREATE (pr)-[:SELECTS]->(p)',
                         ids=facts.selected, **params).consume()
        session.execute_write(tx)


def build_policy_graph(reader: GitHubReader, driver: Driver, *, application_id: str, commit_sha: str, database: str = 'neo4j') -> PolicyFacts:
    entries = [e for e in reader.tree(commit_sha) if is_policy_path(e.path) or e.path == SNAPSHOT_PATH]
    files, facts_refused = {}, []
    for entry in entries[:MAX_POLICY_FILES + 1]:
        if entry.size > MAX_YAML_BYTES * 8:
            facts_refused.append({'file': entry.path, 'reason': 'The file is too large.'})
            continue
        files[entry.path] = (entry.blob_sha, reader.blob(entry.blob_sha))
    facts = read_policies(files, commit_sha)
    facts.refused += facts_refused
    write_policy_graph(driver, application_id, facts, commit_sha, database)
    return facts
