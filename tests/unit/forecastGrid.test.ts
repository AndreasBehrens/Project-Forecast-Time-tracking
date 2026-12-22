import { describe, it, expect, vi } from 'vitest';

vi.mock('../../server/prismaStore.js', () => ({
  saveAll: vi.fn().mockResolvedValue(undefined),
  loadAll: vi.fn().mockResolvedValue(null),
}));

import {
  shiftMonth,
  monthRange,
  monthPhase,
  planVsActualColumns,
  monthShortLabel,
  buildGridRows,
  columnTotals,
  isUserOverbookedIn,
  overbookedUsersInMonth,
  overbookingPreview,
  parseStoredFilters,
  activeFilterCount,
  matchesQuickFilters,
  EMPTY_FORECAST_FILTERS,
  type ForecastCapacityMap,
} from '../../src/utils/forecastGrid.js';
import { StorageService, localISODate } from '../../server/storage.js';

describe('Monatshelfer', () => {
  it('verschiebt Monate über Jahresgrenzen', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2027-01', -1)).toBe('2026-12');
    expect(shiftMonth('2026-06', 18)).toBe('2027-12');
    expect(monthRange('2026-11', 3)).toEqual(['2026-11', '2026-12', '2027-01']);
    expect(monthRange('2026-11', 0)).toEqual([]);
  });

  it('unterscheidet vergangene, laufende und künftige Monate und blendet Spalten passend ein', () => {
    expect(monthPhase('2026-11', '2026-12')).toBe('past');
    expect(monthPhase('2026-12', '2026-12')).toBe('current');
    expect(monthPhase('2027-01', '2026-12')).toBe('future');
    expect(planVsActualColumns('past')).toEqual({ actual: true, extrapolated: false, deviation: true });
    expect(planVsActualColumns('current')).toEqual({ actual: true, extrapolated: true, deviation: true });
    expect(planVsActualColumns('future')).toEqual({ actual: false, extrapolated: false, deviation: false });
    expect(monthShortLabel('2027-03')).toBe('Mär 27');
    expect(monthShortLabel('2027-03', 'en')).toBe('Mar 27');
  });
});

describe('Raster-Aufbau und Summen', () => {
  const data = {
    months: ['2027-01', '2027-02'],
    rows: [
      { projectId: 'p2', projectName: 'Beta', clientId: 'c1', clientName: 'Kunde A', billingModel: 'FIXED_PRICE', userId: 'u2', userName: 'Bea' },
      { projectId: 'p1', projectName: 'Alpha', clientId: 'c1', clientName: 'Kunde A', billingModel: 'TIME_AND_MATERIAL', userId: 'u1', userName: 'Ann' },
    ],
    cells: [
      { projectId: 'p1', userId: 'u1', month: '2027-01', plannedHours: 40 },
      { projectId: 'p1', userId: 'u1', month: '2027-02', plannedHours: 20.5 },
      { projectId: 'p2', userId: 'u2', month: '2027-02', plannedHours: 10 },
      { projectId: 'p2', userId: 'u2', month: '2027-05', plannedHours: 99 }, // außerhalb des Horizonts
    ],
  };

  it('baut sortierte Zeilen mit Zeilensumme und ignoriert Monate außerhalb', () => {
    const rows = buildGridRows(data);
    expect(rows.map(r => r.projectName)).toEqual(['Alpha', 'Beta']);
    expect(rows[0].totalPlanned).toBe(60.5);
    expect(rows[1].totalPlanned).toBe(10);
    expect(rows[1].byMonth['2027-01']).toBeUndefined();
    const totals = columnTotals(rows, data.months);
    expect(totals.byMonth).toEqual({ '2027-01': 40, '2027-02': 30.5 });
    expect(totals.total).toBe(70.5);
  });
});

describe('Überbuchung', () => {
  const capacity: ForecastCapacityMap = {
    u1: { '2027-01': { capacityHours: 160, plannedHours: 170, isOverbooked: true, overbookingHours: 10 } },
    u2: { '2027-01': { capacityHours: 120, plannedHours: 80, isOverbooked: false, overbookingHours: 0 } },
  };

  it('erkennt überbuchte Personen je Monat', () => {
    expect(isUserOverbookedIn(capacity, 'u1', ['2027-01'])).toBe(true);
    expect(isUserOverbookedIn(capacity, 'u2', ['2027-01', '2027-02'])).toBe(false);
    expect(overbookedUsersInMonth(capacity, '2027-01')).toEqual(['u1']);
    expect(overbookedUsersInMonth(capacity, '2027-01', ['u2'])).toEqual([]);
  });

  it('Dialog-Vorschau ersetzt den bisherigen Zellwert statt ihn zu addieren', () => {
    // u2: 80 h geplant, davon 20 h in dieser Zelle → neu 70 h → 130 h > 120 h
    expect(overbookingPreview(capacity.u2['2027-01'], 20, 70)).toEqual({
      capacityHours: 120, plannedAfter: 130, overbookingHours: 10, isOverbooked: true,
    });
    expect(overbookingPreview(capacity.u2['2027-01'], 20, 60)?.isOverbooked).toBe(false);
    expect(overbookingPreview(undefined, 0, 500)).toBeNull();
  });
});

