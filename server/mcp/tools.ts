// Lese-Tools des MCP-Servers. Alle Tools laufen im Kontext des Token-Nutzers
// (actorId) und nutzen ausschließlich die vorhandenen StorageService-Abfragen,
// sodass dieselben Rollen- und Sichtbarkeitsregeln gelten wie in der App:
//   - Admin/Superadmin: alle Daten des aktiven Mandanten
//   - Projektmanager: eigene Projekte (PM/Co-PM) plus eigene Buchungen
//   - Mitarbeiter: nur eigene Daten, ohne Beträge/Sätze
// Es gibt bewusst KEINE schreibenden Tools.

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StorageService } from '../storage.js';
import type { TimeEntry, User } from '../../src/types.js';
import type { ApiTokenRecord } from './apiTokens.js';

export interface McpToolContext {
  storage: StorageService;
  user: User;
  token: ApiTokenRecord;
  /** Wird bei jedem Tool-Aufruf vor der Ausführung aufgerufen (Audit-Log). */
  onToolCall?: (toolName: string, args: Record<string, unknown>) => void;
}

export const MAX_TIME_ENTRY_LIMIT = 500;
const MAX_RANGE_DAYS = 3 * 366;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Datum im Format YYYY-MM-DD erwartet');
const isoMonth = z.string().regex(/^\d{4}-\d{2}$/, 'Monat im Format YYYY-MM erwartet');

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

