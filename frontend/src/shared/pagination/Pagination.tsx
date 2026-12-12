/**
 * Pagination for lists the page already holds in full (for example the Workspace's applications): `paginate` cuts
 * the list into pages, and `Pagination` draws the controls under it. Paging only changes what is shown; nothing is
 * fetched or saved. The controls are real buttons in a named navigation landmark, the current page is marked with
 * aria-current, and nothing is drawn while the whole list fits on one page. Styles are in static/theme.css.
 */

/** One page of a list: its items, the page shown (kept within range), how many pages, and the 1-based range shown. */
export interface Page<T> {
  readonly items: readonly T[];
  readonly page: number;
  readonly pageCount: number;
  readonly first: number;
  readonly last: number;
}

/**
 * The items on `page` (1-based). A page past the end shows the last page and one below 1 shows the first, so a list
 * that shrank (an application archived, a filter applied) never shows an empty page.
 */
export function paginate<T>(items: readonly T[], page: number, pageSize: number): Page<T> {
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const current = Math.min(Math.max(1, Math.floor(page)), pageCount);
  const start = (current - 1) * pageSize;
  const shown = items.slice(start, start + pageSize);
  return { items: shown, page: current, pageCount, first: shown.length ? start + 1 : 0, last: start + shown.length };
}

/** Pages to offer as numbers: all of them up to 7, else the first, the last and the current page's neighbours. */
export function pageWindow(page: number, pageCount: number): readonly (number | 'gap')[] {
  if (pageCount <= 7) return Array.from({ length: pageCount }, (_, index) => index + 1);
  const from = Math.min(Math.max(2, page - 1), pageCount - 4), to = Math.max(Math.min(pageCount - 1, page + 1), 5);
  const middle = Array.from({ length: to - from + 1 }, (_, index) => from + index);
  return [1, ...(from > 2 ? ['gap' as const] : []), ...middle, ...(to < pageCount - 1 ? ['gap' as const] : []), pageCount];
}

/**
 * Previous, the page numbers and Next, with the range shown ("Showing 1–6 of 9 applications"). `label` names the
 * navigation landmark; `itemLabel` is the plural noun for the range.
 */
export function Pagination({ page, total, pageSize, onPageChange, label, itemLabel }: {
  page: number; total: number; pageSize: number; onPageChange: (page: number) => void; label: string; itemLabel: string;
}) {
  if (total <= pageSize) return null;
  const pageCount = Math.ceil(total / pageSize), current = Math.min(Math.max(1, page), pageCount);
  const first = (current - 1) * pageSize + 1, last = Math.min(current * pageSize, total);
  return (
    <nav className="pagination" aria-label={label}>
      <p className="pagination-range">Showing {first}–{last} of {total} {itemLabel}</p>
      <div className="pagination-pages">
        <button type="button" className="page-step" aria-label="Previous page" disabled={current === 1} onClick={() => onPageChange(current - 1)}>Previous</button>
        {pageWindow(current, pageCount).map((entry, index) => entry === 'gap'
          ? <span className="page-gap" key={`gap-${index}`} aria-hidden="true">…</span>
          : <button type="button" key={entry} className={`page-number${entry === current ? ' on' : ''}`} aria-label={`Page ${entry}`}
              aria-current={entry === current ? 'page' : undefined} onClick={() => onPageChange(entry)}>{entry}</button>)}
        <button type="button" className="page-step" aria-label="Next page" disabled={current === pageCount} onClick={() => onPageChange(current + 1)}>Next</button>
      </div>
    </nav>
  );
}
