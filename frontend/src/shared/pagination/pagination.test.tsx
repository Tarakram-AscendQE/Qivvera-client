import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Pagination, pageWindow, paginate } from './Pagination';

const nine = Array.from({ length: 9 }, (_, index) => index + 1);

describe('paginate', () => {
  it('cuts a list into pages and keeps the page within range', () => {
    expect(paginate(nine, 1, 6)).toEqual({ items: [1, 2, 3, 4, 5, 6], page: 1, pageCount: 2, first: 1, last: 6 });
    expect(paginate(nine, 2, 6)).toEqual({ items: [7, 8, 9], page: 2, pageCount: 2, first: 7, last: 9 });
    // A page past the end (the list shrank) shows the last page; below 1 shows the first.
    expect(paginate(nine, 5, 6).page).toBe(2);
    expect(paginate(nine, 0, 6).page).toBe(1);
    expect(paginate([], 1, 6)).toEqual({ items: [], page: 1, pageCount: 1, first: 0, last: 0 });
  });
});

describe('pageWindow', () => {
  it('lists every page when there are few, and keeps the first, last and neighbours when there are many', () => {
    expect(pageWindow(1, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(1, 10)).toEqual([1, 2, 3, 4, 5, 'gap', 10]);
    expect(pageWindow(5, 10)).toEqual([1, 'gap', 4, 5, 6, 'gap', 10]);
    expect(pageWindow(10, 10)).toEqual([1, 'gap', 6, 7, 8, 9, 10]);
  });
});

describe('Pagination', () => {
  it('draws nothing while everything fits on one page', () => {
    const { container } = render(<Pagination page={1} total={6} pageSize={6} onPageChange={vi.fn()} label="Applications pages" itemLabel="applications" />);
    expect(container.innerHTML).toBe('');
  });

  it('names the range, marks the current page, and moves by number, Previous and Next', () => {
    const onPageChange = vi.fn();
    const { rerender } = render(<Pagination page={1} total={9} pageSize={6} onPageChange={onPageChange} label="Applications pages" itemLabel="applications" />);
    const nav = screen.getByRole('navigation', { name: 'Applications pages' });
    expect(nav.textContent).toContain('Showing 1–6 of 9 applications');
    expect(screen.getByRole('button', { name: 'Page 1' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Page 2' }).getAttribute('aria-current')).toBeNull();
    expect((screen.getByRole('button', { name: 'Previous page' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }));
    expect(onPageChange.mock.calls).toEqual([[2], [2]]);
    rerender(<Pagination page={2} total={9} pageSize={6} onPageChange={onPageChange} label="Applications pages" itemLabel="applications" />);
    expect(screen.getByRole('navigation').textContent).toContain('Showing 7–9 of 9 applications');
    expect((screen.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(onPageChange).toHaveBeenLastCalledWith(1);
  });
});
