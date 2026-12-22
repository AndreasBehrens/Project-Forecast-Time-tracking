import React, { useEffect, useMemo, useState } from 'react';
import { Filter, X, AlertTriangle } from 'lucide-react';
import { useApp } from '../context/AppContext';
import {
  EMPTY_FORECAST_FILTERS,
  FORECAST_FILTER_STORAGE_KEY,
  ForecastQuickFilters,
  activeFilterCount,
  parseStoredFilters,
} from '../utils/forecastGrid';

/** Schnellfilter der Forecast-Planung, in localStorage gemerkt (gemeinsam für Raster und Plan vs. Ist). */
export function useForecastQuickFilters() {
  const [filters, setFilters] = useState<ForecastQuickFilters>(() => {
    try {
      return parseStoredFilters(window.localStorage.getItem(FORECAST_FILTER_STORAGE_KEY));
    } catch {
      return { ...EMPTY_FORECAST_FILTERS };
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(FORECAST_FILTER_STORAGE_KEY, JSON.stringify(filters));
    } catch {
      /* localStorage nicht verfügbar – Filter gelten dann nur für die Sitzung */
    }
  }, [filters]);
  return [filters, setFilters] as const;
}

/** Ersetzt {platzhalter} in Übersetzungstexten. */
export function fmt(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`));
}

interface Props {
  filters: ForecastQuickFilters;
  onChange: (f: ForecastQuickFilters) => void;
}

const chipBase = 'text-[11px] font-semibold rounded-full border px-2.5 py-1 transition-colors focus:outline-hidden focus:ring-2 focus:ring-emerald-500';

export const ForecastQuickFilterBar: React.FC<Props> = ({ filters, onChange }) => {
  const { t, clients, projects, users } = useApp();

  const visibleProjects = useMemo(
    () => projects.filter(p => !filters.clientId || p.clientId === filters.clientId),
    [projects, filters.clientId]
  );

  const set = (patch: Partial<ForecastQuickFilters>) => onChange({ ...filters, ...patch });
  const selectChip = (active: boolean) =>
    `${chipBase} ${active ? 'bg-emerald-50 border-emerald-300 text-emerald-800' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'}`;

  return (
    <div className="flex flex-wrap items-center gap-2" id="forecast-quick-filters">
      <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-500">
        <Filter className="w-3.5 h-3.5" /> {t.filterLabel}
      </span>

      <select
        aria-label={t.filterClient}
        value={filters.clientId}
        onChange={e => set({ clientId: e.target.value, projectId: '' })}
        className={selectChip(!!filters.clientId)}
      >
        <option value="">{t.filterClient}: {t.filterAll}</option>
        {clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>

      <select
        aria-label={t.filterProject}
        value={filters.projectId}
        onChange={e => set({ projectId: e.target.value })}
        className={selectChip(!!filters.projectId)}
      >
        <option value="">{t.filterProject}: {t.filterAll}</option>
        {visibleProjects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>

      <select
        aria-label={t.filterPerson}
        value={filters.userId}
        onChange={e => set({ userId: e.target.value })}
        className={selectChip(!!filters.userId)}
      >
        <option value="">{t.filterPerson}: {t.filterAll}</option>
        {users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
      </select>

      <select
        aria-label={t.filterBilling}
        value={filters.billingModel}
        onChange={e => set({ billingModel: e.target.value })}
        className={selectChip(!!filters.billingModel)}
      >
        <option value="">{t.filterBilling}: {t.filterAll}</option>
        <option value="TIME_AND_MATERIAL">T&amp;M</option>
        <option value="FIXED_PRICE">{t.fixedPrice}</option>
      </select>

      <button
        type="button"
        aria-pressed={filters.overbookedOnly}
        onClick={() => set({ overbookedOnly: !filters.overbookedOnly })}
        className={`${chipBase} flex items-center gap-1 ${
          filters.overbookedOnly ? 'bg-rose-50 border-rose-300 text-rose-700' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
        }`}
      >
        <AlertTriangle className="w-3 h-3" /> {t.quickFilterOverbooked}
      </button>

      {activeFilterCount(filters) > 0 && (
        <button
          type="button"
          onClick={() => onChange({ ...EMPTY_FORECAST_FILTERS })}
          className="text-[11px] font-medium text-slate-500 hover:text-slate-800 flex items-center gap-1"
        >
          <X className="w-3 h-3" /> {t.filterReset} ({activeFilterCount(filters)})
        </button>
      )}
    </div>
  );
};
