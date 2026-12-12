import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SunMoonThemeToggle } from './SunMoonThemeToggle';

afterEach(() => {
  document.documentElement.classList.remove('dark', 'theme-fading');
  localStorage.clear();
});

describe('SunMoonThemeToggle', () => {
  it('names the theme it switches to, and flips the dark class on the page', () => {
    const onThemeChange = vi.fn();
    render(<SunMoonThemeToggle onThemeChange={onThemeChange} />);
    const toggle = screen.getByRole('button', { name: 'Switch to dark theme' });
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Switch to light theme' })).toBe(toggle);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(onThemeChange).toHaveBeenLastCalledWith('dark');
    fireEvent.click(toggle);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(onThemeChange).toHaveBeenLastCalledWith('light');
  });

  it('starts from the stored choice and remembers the next one', () => {
    localStorage.setItem('qivvera-theme', 'dark');
    render(<SunMoonThemeToggle storageKey="qivvera-theme" />);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light theme' }));
    expect(localStorage.getItem('qivvera-theme')).toBe('light');
  });

  it('ignores a stored value that is not a theme', () => {
    localStorage.setItem('qivvera-theme', 'sepia');
    render(<SunMoonThemeToggle storageKey="qivvera-theme" />);
    expect(screen.getByRole('button', { name: 'Switch to dark theme' })).toBeTruthy();
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('follows the page when something else changes the theme', async () => {
    render(<SunMoonThemeToggle />);
    await act(async () => { document.documentElement.classList.add('dark'); });
    expect(screen.getByRole('button', { name: 'Switch to light theme' })).toBeTruthy();
  });

  it('leaves the page alone when it does not sync the document', () => {
    render(<SunMoonThemeToggle syncDocument={false} defaultTheme="dark" />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light theme' }));
    expect(screen.getByRole('button', { name: 'Switch to dark theme' })).toBeTruthy();
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('when controlled, reports the next theme but shows only the one it is given', () => {
    const onThemeChange = vi.fn();
    render(<SunMoonThemeToggle theme="light" syncDocument={false} onThemeChange={onThemeChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to dark theme' }));
    expect(onThemeChange).toHaveBeenCalledWith('dark');
    expect(screen.getByRole('button', { name: 'Switch to dark theme' })).toBeTruthy();
  });

  it('lets a click handler cancel the switch', () => {
    render(<SunMoonThemeToggle onClick={event => event.preventDefault()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to dark theme' }));
    expect(screen.getByRole('button', { name: 'Switch to dark theme' })).toBeTruthy();
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });
});
