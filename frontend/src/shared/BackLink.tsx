import type { MouseEventHandler, ReactNode } from 'react';

/**
 * The one back link of every page. It always reads "← Back": a page's own name (an application, a change's title) above
 * its heading read like a second title. Where it goes is still said, for screen readers (aria-label) and on hover (title).
 * `to` is what the page returns to, as a person would call it; outside text in it is drawn as text only (strict CSP).
 */
export function BackLink({ href, to, className = 'back', onClick, children = '← Back', ...data }: {
  href: string;
  to: string;
  className?: string;
  onClick?: MouseEventHandler<HTMLAnchorElement>;
  children?: ReactNode;
  [dataAttribute: `data-${string}`]: string;
}) {
  const label = `Back to ${to}`;
  return <a className={className} href={href} aria-label={label} title={label} {...(onClick ? { onClick } : {})} {...data}>{children}</a>;
}
