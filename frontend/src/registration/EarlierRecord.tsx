import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';

/** An earlier run or result: its line is always there, its content is read when somebody opens it, once. */
export function EarlierRecord<T>({ api, path, summary, what, about, children }: {
  api: Api; path: string; summary: string;
  /** How the messages call it: "run" or "result". */
  what: string; about?: ReactNode; children: (record: T) => ReactNode;
}) {
  const [record, setRecord] = useState<T | null>(null);
  const [error, setError] = useState('');
  const asked = useRef(false), shown = useRef(true);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  async function open(isOpen: boolean) {
    if (!isOpen || asked.current) return;
    asked.current = true; setError('');
    try { const next = await api(path) as T; if (shown.current) setRecord(next); }
    catch (err) { asked.current = false; if (shown.current && !isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <details className="vf-round" onToggle={event => void open(event.currentTarget.open)}>
      <summary>{summary}</summary>
      {about}
      {error ? <p className="form-error" role="alert">{error} Close this {what} and open it again to retry.</p> : null}
      {record !== null ? children(record) : error ? null : <p className="small" role="status">Reading this {what}…</p>}
    </details>
  );
}
