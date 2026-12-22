/**
 * Zeitraum-Helfer für die Forecast-Planung.
 * Standardzeiträume und Auswahllisten werden relativ zum heutigen Datum berechnet
 * (statt fest verdrahteter Demo-Werte wie „2026-08“ / „2026-Q3“), damit auch
 * zukünftige Monate, Quartale, Halbjahre und Jahre planbar sind.
 */
export type ForecastPeriodType = 'MONTH' | 'QUARTER' | 'HALF_YEAR' | 'YEAR';

export interface PeriodOption {
  value: string;
  label: string;
}

/** Jahre vor dem aktuellen Jahr in den Auswahllisten. */
export const PAST_YEARS = 1;
/** Jahre nach dem aktuellen Jahr in den Auswahllisten (≥ 12–24 Monate Planungshorizont). */
export const FUTURE_YEARS = 2;

const QUARTER_RANGES = ['Jan - Mär', 'Apr - Jun', 'Jul - Sep', 'Okt - Dez'];

/** Aktueller Monat im Format YYYY-MM (lokale Zeit, nicht UTC). */
export function currentMonthKey(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

export function defaultPeriodKey(type: ForecastPeriodType, now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = now.getMonth(); // 0-basiert
  switch (type) {
    case 'MONTH':
      return currentMonthKey(now);
    case 'QUARTER':
      return `${y}-Q${Math.floor(m / 3) + 1}`;
    case 'HALF_YEAR':
      return `${y}-H${m < 6 ? 1 : 2}`;
    case 'YEAR':
      return String(y);
  }
}

function yearRange(now: Date): number[] {
  const y = now.getFullYear();
  const years: number[] = [];
  for (let year = y - PAST_YEARS; year <= y + FUTURE_YEARS; year++) years.push(year);
  return years;
}

export function quarterOptions(now: Date = new Date(), withRange = false): PeriodOption[] {
  return yearRange(now).flatMap(year =>
    [1, 2, 3, 4].map(q => ({
      value: `${year}-Q${q}`,
      label: withRange ? `Q${q} ${year} (${QUARTER_RANGES[q - 1]})` : `Q${q} ${year}`
    }))
  );
}

export function halfYearOptions(now: Date = new Date()): PeriodOption[] {
  return yearRange(now).flatMap(year => [1, 2].map(h => ({ value: `${year}-H${h}`, label: `H${h} ${year}` })));
}

/** Jahre absteigend (neuestes zuerst), inkl. zukünftiger Planungsjahre. */
export function yearOptions(now: Date = new Date()): PeriodOption[] {
  return yearRange(now)
    .reverse()
    .map(year => ({ value: String(year), label: String(year) }));
}
