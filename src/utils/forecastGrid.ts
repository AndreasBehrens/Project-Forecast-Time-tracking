/**
 * Reine Hilfsfunktionen für das Mehrmonats-Planungsraster, die Schnellfilter
 * und die Überbuchungswarnung der Forecast-Planung (Client und Server).
 */

export type MonthPhase = 'past' | 'current' | 'future';

/** Verschiebt einen Monatsschlüssel (YYYY-MM) um delta Monate. */
export function shiftMonth(monthKey: string, delta: number): string {
  const [y, m] = monthKey.split('-').map(n => parseInt(n, 10));
  const idx = y * 12 + (m - 1) + delta;
  const ny = Math.floor(idx / 12);
  const nm = idx - ny * 12 + 1;
  return `${ny}-${String(nm).padStart(2, '0')}`;
}

/** Liste von count aufeinanderfolgenden Monaten ab start (inklusive). */
export function monthRange(start: string, count: number): string[] {
  const n = Math.max(0, Math.floor(count));
  return Array.from({ length: n }, (_, i) => shiftMonth(start, i));
}

export function isMonthKey(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

/** Abgeschlossener, laufender oder künftiger Monat relativ zum aktuellen Monat. */
export function monthPhase(month: string, currentMonth: string): MonthPhase {
  if (month < currentMonth) return 'past';
  if (month > currentMonth) return 'future';
  return 'current';
}

/** Welche Spalten der Plan-vs-Ist-Ansicht sinnvoll sind (künftig: nur Plan). */
export function planVsActualColumns(phase: MonthPhase) {
  return {
    actual: phase !== 'future',
    extrapolated: phase === 'current',
    deviation: phase !== 'future',
  };
}

const MONTH_SHORT_DE = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
const MONTH_SHORT_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function monthShortLabel(month: string, lang: 'de' | 'en' = 'de'): string {
  const [y, m] = month.split('-');
  const names = lang === 'en' ? MONTH_SHORT_EN : MONTH_SHORT_DE;
  return `${names[parseInt(m, 10) - 1]} ${y.slice(2)}`;
}

// --- Raster-Daten ---

export interface ForecastGridCell {
  projectId: string;
  userId: string;
  month: string;
  plannedHours: number;
  actualHours?: number;
}

export interface ForecastGridRowMeta {
  projectId: string;
  projectName: string;
  clientId: string;
  clientName: string;
  billingModel: string;
  userId: string;
  userName: string;
}

export interface ForecastCapacityCell {
  capacityHours: number;
  plannedHours: number;
  isOverbooked: boolean;
  overbookingHours: number;
}

/** capacity[userId][month] */
export type ForecastCapacityMap = Record<string, Record<string, ForecastCapacityCell>>;

export interface ForecastGridResponse {
  months: string[];
  currentMonth: string;
  rows: ForecastGridRowMeta[];
  cells: ForecastGridCell[];
  capacity: ForecastCapacityMap;
}

export interface ForecastGridRow extends ForecastGridRowMeta {
  key: string;
  byMonth: Record<string, ForecastGridCell | undefined>;
  totalPlanned: number;
}

export const gridKey = (projectId: string, userId: string) => `${projectId}__${userId}`;

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Baut die Rasterzeilen (Projekt × Person) inkl. Zeilensumme, sortiert nach Kunde/Projekt/Person. */
export function buildGridRows(data: Pick<ForecastGridResponse, 'rows' | 'cells' | 'months'>): ForecastGridRow[] {
  const rows = new Map<string, ForecastGridRow>();
  for (const meta of data.rows) {
    const key = gridKey(meta.projectId, meta.userId);
    if (!rows.has(key)) rows.set(key, { ...meta, key, byMonth: {}, totalPlanned: 0 });
  }
  for (const cell of data.cells) {
    const row = rows.get(gridKey(cell.projectId, cell.userId));
    if (!row || !data.months.includes(cell.month)) continue;
    row.byMonth[cell.month] = cell;
    row.totalPlanned = round1(row.totalPlanned + cell.plannedHours);
  }
  return Array.from(rows.values()).sort((a, b) =>
    a.clientName.localeCompare(b.clientName) ||
    a.projectName.localeCompare(b.projectName) ||
    a.userName.localeCompare(b.userName)
  );
}

/** Summen je Monat und Gesamtsumme über die (gefilterten) Zeilen. */
export function columnTotals(rows: ForecastGridRow[], months: string[]) {
  const byMonth: Record<string, number> = {};
  months.forEach(m => { byMonth[m] = 0; });
  let total = 0;
  for (const r of rows) {
    for (const m of months) {
      const h = r.byMonth[m]?.plannedHours || 0;
      byMonth[m] = round1(byMonth[m] + h);
    }
    total = round1(total + r.totalPlanned);
  }
  return { byMonth, total };
}

export function isUserOverbookedIn(capacity: ForecastCapacityMap, userId: string, months: string[]): boolean {
  return months.some(m => capacity[userId]?.[m]?.isOverbooked);
}

/** Überbuchte Personen in einem Monat (für die Summenzeile). */
export function overbookedUsersInMonth(capacity: ForecastCapacityMap, month: string, userIds?: Iterable<string>): string[] {
  const ids = userIds ? Array.from(userIds) : Object.keys(capacity);
  return ids.filter(id => capacity[id]?.[month]?.isOverbooked);
}

/**
 * Vorschau für den Planungsdialog: Was wäre die Gesamtplanung der Person im Monat,
 * wenn der bisherige Wert dieser Zelle durch newHours ersetzt wird?
 */
export function overbookingPreview(
  cap: ForecastCapacityCell | undefined,
  existingCellHours: number,
  newHours: number
): { capacityHours: number; plannedAfter: number; overbookingHours: number; isOverbooked: boolean } | null {
  if (!cap) return null;
  const plannedAfter = round1(Math.max(0, cap.plannedHours - (existingCellHours || 0)) + (newHours || 0));
  const overbookingHours = round1(Math.max(0, plannedAfter - cap.capacityHours));
  return { capacityHours: cap.capacityHours, plannedAfter, overbookingHours, isOverbooked: plannedAfter > cap.capacityHours };
}

// --- Schnellfilter ---

export interface ForecastQuickFilters {
  clientId: string;
  projectId: string;
  userId: string;
  billingModel: string;
  overbookedOnly: boolean;
}

export const EMPTY_FORECAST_FILTERS: ForecastQuickFilters = {
  clientId: '',
  projectId: '',
  userId: '',
  billingModel: '',
  overbookedOnly: false,
};

export const FORECAST_FILTER_STORAGE_KEY = 'forecast.quickFilters.v1';

/** Liest gespeicherte Filter robust (ungültiges JSON / fremde Felder werden verworfen). */
export function parseStoredFilters(raw: string | null | undefined): ForecastQuickFilters {
  if (!raw) return { ...EMPTY_FORECAST_FILTERS };
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object') return { ...EMPTY_FORECAST_FILTERS };
    const str = (x: unknown) => (typeof x === 'string' ? x : '');
    return {
      clientId: str(v.clientId),
      projectId: str(v.projectId),
      userId: str(v.userId),
      billingModel: str(v.billingModel),
      overbookedOnly: v.overbookedOnly === true,
    };
  } catch {
    return { ...EMPTY_FORECAST_FILTERS };
  }
}

