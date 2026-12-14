import { useId, useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import type { PullRow } from './PullsPage';

/**
 * One change holds one line of commits, so one pull request per change. This makes a new change for a pull request that
 * cannot go on an existing one: the title and the change type are the only things asked, both pre-filled, and the
 * pull request's own title is the starting title. It creates the change only; the evaluation is started on that change's
 * pull request page, where the AI-processing confirmation lives.
 */
/** The server's answers that mean this pull request cannot go on that change: it belongs to another pull request, or the change moved past this commit. */
export const NEEDS_OWN_CHANGE: readonly string[] = ['CHANGE_HAS_OTHER_PULL', 'REVISION_CONFLICT'];
export const CHANGE_TYPES: readonly (readonly [string, string])[] = [['FEATURE', 'Feature'], ['BUG_FIX', 'Bug fix'], ['SECURITY', 'Security'], ['REFACTOR', 'Refactor'], ['CONFIGURATION', 'Configuration'], ['OTHER', 'Other']];

export function NewChangeForPull({ api, applicationId, pull, onCreated }: { api: Api; applicationId: string; pull: PullRow; onCreated: (changeId: string) => void }) {
  const id = useId();
  const [title, setTitle] = useState(pull.title.slice(0, 160));
  const [type, setType] = useState('FEATURE');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function create() {
    if (busy || !title.trim()) return;
    setBusy(true); setError('');
    try {
      const answer = await api(`/api/applications/${applicationId}/changes`, { method: 'POST',
        data: { form: { title: title.trim(), intent: `Changes in pull request #${pull.number}.`, changeType: type, components: [], acceptanceCriteria: [], linkedIssueKeys: [] } } }) as { change: { id: string } };
      onCreated(answer.change.id);
    } catch (err) {
      if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  }

  return (
    <div className="new-change-for-pull">
      <h3>New change for pull request #{pull.number}</h3>
      <p className="small muted">A change keeps one line of commits, so each pull request gets its own change, with its own requirements, review and freeze. You will start the evaluation on the new change next.</p>
      <div className="form-field"><label htmlFor={`${id}-title`}>Title *</label><input id={`${id}-title`} value={title} maxLength={160} autoComplete="off" onChange={event => setTitle(event.currentTarget.value)} /></div>
      <div className="form-field"><label htmlFor={`${id}-type`}>Change type *</label>
        <select id={`${id}-type`} value={type} onChange={event => setType(event.currentTarget.value)}>{CHANGE_TYPES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
      <div className="form-error" role="alert">{error}</div>
      <div className="form-actions"><button type="button" className="button primary" onClick={() => void create()} disabled={busy || !title.trim()}>{busy ? 'Creating…' : 'Create change and continue'}</button></div>
    </div>
  );
}
