import type { CoverageCheck, CoverageMatch, CoverageStatus } from './coverage-model';
import { Mark, Strip } from './VerificationProgress';
import type { MarkName } from './VerificationProgress';
import type { FrozenObligation } from './verification-model';

/** In the order somebody has to act on them. */
const STATUS: Record<CoverageStatus, { word: string; tone: string; mark: MarkName; cell: string }> = {
  MISSING: { word: 'Missing', tone: 'tone-not-ready', mark: 'stop', cell: 'missing' },
  NEEDS_UPDATE: { word: 'Needs an update', tone: 'tone-waiting', mark: 'wait', cell: 'open' },
  NOT_CHECKED: { word: 'Not checked', tone: 'tone-draft', mark: 'wait', cell: 'none' },
  NOT_CONFIRMED: { word: 'Not confirmed', tone: 'tone-draft', mark: 'start', cell: 'none' },
  COVERED: { word: 'Covered', tone: 'tone-ready', mark: 'done', cell: 'linked' },
};
const ORDER = Object.keys(STATUS) as CoverageStatus[];

export function scriptSummary(check: CoverageCheck): string {
  const count = (status: CoverageStatus) => check.items.filter(i => i.scriptStatus === status).length;
  const update = count('NEEDS_UPDATE'), other = count('NOT_CHECKED') + count('NOT_CONFIRMED');
  return `${count('COVERED')} covered, ${update} ${update === 1 ? 'needs' : 'need'} an update, ${count('MISSING')} missing${other ? `, ${other} not confirmed or not checked` : ''}`;
}

const lines = (match: CoverageMatch) => `${match.path}, lines ${match.startLine}–${match.endLine}`;
const fileUrl = (check: CoverageCheck, match: CoverageMatch) =>
  `https://github.com/${check.automationRepository}/blob/${check.automationCommit}/${(match.path ?? '').split('/').map(encodeURIComponent).join('/')}#L${match.startLine}-L${match.endLine}`;

function Test({ check, match }: { check: CoverageCheck; match: CoverageMatch }) {
  return (
    <li className="cv-test">
      <p>{match.source === 'SCRIPT'
        ? <><a href={fileUrl(check, match)} target="_blank" rel="noreferrer">{lines(match)}</a> — {match.title}{match.modifier ? <strong> (marked {match.modifier})</strong> : null}</>
        : <><strong>{match.key}</strong> — {match.summary}</>}</p>
      {match.verdict ? <>
        <p className="small">{match.verdict === 'COVERS' ? 'Checks it' : 'Checks part of it'}: {match.reason}</p>
        <pre className="cv-quote"><code>{match.quote}</code></pre>
      </> : <p className="small muted">A possible test: not confirmed.</p>}
      {match.candidate.length ? <p className="small muted">Found because: {match.candidate.join('; ')}.</p> : null}
    </li>
  );
}

function Status({ label, status, reason }: { label: string; status: CoverageStatus; reason: string }) {
  const { word, tone, mark } = STATUS[status];
  return (
    <p className="cv-status"><span className="cv-label">{label}</span><span className={`pill ${tone}`}><Mark name={mark} />{word}</span>
      {reason ? <span className="small">{reason}</span> : null}</p>
  );
}

/** One finished check: every accepted obligation, what needs attention first, with the tests behind each status. */
export function CoverageRecord({ check, obligations }: { check: CoverageCheck; obligations: readonly FrozenObligation[] }) {
  const titles = new Map(obligations.map(o => [o.id, o.title]));
  const items = [...check.items].sort((a, b) => ORDER.indexOf(a.scriptStatus) - ORDER.indexOf(b.scriptStatus));
  return (
    <>
      {check.note ? <p className="small">{check.note}</p> : null}
      {items.length ? <Strip cells={items.map(i => ({ key: i.obligationId, tone: STATUS[i.scriptStatus].cell }))} /> : null}
      <ul className="cv-items">{items.map(item => (
        <li key={item.obligationId} className="cv-item">
          <h4>{titles.get(item.obligationId) ?? 'Obligation'}</h4>
          <Status label="Test script" status={item.scriptStatus} reason={item.scriptReason} />
          <Status label="Test case" status={item.caseStatus} reason={item.caseReason} />
          {item.matches.length ? (
            <details className="cv-tests" open={item.matches.some(m => m.verdict !== null) && item.scriptStatus !== 'COVERED'}>
              <summary>{item.matches.length === 1 ? '1 test' : `${item.matches.length} tests`}</summary>
              <ul>{item.matches.map((match, i) => <Test key={i} check={check} match={match} />)}</ul>
            </details>) : null}
        </li>))}
      </ul>
    </>
  );
}
