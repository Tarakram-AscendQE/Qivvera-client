import { describe, expect, it } from 'vitest';
import { fallbackNote, issueKind, relativeTime, statusTone, toSearchResult, typeLabel, untilTime } from './capture-model';

describe('capture model', () => {
  it('picks an icon family from the Jira issue type, and never fails on an unknown one', () => {
    expect([ 'Story', 'Bug', 'Incident', 'Sub-task', 'Task', 'Epic', 'Spike', '' ].map(issueKind)).toEqual(['story', 'bug', 'incident', 'task', 'task', 'story', 'other', 'other']);
  });

  it('tones a status by its words; everything unknown is neutral', () => {
    expect([ 'Done', 'Closed', 'In Progress', 'In Review', 'Blocked', "Won't do", 'To Do', 'Open', '' ].map(statusTone))
      .toEqual(['tone-ready', 'tone-ready', 'tone-active', 'tone-active', 'tone-gap', 'tone-gap', 'tone-draft', 'tone-draft', 'tone-draft']);
  });

  it('says how long ago an issue changed, reads Jira timestamps without a colon, and is empty for unreadable ones', () => {
    const now = Date.parse('2026-12-14T12:00:00.000Z');
    expect(relativeTime('2026-12-11T12:00:00.000+0000', now)).toBe('3 days ago');
    expect(relativeTime('2026-12-14T09:00:00.000+00:00', now)).toBe('3 hours ago');
    expect(relativeTime('2026-12-14T11:59:50.000Z', now)).toBe('just now');
    expect(relativeTime('2026-10-14T12:00:00.000Z', now)).toBe('2 months ago');
    expect(relativeTime('not a date', now)).toBe('');
    expect(relativeTime(null, now)).toBe('');
    expect(relativeTime(undefined, now)).toBe('');
  });

  it('labels change types and keeps an unknown one as sent; a preview deadline that cannot be read is empty', () => {
    expect([typeLabel('BUG_FIX'), typeLabel('SOMETHING_NEW')]).toEqual(['Bug fix', 'SOMETHING_NEW']);
    expect(untilTime('nonsense')).toBe('');
    expect(untilTime('2026-12-14T12:00:00.000Z')).not.toBe('');
  });

  it('reads a search answer: the index keeps its freshness and meaning flag, anything unknown or older is live Jira', () => {
    const issues = [{ key: 'VP-9', summary: 's', type: 'Story', status: 'Open' }];
    expect(toSearchResult('q', { issues, source: 'INDEX', indexedAt: '2026-12-14T05:42:00.000Z', semantic: true }, false))
      .toEqual({ q: 'q', issues, source: 'INDEX', indexedAt: '2026-12-14T05:42:00.000Z', semantic: true, fallback: null, direct: false });
    expect(toSearchResult('q', { issues, source: 'JIRA', fallback: 'NO_MATCH' }, false)).toMatchObject({ source: 'JIRA', fallback: 'NO_MATCH', indexedAt: null, semantic: false, direct: false });
    expect(toSearchResult('q', { issues }, true)).toMatchObject({ source: 'JIRA', fallback: null, direct: true });
    // A Jira answer cannot carry index claims, and an unknown word is not trusted.
    expect(toSearchResult('q', { issues, source: 'JIRA', indexedAt: '2026-12-14T05:42:00.000Z', semantic: true }, false)).toMatchObject({ indexedAt: null, semantic: false });
    expect(toSearchResult('q', { issues, source: 'ELSEWHERE' as never, fallback: 'SURPRISE' as never }, false)).toMatchObject({ source: 'JIRA', fallback: null });
  });

  it('explains each reason Jira answered, and nothing otherwise', () => {
    expect(['NO_INDEX', 'NO_MATCH', 'INDEX_ERROR'].map(v => fallbackNote(v as never)).every(text => text.length > 20)).toBe(true);
    expect(fallbackNote(null)).toBe('');
  });
});
