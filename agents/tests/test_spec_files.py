"""Developer spec files (AI-DLC, Kiro, Spec Kit): which paths count, which set belongs to this change, and which of
the Change Analyst's claims about them code keeps. No database, graph or network."""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from qivvera_agents import spec_files
from qivvera_agents.agent_tools import files
from qivvera_agents.agent_tools.toolkit import build_tools

INTENT = 'aidlc/spaces/default/intents/261201-approval'
MANIFEST = f'{INTENT}/construction/u1/code-generation/source-manifest.json'


@pytest.mark.parametrize('path, expected', [
    (f'{INTENT}/inception/requirements-analysis/requirements.md', 'AIDLC_V2'),
    ('app/aidlc-docs/inception/requirements.md', 'AIDLC_V1'),
    ('.kiro/specs/approval/design.md', 'KIRO'),
    ('specs/003-approval/spec.md', 'SPEC_KIT'),
    ('specs/openapi.yaml', None),                       # an ordinary API description is not a spec file
    ('specs/payments/openapi.yaml', None),
    ('src/approval.ts', None),
    ('docs/aidlc/notes.md', None),
])
def test_only_known_spec_layouts_are_spec_files(path, expected):
    assert spec_files.spec_format(path) == expected


@pytest.mark.parametrize('path, private', [
    (f'{INTENT}/audit/host-1.md', True),
    ('aidlc-docs/audit.md', True),
    ('aidlc/.aidlc-engine/sessions/x.json', True),
    (f'{INTENT}/aidlc-state.md', False),
    ('src/audit/audit.md', False),                      # the product's own audit code is read as usual
])
def test_audit_trails_and_engine_state_are_private(path, private):
    assert spec_files.is_private(path) is private


def write(root, path, text):
    (root / path).parent.mkdir(parents=True, exist_ok=True)
    (root / path).write_text(text)


def test_an_aidlc_intent_is_matched_by_the_files_it_says_it_wrote(tmp_path):
    write(tmp_path, f'{INTENT}/inception/requirements-analysis/requirements.md', 'Two people approve.')
    write(tmp_path, MANIFEST, json.dumps({'writes': [{'path': 'src/approval.ts'}, {'path': 'src/generated/'}]}))
    write(tmp_path, 'aidlc/spaces/default/intents/260101-old/inception/requirements-analysis/requirements.md', 'Old work.')
    for changed in (['src/approval.ts'], ['src/generated/client.ts']):
        sets = spec_files.find_specs(tmp_path, changed)
        assert [(s['folder'], s['format'], s['match']) for s in sets] == [(INTENT, 'AIDLC_V2', 'LISTS_CHANGED_FILES')]
        assert sets[0]['files'][0].endswith('requirements.md')


def test_a_spec_changed_in_the_pull_request_is_matched_and_an_unrelated_one_is_not_guessed(tmp_path):
    write(tmp_path, '.kiro/specs/approval/requirements.md', 'x')
    write(tmp_path, 'specs/003-approval/spec.md', 'x')
    write(tmp_path, 'specs/unrelated/plan.md', 'no spec.md here, so not a Spec Kit feature')
    assert spec_files.find_specs(tmp_path, ['src/approval.ts']) == []
    sets = spec_files.find_specs(tmp_path, ['.kiro/specs/approval/requirements.md', 'specs/unrelated/plan.md'])
    assert [(s['folder'], s['match']) for s in sets] == [('.kiro/specs/approval', 'CHANGED_IN_PR')]


def test_a_broken_manifest_matches_nothing(tmp_path):
    write(tmp_path, f'{INTENT}/inception/requirements-analysis/requirements.md', 'x')
    for body in ('not json', '[]', '{"writes": "src/approval.ts"}', '{"writes": [1, {"path": 2}, {"path": ""}]}'):
        write(tmp_path, MANIFEST, body)
        assert spec_files.find_specs(tmp_path, ['src/approval.ts']) == []


