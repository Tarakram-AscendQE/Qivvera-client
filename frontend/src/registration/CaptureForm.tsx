import { useState, type FormEvent } from 'react';
import { CHANGE_TYPES } from './capture-model';

/** The "Form" tab: the same fields a Jira import fills. Counters are advice; the server enforces the limits. */
const TITLE_MAX = 160, INTENT_MAX = 4000;

export function FormPanel({ busy, onSubmit }: { busy: string; onSubmit: (event: FormEvent<HTMLFormElement>) => void }) {
  const [title, setTitle] = useState(''), [intent, setIntent] = useState('');
  return (
    <form className="cap-form" onSubmit={onSubmit} aria-busy={busy === 'create'}>
      <section className="cap-card" aria-labelledby="cap-form-main">
        <h2 id="cap-form-main">What is changing</h2>
        <div className="form-field">
          <label htmlFor="change-title">Title *</label>
          <input id="change-title" name="change-title" required maxLength={TITLE_MAX} autoComplete="off" value={title} onChange={e => setTitle(e.target.value)} aria-describedby="change-title-count" />
          <p id="change-title-count" className="cap-count small muted">{title.length} / {TITLE_MAX}</p>
        </div>
        <div className="form-field">
          <label htmlFor="change-intent">Intent: what changes and why</label>
          <textarea id="change-intent" name="change-intent" maxLength={INTENT_MAX} rows={6} value={intent} onChange={e => setIntent(e.target.value)} aria-describedby="change-intent-count"></textarea>
          <p id="change-intent-count" className="cap-count small muted">{intent.length} / {INTENT_MAX}</p>
        </div>
        <div className="form-field">
          <label htmlFor="change-type">Change type *</label>
          <select id="change-type" name="change-type" defaultValue="FEATURE">{CHANGE_TYPES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
        </div>
      </section>

      <section className="cap-card" aria-labelledby="cap-form-detail">
        <h2 id="cap-form-detail">Details that help Qivvera <span className="cap-optional">Optional</span></h2>
        <div className="form-field"><label htmlFor="change-components">Components</label>
          <input id="change-components" name="change-components" aria-describedby="change-components-hint" autoComplete="off" />
          <p id="change-components-hint" className="small muted">Comma-separated, such as Payments, Supplier onboarding</p></div>
        <div className="form-field"><label htmlFor="change-criteria">Acceptance criteria</label>
          <textarea id="change-criteria" name="change-criteria" rows={5} aria-describedby="change-criteria-hint"></textarea>
          <p id="change-criteria-hint" className="small muted">One per line</p></div>
        <div className="form-field"><label htmlFor="change-links">Related Jira issues</label>
          <input id="change-links" name="change-links" aria-describedby="change-links-hint" autoComplete="off" />
          <p id="change-links-hint" className="small muted">Comma-separated keys, such as VP-170, INC-31. Linked issues are the strongest signal when Qivvera looks for related stories, bugs and incidents.</p></div>
      </section>

      <div className="cap-form-foot">
        <button type="submit" className="button primary" aria-disabled={busy ? true : undefined}>{busy === 'create' ? 'Creating…' : 'Create change'}</button>
      </div>
    </form>
  );
}
