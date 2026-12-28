import { useId, useState } from 'react';
import { addable, placeOf, waits } from './plan-model';
import type { NamedTest, Operation, PlanLine } from './plan-model';

const SHOWN = 12;
interface Choice { readonly id: string; readonly label: string; readonly operation: Operation }

/** Only what the server would take for this line: a new test or a gap needs the planned tests dropped, and open questions answered, first. */
function choicesFor(line: PlanLine): Choice[] {
  const at = { obligationId: line.obligationId };
  const choices: Choice[] = line.tests.map(t => ({ id: `drop ${placeOf(t)}`, label: `Drop “${t.title}”`, operation: { op: 'DROP_TEST', ...at, path: t.path, startLine: t.startLine } }));
  if (line.action === 'UPDATE') {
    if (line.tests.filter(t => !t.modifier).length > 1) choices.push({ id: 'together', label: 'These tests together check all of it', operation: { op: 'CONFIRM_TOGETHER', ...at } });
    if (line.mode !== 'REPLACE' || line.tests.length) choices.push(line.mode === 'REPLACE'
      ? { id: 'mode', label: 'What it checks is still right: extend it, and count its failures', operation: { op: 'SET_UPDATE_MODE', ...at, mode: 'EXTEND' } }
      : { id: 'mode', label: 'What it checks is outdated: replace it', operation: { op: 'SET_UPDATE_MODE', ...at, mode: 'REPLACE' } });
  }
  if (!line.tests.length && !waits(line) && line.action !== 'WRITE') choices.push({ id: 'write', label: 'Ask for a new test to be written', operation: { op: 'SET_ACTION', ...at, action: 'WRITE' } });
  if (!line.tests.length && !waits(line) && line.action !== 'GAP') choices.push({ id: 'gap', label: 'Mark it as a gap', operation: { op: 'SET_ACTION', ...at, action: 'GAP' } });
  return choices;
}

/** One change to one obligation's line, by the Author. Saved at once as the next version; what was typed stays if saving fails. */
export function PlanChange({ line, tests, busy, onSave }: { line: PlanLine; tests: readonly NamedTest[]; busy: boolean; onSave: (operation: Operation) => void }) {
  const name = useId();
  const [chosen, setChosen] = useState('');
  const [reason, setReason] = useState('');
  const [query, setQuery] = useState('');
  const [added, setAdded] = useState('');
  const [checks, setChecks] = useState('');
  const choices = choicesFor(line);
  const adding = chosen === 'add';
  const why = reason.trim();

  const all = adding ? addable(tests, line) : [];
  const words = query.trim().toLowerCase();
  const found = all.filter(t => `${t.path} ${t.fullTitle}`.toLowerCase().includes(words));
  const picked = all.find(t => placeOf(t) === added);
  const operation: Operation | undefined = adding
    ? picked && checks ? { op: 'ADD_TEST', obligationId: line.obligationId, path: picked.path, startLine: picked.startLine, checks, ...(why ? { reason: why } : {}) } : undefined
    : why ? choices.filter(c => c.id === chosen).map(c => ({ ...c.operation, reason: why }))[0] : undefined;
  const radio = (group: string, value: string, now: string, set: (value: string) => void, label: string, detail?: string) => (
    <label key={value} className="pl-pick"><input type="radio" name={`${name}-${group}`} checked={now === value} disabled={busy} onChange={() => set(value)} />
      <span>{label}{detail ? <span className="small muted pl-where"> {detail}</span> : null}</span></label>
  );
  // A test chosen and then filtered out stays in the list, so what will be saved is always on the page.
  const listed = [...(picked && !found.slice(0, SHOWN).includes(picked) ? [picked] : []), ...found.slice(0, SHOWN)];

  return (
    <form className="pl-form" onSubmit={event => { event.preventDefault(); if (operation && !busy) onSave(operation); }}>
      <fieldset><legend>What should change?</legend>
        {choices.map(c => radio('what', c.id, chosen, setChosen, c.label))}
        {radio('what', 'add', chosen, setChosen, 'Add an existing test')}
      </fieldset>
      {adding ? <>
        <div className="form-field"><label htmlFor={`${name}-find`}>Find a test by its name or file</label>
          <input id={`${name}-find`} type="text" value={query} disabled={busy} autoComplete="off" onChange={event => setQuery(event.currentTarget.value)} aria-describedby={`${name}-found`} />
          <p id={`${name}-found`} className="small muted" role="status">{found.length > SHOWN ? `${found.length} tests; the first ${SHOWN} are shown.` : `${found.length} ${found.length === 1 ? 'test' : 'tests'}.`} Skipped
            tests, and tests whose title is not fixed and unique, are left out.</p></div>
        <fieldset><legend>Which test?</legend>{listed.map(t => radio('test', placeOf(t), added, setAdded, t.fullTitle, `${t.path}, line ${t.startLine}`))}</fieldset>
        <fieldset><legend>How much of the obligation does it check?</legend>
          {radio('checks', 'ALL', checks, setChecks, 'All of it')}{radio('checks', 'PART', checks, setChecks, 'Part of it')}</fieldset>
      </> : null}
      {chosen ? <>
        <div className="form-field"><label htmlFor={`${name}-why`}>{adding ? 'Reason (optional)' : 'Reason *'}</label>
          <textarea id={`${name}-why`} rows={2} maxLength={500} value={reason} disabled={busy} required={!adding} onChange={event => setReason(event.currentTarget.value)} /></div>
        <div className="form-actions"><button type="submit" className="button primary" disabled={busy || !operation}>{busy ? 'Saving…' : 'Save change'}</button></div>
      </> : null}
    </form>
  );
}