def test_only_an_exact_quote_from_a_matched_spec_file_is_kept(tmp_path):
    write(tmp_path, '.kiro/specs/approval/requirements.md', 'The requester must not approve.\n')
    write(tmp_path, 'src/approval.ts', 'The requester must not approve.\n')
    sets = spec_files.find_specs(tmp_path, ['.kiro/specs/approval/requirements.md'])

    def claim(path, quote):
        return SimpleNamespace(path=path, quote=quote, status='NOT_SEEN', note='n')
    kept, dropped = spec_files.check_declared([
        claim('/.kiro/specs/approval/requirements.md', 'The requester must not approve.'),
        claim('.kiro/specs/approval/requirements.md', 'the requester must not approve.'),      # case counts
        claim('.kiro/specs/invented/requirements.md', 'The requester must not approve.'),
        claim('src/approval.ts', 'The requester must not approve.'),                           # code is not a spec
    ], sets, tmp_path)
    assert dropped == 3
    assert kept == [{'path': '.kiro/specs/approval/requirements.md', 'format': 'KIRO', 'quote': 'The requester must not approve.',
                     'status': 'NOT_SEEN', 'note': 'n'}]


class Reader:
    def __init__(self, contents):
        self.contents = contents

    def tree(self, head):
        return [SimpleNamespace(path=p, size=len(t), blob_sha=p) for p, t in self.contents.items()]

    def blob(self, sha):
        return self.contents[sha].encode()

    def pull_files(self, number):
        return [{'path': p, 'status': 'modified', 'previousPath': None, 'patch': f'+{t}'} for p, t in self.contents.items()]


def test_the_checkout_leaves_out_audit_trails_and_never_lets_specs_crowd_out_code(tmp_path, monkeypatch):
    monkeypatch.setattr(files, 'MAX_FILES', 1)
    reader = Reader({'.kiro/specs/a/requirements.md': 'spec', f'{INTENT}/audit/h.md': 'audit', 'src/a.ts': 'code'})
    files.checkout(reader, 'c' * 40, tmp_path / 'out')
    assert sorted(str(p.relative_to(tmp_path / 'out')) for p in (tmp_path / 'out').rglob('*') if p.is_file()) == ['src/a.ts']


def test_the_diff_does_not_carry_spec_or_audit_text(tmp_path):
    reader = Reader({'.kiro/specs/a/requirements.md': 'SPEC TEXT', f'{INTENT}/audit/h.md': 'AUDIT TEXT', 'src/a.ts': 'CODE TEXT'})
    ctx = SimpleNamespace(head_sha='c' * 40, pull_number=1, github=reader)
    tools, _ = build_tools(ctx, ('get_pr_diff',))
    out = tools[0].invoke({})
    assert 'CODE TEXT' in out and 'SPEC TEXT' not in out and 'AUDIT TEXT' not in out
    assert '.kiro/specs/a/requirements.md' in out                     # the analyst still sees that it changed


@pytest.mark.parametrize('quote, from_spec', [
    ('approveBankChange(', False),          # on a code line and on a spec line: the code line is its source
    ('if (a === b)', False),
    ('must call approveBankChange', True),  # only on the spec line
    ('/src/approval.ts', False),            # a file name in a listing is not spec text
])
def test_a_search_quote_belongs_to_a_spec_only_when_every_line_with_it_does(quote, from_spec):
    output = ('/.kiro/specs/a/requirements.md:\n  3: must call approveBankChange(\n/src/approval.ts:\n  9: approveBankChange(a, b) { if (a === b)\n'
              '/src/approval.ts')
    assert spec_files.quoted_from_spec(output, quote) is from_spec


def test_kiro_hooks_and_settings_are_ordinary_files(tmp_path):
    for path in ('.kiro/hooks/on-save.json', '.kiro/settings/mcp.json', '.kiro/steering/rules.md'):
        assert spec_files.spec_format(path) is None
    reader = Reader({'.kiro/hooks/on-save.json': 'RUNS A COMMAND'})
    ctx = SimpleNamespace(head_sha='c' * 40, pull_number=1, github=reader)
    tools, _ = build_tools(ctx, ('get_pr_diff',))
    assert 'RUNS A COMMAND' in tools[0].invoke({})
