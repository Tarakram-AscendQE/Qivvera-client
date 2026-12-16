import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BackLink } from './BackLink';

describe('BackLink', () => {
  it('reads "Back" and names where it goes for screen readers and on hover, never on the page', () => {
    render(<BackLink href="#/applications/a1" to="VendorPay Test" />);
    const link = screen.getByRole('link', { name: 'Back to VendorPay Test' });
    expect([link.textContent, link.getAttribute('href'), link.getAttribute('title'), link.className])
      .toEqual(['← Back', '#/applications/a1', 'Back to VendorPay Test', 'back']);
  });

  it('keeps the class, click handler, data attribute and content a page gives it', () => {
    const onClick = vi.fn();
    render(<BackLink href="#/changes/c1" to="Change" className="button" onClick={onClick} data-impact-tab="overview"><span>Back</span></BackLink>);
    const link = screen.getByRole('link', { name: 'Back to Change' });
    fireEvent.click(link);
    expect([link.className, link.getAttribute('data-impact-tab'), link.innerHTML, onClick.mock.calls.length])
      .toEqual(['button', 'overview', '<span>Back</span>', 1]);
  });

  it('is the only back link: no page writes its own "←" or "Back to <name>" label', () => {
    const sources = import.meta.glob<string>(['../**/*.tsx', '!../**/*.test.tsx', '!./BackLink.tsx'], { query: '?raw', import: 'default', eager: true });
    const own = Object.entries(sources)
      .filter(([, source]) => source.includes('←') || /[>}]\s*Back to \{/.test(source))
      .map(([file]) => file);
    expect(Object.keys(sources).length).toBeGreaterThan(20);
    expect(own).toEqual([]);
  });
});
