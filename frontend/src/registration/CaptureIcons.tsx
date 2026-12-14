import type { ReactNode } from 'react';
import type { IssueKind } from './capture-model';

/** Small stroke icons for the Capture page (currentColor). Always decorative: a word sits beside each one. */
const PATHS: Record<string, ReactNode> = {
  search: <><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></>,
  clear: <path d="M7 7l10 10M17 7L7 17" />,
  ticket: <path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4zM9 6v12" />,
  form: <path d="M4 20l1-4L16.5 4.5a2 2 0 0 1 3 3L8 19zM14 7l3 3" />,
  story: <path d="M7 4h10a1 1 0 0 1 1 1v15l-6-3.5L6 20V5a1 1 0 0 1 1-1z" />,
  bug: <path d="M8 10h8v5a4 4 0 0 1-8 0zM9.5 10V8.5a2.5 2.5 0 0 1 5 0V10M5 12.5h3M16 12.5h3M5.5 18.5L8 16.5M18.5 18.5L16 16.5M5.5 7L8 9M18.5 7L16 9" />,
  incident: <path d="M13 3L5 13.5h6L10 21l8-10.5h-6z" />,
  task: <path d="M5 5h14v14H5zM8.5 12l2.5 2.5 4.5-5" />,
  external: <path d="M14 5h5v5M19 5l-8 8M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4" />,
  back: <path d="M19 12H6M11 7l-5 5 5 5" />,
  eye: <><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" /><circle cx="12" cy="12" r="2.5" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8v.01" /></>,
  warn: <path d="M12 4l9 16H3zM12 10v4M12 17v.01" />,
  chevron: <path d="M9 6l6 6-6 6" />,
  plus: <path d="M12 5v14M5 12h14" />,
  clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>,
  index: <><ellipse cx="12" cy="6" rx="7" ry="2.8" /><path d="M5 6v6c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8V6M5 12v6c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-6" /></>,
  link: <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />,
};
export type CapIconName = keyof typeof PATHS;

export function CapIcon({ name, className = 'cap-icon' }: { name: CapIconName; className?: string }) {
  return <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{PATHS[name]}</svg>;
}

/** The icon for a Jira issue type: story, bug, incident or task; anything else shows a generic ticket. */
export const KIND_ICON: Record<IssueKind, CapIconName> = { story: 'story', bug: 'bug', incident: 'incident', task: 'task', other: 'ticket' };
