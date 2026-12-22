import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../server/prismaStore.js', () => ({
  saveAll: vi.fn().mockResolvedValue(undefined),
  loadAll: vi.fn().mockResolvedValue(null),
}));

import { StorageService } from '../../server/storage.js';
import {
  EMPTY_FORECAST_FILTERS,
  buildGridRows,
  defaultPlanningMonth,
  matchesQuickFilters,
  monthRange,
  sanitizeFilters,
  shiftMonth,
} from '../../src/utils/forecastGrid.js';
import { defaultPeriodKey, quarterOptions } from '../../src/utils/forecastPeriods.js';

/** Regression: Planungsdaten für Q1 2027 müssen am 22.12.2026 (Jahreswechsel) sichtbar bleiben. */
describe('Forecast über den Jahreswechsel 2026 → 2027 (Q1 2027)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 22, 10, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  function seed() {
    const storage = new StorageService();
    const s = storage as any;
    const org = s.activeOrgId || s.organization.id;
    s.clients.push({ id: 'c-q1', orgId: org, name: 'Kunde Q1' });
    s.projects.push({
      id: 'p-q1', orgId: org, name: 'Projekt Q1', clientId: 'c-q1', clientName: 'Kunde Q1',
      projectNumber: 'P-Q1', status: 'ACTIVE', billingModel: 'TIME_AND_MATERIAL',
    });
    const admin = s.users.find((u: any) => u.role === 'SUPERADMIN');
    for (const [month, h] of [['2026-12', 10], ['2027-01', 40], ['2027-02', 50], ['2027-03', 60]] as const) {
      storage.saveForecast({ projectId: 'p-q1', userId: admin.id, month, plannedHours: h }, admin.id);
    }
    return { storage, adminId: admin.id as string };
  }

  it('Monatsrechnung und Auswahllisten enthalten Jan–Mär 2027', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2027-01', -1)).toBe('2026-12');
    expect(monthRange('2026-12', 4)).toEqual(['2026-12', '2027-01', '2027-02', '2027-03']);
    expect(quarterOptions().map(o => o.value)).toContain('2027-Q1');
    expect(defaultPeriodKey('QUARTER')).toBe('2026-Q4');
  });

  it('Raster ab Dezember 2026 zeigt die Q1-2027-Planung (nur Plan, kein Ist)', () => {
    const { storage, adminId } = seed();
    const grid = storage.getForecastGrid('2026-12', 6, adminId);
    expect(grid.currentMonth).toBe('2026-12');
    const rows = buildGridRows(grid);
    const row = rows.find(r => r.projectId === 'p-q1')!;
    expect(row).toBeDefined();
    expect(row.byMonth['2027-01']?.plannedHours).toBe(40);
    expect(row.byMonth['2027-02']?.plannedHours).toBe(50);
    expect(row.byMonth['2027-03']?.plannedHours).toBe(60);
    expect(row.byMonth['2027-01']?.actualHours).toBeUndefined();
    expect(row.totalPlanned).toBe(160);
    expect(matchesQuickFilters(row, EMPTY_FORECAST_FILTERS, () => false)).toBe(true);
  });

  it('Projekt- und Kapazitätsübersicht für 2027-Q1 und Plan vs. Ist für Januar 2027', () => {
    const { storage, adminId } = seed();
    const summary = storage.getProjectForecastSummary({ periodType: 'QUARTER', periodKey: '2027-Q1' });
    expect(summary.startDate).toBe('2027-01-01');
    expect(summary.endDate).toBe('2027-03-31');
    expect(summary.projects.find((p: any) => p.projectId === 'p-q1')?.plannedHours).toBe(150);

    const cap = storage.getEmployeeCapacitySummary({ periodType: 'QUARTER', periodKey: '2027-Q1' });
    expect(cap.employees.find((e: any) => e.userId === adminId)?.totalPlannedHours).toBeGreaterThanOrEqual(150);

    const jan = storage.getForecastPlanVsActual('2027-01').find(r => r.projectId === 'p-q1');
    expect(jan?.plannedHours).toBe(40);
  });

  it('„Forecast speichern“ im Raster belegt den angezeigten Zeitraum vor, nicht immer den aktuellen Monat', () => {
    expect(defaultPlanningMonth('2027-01', '2026-12')).toBe('2027-01');
    expect(defaultPlanningMonth('2026-12', '2026-12')).toBe('2026-12');
    expect(defaultPlanningMonth('2026-09', '2026-12')).toBe('2026-12');
  });

  it('gemerkte Filter mit unbekannten IDs werden verworfen statt Planungen unsichtbar zu filtern', () => {
    const stale = { ...EMPTY_FORECAST_FILTERS, projectId: 'p-weg', userId: 'u-1', clientId: 'c-weg' };
    const known = { clientIds: ['c-q1'], projectIds: ['p-q1'], userIds: ['u-1'] };
    expect(sanitizeFilters(stale, known)).toEqual({ ...EMPTY_FORECAST_FILTERS, userId: 'u-1' });
    const ok = { ...EMPTY_FORECAST_FILTERS, projectId: 'p-q1' };
    expect(sanitizeFilters(ok, known)).toBe(ok);
    // Noch nicht geladene Stammdaten: nichts verwerfen
    expect(sanitizeFilters(stale, { clientIds: [], projectIds: [], userIds: [] })).toBe(stale);
  });
});
