import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => ({ snapshot: null as any }));
vi.mock('../../server/prismaStore.js', () => ({
  saveAll: vi.fn(async (s: any) => { db.snapshot = JSON.parse(JSON.stringify(s)); }),
  loadAll: vi.fn(async () => (db.snapshot ? JSON.parse(JSON.stringify(db.snapshot)) : null)),
}));

import { StorageService, healForecastOrgIds } from '../../server/storage.js';

const PROD = 'org-insight-arcs-prod';
const TEST = 'org-insight-arcs-01';

/**
 * Regression: Die Automigration beim Serverstart hat jede Planung mit ID "fc-…" in den
 * Testmandanten verschoben – auch echte Planungen (saveForecast vergibt "fc-<timestamp>").
 * Nach einem Deploy/Neustart waren Planungen im Hauptmandanten (z. B. Q1 2027) unsichtbar.
 */
describe('Forecast-Mandantenzuordnung beim Serverstart', () => {
  beforeEach(() => {
    db.snapshot = null;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 22, 10, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  async function seedProdPlanning() {
    const storage = new StorageService();
    await storage.initFromDatabase();
    const s = storage as any;
    s.setActiveOrgId(PROD);
    s.projects.push({
      id: 'p-prod-q1', orgId: PROD, name: 'Projekt Q1', clientId: 'c-x', clientName: 'Kunde',
      projectNumber: 'P-Q1', status: 'ACTIVE', billingModel: 'TIME_AND_MATERIAL',
    });
    for (const [month, h] of [['2027-01', 40], ['2027-02', 50], ['2027-03', 60]] as const) {
      storage.saveForecast({ projectId: 'p-prod-q1', userId: 'u-1', month, plannedHours: h }, 'u-1');
    }
    await storage.flush();
    return storage;
  }

  it('Q1-2027-Planungen im Hauptmandanten bleiben nach einem Neustart im Hauptmandanten sichtbar', async () => {
    const before = await seedProdPlanning();
    expect(before.getForecastPlanVsActual('2027-01').map(r => r.plannedHours)).toEqual([40]);

    // Neustart: neuer Prozess lädt den gespeicherten Stand und führt die Automigration aus
    const restarted = new StorageService();
    await restarted.initFromDatabase();
    (restarted as any).setActiveOrgId(PROD);

    const q1 = restarted.getForecasts(undefined, 'p-prod-q1', 'u-1');
    expect(q1).toHaveLength(3);
    expect(q1.every(f => f.orgId === PROD)).toBe(true);
    expect(restarted.getForecastPlanVsActual('2027-01').map(r => r.plannedHours)).toEqual([40]);
    const grid = restarted.getForecastGrid('2026-12', 6, 'u-1');
    expect(grid.cells.filter(c => c.projectId === 'p-prod-q1').map(c => c.month).sort())
      .toEqual(['2027-01', '2027-02', '2027-03']);
  });

  it('repariert bereits fälschlich in den Testmandanten verschobene Planungen', async () => {
    await seedProdPlanning();
    // Zustand wie nach dem alten Fehler: Planungen liegen im Testmandanten
    db.snapshot.forecasts.forEach((f: any) => { if (f.projectId === 'p-prod-q1') f.orgId = TEST; });

    const restarted = new StorageService();
    await restarted.initFromDatabase();
    (restarted as any).setActiveOrgId(PROD);
    expect(restarted.getForecastPlanVsActual('2027-03').map(r => r.plannedHours)).toEqual([60]);
    // auch dauerhaft gespeichert
    expect(db.snapshot.forecasts.filter((f: any) => f.projectId === 'p-prod-q1').every((f: any) => f.orgId === PROD)).toBe(true);
  });

  it('Demo-Planungen der Demo-Projekte bleiben im Testmandanten', async () => {
    const storage = new StorageService();
    await storage.initFromDatabase();
    const restarted = new StorageService();
    await restarted.initFromDatabase();
    const demo = (restarted as any).forecasts.filter((f: any) => ['p-1', 'p-2', 'p-3', 'p-4', 'p-5'].includes(f.projectId));
    expect(demo.length).toBeGreaterThan(0);
    expect(demo.every((f: any) => f.orgId === TEST)).toBe(true);
  });

  it('healForecastOrgIds: unbekannte oder mehrdeutige Projekte werden nicht verändert', () => {
    const forecasts: any[] = [
      { id: 'fc-1', projectId: 'p-a', orgId: TEST },
      { id: 'fc-2', projectId: 'p-unknown', orgId: TEST },
      { id: 'fc-3', projectId: 'p-dup', orgId: TEST },
    ];
    const projects: any[] = [
      { id: 'p-a', orgId: PROD },
      { id: 'p-dup', orgId: PROD },
      { id: 'p-dup', orgId: TEST },
    ];
    expect(healForecastOrgIds(forecasts, projects)).toBe(1);
    expect(forecasts.map(f => f.orgId)).toEqual([PROD, TEST, TEST]);
  });
});
