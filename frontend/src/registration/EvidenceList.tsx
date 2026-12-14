import { useEffect, useRef, useState } from 'react';
import { Icon, SourceIcon } from './review-icons';
import { backing, backingSentence, factKindWord, foundBy, sourceInfo, type Citation, type Fact, type ReviewObligation } from './review-model';

/**
 * Why an obligation exists, and what supports it. A trace strip (sources → statements → this obligation) whose source chips
 * light up the matching quotes below; then each statement with its exact quotes, shown by source type: Jira tickets as cards,
 * code and diffs in monospace with + / − lines coloured, policies and documents as quotes. Every quote keeps its E-label,
 * title, link and exact text. "Exact quote found in the source" is a fact about the match, not a claim the statement is right.
 * Motion: connector dashes flow, cards fade in one after another, panels open smoothly (theme.css, "Review page").
 */
const LONG = 320;

function Quote({ c, active }: { c: Citation; active: boolean }) {
  const info = sourceInfo(c.evidenceKind), [copied, setCopied] = useState(false), [more, setMore] = useState(false);
  const isCode = info.group === 'code', long = c.quote.length > LONG || c.quote.split('\n').length > 8;
  async function copy() { try { await navigator.clipboard.writeText(c.quote); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* clipboard unavailable: nothing to do */ } }
  return (
    <blockquote className={`rv-quote src-${info.group}${active ? ' is-active' : ''}`} data-label={c.label}>
      <header><span className="rv-src"><SourceIcon group={info.group} />{info.label}</span><span className="rv-elabel">{c.label}</span>
        <span className="rv-src-title">{c.url ? <a href={c.url} target="_blank" rel="noreferrer noopener">{c.title}</a> : c.title}</span>
        {c.externalRef && c.externalRef !== c.title ? <code className="rv-ref" title="Reference in the source">{c.externalRef}</code> : null}
        {c.sourceVersion ? <code className="rv-ref" title="Version of the source when it was read">{c.sourceVersion.length > 12 ? c.sourceVersion.slice(0, 7) : c.sourceVersion}</code> : null}</header>
      <div className={`rv-quote-body${long && !more ? ' is-clamped' : ''}`}>
        {isCode ? <pre><code>{c.quote.split('\n').map((line, i) => <span key={i} className={c.evidenceKind === 'PR_DIFF' && /^[+-]/.test(line) ? (line[0] === '+' ? 'add' : 'del') : undefined}>{line}{'\n'}</span>)}</code></pre> : <q>{c.quote}</q>}
      </div>
      <footer>{long ? <button type="button" className="rv-link-btn" aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Show less' : 'Show more'}</button> : null}
        <button type="button" className="rv-link-btn" onClick={() => void copy()}><Icon name="copy" />Copy quote</button>
        <span className="rv-ok" title="The quote was found, letter for letter, in this source. That does not by itself show the statement is right.">Exact quote found in source</span>
        <span className="sr-only" aria-live="polite">{copied ? 'Copied' : ''}</span>{copied ? <span className="rv-copied" aria-hidden="true">Copied</span> : null}</footer>
    </blockquote>
  );
}

function FactCard({ fact, open, onToggle, active, index }: { fact: Fact; open: boolean; onToggle: () => void; active: string | null; index: number }) {
  const id = `fact-${fact.id}`;
  return (
    <article className={`rv-fact${open ? ' is-open' : ''}`} data-i={Math.min(index, 8)}>
      <h4><button type="button" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <span className="rv-fact-text">{fact.statement}</span>
        <span className="rv-fact-meta"><span className="rv-tag">{factKindWord(fact.kind)}</span><span className="rv-tag soft">Found by: {foundBy(fact.step)}</span>
          <span className="rv-tag soft">{fact.citations.length} {fact.citations.length === 1 ? 'quote' : 'quotes'}</span></span>
        <Icon name="chevron" /></button></h4>
      <div id={id} className="rv-collapse" inert={!open}><div>{fact.citations.map((c, i) => <Quote key={`${c.label}-${i}`} c={c} active={active === c.label} />)}</div></div>
    </article>
  );
}

export function EvidenceList({ o, active, onActive }: { o: ReviewObligation; active: string | null; onActive: (label: string | null) => void }) {
  const [open, setOpen] = useState<Set<string>>(() => new Set(o.facts.length <= 3 ? o.facts.map(f => f.id) : o.facts.slice(0, 1).map(f => f.id)));
  const root = useRef<HTMLDivElement>(null), b = backing(o);
  useEffect(() => {   // choosing a source chip opens the statements that cite it and brings the first matching quote into view
    if (!active) return;
    setOpen(old => new Set([...old, ...o.facts.filter(f => f.citations.some(c => c.label === active)).map(f => f.id)]));
    const calm = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    requestAnimationFrame(() => root.current?.querySelector(`[data-label="${CSS.escape(active)}"]`)?.scrollIntoView?.({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' }));
  }, [active, o.facts]);
  const labels = [...new Map(o.facts.flatMap(f => f.citations).map(c => [c.label, c.evidenceKind])).entries()];
  return (
    <div ref={root} className="rv-evidence">
      <h3>Why it exists</h3>
      <div className="rv-trace">
        <ul className="rv-trace-src" aria-label="Sources">{labels.map(([label, kind]) => { const g = sourceInfo(kind).group; return (
          <li key={label}><button type="button" className={`rv-srcchip src-${g}${active === label ? ' is-active' : ''}`} aria-pressed={active === label}
            onClick={() => onActive(active === label ? null : label)} title={`Show the quotes from ${label}`}><SourceIcon group={g} />{label}</button></li>); })}</ul>
        <span className="rv-flow" aria-hidden="true" /><span className="rv-node">{b.statements} {b.statements === 1 ? 'statement' : 'statements'}</span>
        <span className="rv-flow" aria-hidden="true" /><span className="rv-node end">This obligation</span>
      </div>
      <p className={`rv-backing${b.statements === 0 ? ' none' : ''}`}>{backingSentence(b)}</p>
      {o.facts.map((f, i) => <FactCard key={f.id} fact={f} index={i} active={active} open={open.has(f.id)}
        onToggle={() => setOpen(old => { const next = new Set(old); if (next.has(f.id)) next.delete(f.id); else next.add(f.id); return next; })} />)}
    </div>
  );
}
