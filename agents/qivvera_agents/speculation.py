"""What code decides around the Critic's ideas (spec/obligation-workflow/SPEC-speculated-obligations.md, section 2.3).

Pure: no model, no database, no network. The Critic raises the ideas and decides each one in the same answer. The runner calls `split` (each
idea with its own verdict), then `screen` (what code drops whatever the Critic said), then `assemble`, and posts `Outcome.speculations` and
`Outcome.not_kept` to the backend, which validates them again.

- An idea that names a fact this run never had is not kept: nothing is saved for it, so nobody sees a guess about a fact that is not there.
- An exact duplicate (case and spacing folded) of an obligation candidate or of an earlier idea is dropped by CODE with its reason.
- Every idea gets exactly one verdict. `split` makes that so by construction; `assemble` still fails closed if it is ever given none or two,
  because a missing opinion must never keep anything.
- The Critic cannot keep what code dropped, and its words are copied as it wrote them, never completed. The model never sets a status,
  a criticality, a confidence or evidence: those are not in the answer shapes and never in the body.
- At most MAX_KEPT ideas are kept: the highest suggested severity first, then the order they were written; the rest are dropped by CODE.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from .outputs import CriticIdeas, IdeaOut, SpeculationIdeas, Verdict, normalized

MAX_KEPT = 10
SEVERITY_RANK = {'CRITICAL': 0, 'HIGH': 1, 'MEDIUM': 2, 'LOW': 3}


@dataclass
class Screened:
    unusable: dict[str, str]          # S-label → why it is not kept at all (it names facts this run never had)
    duplicates: dict[str, str]        # S-label → "Same statement as …": dropped by code, whatever the Critic said about it
    survivors: list[str]              # the S-labels code lets through to the Critic's verdict, in the order written


@dataclass
class Outcome:
    speculations: list[dict]          # the backend's body items, in the order the Speculator wrote them
    not_kept: list[str]               # things that were not saved as ideas, each said in a sentence
    counts: dict[str, int] = field(default_factory=dict)


def label_ideas(answer: SpeculationIdeas) -> dict[str, IdeaOut]:
    """S1, S2 … in the order the Speculator wrote them."""
    return {f'S{i + 1}': idea for i, idea in enumerate(answer.ideas)}


def split(answer: CriticIdeas) -> tuple[dict[str, IdeaOut], list[Verdict]]:
    """The Critic's answer as the ideas (S1, S2 … in the order written) and one verdict for each. Only the idea's own fields become the idea."""
    ideas = label_ideas(SpeculationIdeas(ideas=[IdeaOut.model_validate(c.model_dump(include=set(IdeaOut.model_fields))) for c in answer.ideas]))
    return ideas, [Verdict(idea=label, verdict=c.verdict, reason=c.reason, concern=c.concern, checked=c.checked) for label, c in zip(ideas, answer.ideas)]


def screen(ideas: dict[str, IdeaOut], candidates: dict[str, str], fact_ids: dict[str, str]) -> Screened:
    """What code drops whatever the Critic said. `candidates`: C-label → statement of an obligation candidate that survived validate. `fact_ids`: F-label → fact id."""
    unusable = {}
    for label, idea in ideas.items():
        missing = list(dict.fromkeys(f for f in idea.basis if f not in fact_ids))
        if missing:
            unusable[label] = f'Names facts that do not exist: {", ".join(missing)}.'
    seen: dict[str, str] = {}
    for label, statement in candidates.items():
        seen.setdefault(normalized(statement), f'obligation candidate {label}')
    duplicates: dict[str, str] = {}
    for label, idea in ideas.items():
        if label in unusable:
            continue
        same = normalized(idea.statement)
        if same in seen:
            duplicates[label] = f'Same statement as {seen[same]}.'
        else:
            seen[same] = f'idea {label}'
    return Screened(unusable, duplicates, [label for label in ideas if label not in unusable and label not in duplicates])


def _item(idea: IdeaOut, fact_ids: dict[str, str], verdict: str, **more) -> dict:
    return {'title': idea.title, 'statement': idea.statement, 'category': idea.category, 'suggestedSeverity': idea.suggestedSeverity,
            'verificationIntent': idea.verificationIntent, 'acceptanceCriteria': [x[:4000] for x in idea.acceptanceCriteria],
            'affectedComponents': [x[:1000] for x in idea.affectedComponents], 'affectedApis': [x[:1000] for x in idea.affectedApis],
            'reasoning': idea.reasoning, 'toConfirm': idea.toConfirm, 'basisFactIds': list(dict.fromkeys(fact_ids[f] for f in idea.basis)),
            'verdict': verdict, **more}


def assemble(ideas: dict[str, IdeaOut], screened: Screened, answered: list[Verdict], fact_ids: dict[str, str]) -> Outcome:
    """After the Critic: the body for the backend. `answered` is the Critic's verdicts (none when it was not asked)."""
    shown = set(screened.survivors)
    given: dict[str, list[Verdict]] = {}
    ignored = 0
    for v in answered:
        if v.idea in shown:
            given.setdefault(v.idea, []).append(v)
        else:
            ignored += 1                                   # an idea it was not shown, or one that does not exist
    decided: dict[str, dict] = {}
    for label in screened.survivors:
        idea, votes = ideas[label], given.get(label, [])
        if len(votes) == 1 and votes[0].verdict == 'KEEP':
            v = votes[0]
            decided[label] = _item(idea, fact_ids, 'KEEP', criticReason=v.reason, criticConcern=v.concern or '', criticChecked=v.checked)
        elif len(votes) == 1:
            v = votes[0]
            decided[label] = _item(idea, fact_ids, 'DROP', criticReason=v.reason, criticConcern=v.concern or '', criticChecked=v.checked,
                                   droppedBy='CRITIC', dropReason=v.reason)
        else:
            why = ('Not assessed: the Critic gave no verdict for this idea.' if not votes
                   else 'The Critic gave more than one verdict for this idea, so none was trusted.')
            decided[label] = _item(idea, fact_ids, 'DROP', droppedBy='CODE', dropReason=why)
    kept = sorted((label for label, item in decided.items() if item['verdict'] == 'KEEP'),
                  key=lambda label: (SEVERITY_RANK[ideas[label].suggestedSeverity], list(ideas).index(label)))
    over = kept[MAX_KEPT:]
    for label in over:
        item = decided[label]
        for key in ('criticReason', 'criticConcern', 'criticChecked'):
            item.pop(key)                                  # it was never offered to a person, so the Critic's praise is not shown with a drop
        item.update(verdict='DROP', droppedBy='CODE', dropReason=f'Over the limit of {MAX_KEPT} kept ideas: the lower-severity ones are dropped.')
    saved, not_kept = [], []
    for label, idea in ideas.items():
        if label in screened.unusable:
            not_kept.append(f'Idea "{idea.title[:200]}" names facts that do not exist ({screened.unusable[label].split(": ", 1)[1].rstrip(".")}); not kept.')
        elif label in screened.duplicates:
            saved.append(_item(idea, fact_ids, 'DROP', droppedBy='CODE', dropReason=screened.duplicates[label]))
        else:
            saved.append(decided[label])
    if ignored:
        not_kept.append(f'{ignored} verdict{"s" if ignored != 1 else ""} named an idea the Critic was not shown, or none; ignored.')
    counts = {'kept': sum(1 for s in saved if s['verdict'] == 'KEEP'), 'droppedByCritic': sum(1 for s in saved if s.get('droppedBy') == 'CRITIC'),
              'droppedByCode': sum(1 for s in saved if s.get('droppedBy') == 'CODE') - len(over), 'overLimit': len(over),
              'notKept': len(not_kept), 'ignoredVerdicts': ignored}
    return Outcome(saved, not_kept, counts)
