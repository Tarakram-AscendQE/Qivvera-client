import { useState } from 'react';
import { formatDate } from '../format';
import { Icon } from '../registration/review-icons';

/**
 * The sources saved when an application was registered, as one slim line: a chip for each, and the details a click away.
 * It opens by itself when a source needs attention, so a problem is never hidden behind a collapsed bar. "Confirmed" means
 * checked when it was registered, not that the source is reachable now. Read-only; no secret is ever shown.
 */
export interface SourceRow { readonly kind: string; readonly label: string; readonly status: string; readonly summary: string; readonly checkedAt: unknown }
const ICON: Record<string, string> = { JIRA: 'jira', XRAY: 'test', OPENROUTER: 'model' };

export function SourcesStrip({ rows }: { rows: readonly SourceRow[] }) {
  const problems = rows.filter(r => r.status !== 'OK').length;
  const [open, setOpen] = useState(problems > 0);
  return (
    <section className={`panel ss${open ? ' is-open' : ''}`} id="app-sources" aria-labelledby="ss-heading">
      <div className="ss-bar">
        <h2 id="ss-heading">Connected sources</h2>
        <ul className="ss-chips" aria-label="Sources">{rows.map(r => (
          <li key={r.kind} className={`ss-chip ${r.status === 'OK' ? 'ok' : 'bad'}`}><Icon name={ICON[r.kind] ?? 'code'} />{r.label}
            <span className="ss-mark"><Icon name={r.status === 'OK' ? 'check' : 'warn'} /></span><span className="sr-only">{r.status === 'OK' ? ' confirmed' : ' needs attention'}</span></li>))}</ul>
        <p className="ss-sum small muted">{problems ? `${problems} need attention` : `${rows.length} confirmed at registration`}</p>
        <button type="button" className="rv-link-btn ss-toggle" aria-expanded={open} aria-controls="ss-body" onClick={() => setOpen(!open)}>{open ? 'Hide details' : 'Show details'}<Icon name="chevron" /></button>
      </div>
      <div id="ss-body" className="ss-collapse" inert={!open}><div><div className="ss-grid">{rows.map(r => (
        <div key={r.kind}><span className="field-label">{r.label}</span><div className="detail-value">{r.summary || '—'}</div>
          <div className="small muted">{r.status === 'OK' ? `Access confirmed ${formatDate(r.checkedAt)}. Credential stored encrypted.`
            : r.status === 'KEY_CHANGED' ? 'The saved credential cannot be read with this deployment\'s current key. Ask the operator.' : `Status: ${r.status}`}</div></div>))}</div></div></div>
    </section>
  );
}
