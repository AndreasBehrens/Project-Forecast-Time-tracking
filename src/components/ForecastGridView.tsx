import React, { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, LayoutGrid, Plus, Loader2 } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { currentMonthKey } from '../utils/forecastPeriods';
import {
  ForecastGridResponse,
  ForecastGridRow,
  buildGridRows,
  columnTotals,
  defaultPlanningMonth,
  isUserOverbookedIn,
  matchesQuickFilters,
  monthPhase,
  monthShortLabel,
  overbookedUsersInMonth,
  shiftMonth,
} from '../utils/forecastGrid';
import { ForecastQuickFilterBar, fmt, useForecastQuickFilters } from './ForecastQuickFilters';

export interface GridCellTarget {
  projectId: string;
  userId: string;
  month: string;
  plannedHours?: number;
}

interface Props {
  filtersState: ReturnType<typeof useForecastQuickFilters>;
  onOpenPlanning: (target?: GridCellTarget, defaultMonth?: string) => void;
  /** Klick auf einen Monatskopf öffnet das Monatsdetail (Plan vs. Ist) dieses Monats. */
  onSelectMonth?: (month: string) => void;
}

const HORIZONS = [3, 6, 12] as const;

export const ForecastGridView: React.FC<Props> = ({ filtersState, onOpenPlanning, onSelectMonth }) => {
  const { t, language, forecasts, currentUser } = useApp();
  const [filters, setFilters] = filtersState;
  const [startMonth, setStartMonth] = useState(() => currentMonthKey());
  const [horizon, setHorizon] = useState<number>(6);
  const [data, setData] = useState<ForecastGridResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    fetch(`/api/forecasts/grid?from=${startMonth}&months=${horizon}`, {
      headers: { 'x-user-id': currentUser?.id || '' },
    })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: ForecastGridResponse) => { if (!cancelled) setData(d); })
      .catch(() => { if (!cancelled) setError(t.gridLoadError); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [startMonth, horizon, forecasts, currentUser?.id]);

  const months = data?.months || [];
  const capacity = data?.capacity || {};
  const currentMonth = data?.currentMonth || currentMonthKey();
  const lang = language === 'en' ? 'en' : 'de';

  const rows = useMemo<ForecastGridRow[]>(() => {
    if (!data) return [];
    return buildGridRows(data).filter(r =>
      matchesQuickFilters(r, filters, uid => isUserOverbookedIn(capacity, uid, months))
    );
  }, [data, filters]);

  const totals = useMemo(() => columnTotals(rows, months), [rows, months]);
  const visibleUserIds = useMemo(() => new Set(rows.map(r => r.userId)), [rows]);
  const userNames = useMemo(() => Object.fromEntries(rows.map(r => [r.userId, r.userName])), [rows]);

  const cellTooltip = (row: ForecastGridRow, month: string): string => {
    const cap = capacity[row.userId]?.[month];
    if (cap?.isOverbooked) {
      return fmt(t.gridOverbookedTooltip, {
        name: row.userName, planned: cap.plannedHours, capacity: cap.capacityHours, over: cap.overbookingHours,
      });
    }
    return cap ? `${t.gridCellTitle} · ${cap.plannedHours} / ${cap.capacityHours} h` : t.gridCellTitle;
  };

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-2xl border border-slate-200/90 shadow-sm p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
              <LayoutGrid className="w-5 h-5 text-emerald-600" />
              {t.gridTitle}
            </h2>
            <p className="text-xs text-slate-500 mt-1">{t.gridSubtitle}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center bg-slate-100 rounded-xl p-1" role="group" aria-label={t.gridMonths}>
              {HORIZONS.map(h => (
                <button
                  key={h}
                  type="button"
                  onClick={() => setHorizon(h)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold ${horizon === h ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'}`}
                >
                  {h} {t.gridMonths}
                </button>
              ))}
            </div>
            <button type="button" title={t.gridPrev} aria-label={t.gridPrev} onClick={() => setStartMonth(m => shiftMonth(m, -1))}
              className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-50"><ChevronLeft className="w-4 h-4" /></button>
            <button type="button" onClick={() => setStartMonth(currentMonthKey())}
              className="px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold hover:bg-slate-50">{t.gridToday}</button>
            <button type="button" title={t.gridNext} aria-label={t.gridNext} onClick={() => setStartMonth(m => shiftMonth(m, 1))}
              className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-50"><ChevronRight className="w-4 h-4" /></button>
            <button
              id="btn-grid-new-forecast"
              type="button"
              onClick={() => onOpenPlanning(undefined, defaultPlanningMonth(startMonth, currentMonthKey()))}
              className="bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold px-3.5 py-2 rounded-xl flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" /> {t.saveForecast}
            </button>
          </div>
        </div>
        <ForecastQuickFilterBar filters={filters} onChange={setFilters} />
      </div>

      <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
        {error ? (
          <div className="p-6 text-center text-sm text-rose-600">{error}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 text-slate-500 border-b border-slate-200 font-semibold">
                <tr>
                  <th className="px-4 py-3 text-left sticky left-0 bg-slate-50 min-w-[220px]">{t.gridProjectPerson}</th>
                  {months.map(m => {
                    const phase = monthPhase(m, currentMonth);
                    return (
                      <th key={m} className={`px-3 py-3 text-right whitespace-nowrap ${phase === 'current' ? 'text-emerald-700' : phase === 'past' ? 'text-slate-400' : ''}`}>
                        {onSelectMonth ? (
                          <button
                            type="button"
                            data-testid={`grid-month-${m}`}
                            title={t.gridOpenMonthDetail}
                            onClick={() => onSelectMonth(m)}
                            className="underline decoration-dotted underline-offset-2 hover:text-emerald-700"
                          >
                            {monthShortLabel(m, lang)}
                          </button>
                        ) : monthShortLabel(m, lang)}
                        {phase === 'current' && <div className="text-[9px] font-medium uppercase">{t.gridCurrentMonth}</div>}
                      </th>
                    );
                  })}
                  <th className="px-4 py-3 text-right font-bold text-slate-800">{t.gridTotal}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading && !data ? (
                  <tr><td colSpan={months.length + 2} className="px-4 py-8 text-center text-slate-400">
                    <Loader2 className="w-4 h-4 animate-spin inline" />
                  </td></tr>
                ) : rows.length === 0 ? (
                  <tr><td colSpan={months.length + 2} className="px-4 py-8 text-center text-slate-400">{t.gridNoRows}</td></tr>
                ) : (
                  rows.map(row => (
                    <tr key={row.key} className="hover:bg-slate-50/60">
                      <td className="px-4 py-2 sticky left-0 bg-white">
                        <div className="font-semibold text-slate-900">{row.projectName}</div>
                        <div className="text-[11px] text-slate-500">
                          {row.userName}{row.clientName ? ` · ${row.clientName}` : ''}
                          <span className={`ml-1.5 text-[9px] font-bold px-1 py-0.5 rounded ${row.billingModel === 'FIXED_PRICE' ? 'bg-purple-100 text-purple-800' : 'bg-emerald-100 text-emerald-800'}`}>
                            {row.billingModel === 'FIXED_PRICE' ? t.fixedPrice : 'T&M'}
                          </span>
                        </div>
                      </td>
                      {months.map(m => {
                        const cell = row.byMonth[m];
                        const over = !!capacity[row.userId]?.[m]?.isOverbooked;
                        const phase = monthPhase(m, currentMonth);
                        return (
                          <td key={m} className="px-1 py-1 text-right">
                            <button
                              type="button"
                              title={cellTooltip(row, m)}
                              onClick={() => onOpenPlanning({ projectId: row.projectId, userId: row.userId, month: m, plannedHours: cell?.plannedHours })}
                              className={`w-full rounded-lg px-2 py-1.5 text-right transition-colors ${
                                over && cell ? 'bg-rose-50 text-rose-700 font-bold ring-1 ring-rose-200 hover:bg-rose-100' : 'hover:bg-slate-100'
                              } ${phase === 'past' && !over ? 'text-slate-500' : ''}`}
                            >
                              <span className={cell ? 'font-semibold' : 'text-slate-300'}>{cell ? `${cell.plannedHours}h` : '–'}</span>
                              {cell && phase !== 'future' && cell.actualHours !== undefined && (
                                <div className="text-[10px] font-normal text-slate-400">{t.gridActualShort} {cell.actualHours}h</div>
                              )}
                            </button>
                          </td>
                        );
                      })}
                      <td className="px-4 py-2 text-right font-bold text-slate-900">{row.totalPlanned}h</td>
                    </tr>
                  ))
                )}
              </tbody>
              {rows.length > 0 && (
                <tfoot className="bg-slate-50 border-t border-slate-200 font-bold">
                  <tr>
                    <td className="px-4 py-3 sticky left-0 bg-slate-50 text-slate-800">{t.gridTotal}</td>
                    {months.map(m => {
                      const overIds = overbookedUsersInMonth(capacity, m, visibleUserIds);
                      return (
                        <td
                          key={m}
                          title={overIds.length ? fmt(t.gridOverbookedSumTooltip, {
                            names: overIds.map(id => {
                              const c = capacity[id][m];
                              return `${userNames[id] || id} (+${c.overbookingHours} h)`;
                            }).join(', '),
                          }) : undefined}
                          className={`px-3 py-3 text-right ${overIds.length ? 'text-rose-700 bg-rose-50' : 'text-slate-800'}`}
                        >
                          {totals.byMonth[m]}h{overIds.length > 0 && <span className="ml-1 text-[10px]">⚠ {overIds.length}</span>}
                        </td>
                      );
                    })}
                    <td className="px-4 py-3 text-right text-slate-900">{totals.total}h</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
        <div className="px-4 py-2 border-t border-slate-100 text-[11px] text-slate-500 flex items-center gap-2">
          <span className="inline-block w-3 h-3 rounded bg-rose-50 ring-1 ring-rose-200" /> {t.gridLegendOverbooked}
        </div>
      </div>
    </div>
  );
};