/**
 * Entfernt gemerkte Filter-IDs, die es (z. B. nach Mandantenwechsel oder in einer anderen
 * Umgebung) nicht mehr gibt. Sonst zeigt die Auswahl „Alle“, filtert aber unsichtbar weiter.
 * Leere Listen (Daten noch nicht geladen) lassen den Filter unverändert.
 */
export function sanitizeFilters(
  f: ForecastQuickFilters,
  known: { clientIds: string[]; projectIds: string[]; userIds: string[] }
): ForecastQuickFilters {
  const keep = (id: string, ids: string[]) => (!id || ids.length === 0 || ids.includes(id) ? id : '');
  const next = {
    ...f,
    clientId: keep(f.clientId, known.clientIds),
    projectId: keep(f.projectId, known.projectIds),
    userId: keep(f.userId, known.userIds),
  };
  return next.clientId === f.clientId && next.projectId === f.projectId && next.userId === f.userId ? f : next;
}

/**
 * Vorbelegter Monat für „Forecast speichern“ aus dem Raster: der erste sichtbare Monat,
 * frühestens der aktuelle (statt immer des aktuellen Monats, sonst landen Planungen für
 * z. B. Q1 2027 unbemerkt im Dezember 2026).
 */
export function defaultPlanningMonth(visibleStart: string, currentMonth: string): string {
  return visibleStart > currentMonth ? visibleStart : currentMonth;
}

export function activeFilterCount(f: ForecastQuickFilters): number {
  return [f.clientId, f.projectId, f.userId, f.billingModel].filter(Boolean).length + (f.overbookedOnly ? 1 : 0);
}

/**
 * Filtert Zeilen beliebiger Form (Raster oder Plan-vs-Ist).
 * isOverbooked entscheidet, ob die Person im betrachteten Zeitraum überbucht ist.
 */
export function matchesQuickFilters(
  row: { projectId: string; userId: string; billingModel?: string; clientId?: string },
  f: ForecastQuickFilters,
  isOverbooked: (userId: string) => boolean
): boolean {
  if (f.clientId && row.clientId !== f.clientId) return false;
  if (f.projectId && row.projectId !== f.projectId) return false;
  if (f.userId && row.userId !== f.userId) return false;
  if (f.billingModel && (row.billingModel || 'TIME_AND_MATERIAL') !== f.billingModel) return false;
  if (f.overbookedOnly && !isOverbooked(row.userId)) return false;
  return true;
}
