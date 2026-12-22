import { describe, it, expect, vi } from 'vitest';

vi.mock('../../server/prismaStore.js', () => ({
  saveAll: vi.fn().mockResolvedValue(undefined),
  loadAll: vi.fn().mockResolvedValue(null),
}));

import {
  currentMonthKey,
  defaultPeriodKey,
  quarterOptions,
  halfYearOptions,
  yearOptions,
} from '../../src/utils/forecastPeriods.js';
import { StorageService, localISODate } from '../../server/storage.js';

const DEC_22_2026 = new Date(2026, 11, 22, 10, 0, 0);

describe('Forecast-Zeiträume (relativ zu heute statt fester Demo-Werte)', () => {
  it('Standardzeitraum ist der aktuelle Monat/Quartal/Halbjahr/Jahr', () => {
    expect(currentMonthKey(DEC_22_2026)).toBe('2026-12');
    expect(defaultPeriodKey('MONTH', DEC_22_2026)).toBe('2026-12');
    expect(defaultPeriodKey('QUARTER', DEC_22_2026)).toBe('2026-Q4');
    expect(defaultPeriodKey('HALF_YEAR', DEC_22_2026)).toBe('2026-H2');
    expect(defaultPeriodKey('YEAR', DEC_22_2026)).toBe('2026');
    expect(defaultPeriodKey('QUARTER', new Date(2027, 0, 5))).toBe('2027-Q1');
  });

  it('Auswahllisten enthalten zukünftige Zeiträume (mind. 18 Monate voraus)', () => {
    const quarters = quarterOptions(DEC_22_2026).map(o => o.value);
    expect(quarters).toContain('2027-Q1');
    expect(quarters).toContain('2028-Q2');
    expect(quarters).toContain('2025-Q1');
    expect(halfYearOptions(DEC_22_2026).map(o => o.value)).toEqual(
      expect.arrayContaining(['2027-H1', '2027-H2', '2028-H2'])
    );
    expect(yearOptions(DEC_22_2026).map(o => o.value)).toEqual(['2028', '2027', '2026', '2025']);
    expect(quarterOptions(DEC_22_2026, true)[0].label).toBe('Q1 2025 (Jan - Mär)');
  });
});

describe('Forecast-Planung für zukünftige Monate (Server)', () => {
  it('speichert und liefert einen Forecast für einen zukünftigen Monat in Plan vs. Ist', () => {
    const storage = new StorageService();
    const s = storage as any;
    s.users.push({ id: 'u-fc', orgId: s.organization.id, name: 'Planer', role: 'SUPERADMIN', status: 'ACTIVE' });
    s.projects.push({ id: 'p-fc', orgId: s.organization.id, name: 'Zukunftsprojekt', billingModel: 'TIME_AND_MATERIAL' });
    const futureMonth = '2027-03';
    storage.saveForecast({ projectId: 'p-fc', userId: 'u-fc', month: futureMonth, plannedHours: 60 }, 'u-fc');

    const rows = storage.getForecastPlanVsActual(futureMonth);
    const row = rows.find(r => r.projectId === 'p-fc' && r.userId === 'u-fc');
    expect(row).toBeDefined();
    expect(row!.plannedHours).toBe(60);
    expect(row!.actualHoursSoFar).toBe(0);
  });

  it('Projekt- und Kapazitätsübersicht verwenden ohne Zeitraum den aktuellen Monat', () => {
    const storage = new StorageService();
    const month = localISODate().substring(0, 7);
    expect(storage.getProjectForecastSummary({}).periodKey).toBe(month);
    expect(storage.getEmployeeCapacitySummary({}).periodKey).toBe(month);
  });
});
