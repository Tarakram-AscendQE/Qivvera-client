import { describe, expect, it } from 'vitest';
import { issueKind, relativeTime, statusTone, typeLabel, untilTime } from './capture-model';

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
});
