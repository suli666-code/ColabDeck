import type { DriveEntry } from '@colab-deck/shared';
import { describe, expect, it } from 'vitest';
import { nextFileSort, sortFileEntries } from '../src/components/file-order';

function entry(name: string, type: DriveEntry['type'] = 'directory'): DriveEntry {
  return { name, type, path: `/content/workspace/${name}`, size: 0, modifiedAt: '2026-12-20T00:00:00Z' };
}

describe('file list display order', () => {
  it('groups folders first and sorts embedded numbers naturally without changing the cached list', () => {
    const input = Object.freeze([entry('a.txt', 'file'), entry('实验10'), entry('实验2'), entry('实验1')]);
    expect(sortFileEntries(input).map((e) => e.name)).toEqual(['实验1', '实验2', '实验10', 'a.txt']);
    expect(input[0].name).toBe('a.txt');
  });

  it('keeps the same order when the server returns a different enumeration order', () => {
    const input = [entry('Run2'), entry('run2'), entry('run02'), entry('run10'), entry('.config')];
    expect(sortFileEntries(input)).toEqual(sortFileEntries([...input].reverse()));
  });

  it('repositions renamed entries using their new name', () => {
    const renamed = [entry('实验10'), entry('实验2')].map((e) => e.name === '实验10' ? entry('实验1') : e);
    expect(sortFileEntries(renamed).map((e) => e.name)).toEqual(['实验1', '实验2']);
  });

  it('reverses names within each group and keeps folders before files', () => {
    const input = [entry('a.txt', 'file'), entry('实验1'), entry('实验2'), entry('z.txt', 'file')];
    expect(sortFileEntries(input, { field: 'name', direction: 'desc' }).map((e) => e.name))
      .toEqual(['实验2', '实验1', 'z.txt', 'a.txt']);
  });

  it.each(['asc', 'desc'] as const)('orders modification times %s, including invalid and equal dates', (direction) => {
    const input = [
      { ...entry('old'), modifiedAt: '2026-01-01T00:00:00Z' },
      { ...entry('new'), modifiedAt: '2026-12-20T00:00:00Z' },
      { ...entry('unknown'), modifiedAt: '' },
      { ...entry('a.txt', 'file'), modifiedAt: '2026-12-20T00:00:00Z' },
      { ...entry('b.txt', 'file'), modifiedAt: '2026-12-20T00:00:00Z' },
    ];
    const actual = sortFileEntries(input, { field: 'modifiedAt', direction }).map((e) => e.name);
    expect(actual).toEqual(direction === 'asc'
      ? ['old', 'new', 'unknown', 'a.txt', 'b.txt']
      : ['new', 'old', 'unknown', 'b.txt', 'a.txt']);
    expect(sortFileEntries(input, { field: 'modifiedAt', direction }))
      .toEqual(sortFileEntries([...input].reverse(), { field: 'modifiedAt', direction }));
  });

  it('toggles column direction and initially shows newest items when switching to time', () => {
    const byName = { field: 'name', direction: 'asc' } as const;
    expect(nextFileSort(byName, 'name')).toEqual({ field: 'name', direction: 'desc' });
    const byTime = nextFileSort(byName, 'modifiedAt');
    expect(byTime).toEqual({ field: 'modifiedAt', direction: 'desc' });
    expect(nextFileSort(byTime, 'modifiedAt')).toEqual({ field: 'modifiedAt', direction: 'asc' });
    expect(nextFileSort(byTime, 'name')).toEqual(byName);
  });
});