function json(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function toolError(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

function checkRange(from: string, to: string): string | null {
  const f = Date.parse(from + 'T00:00:00Z');
  const t = Date.parse(to + 'T00:00:00Z');
  if (Number.isNaN(f) || Number.isNaN(t)) return 'Ungültiges Datum.';
  if (f > t) return '"from" darf nicht nach "to" liegen.';
  if ((t - f) / 86_400_000 > MAX_RANGE_DAYS) return `Zeitraum zu groß (max. ${MAX_RANGE_DAYS} Tage).`;
  return null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function registerReadTools(server: McpServer, ctx: McpToolContext): void {
  const { storage, user } = ctx;
  const actorId = user.id;
  const role = () => storage.getActorRoleInfo(actorId);
  /** Beträge/Sätze nur für Admins und Projektmanager (wie in der App). */
  const canSeeAmounts = () => !role().isEmployee;

  const wrap = <A extends Record<string, unknown>>(name: string, fn: (args: A) => unknown) =>
    async (args: A) => {
      ctx.onToolCall?.(name, args ?? {});
      try {
        return json(await fn(args ?? ({} as A)));
      } catch (err) {
        return toolError(err instanceof Error ? err.message : 'Unbekannter Fehler');
      }
    };

  const mapEntry = (e: TimeEntry, withAmounts: boolean) => ({
    id: e.id,
    date: e.date,
    startTime: e.startTime ?? null,
    endTime: e.endTime ?? null,
    durationMinutes: e.durationMinutes,
    hours: e.durationHoursDecimal ?? round2(e.durationMinutes / 60),
    userId: e.userId,
    userName: e.userName,
    clientId: e.clientId,
    clientName: e.clientName,
    projectId: e.projectId,
    projectName: e.projectName,
    taskName: e.taskName ?? null,
    description: e.description,
    isBillable: e.isBillable,
    approvalStatus: e.approvalStatus,
    ...(withAmounts
      ? {
          hourlyBillingRate: e.hourlyBillingRate,
          calculatedAmount: e.calculatedAmount,
          currency: e.currency,
          ...(e.calculatedCost !== undefined ? { calculatedCost: e.calculatedCost } : {}),
        }
      : {}),
  });

  // --- whoami ---------------------------------------------------------------
  server.registerTool(
    'whoami',
    {
      title: 'Aktueller Nutzer',
      description:
        'Zeigt den Nutzer, dem dieser API-Token gehört, seine effektive Rolle im aktiven Mandanten sowie Token-Metadaten. ' +
        'Die Rolle bestimmt, welche Daten die übrigen Tools liefern (Mitarbeiter: nur eigene Daten).',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap('whoami', () => {
      const info = role();
      const org = storage.getOrganization();
      return {
        user: { id: user.id, name: user.name, email: user.email, role: info.role, employmentType: user.employmentType ?? null },
        organization: org ? { id: org.id, name: org.name } : null,
        token: {
          name: ctx.token.name,
          prefix: ctx.token.prefix,
          scope: ctx.token.scope,
          expiresAt: ctx.token.expiresAt.toISOString(),
        },
      };
    })
  );

  // --- list_clients ---------------------------------------------------------
  server.registerTool(
    'list_clients',
    {
      title: 'Kunden auflisten',
      description:
        'Listet die für den Nutzer sichtbaren Kunden des aktiven Mandanten. Admins sehen alle Kunden, ' +
        'Projektmanager und Mitarbeiter nur Kunden ihrer sichtbaren Projekte.',
      inputSchema: {
        status: z.enum(['ACTIVE', 'ARCHIVED', 'ALL']).default('ACTIVE').describe('Statusfilter (Standard: ACTIVE)'),
      },
      annotations: READ_ONLY,
    },
    wrap('list_clients', ({ status = 'ACTIVE' }: { status?: 'ACTIVE' | 'ARCHIVED' | 'ALL' }) => {
      const clients = storage
        .getClients(actorId)
        .filter((c) => status === 'ALL' || (c.status || 'ACTIVE') === status)
        .map((c) => ({ id: c.id, name: c.name, clientNumber: c.clientNumber ?? null, status: c.status }));
      return { count: clients.length, clients };
    })
  );

  // --- list_projects --------------------------------------------------------
  server.registerTool(
    'list_projects',
    {
      title: 'Projekte auflisten',
      description:
        'Listet die für den Nutzer sichtbaren Projekte (Admins: alle; Projektmanager: eigene Projekte; ' +
        'Mitarbeiter: zugewiesene bzw. offene Projekte). Optional nach Kunde und Status filterbar.',
      inputSchema: {
        clientId: z.string().optional().describe('Nur Projekte dieses Kunden (ID aus list_clients)'),
        status: z
          .enum(['ACTIVE', 'ON_HOLD', 'COMPLETED', 'ARCHIVED', 'ALL'])
          .default('ACTIVE')
          .describe('Statusfilter (Standard: ACTIVE)'),
      },
      annotations: READ_ONLY,
    },
    wrap('list_projects', ({ clientId, status = 'ACTIVE' }: { clientId?: string; status?: string }) => {
      const withAmounts = canSeeAmounts();
      const projects = storage
        .getProjects(actorId)
        .filter((p) => (!clientId || p.clientId === clientId) && (status === 'ALL' || p.status === status))
        .map((p) => ({
          id: p.id,
          name: p.name,
          projectNumber: p.projectNumber ?? null,
          clientId: p.clientId,
          clientName: p.clientName ?? null,
          status: p.status,
          projectType: p.projectType ?? 'CUSTOMER_PROJECT',
          billingModel: p.billingModel,
          budgetHours: p.budgetHours ?? null,
          projectManagerName: p.projectManagerName ?? null,
          ...(withAmounts && p.totalFixedPrice !== undefined ? { totalFixedPrice: p.totalFixedPrice } : {}),
        }));
      return { count: projects.length, projects };
    })
  );

  // --- list_users -----------------------------------------------------------
  server.registerTool(
    'list_users',
    {
      title: 'Nutzer auflisten',
      description:
        'Listet Nutzer, deren Daten der Token-Inhaber sehen darf (für userId-Filter der anderen Tools). ' +
        'Admins: alle Nutzer des Mandanten; Projektmanager: sich selbst und Mitglieder ihrer Projekte; Mitarbeiter: nur sich selbst.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap('list_users', () => {
      const info = role();
      let users = storage.getUsers();
      if (info.isProjectManager) {
        const visible = new Set<string>([actorId]);
        for (const p of storage.getProjects(actorId)) {
          p.assignedUserIds?.forEach((id) => visible.add(id));
          p.memberRates?.forEach((mr) => visible.add(mr.userId));
        }
        users = users.filter((u) => visible.has(u.id));
      } else if (info.isEmployee) {
        users = users.filter((u) => u.id === actorId);
      }
      const list = users.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        employmentType: u.employmentType ?? null,
        status: u.status,
      }));
      return { count: list.length, users: list };
    })
  );

  // --- list_time_entries ----------------------------------------------------
  server.registerTool(
    'list_time_entries',
    {
      title: 'Zeiteinträge auflisten',
      description:
        'Liefert Projekt-Zeiteinträge in einem Zeitraum (neueste zuerst), optional gefiltert nach Projekt, Kunde, Nutzer, ' +
        'Freigabestatus oder Abrechenbarkeit. Mitarbeiter sehen nur eigene Einträge ohne Beträge. ' +
        `Ergebnis ist auf "limit" Einträge begrenzt (max. ${MAX_TIME_ENTRY_LIMIT}); "total" nennt die Gesamtzahl, mit "page" wird geblättert.`,
      inputSchema: {
        from: isoDate.describe('Startdatum (inklusive), YYYY-MM-DD'),
        to: isoDate.describe('Enddatum (inklusive), YYYY-MM-DD'),
        projectId: z.string().optional().describe('Projekt-ID'),
        clientId: z.string().optional().describe('Kunden-ID'),
        userId: z.string().optional().describe('Nutzer-ID'),
        approvalStatus: z.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED']).optional().describe('Freigabestatus'),
        billable: z.boolean().optional().describe('true = nur abrechenbare, false = nur nicht abrechenbare'),
        limit: z.number().int().min(1).max(MAX_TIME_ENTRY_LIMIT).default(100).describe('Max. Anzahl Einträge (Standard 100)'),
        page: z.number().int().min(1).default(1).describe('Seite (beginnend bei 1)'),
      },
      annotations: READ_ONLY,
    },
    wrap(
      'list_time_entries',
      (a: {
        from: string;
        to: string;
        projectId?: string;
        clientId?: string;
        userId?: string;
        approvalStatus?: string;
        billable?: boolean;
        limit?: number;
        page?: number;
      }) => {
        const rangeError = checkRange(a.from, a.to);
        if (rangeError) throw new Error(rangeError);
        const limit = Math.min(a.limit ?? 100, MAX_TIME_ENTRY_LIMIT);
        const result = storage.getTimeEntries(
          {
            from: a.from,
            to: a.to,
            projectId: a.projectId,
            clientId: a.clientId,
            userId: a.userId,
            approvalStatus: a.approvalStatus,
            isBillable: a.billable,
            limit,
            page: a.page ?? 1,
          },
          actorId
        );
        const withAmounts = canSeeAmounts();
        return {
          total: result.total,
          page: result.page,
          limit: result.limit,
          returned: result.data.length,
          entries: result.data.map((e) => mapEntry(e, withAmounts)),
        };
      }
    )
  );

  // --- time_summary ---------------------------------------------------------
  server.registerTool(
    'time_summary',
    {
      title: 'Zeitauswertung',
      description:
        'Summiert die sichtbaren Projektzeiten eines Zeitraums nach Projekt, Kunde, Nutzer oder Monat: Stunden gesamt, ' +
        'abrechenbare/nicht abrechenbare Stunden, Anzahl Einträge und (nur für Admins/Projektmanager) Umsatz.',
      inputSchema: {
        from: isoDate.describe('Startdatum (inklusive), YYYY-MM-DD'),
        to: isoDate.describe('Enddatum (inklusive), YYYY-MM-DD'),
        groupBy: z.enum(['project', 'client', 'user', 'month']).default('project').describe('Gruppierung (Standard: project)'),
        projectId: z.string().optional().describe('Nur dieses Projekt'),
        clientId: z.string().optional().describe('Nur dieser Kunde'),
        userId: z.string().optional().describe('Nur dieser Nutzer'),
      },
      annotations: READ_ONLY,
    },
    wrap(
      'time_summary',
      (a: { from: string; to: string; groupBy?: 'project' | 'client' | 'user' | 'month'; projectId?: string; clientId?: string; userId?: string }) => {
        const rangeError = checkRange(a.from, a.to);
        if (rangeError) throw new Error(rangeError);
        const groupBy = a.groupBy ?? 'project';
        const { data } = storage.getTimeEntries(
          { from: a.from, to: a.to, projectId: a.projectId, clientId: a.clientId, userId: a.userId, limit: Number.MAX_SAFE_INTEGER },
          actorId
        );
        const withAmounts = canSeeAmounts();
        type Group = { key: string; name: string; entries: number; minutes: number; billableMinutes: number; amount: number };
        const groups = new Map<string, Group>();
        const keyOf = (e: TimeEntry): [string, string] => {
          switch (groupBy) {
            case 'client':
              return [e.clientId, e.clientName];
            case 'user':
              return [e.userId, e.userName];
            case 'month':
              return [e.date.slice(0, 7), e.date.slice(0, 7)];
            default:
              return [e.projectId, e.projectName];
          }
        };
        const totals = { entries: 0, minutes: 0, billableMinutes: 0, amount: 0 };
        for (const e of data) {
          const [key, name] = keyOf(e);
          const g = groups.get(key) ?? { key, name: name || key, entries: 0, minutes: 0, billableMinutes: 0, amount: 0 };
          const minutes = e.durationMinutes || 0;
          g.entries += 1;
          g.minutes += minutes;
          if (e.isBillable) g.billableMinutes += minutes;
          g.amount += e.calculatedAmount || 0;
          groups.set(key, g);
          totals.entries += 1;
          totals.minutes += minutes;
          if (e.isBillable) totals.billableMinutes += minutes;
          totals.amount += e.calculatedAmount || 0;
        }
        const fmt = (g: { entries: number; minutes: number; billableMinutes: number; amount: number }) => ({
          entries: g.entries,
          totalHours: round2(g.minutes / 60),
          billableHours: round2(g.billableMinutes / 60),
          nonBillableHours: round2((g.minutes - g.billableMinutes) / 60),
          ...(withAmounts ? { amount: round2(g.amount) } : {}),
        });
        const rows = [...groups.values()]
          .sort((x, y) => (groupBy === 'month' ? x.key.localeCompare(y.key) : y.minutes - x.minutes))
          .map((g) => ({ id: g.key, name: g.name, ...fmt(g) }));
        return { period: { from: a.from, to: a.to }, groupBy, totals: fmt(totals), groups: rows };
      }
    )
  );

  // --- list_working_time ----------------------------------------------------
  server.registerTool(
    'list_working_time',
    {
      title: 'Arbeitszeiten auflisten',
      description:
        'Liefert die allgemeine Tagesarbeitszeit (Kommen/Gehen, Pausen, Abwesenheiten wie Urlaub/Krankheit) in einem Zeitraum. ' +
        'Admins sehen alle Nutzer (optional userId-Filter), alle anderen nur eigene Einträge.',
      inputSchema: {
        from: isoDate.describe('Startdatum (inklusive), YYYY-MM-DD'),
        to: isoDate.describe('Enddatum (inklusive), YYYY-MM-DD'),
        userId: z.string().optional().describe('Nutzer-ID (nur für Admins wirksam)'),
      },
      annotations: READ_ONLY,
    },
    wrap('list_working_time', (a: { from: string; to: string; userId?: string }) => {
      const rangeError = checkRange(a.from, a.to);
      if (rangeError) throw new Error(rangeError);
      const list = storage.getWorkingTimeEntries({ from: a.from, to: a.to, userId: a.userId }, actorId);
      const entries = list.map((w) => ({
        id: w.id,
        date: w.date,
        userId: w.userId,
        userName: w.userName ?? null,
        dayType: w.dayType ?? 'REGULAR',
        halfDay: !!w.halfDay,
        startTime: w.startTime || null,
        endTime: w.endTime || null,
        breakMinutes: w.breakMinutes,
        netHours: w.totalNetHoursDecimal ?? round2((w.totalNetMinutes || 0) / 60),
        note: w.note ?? null,
      }));
      const totalNetHours = round2(entries.reduce((s, e) => s + (e.netHours || 0), 0));
      return { count: entries.length, totalNetHours, entries };
    })
  );

  // --- list_forecasts -------------------------------------------------------
  server.registerTool(
    'list_forecasts',
    {
      title: 'Forecast-Planung auflisten',
      description:
        'Liefert geplante Stunden (Forecast) pro Projekt, Nutzer und Monat. Admins sehen alle, Projektmanager ihre Projekte ' +
        'und eigene Planungen, Mitarbeiter nur eigene Planungen. Geplanter Umsatz nur für Admins/Projektmanager, Kosten/Marge nur für Admins.',
      inputSchema: {
        fromMonth: isoMonth.optional().describe('Erster Monat (inklusive), YYYY-MM'),
        toMonth: isoMonth.optional().describe('Letzter Monat (inklusive), YYYY-MM'),
        projectId: z.string().optional().describe('Projekt-ID'),
        userId: z.string().optional().describe('Nutzer-ID'),
      },
      annotations: READ_ONLY,
    },
    wrap('list_forecasts', (a: { fromMonth?: string; toMonth?: string; projectId?: string; userId?: string }) => {
      const info = role();
      const list = storage
        .getForecasts(undefined, a.projectId, actorId)
        .filter(
          (f) =>
            (!a.fromMonth || f.month >= a.fromMonth) &&
            (!a.toMonth || f.month <= a.toMonth) &&
            (!a.userId || f.userId === a.userId)
        )
        .sort((x, y) => x.month.localeCompare(y.month) || x.projectName.localeCompare(y.projectName))
        .map((f) => ({
          id: f.id,
          month: f.month,
          projectId: f.projectId,
          projectName: f.projectName,
          userId: f.userId,
          userName: f.userName,
          plannedHours: f.plannedHours,
          version: f.version,
          ...(!info.isEmployee ? { plannedRevenue: f.plannedRevenue } : {}),
          ...(info.isAdmin ? { plannedCost: f.plannedCost, plannedMargin: f.plannedMargin } : {}),
        }));
      const totalPlannedHours = round2(list.reduce((s, f) => s + (f.plannedHours || 0), 0));
      return { count: list.length, totalPlannedHours, forecasts: list };
    })
  );
}

export const MCP_TOOL_NAMES = [
  'whoami',
  'list_clients',
  'list_projects',
  'list_users',
  'list_time_entries',
  'time_summary',
  'list_working_time',
  'list_forecasts',
] as const;
