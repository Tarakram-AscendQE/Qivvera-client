import { useEffect, useRef, useState } from 'react';
import { isSessionEnded, type Api } from '../shell-contract';
import { Section } from './RegistrationPage';

/**
 * Processing consent on the Edit application page, for an application registered without it: the same confirmation as the
 * registration checkbox, given on its own (POST /api/applications/:id/embedding-consent), never with Save changes. Without it
 * the Jira, Xray and API-description indexes are skipped, so change capture and the agents cannot search them by meaning.
 *
 * - Only a ticked box is sent. Once recorded, the sources that need it are indexed (POST …/index), and the page says where to
 *   follow that. A failed index request leaves the consent standing and says how to start indexing.
 * - A refused write was not saved; a lost answer may have been. Nothing is retried. A late answer for a page that has gone is dropped.
 */
export interface EmbeddingConsent {
  readonly provider: string;
  readonly model: string;
  readonly confirmedBy: string;
  readonly confirmedAt: string;
}

/** The sources whose index needs the consent: the code and policy graphs do not. */
const NEEDS_CONSENT = ['JIRA', 'API_DOCS', 'XRAY'] as const;

/** True when the server answered with a refusal: nothing was written. Otherwise the outcome is unknown. */
const refused = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500;
};
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function EmbeddingConsentSection({ api, applicationId, saved }: { api: Api; applicationId: string; saved: EmbeddingConsent | null }) {
  const [consent, setConsent] = useState(saved);
  const [ticked, setTicked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [started, setStarted] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  async function give() {
    if (busy) return;
    if (!ticked) { setError('Tick the confirmation first.'); return; }
    const hash = location.hash;
    const current = () => alive.current && location.hash === hash;
    setBusy(true); setError(''); setStarted(false);
    try {
      let answer: { embeddingConsent?: EmbeddingConsent };
      try {
        answer = await api(`/api/applications/${applicationId}/embedding-consent`, { method: 'POST', data: { confirm: true } }) as { embeddingConsent?: EmbeddingConsent };
      } catch (err) {
        if (current() && !isSessionEnded(err)) setError(messageOf(err) + (refused(err) ? '' : ' It may have been saved: reload the page before trying again.'));
        return;
      }
      if (!current()) return;
      if (answer.embeddingConsent) setConsent(answer.embeddingConsent);
      try {
        await api(`/api/applications/${applicationId}/index`, { method: 'POST', data: { targets: [...NEEDS_CONSENT] } });
        if (current()) setStarted(true);
      } catch (err) {
        if (current() && !isSessionEnded(err)) setError(`Consent given, but indexing did not start: ${messageOf(err)} Use Index now on the Pull requests page.`);
      }
    } finally { if (alive.current) setBusy(false); }
  }

  const pulls = <a href={`#/applications/${applicationId}/pulls`}>Pull requests page</a>;
  return (
    <Section title="Processing consent" hint="Indexing sends Jira, Xray and API-documentation text to an embedding service." icon="shield"
      state={consent ? undefined : 'optional'}>
      {/* Only while it has something to say: the page above keeps its own alert for Save changes. */}
      {error ? <div className="form-error" role="alert">{error}</div> : null}
      <p role="status" className="small">{started
        ? <>Consent given. Indexing of Jira, Xray and the API description has started: follow it under Indexes on the {pulls}.</>
        : null}</p>
      {consent ? (
        <p className="small">
          Given by {consent.confirmedBy} on {new Date(consent.confirmedAt).toLocaleString()} for {consent.provider} ({consent.model}).
          Jira, Xray and API-documentation text of this application may be sent to it for indexing.
        </p>
      ) : (
        <>
          <p className="small muted">This application was registered without it, so its Jira, Xray and API description are not indexed and cannot be searched by meaning. It is saved on its own, straight away, not with Save changes.</p>
          <label className="acknowledge reg-consent">
            <input type="checkbox" checked={ticked} onChange={event => { setTicked(event.currentTarget.checked); setError(''); }} />
            {' '}I confirm that Jira, Xray and API-documentation text of this application may be sent to the configured embedding service for indexing.
          </label>
          <div className="form-actions">
            <button type="button" className="button primary" onClick={() => void give()} disabled={busy}>{busy ? 'Saving…' : 'Give consent'}</button>
          </div>
        </>
      )}
    </Section>
  );
}
