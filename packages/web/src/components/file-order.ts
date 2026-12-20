import type { DriveEntry } from '@colab-deck/shared';

const names = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export interface FileSort {
  field: 'name' | 'modifiedAt';
  direction: 'asc' | 'desc';
}

export function nextFileSort(current: FileSort, field: FileSort['field']): FileSort {
  return {
    field,
    direction: current.field === field
      ? current.direction === 'asc' ? 'desc' : 'asc'
      : field === 'modifiedAt' ? 'desc' : 'asc',
  };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortFileEntries(
  entries: readonly DriveEntry[],
  sort: FileSort = { field: 'name', direction: 'asc' },
): DriveEntry[] {
  const direction = sort.direction === 'asc' ? 1 : -1;
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    if (sort.field === 'modifiedAt') {
      const aTime = Date.parse(a.modifiedAt);
      const bTime = Date.parse(b.modifiedAt);
      // Missing dates stay last in both directions.
      if (Number.isFinite(aTime) !== Number.isFinite(bTime)) return Number.isFinite(aTime) ? -1 : 1;
      if (Number.isFinite(aTime) && aTime !== bTime) return (aTime - bTime) * direction;
    }
    return (names.compare(a.name, b.name) || compareText(a.name, b.name) || compareText(a.path, b.path)) * direction;
  });
}
