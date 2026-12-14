import type { ReactNode } from 'react';
import { LEVELS, levelWord, type SourceGroup } from './review-model';

/** Small inline icons for the Review page (stroke, currentColor), as the rest of the app draws its icons. Always decorative: a word sits beside each. */
const PATHS: Record<string, ReactNode> = {
  jira: <path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4zM9 6v12" />,
  code: <path d="M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 6l-3 12" />,
  policy: <path d="M7 3h7l4 4v14H7zM14 3v4h4M10 12h5M10 16h5" />,
  test: <path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3" />,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />, cross: <path d="M6 6l12 12M18 6L6 18" />, question: <path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 17.5v.01" />,
  model: <path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8zM18 15l.8 2.2L21 18l-2.2.8L18 21l-.8-2.2L15 18l2.2-.8z" />,
  warn: <path d="M12 4l9 16H3zM12 10v4M12 17v.01" />,
  copy: <path d="M9 9h10v11H9zM5 15V4h10" />, chevron: <path d="M8 10l4 4 4-4" />, arrow: <path d="M5 12h13M13 7l5 5-5 5" />, link: <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />,
};
export function Icon({ name }: { name: string }) {
  return <svg className="rv-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{PATHS[name]}</svg>;
}
export const SourceIcon = ({ group }: { group: SourceGroup }) => <Icon name={group} />;

/** Criticality: four bars filled up to the level (shape), a colour per level, and the word beside it. */
export function CritBars({ level }: { level: string }) {
  const at = LEVELS.indexOf(level as (typeof LEVELS)[number]);
  return <span className={`rv-crit lv-${level.toLowerCase()}`}><span className="rv-bars" aria-hidden="true">{LEVELS.map((l, i) => <i key={l} className={i <= at ? 'on' : ''} />)}</span>{levelWord(level)}</span>;
}
