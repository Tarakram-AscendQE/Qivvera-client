import type { CoverageCheck, CoverageItem, CoverageMatch, CoverageStatus } from './coverage-model';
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

/** The test scripts that contradict their obligation: each is a question to the Author, asked in the plan. */
const disagreeing = (item: CoverageItem) => item.matches.filter(m => m.source === 'SCRIPT' && m.verdict === 'CONFLICT').length;
export const disagreements = (check: CoverageCheck) => check.items.reduce((n, i) => n + disagreeing(i), 0);

export function scriptSummary(check: CoverageCheck): string {
  const count = (status: CoverageStatus) => check.items.filter(i => i.scriptStatus === status).length;
  const update = count('NEEDS_UPDATE'), other = count('NOT_CHECKED') + count('NOT_CONFIRMED'), n = disagreements(check);
  return `${count('COVERED')} covered, ${update} ${update === 1 ? 'needs' : 'need'} an update, ${count('MISSING')} missing${other ? `, ${other} not confirmed or not checked` : ''}${n ? `. ${n} test${n === 1 ? ' disagrees with its obligation' : 's disagree with their obligations'}` : ''}`;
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
        <p className="small">{match.verdict === 'COVERS' ? 'Checks it' : match.verdict === 'PARTIAL' ? 'Checks part of it' : <strong>Disagrees with it</strong>}: {match.reason}</p>
        <pre className="cv-quote"><code>{match.quote}</code></pre>
        {match.verdict === 'CONFLICT' ? <><p className="small">It contradicts these words of the obligation or its policy:</p><blockquote className="cv-against">{match.obligationQuote}</blockquote>
          <p className="small">{match.source === 'SCRIPT' ? 'The Author answers in the verification plan which one is right.' : 'The test case is planned for an update. A test case never runs, so it decides nothing.'}</p></> : null}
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
  const place = (i: CoverageItem) => (disagreeing(i) ? -1 : ORDER.indexOf(i.scriptStatus)), items = [...check.items].sort((a, b) => place(a) - place(b));
  return (
    <>
      {check.note ? <p className="small">{check.note}</p> : null}
      {items.length ? <Strip cells={items.map(i => ({ key: i.obligationId, tone: disagreeing(i) ? 'missing' : STATUS[i.scriptStatus].cell }))} /> : null}
      <ul className="cv-items">{items.map(item => (
        <li key={item.obligationId} className="cv-item">
          <h4>{titles.get(item.obligationId) ?? 'Obligation'}</h4>
          <Status label="Test script" status={item.scriptStatus} reason={item.scriptReason} />
          <Status label="Test case" status={item.caseStatus} reason={item.caseReason} />
          {item.matches.length ? (
            <details className="cv-tests" open={item.matches.some(m => m.verdict === 'CONFLICT') || (item.matches.some(m => m.verdict !== null) && item.scriptStatus !== 'COVERED')}>
              <summary>{item.matches.length === 1 ? '1 test' : `${item.matches.length} tests`}</summary>
              <ul>{item.matches.map((match, i) => <Test key={i} check={check} match={match} />)}</ul>
            </details>) : null}
        </li>))}
      </ul>
    </>
  );
}
