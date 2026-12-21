import { useEffect, useRef, useState, type FormEvent } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';

/**
 * An Author adds an obligation by hand; it starts as a draft. Collapsed by default: most reviews never need it. `prefill` (from a spec
 * gap) opens it with the statement filled in and leaves every other field for the Author to write.
 */
export function AddObligation({ api, evaluationId, onAdded, prefill }: { api: Api; evaluationId: string; onAdded: () => Promise<void>; prefill?: { readonly statement: string } | null }) {
  const box = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (!prefill || !box.current) return;
    box.current.open = true;
    box.current.querySelector<HTMLTextAreaElement>('#add-statement')!.value = prefill.statement;
    box.current.querySelector<HTMLInputElement>('#add-title')!.focus();
  }, [prefill]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget), value = (k: string) => String(form.get(k) ?? '').trim();
    setBusy(true); setError('');
    try {
      await api(`/api/evaluations/${evaluationId}/obligations`, { method: 'POST', data: { title: value('add-title'), statement: value('add-statement'), category: value('add-category'),
        verificationIntent: value('add-verify'), acceptanceCriteria: value('add-criteria').split('\n').map(s => s.trim()).filter(Boolean) } });
      (event.target as HTMLFormElement).reset();
      await onAdded();
    } catch (err) { if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return (
    <details className="panel rv-add" ref={box}><summary><h2 id="add-heading">Add an obligation by hand</h2></summary><div className="panel-body">
      <div className="form-error" role="alert">{error}</div>
      <form onSubmit={event => void submit(event)}>
        <div className="form-field"><label htmlFor="add-title">Title *</label><input id="add-title" name="add-title" required maxLength={300} /></div>
        <div className="form-field"><label htmlFor="add-statement">Statement *</label><textarea id="add-statement" name="add-statement" required maxLength={4000} /></div>
        <div className="form-field"><label htmlFor="add-category">Category *</label><input id="add-category" name="add-category" required maxLength={100} /></div>
        <div className="form-field"><label htmlFor="add-verify">How it could be verified *</label><textarea id="add-verify" name="add-verify" required maxLength={2000} /></div>
        <div className="form-field"><label htmlFor="add-criteria">Acceptance criteria * (one per line)</label><textarea id="add-criteria" name="add-criteria" required /></div>
        <div className="form-actions"><button type="submit" className="button" disabled={busy}>{busy ? 'Adding…' : 'Add as draft'}</button></div>
      </form>
    </div></details>
  );
}
