import { describe, expect, it } from 'vitest';
import { isHolidaySeasonActive } from '../src/components/files/SeasonalDockSnow';

describe('isHolidaySeasonActive', () => {
  it('activates from December 1 through January 1 local time', () => {
    expect(isHolidaySeasonActive(new Date(2026, 10, 30, 23, 59, 59))).toBe(false);
    expect(isHolidaySeasonActive(new Date(2026, 11, 1, 0, 0, 0))).toBe(true);
    expect(isHolidaySeasonActive(new Date(2026, 11, 26, 13, 15, 0))).toBe(true);
    expect(isHolidaySeasonActive(new Date(2027, 0, 1, 23, 59, 59))).toBe(true);
    expect(isHolidaySeasonActive(new Date(2027, 0, 2, 0, 0, 0))).toBe(false);
  });
});