describe('Schnellfilter', () => {
  it('liest gespeicherte Filter robust', () => {
    expect(parseStoredFilters(null)).toEqual(EMPTY_FORECAST_FILTERS);
    expect(parseStoredFilters('kein json')).toEqual(EMPTY_FORECAST_FILTERS);
    expect(parseStoredFilters('{"clientId":"c1","overbookedOnly":true,"projectId":5}')).toEqual({
      ...EMPTY_FORECAST_FILTERS, clientId: 'c1', overbookedOnly: true,
    });
  });

  it('filtert nach Kunde, Projekt, Person, Abrechnung und Überbuchung', () => {
    const row = { projectId: 'p1', userId: 'u1', clientId: 'c1', billingModel: 'TIME_AND_MATERIAL' };
    const none = () => false;
    expect(matchesQuickFilters(row, EMPTY_FORECAST_FILTERS, none)).toBe(true);
    expect(matchesQuickFilters(row, { ...EMPTY_FORECAST_FILTERS, clientId: 'c2' }, none)).toBe(false);
    expect(matchesQuickFilters(row, { ...EMPTY_FORECAST_FILTERS, projectId: 'p1', userId: 'u1' }, none)).toBe(true);
    expect(matchesQuickFilters(row, { ...EMPTY_FORECAST_FILTERS, billingModel: 'FIXED_PRICE' }, none)).toBe(false);
    expect(matchesQuickFilters(row, { ...EMPTY_FORECAST_FILTERS, overbookedOnly: true }, none)).toBe(false);
    expect(matchesQuickFilters(row, { ...EMPTY_FORECAST_FILTERS, overbookedOnly: true }, () => true)).toBe(true);
    expect(activeFilterCount({ ...EMPTY_FORECAST_FILTERS, clientId: 'c1', overbookedOnly: true })).toBe(2);
  });
});

describe('StorageService.getForecastGrid', () => {
  it('liefert neueste Planversion je Zelle, Monatsliste ab Start und Kapazität', () => {
    const s = new StorageService();
    const raw = s as any;
    raw.activeOrgId = raw.activeOrgId || raw.organization.id;
    raw.users.push({ id: 'u-grid', orgId: raw.organization.id, name: 'Rasterplanerin', role: 'SUPERADMIN', status: 'ACTIVE', weeklyTargetHours: 40 });
    raw.projects.push({ id: 'p-grid', orgId: raw.organization.id, name: 'Rasterprojekt', clientId: 'c-grid', clientName: 'Rasterkunde', billingModel: 'TIME_AND_MATERIAL', status: 'ACTIVE' });
    const project = { id: 'p-grid' };
    const user = { id: 'u-grid' };
    s.saveForecast({ projectId: project.id, userId: user.id, month: '2031-02', plannedHours: 10 }, 'u-grid');
    s.saveForecast({ projectId: project.id, userId: user.id, month: '2031-02', plannedHours: 500 }, 'u-grid');

    const grid = s.getForecastGrid('2031-01', 3, 'u-grid');
    expect(grid.months).toEqual(['2031-01', '2031-02', '2031-03']);
    expect(grid.currentMonth).toBe(localISODate().substring(0, 7));
    const cells = grid.cells.filter(c => c.projectId === project.id && c.userId === user.id);
    expect(cells).toHaveLength(1);
    expect(cells[0].plannedHours).toBe(500);
    expect(cells[0].actualHours).toBeUndefined(); // künftiger Monat: kein Ist
    expect(grid.rows.some(r => r.projectId === project.id && r.userId === user.id)).toBe(true);
    expect(grid.capacity[user.id]['2031-02'].isOverbooked).toBe(true);
    expect(grid.capacity[user.id]['2031-02'].overbookingHours).toBeGreaterThan(0);
    // keine Finanzwerte im Raster
    expect(JSON.stringify(grid)).not.toMatch(/Revenue|Cost|Margin/);
  });

  it('begrenzt den Horizont und fällt bei ungültigem Start auf den aktuellen Monat zurück', () => {
    const s = new StorageService();
    expect(s.getForecastGrid('2031-01', 99, 'u-1').months).toHaveLength(24);
    expect(s.getForecastGrid('quatsch', 2, 'u-1').months[0]).toBe(localISODate().substring(0, 7));
  });
});
