"""The policy graph: policy YAML and the rules snapshot become Policy, Obligation, APPLIES_TO targets, Profile and
Rule nodes; hostile YAML is refused; a new commit replaces the graph."""
from __future__ import annotations

import json

import pytest

from qivvera_agents.graph_query import query_graph
from qivvera_agents.policygraph import PolicyFileError, build_policy_graph, load_yaml, read_policies
from test_codegraph import blob_sha, fake_github

C1, C2 = '1' * 40, '2' * 40
CMP = b"""id: CMP-001
title: Every supplier and payment change is in the audit trail
version: 1.0.0
authority: compliance
owner: '@acme/compliance'
severity: high
rule: Every create, change and approve of a bank account writes an audit event naming the actor.
exceptions:
  allowed: true
appliesTo:
  components: [Payments, Suppliers]
  apis: ['POST /accounts/:id/approve']
  dataClasses: [bank-account]
  repos: [vendorpay]
obligations:
  - id: CMP-001.1
    statement: Each bank account change step writes an audit event with its actor.
    verifier: V5
    check: bank-change-audited
"""
SEC = b"""id: SEC-004
title: Separation of duties for bank-account changes
severity: critical
rule: The requester of a bank-account change cannot approve it.
obligations:
  - id: SEC-004.1
    statement: Approval by the requester is refused.
"""
SNAPSHOT = json.dumps({'kind': 'qivvera.rules-snapshot/v1', 'profile': {'id': 'payments-critical', 'title': 'Payments', 'file': 'profiles/payments-critical.yaml',
                       'rules': [{'when': 'any obligation is VIOLATED', 'result': 'NOT_READY'}, {'when': 'every obligation is SUPPORTED', 'result': 'READY'}]},
                       'policies': [{'id': 'CMP-001'}, {'id': 'SEC-004'}]}).encode()


def test_policy_yaml_is_read_safely():
    with pytest.raises(PolicyFileError, match='aliases'):
        load_yaml('a: &x [1, 2]\nb: [*x, *x, *x]\n')
    with pytest.raises(PolicyFileError, match='256 KB'):
        load_yaml('a: "' + 'x' * 300_000 + '"')
    with pytest.raises(Exception):
        load_yaml('!!python/object/apply:os.system ["echo hacked"]')
    facts = read_policies({'policies/a.yaml': ('x', b'id: [unclosed'), 'policies/b.yml': ('y', b'just: a fragment'),
                           'policies/c.yaml': ('z', SEC), 'policies/d.yaml': ('w', SEC), 'docs/e.yaml': ('v', CMP),
                           'policies/../etc.yaml': ('u', CMP)}, C1)
    assert [p['policyId'] for p in facts.policies] == ['SEC-004']
    assert [r['file'] for r in facts.refused] == ['policies/a.yaml', 'policies/d.yaml']


def test_policy_graph_from_the_repository_and_replaced_when_the_commit_moves(neo4j_driver):
    commits = {C1: {'policies/compliance/CMP-001.yaml': CMP, 'policies/security/SEC-004.yaml': SEC, '.qivvera/rules-snapshot.json': SNAPSHOT, 'README.md': b'x'}}
    with fake_github(commits) as reader:
        facts = build_policy_graph(reader, neo4j_driver, application_id='app-a', commit_sha=C1)
    assert ([p['policyId'] for p in facts.policies], facts.refused) == (['CMP-001', 'SEC-004'], [])
    q = lambda cypher: query_graph(neo4j_driver, cypher, application_id='app-a')['records']
    assert q('MATCH (p:Policy {graph: "policies"})-[:APPLIES_TO]->(t) WHERE p.applicationId = "app-a" RETURN p.policyId AS p, labels(t)[0] AS l, t.name AS n ORDER BY l, n') == [
        {'p': 'CMP-001', 'l': 'Api', 'n': 'POST /accounts/:id/approve'}, {'p': 'CMP-001', 'l': 'Component', 'n': 'Payments'},
        {'p': 'CMP-001', 'l': 'Component', 'n': 'Suppliers'}, {'p': 'CMP-001', 'l': 'DataClass', 'n': 'bank-account'}]
    policy = q('MATCH (p:Policy {policyId: "CMP-001"}) WHERE p.applicationId = "app-a" RETURN p')[0]['p']
    assert (policy['severity'], policy['exceptionsAllowed'], policy['commitSha'], policy['file']) == ('high', True, C1, 'policies/compliance/CMP-001.yaml')
    assert policy['blobSha'] == blob_sha(CMP) and 'repos' in policy['appliesTo']   # unknown appliesTo keys are kept as text
    assert q('MATCH (:Policy {policyId: "SEC-004"})-[:REQUIRES]->(o) WHERE o.applicationId = "app-a" RETURN o.obligationId AS o') == [{'o': 'SEC-004.1'}]
    assert q('MATCH (pr:Profile)-[:HAS_RULE]->(r) WHERE pr.applicationId = "app-a" RETURN r.result AS result ORDER BY r.ruleId') == [{'result': 'NOT_READY'}, {'result': 'READY'}]
    assert len(q('MATCH (pr:Profile)-[:SELECTS]->(p) WHERE pr.applicationId = "app-a" RETURN p')) == 2
    # A new commit without SEC-004: the graph is replaced, not merged.
    commits[C2] = {'policies/compliance/CMP-001.yaml': CMP}
    with fake_github(commits) as reader:
        build_policy_graph(reader, neo4j_driver, application_id='app-a', commit_sha=C2)
    assert q('MATCH (p:Policy) WHERE p.applicationId = "app-a" RETURN p.policyId AS p, p.commitSha AS c') == [{'p': 'CMP-001', 'c': C2}]
    assert q('MATCH (r:Rule) WHERE r.applicationId = "app-a" RETURN r') == []
