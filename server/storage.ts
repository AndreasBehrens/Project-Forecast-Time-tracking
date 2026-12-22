import path from 'path';
import crypto from 'crypto';
import {
  Organization,
  User,
  UserRole,
  UserOrganizationMembership,
  EmployeeJobRole,
  Client,
  Partner,
  Project,
  ProjectType,
  Task,
  TimeEntry,
  WorkingTimeEntry,
  DayType,
  AuditLogEntry,
  ForecastEntry,
  ApiKey,
  ClockifyImportReport,
  ForecastComparisonItem,
  ProjectForecastSummary,
  ForecastAuditHistoryItem,
  EmployeeCapacitySummaryItem,
  MilestoneProgressSummary,
  BillableSummaryReport,
  BillableSummaryTotals,
  BillableProjectSummary,
  BillableUserSummary,
  PeriodLock,
  AuditHashVerificationReport,
  GoBDComplianceCertificate,
  ImportRecord,
  ImportTarget,
  ImportRowStatus,
  ImportDryRunResult,
  ImportBatch,
  ImportBatchView,
  ImportMappings,
  ImportAlias,
  ImportAliasKind,
  MasterDataAnalysis,
  MasterDataRef,
  StoredImportSchema
} from '../src/types.js';
import { getGermanHolidays, getWorkingDaysInRange, GERMAN_STATES, HolidayInfo } from './holidays.js';
import * as prismaStore from './prismaStore.js';
import { DEFAULT_TIME_ZONE, endOfNextMonth, isValidTimeZone, todayInZone, userTimeZone } from '../src/utils/timeZone.js';
import type { AppStateSnapshot } from './prismaStore.js';
import { isMonthKey, monthRange, type ForecastCapacityMap, type ForecastGridCell, type ForecastGridResponse, type ForecastGridRowMeta } from '../src/utils/forecastGrid.js';
import { applySchema, parseCsvObjects, CLOCKIFY_CSV_SCHEMA, BUILTIN_SCHEMAS, detectSchema, headerFingerprint, type ImportSchema, type SchemaRowResult, type SchemaDetection } from './import/schema.js';
import { computeFingerprint, fingerprintOfTimeEntry, fingerprintOfWorkingTime, canUndoImportBatch, IMPORT_UNDO_WINDOW_DAYS } from './import/fingerprint.js';
import { parseDate, parseTime, minutesBetween } from './import/normalizers.js';

/** Heutiges Datum (YYYY-MM-DD) in der angegebenen Zeitzone (Standard: deutsche Zeit) – nicht UTC. */
export function localISODate(d: Date = new Date(), tz: string = DEFAULT_TIME_ZONE): string {
  return todayInZone(tz, d);
}

/**
 * Ordnet jede Planung dem Mandanten ihres Projekts zu. Repariert Planungen, die durch die frühere
 * Automigration (alle "fc-…"-IDs → Testmandant) beim Serverstart falsch verschoben wurden.
 * Planungen ohne bekanntes Projekt bzw. ohne Projekt-Mandant bleiben unverändert.
 * Gibt die Anzahl der korrigierten Planungen zurück.
 */
export function healForecastOrgIds(forecasts: ForecastEntry[], projects: Project[]): number {
  const projectOrg = new Map<string, string | null>();
  projects.forEach(p => {
    if (!p.orgId) return;
    const known = projectOrg.get(p.id);
    // Gleiche Projekt-ID in mehreren Mandanten: nicht eindeutig → nichts verändern.
    projectOrg.set(p.id, known === undefined || known === p.orgId ? p.orgId : null);
  });
  let healed = 0;
  forecasts.forEach(fc => {
    const orgId = projectOrg.get(fc.projectId);
    if (orgId && fc.orgId !== orgId) {
      fc.orgId = orgId;
      healed++;
    }
  });
  return healed;
}

/** Letzter Tag des Folgemonats (YYYY-MM-DD) – Zukunftsgrenze für Buchungen außer Urlaub/Elternzeit. */
export function maxFutureBookingDate(today: string = localISODate()): string {
  return endOfNextMonth(today);
}

/** Eingabe für Dry-Run/Ausführung eines Imports (Zeilen aus /api/import/parse oder CSV-Text). */
export interface ImportInput {
  rows?: Array<Record<string, unknown>>;
  lineNumbers?: number[];
  csv?: string;
  schema?: ImportSchema;
  mappings?: ImportMappings;
  rememberMappings?: boolean;
  fileChecksum?: string;
}

export class StorageService {
  private organizations: Organization[] = [];
  private activeOrgId: string = 'org-insight-arcs-01';
  private users: User[] = [];
  private jobRoles: EmployeeJobRole[] = [];
  private clients: Client[] = [];
  private partners: Partner[] = [];
  private projects: Project[] = [];
  private tasks: Task[] = [];
  private timeEntries: TimeEntry[] = [];
  private workingTimeEntries: WorkingTimeEntry[] = [];
  private auditLogs: AuditLogEntry[] = [];
  private forecasts: ForecastEntry[] = [];
  private apiKeys: ApiKey[] = [];
  private periodLocks: PeriodLock[] = [];
  private importSchemas: StoredImportSchema[] = [];
  private thresholdPercent: number = 20;
  // Legacy JSON storage path, kept only for reference / one-off migration tooling.
  private storageFilePath: string = path.join(process.cwd(), 'data', 'app_storage.json');
  // Serialized write-through persistence to PostgreSQL. Every saveToFile() call
  // enqueues a full-state save onto this chain so writes are applied in order and
  // an error in one save does not break the next.
  private persistChain: Promise<void> = Promise.resolve();

  constructor() {
    this.organizations = [
      {
        id: 'org-insight-arcs-prod',
        name: 'Insight Arcs GmbH (Hauptmandant)',
        code: 'IA-BERLIN',
        defaultHourlyBillingRate: 130,
        defaultHourlyCostRate: 65,
        defaultCurrency: 'EUR',
        stateLocation: 'DE-BE', // Berlin (Hauptsitz)
        locationCity: 'Berlin',
        allowMobileWorkplaces: true, // Mobile Arbeitsplätze für feste Mitarbeiter aktiv
        logoColor: 'emerald',
        createdAt: '2025-01-01T08:00:00.000Z'
      },
      {
        id: 'org-insight-arcs-01',
        name: 'Insight Arcs (Testmandant)',
        code: 'IA-TEST',
        defaultHourlyBillingRate: 130,
        defaultHourlyCostRate: 65,
        defaultCurrency: 'EUR',
        stateLocation: 'DE-BE', // Berlin (Sandbox)
        locationCity: 'Berlin',
        allowMobileWorkplaces: true,
        logoColor: 'emerald',
        createdAt: '2025-01-01T08:00:00.000Z'
      },
      {
        id: 'org-novatech-solutions-02',
        name: 'NovaTech Solutions GmbH',
        code: 'NOV-MUC',
        defaultHourlyBillingRate: 150,
        defaultHourlyCostRate: 75,
        defaultCurrency: 'EUR',
        stateLocation: 'DE-BY', // Bayern (München)
        locationCity: 'München',
        allowMobileWorkplaces: false, // Fixer Standort Bayern
        logoColor: 'blue',
        createdAt: '2025-02-01T08:00:00.000Z'
      },
      {
        id: 'org-helios-consulting-03',
        name: 'Helios Digital Advisory AG',
        code: 'HEL-HAM',
        defaultHourlyBillingRate: 180,
        defaultHourlyCostRate: 90,
        defaultCurrency: 'EUR',
        stateLocation: 'DE-HH', // Hamburg
        locationCity: 'Hamburg',
        allowMobileWorkplaces: true,
        logoColor: 'amber',
        createdAt: '2025-03-01T08:00:00.000Z'
      }
    ];

    this.activeOrgId = 'org-insight-arcs-prod';
    this.seedInitialData();
    // Persistence is now loaded asynchronously from PostgreSQL via
    // initFromDatabase(), which the server awaits before accepting requests.
    // The constructor only prepares the in-memory seed state.
  }

  /**
   * Builds a deep-cloned snapshot of the entire in-memory state. The clone is
   * important because persistence is asynchronous: cloning at enqueue time
   * ensures the persisted data matches the state at the moment saveToFile() was
   * called, even if the in-memory arrays mutate before the async save runs.
   */
  private buildSnapshot(): AppStateSnapshot {
    const raw: AppStateSnapshot = {
      organizations: this.organizations,
      activeOrgId: this.activeOrgId,
      users: this.users,
      jobRoles: this.jobRoles,
      clients: this.clients,
      partners: this.partners,
      projects: this.projects,
      tasks: this.tasks,
      timeEntries: this.timeEntries,
      workingTimeEntries: this.workingTimeEntries,
      auditLogs: this.auditLogs,
      forecasts: this.forecasts,
      apiKeys: this.apiKeys,
      periodLocks: this.periodLocks,
      thresholdPercent: this.thresholdPercent,
      importSchemas: this.importSchemas,
    };
    return JSON.parse(JSON.stringify(raw)) as AppStateSnapshot;
  }

  /**
   * Write-through persistence. Kept synchronous (returns void) so none of the
   * ~90 existing call sites need to change. A deep-cloned snapshot of the
   * current state is enqueued onto persistChain and written to PostgreSQL in
   * order. The method name is retained for backward compatibility with existing
   * call sites and the /api/database/save endpoint.
   */
  public saveToFile(): void {
    const snapshot = this.buildSnapshot();
    this.persistChain = this.persistChain
      .then(() => prismaStore.saveAll(snapshot))
      .catch((err) => {
        console.error('Failed to persist state to PostgreSQL:', err);
      });
  }

  /**
   * Waits for all pending PostgreSQL writes to complete. Used for graceful
   * shutdown so no in-flight persistence is lost when the process exits.
   */
  public async flush(): Promise<void> {
    await this.persistChain;
  }

  /**
   * Loads the entire application state from PostgreSQL at startup.
   * - If the database already contains data, it replaces the seeded in-memory
   *   arrays, runs the automigration / self-healing routine, and persists the
   *   result back.
   * - If the database is empty, it persists the freshly seeded state so the
   *   tables get populated on first run.
   * Returns true when existing data was loaded, false when the DB was empty.
   */
  public async initFromDatabase(): Promise<boolean> {
    const data = await prismaStore.loadAll();
    if (data) {
      this.organizations = data.organizations;
      if (data.activeOrgId) this.activeOrgId = data.activeOrgId;
      if (Array.isArray(data.users)) this.users = data.users;
      if (Array.isArray(data.jobRoles)) this.jobRoles = data.jobRoles;
      if (Array.isArray(data.clients)) this.clients = data.clients;
      if (Array.isArray(data.partners)) this.partners = data.partners;
      if (Array.isArray(data.projects)) this.projects = data.projects;
      if (Array.isArray(data.tasks)) this.tasks = data.tasks;
      if (Array.isArray(data.timeEntries)) this.timeEntries = data.timeEntries;
      if (Array.isArray(data.importSchemas)) this.importSchemas = data.importSchemas;
      if (Array.isArray(data.workingTimeEntries)) this.workingTimeEntries = data.workingTimeEntries;
      if (Array.isArray(data.auditLogs)) this.auditLogs = data.auditLogs;
      if (Array.isArray(data.forecasts)) this.forecasts = data.forecasts;
      if (Array.isArray(data.apiKeys)) this.apiKeys = data.apiKeys;
      if (Array.isArray(data.periodLocks)) this.periodLocks = data.periodLocks;
      if (typeof data.thresholdPercent === 'number') this.thresholdPercent = data.thresholdPercent;

      this.applyAutomigrations();
      this.saveToFile();
      await this.flush();
      return true;
    }

    // Empty database: persist the seeded initial state.
    this.saveToFile();
    await this.flush();
    return false;
  }

  /**
   * Automigration / self-healing routine applied to persisted state on load.
   * This logic is unchanged from the original loadFromFile() implementation and
   * MUST remain behaviorally identical.
   */
  private applyAutomigrations(): void {
          // --- OPTION A AUTOMIGRATION ---
          // 1. Rename org-insight-arcs-01 to Testmandant
          const testOrg = this.organizations.find(o => o.id === 'org-insight-arcs-01');
          if (testOrg) {
            testOrg.name = 'Insight Arcs (Testmandant)';
            testOrg.code = 'IA-TEST';
          }

          // 2. Ensure new clean production tenant exists
          let prodOrg = this.organizations.find(o => o.id === 'org-insight-arcs-prod');
          if (!prodOrg) {
            prodOrg = {
              id: 'org-insight-arcs-prod',
              name: 'Insight Arcs GmbH (Hauptmandant)',
              code: 'IA-BERLIN',
              defaultHourlyBillingRate: 130,
              defaultHourlyCostRate: 65,
              defaultCurrency: 'EUR',
              stateLocation: 'DE-BE',
              locationCity: 'Berlin',
              allowMobileWorkplaces: true,
              logoColor: 'emerald',
              createdAt: '2025-01-01T08:00:00.000Z'
            };
            this.organizations.unshift(prodOrg);
          }

          // 3. Ensure standard job roles exist for org-insight-arcs-prod
          const prodRoles = [
            { id: 'role-prod-jr', orgId: 'org-insight-arcs-prod', name: 'Junior Consultant / Developer', standardBillingRate: 95, standardCostRate: 45, status: 'ACTIVE' as const },
            { id: 'role-prod-mid', orgId: 'org-insight-arcs-prod', name: 'Consultant / Engineer', standardBillingRate: 130, standardCostRate: 65, status: 'ACTIVE' as const },
            { id: 'role-prod-sr', orgId: 'org-insight-arcs-prod', name: 'Senior Consultant / Specialist', standardBillingRate: 165, standardCostRate: 85, status: 'ACTIVE' as const },
            { id: 'role-prod-lead', orgId: 'org-insight-arcs-prod', name: 'Lead Architect / Principal', standardBillingRate: 200, standardCostRate: 105, status: 'ACTIVE' as const }
          ];
          prodRoles.forEach(pr => {
            if (!this.jobRoles.some(r => r.id === pr.id || (r.orgId === 'org-insight-arcs-prod' && r.name === pr.name))) {
              this.jobRoles.push(pr);
            }
          });

          // 4. Ensure u-1 is the sole primary Superadmin user in org-insight-arcs-prod
          // and all other demo employees belong to org-insight-arcs-01 (Testmandant)
          this.users.forEach(u => {
            if (u.id === 'u-1') {
              u.orgId = 'org-insight-arcs-prod';
              u.jobRoleId = 'role-prod-lead';
              if (!u.memberships) u.memberships = [];
              const hasProd = u.memberships.find(m => m.orgId === 'org-insight-arcs-prod');
              if (hasProd) {
                hasProd.isDefault = true;
                hasProd.role = 'SUPERADMIN';
                hasProd.jobRoleId = 'role-prod-lead';
              } else {
                u.memberships.unshift({
                  orgId: 'org-insight-arcs-prod',
                  orgName: 'Insight Arcs GmbH (Hauptmandant)',
                  role: 'SUPERADMIN',
                  employmentType: 'INTERNAL',
                  jobRoleId: 'role-prod-lead',
                  individualBillingRate: 220,
                  individualCostRate: 110,
                  isDefault: true
                });
              }
              const hasTest = u.memberships.find(m => m.orgId === 'org-insight-arcs-01');
              if (hasTest) {
                hasTest.orgName = 'Insight Arcs (Testmandant)';
                hasTest.isDefault = false;
                hasTest.role = 'SUPERADMIN';
              } else {
                u.memberships.push({
                  orgId: 'org-insight-arcs-01',
                  orgName: 'Insight Arcs (Testmandant)',
                  role: 'SUPERADMIN',
                  employmentType: 'INTERNAL',
                  jobRoleId: 'role-lead',
                  individualBillingRate: 220,
                  individualCostRate: 110,
                  isDefault: false
                });
              }
            } else if (['u-2', 'u-3', 'u-4', 'u-5', 'u-6', 'u-7', 'u-8', 'u-9', 'u-10', 'u-11', 'u-12', 'u-13', 'u-14', 'u-15', 'u-16', 'u-17', 'u-18', 'u-19', 'u-20', 'u-21'].includes(u.id)) {
              // Move seeded demo team members strictly to Testmandant
              u.orgId = 'org-insight-arcs-01';
              if (u.jobRoleId && u.jobRoleId.startsWith('role-prod-')) {
                u.jobRoleId = u.jobRoleId.replace('role-prod-', 'role-');
              }
              if (u.memberships) {
                // Remove org-insight-arcs-prod from demo users
                u.memberships = u.memberships.filter(m => m.orgId !== 'org-insight-arcs-prod');
                const testMem = u.memberships.find(m => m.orgId === 'org-insight-arcs-01');
                if (testMem) {
                  testMem.isDefault = true;
                  testMem.orgName = 'Insight Arcs (Testmandant)';
                } else {
                  u.memberships.unshift({
                    orgId: 'org-insight-arcs-01',
                    orgName: 'Insight Arcs (Testmandant)',
                    role: u.role,
                    employmentType: u.employmentType || 'INTERNAL',
                    jobRoleId: u.jobRoleId,
                    individualBillingRate: u.individualBillingRate,
                    individualCostRate: u.individualCostRate,
                    isDefault: true
                  });
                }
              }
            }
          });

          // 5. Move seeded demo clients (c-1..c-5) and partners to Testmandant
          this.clients.forEach(c => {
            if (['c-1', 'c-2', 'c-3', 'c-4', 'c-5'].includes(c.id)) {
              c.orgId = 'org-insight-arcs-01';
            }
          });
          this.partners.forEach(p => {
            if (['partner-1', 'partner-2', 'partner-3'].includes(p.id)) {
              p.orgId = 'org-insight-arcs-01';
            }
          });

          // 6. Move seeded demo projects (p-1..p-5) and timeEntries to Testmandant
          this.projects.forEach(p => {
            if (['p-1', 'p-2', 'p-3', 'p-4', 'p-5'].includes(p.id)) {
              p.orgId = 'org-insight-arcs-01';
            }
          });
          this.timeEntries.forEach(te => {
            if (['te-101', 'te-102', 'te-103', 'te-104', 'te-105'].includes(te.id)) {
              te.orgId = 'org-insight-arcs-01';
            }
          });
          // Früher: jede Planung mit ID "fc-…" wurde in den Testmandanten verschoben. Da saveForecast
          // ebenfalls IDs "fc-<timestamp>" vergibt, landeten echte Planungen nach jedem Neustart im
          // Testmandanten. Jetzt gilt: eine Planung gehört zum Mandanten ihres Projekts
          // (Demo-Planungen hängen an den Demo-Projekten p-1..p-5 und bleiben im Testmandanten).
          const healedForecasts = healForecastOrgIds(this.forecasts, this.projects);
          if (healedForecasts > 0) {
            console.log(`[automigration] ${healedForecasts} Planung(en) dem Mandanten ihres Projekts zugeordnet.`);
          }

          // 7. Default active org to org-insight-arcs-prod (Hauptmandant)
          if (!this.activeOrgId) {
            this.activeOrgId = 'org-insight-arcs-prod';
          }

          // 8. Self-healing ID uniqueness guarantee across all time entries
          const seenTimeEntryIds = new Set<string>();
          this.timeEntries.forEach((te, i) => {
            if (seenTimeEntryIds.has(te.id)) {
              te.id = `te-${Date.now()}-${Math.random().toString(36).substring(2, 9)}-${i}`;
            }
            seenTimeEntryIds.add(te.id);
          });

          // 8b. Gleiches für Arbeitszeit-Einträge: Ältere IDs ('wte-' + Date.now() + Zufall < 1000) konnten bei
          // Massenimporten kollidieren. Doppelte IDs führen dazu, dass Bearbeiten/Löschen den falschen Eintrag trifft.
          const seenWorkingTimeIds = new Set<string>();
          this.workingTimeEntries.forEach((w, i) => {
            if (seenWorkingTimeIds.has(w.id)) {
              const oldId = w.id;
              w.id = `wte-${Date.now()}-${Math.random().toString(36).substring(2, 9)}-${i}`;
              console.warn(`[Automigration] Doppelte Arbeitszeit-ID ${oldId} (${w.userName || w.userId}, ${w.date}) → ${w.id}`);
            }
            seenWorkingTimeIds.add(w.id);
          });

          // 9. Backfill dayType='REGULAR' for existing working time entries (Präzisierung Arbeitszeiterfassung)
          this.workingTimeEntries.forEach(w => {
            if (!w.dayType) {
              w.dayType = 'REGULAR';
            }
            if (w.halfDay === undefined) {
              w.halfDay = false;
            }
          });

  }

  public exportDatabase() {
    return {
      organizations: this.organizations,
      activeOrgId: this.activeOrgId,
      users: this.users,
      jobRoles: this.jobRoles,
      clients: this.clients,
      partners: this.partners,
      projects: this.projects,
      tasks: this.tasks,
      timeEntries: this.timeEntries,
      workingTimeEntries: this.workingTimeEntries,
      auditLogs: this.auditLogs,
      forecasts: this.forecasts,
      apiKeys: this.apiKeys,
      thresholdPercent: this.thresholdPercent,
      exportedAt: new Date().toISOString()
    };
  }

  public importDatabase(data: any): boolean {
    if (data && Array.isArray(data.organizations) && data.organizations.length > 0) {
      this.organizations = data.organizations;
      if (data.activeOrgId) this.activeOrgId = data.activeOrgId;
      if (Array.isArray(data.users)) this.users = data.users;
      if (Array.isArray(data.jobRoles)) this.jobRoles = data.jobRoles;
      if (Array.isArray(data.clients)) this.clients = data.clients;
      if (Array.isArray(data.partners)) this.partners = data.partners;
      if (Array.isArray(data.projects)) this.projects = data.projects;
      if (Array.isArray(data.tasks)) this.tasks = data.tasks;
      if (Array.isArray(data.timeEntries)) {
        const seenImportIds = new Set<string>();
        this.timeEntries = data.timeEntries.map((te: any, i: number) => {
          if (seenImportIds.has(te.id)) {
            te.id = `te-${Date.now()}-${Math.random().toString(36).substring(2, 9)}-${i}`;
          }
          seenImportIds.add(te.id);
          return te;
        });
      }
      if (Array.isArray(data.workingTimeEntries)) this.workingTimeEntries = data.workingTimeEntries;
      if (Array.isArray(data.auditLogs)) this.auditLogs = data.auditLogs;
      if (Array.isArray(data.forecasts)) this.forecasts = data.forecasts;
      if (Array.isArray(data.apiKeys)) this.apiKeys = data.apiKeys;
      if (typeof data.thresholdPercent === 'number') this.thresholdPercent = data.thresholdPercent;
      this.saveToFile();
      return true;
    }
    return false;
  }

  public resetToInitialData(): void {
    this.organizations = [
      {
        id: 'org-insight-arcs-prod',
        name: 'Insight Arcs GmbH (Hauptmandant)',
        code: 'IA-BERLIN',
        defaultHourlyBillingRate: 130,
        defaultHourlyCostRate: 65,
        defaultCurrency: 'EUR',
        stateLocation: 'DE-BE',
        locationCity: 'Berlin',
        allowMobileWorkplaces: true,
        logoColor: 'emerald',
        createdAt: '2025-01-01T08:00:00.000Z'
      },
      {
        id: 'org-insight-arcs-01',
        name: 'Insight Arcs (Testmandant)',
        code: 'IA-TEST',
        defaultHourlyBillingRate: 130,
        defaultHourlyCostRate: 65,
        defaultCurrency: 'EUR',
        stateLocation: 'DE-BE',
        locationCity: 'Berlin',
        allowMobileWorkplaces: true,
        logoColor: 'emerald',
        createdAt: '2025-01-01T08:00:00.000Z'
      },
      {
        id: 'org-novatech-solutions-02',
        name: 'NovaTech Solutions GmbH',
        code: 'NOV-MUC',
        defaultHourlyBillingRate: 150,
        defaultHourlyCostRate: 75,
        defaultCurrency: 'EUR',
        stateLocation: 'DE-BY',
        locationCity: 'München',
        allowMobileWorkplaces: false,
        logoColor: 'blue',
        createdAt: '2025-02-01T08:00:00.000Z'
      },
      {
        id: 'org-helios-consulting-03',
        name: 'Helios Digital Advisory AG',
        code: 'HEL-HAM',
        defaultHourlyBillingRate: 180,
        defaultHourlyCostRate: 90,
        defaultCurrency: 'EUR',
        stateLocation: 'DE-HH',
        locationCity: 'Hamburg',
        allowMobileWorkplaces: true,
        logoColor: 'amber',
        createdAt: '2025-03-01T08:00:00.000Z'
      }
    ];
    this.activeOrgId = 'org-insight-arcs-prod';
    this.seedInitialData();
    this.saveToFile();
  }

  private get organization(): Organization {
    return this.organizations.find(o => o.id === this.activeOrgId) || this.organizations[0];
  }

  private seedInitialData() {
    const orgProd = 'org-insight-arcs-prod';
    const orgTest = 'org-insight-arcs-01';
    const org1 = orgTest; // Kunden, Projekte und Daten gehören zum Testmandanten
    const org2 = 'org-novatech-solutions-02';
    const org3 = 'org-helios-consulting-03';

    // 1. Fachliche Mitarbeiterrollen
    this.jobRoles = [
      // Prod Roles (Hauptmandant)
      { id: 'role-prod-jr', orgId: orgProd, name: 'Junior Consultant / Developer', standardBillingRate: 95, standardCostRate: 45, status: 'ACTIVE' },
      { id: 'role-prod-mid', orgId: orgProd, name: 'Consultant / Engineer', standardBillingRate: 130, standardCostRate: 65, status: 'ACTIVE' },
      { id: 'role-prod-sr', orgId: orgProd, name: 'Senior Consultant / Specialist', standardBillingRate: 165, standardCostRate: 85, status: 'ACTIVE' },
      { id: 'role-prod-lead', orgId: orgProd, name: 'Lead Architect / Principal', standardBillingRate: 200, standardCostRate: 105, status: 'ACTIVE' },

      // Test Org Roles (Testmandant)
      { id: 'role-jr', orgId: orgTest, name: 'Junior Consultant / Developer', standardBillingRate: 95, standardCostRate: 45, status: 'ACTIVE' },
      { id: 'role-mid', orgId: orgTest, name: 'Consultant / Engineer', standardBillingRate: 130, standardCostRate: 65, status: 'ACTIVE' },
      { id: 'role-sr', orgId: orgTest, name: 'Senior Consultant / Specialist', standardBillingRate: 165, standardCostRate: 85, status: 'ACTIVE' },
      { id: 'role-lead', orgId: orgTest, name: 'Lead Architect / Principal', standardBillingRate: 200, standardCostRate: 105, status: 'ACTIVE' },
      
      // Org 2 Job Roles
      { id: 'role-nova-dev', orgId: org2, name: 'Senior Cloud Engineer', standardBillingRate: 155, standardCostRate: 75, status: 'ACTIVE' },
      { id: 'role-nova-pm', orgId: org2, name: 'Agile Delivery Lead', standardBillingRate: 170, standardCostRate: 85, status: 'ACTIVE' },

      // Org 3 Job Roles
      { id: 'role-hel-adv', orgId: org3, name: 'Strategy Advisor', standardBillingRate: 210, standardCostRate: 100, status: 'ACTIVE' },
    ];

    // 2. 20 Users
    const team = [
      { id: 'u-1', name: 'Dr. Andreas Behrens', email: 'andreas.behrens@insightarcs.de', role: 'SUPERADMIN', jobRoleId: 'role-lead', targetH: 40, indBilling: 220, indCost: 110, empType: 'INTERNAL' },
      { id: 'u-2', name: 'Laura Klein', email: 'laura.klein@insightarcs.de', role: 'ADMIN', jobRoleId: 'role-sr', targetH: 40, empType: 'INTERNAL' },
      { id: 'u-3', name: 'Markus Weber', email: 'markus.weber@insightarcs.de', role: 'PROJECT_MANAGER', jobRoleId: 'role-lead', targetH: 40, empType: 'INTERNAL' },
      { id: 'u-4', name: 'Sophie Becker', email: 'sophie.becker@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-sr', targetH: 40, empType: 'INTERNAL' },
      { id: 'u-5', name: 'Tobias Fischer', email: 'tobias.fischer@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-mid', targetH: 40, empType: 'INTERNAL' },
      { id: 'u-6', name: 'Julia Hoffmann', email: 'julia.hoffmann@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-sr', targetH: 32, empType: 'INTERNAL' }, // part time
      { id: 'u-7', name: 'Dennis Wagner', email: 'dennis.wagner@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-mid', targetH: 40, empType: 'INTERNAL' },
      { id: 'u-8', name: 'Elena Meyer', email: 'elena.meyer@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-mid', targetH: 40, empType: 'INTERNAL' },
      { id: 'u-9', name: 'Jan Richter', email: 'jan.richter@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-mid', targetH: 40, empType: 'INTERNAL' },
      { id: 'u-10', name: 'Sarah Koch', email: 'sarah.koch@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-mid', targetH: 40, empType: 'INTERNAL' },
      { 
        id: 'u-11', 
        name: 'Felix Bauer', 
        email: 'felix.bauer@freelance-tech.de', 
        role: 'EMPLOYEE', 
        jobRoleId: 'role-sr', 
        targetH: 40, 
        empType: 'EXTERNAL', 
        externalType: 'FREELANCER',
        company: 'Bauer Cloud Consulting',
        contactPerson: 'Felix Bauer',
        contactPhone: '+49 171 1234567',
        contactEmail: 'felix.bauer@freelance-tech.de',
        billingEmail: 'rechnung@bauer-cloud.de',
        street: 'Kastanienallee 14',
        zip: '10435',
        city: 'Berlin',
        country: 'Deutschland',
        taxId: 'DE345678901'
      },
      { id: 'u-12', name: 'Miriam Wolf', email: 'miriam.wolf@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-mid', targetH: 30, empType: 'INTERNAL' },
      { id: 'u-13', name: 'Patrick Schwarz', email: 'patrick.schwarz@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-jr', targetH: 40, empType: 'INTERNAL' },
      { id: 'u-14', name: 'Hanna Zimmermann', email: 'hanna.zimmermann@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-jr', targetH: 40, empType: 'INTERNAL' },
      { 
        id: 'u-15', 
        name: 'Christian Braun', 
        email: 'c.braun@braun-security.com', 
        role: 'EMPLOYEE', 
        jobRoleId: 'role-sr', 
        targetH: 40, 
        empType: 'EXTERNAL', 
        externalType: 'PARTNER_EMPLOYEE',
        partnerId: 'partner-2',
        partnerName: 'Braun IT-Security Partners GbR',
        company: 'Braun IT-Security Partners GbR',
        contactPerson: 'Christian Braun',
        contactPhone: '+49 89 77889900',
        contactEmail: 'c.braun@braun-security.com',
        billingEmail: 'invoicing@braun-security.com',
        street: 'Maximilianstraße 45',
        zip: '80539',
        city: 'München',
        country: 'Deutschland',
        taxId: 'DE312456789'
      },
      { id: 'u-16', name: 'Lisa Krüger', email: 'lisa.krueger@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-mid', targetH: 40, empType: 'INTERNAL' },
      { 
        id: 'u-17', 
        name: 'David Schmitt', 
        email: 'd.schmitt@devcontractors.eu', 
        role: 'EMPLOYEE', 
        jobRoleId: 'role-mid', 
        targetH: 40, 
        empType: 'EXTERNAL', 
        externalType: 'PARTNER_EMPLOYEE',
        partnerId: 'partner-1',
        partnerName: 'DevContractors EU GmbH',
        company: 'DevContractors EU GmbH',
        contactPerson: 'David Schmitt',
        contactPhone: '+49 30 55443322',
        contactEmail: 'd.schmitt@devcontractors.eu',
        billingEmail: 'rechnung@devcontractors.eu',
        street: 'Friedrichstraße 120',
        zip: '10117',
        city: 'Berlin',
        country: 'Deutschland',
        taxId: 'DE289348123'
      },
      { id: 'u-18', name: 'Anja Frank', email: 'anja.frank@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-mid', targetH: 20, empType: 'INTERNAL' },
      { id: 'u-19', name: 'Stefan Lange', email: 'stefan.lange@insightarcs.de', role: 'EMPLOYEE', jobRoleId: 'role-mid', targetH: 40, empType: 'INTERNAL' },
      { 
        id: 'u-20', 
        name: 'Vanessa Hartmann', 
        email: 'v.hartmann@external-expert.de', 
        role: 'EMPLOYEE', 
        jobRoleId: 'role-jr', 
        targetH: 40, 
        empType: 'EXTERNAL', 
        externalType: 'FREELANCER',
        company: 'Hartmann Consulting & Support',
        contactPerson: 'Vanessa Hartmann',
        contactPhone: '+49 172 9876543',
        contactEmail: 'v.hartmann@external-expert.de',
        billingEmail: 'buchhaltung@hartmann-consulting.de',
        street: 'Sonnenallee 88',
        zip: '12045',
        city: 'Berlin',
        country: 'Deutschland',
        taxId: 'DE398712345'
      },
      { 
        id: 'u-21', 
        name: 'Michael Keller', 
        email: 'm.keller@keller-pm-services.de', 
        role: 'PROJECT_MANAGER', 
        jobRoleId: 'role-sr', 
        targetH: 40, 
        empType: 'EXTERNAL', 
        externalType: 'PARTNER_EMPLOYEE',
        partnerId: 'partner-3',
        partnerName: 'Keller PM Advisory Services',
        company: 'Keller PM Advisory Services',
        contactPerson: 'Michael Keller',
        contactPhone: '+49 40 33221100',
        contactEmail: 'm.keller@keller-pm-services.de',
        billingEmail: 'accounting@keller-pm-services.de',
        street: 'Neuer Wall 18',
        zip: '20354',
        city: 'Hamburg',
        country: 'Deutschland',
        taxId: 'DE298765432'
      },
    ];

    this.users = team.map((t, idx) => {
      const isSuperAdmin = t.id === 'u-1';
      const userOrgId = isSuperAdmin ? orgProd : orgTest;
      const userJobRoleId = isSuperAdmin ? 'role-prod-lead' : (t.jobRoleId || 'role-mid');

      let memberships: UserOrganizationMembership[] = [];

      if (isSuperAdmin) {
        memberships = [
          { orgId: orgProd, orgName: 'Insight Arcs GmbH (Hauptmandant)', role: 'SUPERADMIN', employmentType: 'INTERNAL', jobRoleId: 'role-prod-lead', individualBillingRate: 220, individualCostRate: 110, isDefault: true },
          { orgId: orgTest, orgName: 'Insight Arcs (Testmandant)', role: 'SUPERADMIN', employmentType: 'INTERNAL', jobRoleId: 'role-lead', individualBillingRate: 220, individualCostRate: 110, isDefault: false },
          { orgId: org2, orgName: 'NovaTech Solutions GmbH', role: 'SUPERADMIN', employmentType: 'INTERNAL', individualBillingRate: 240, individualCostRate: 120 },
          { orgId: org3, orgName: 'Helios Digital Advisory AG', role: 'SUPERADMIN', employmentType: 'INTERNAL', individualBillingRate: 260, individualCostRate: 130 }
        ];
      } else {
        memberships = [
          { orgId: orgTest, orgName: 'Insight Arcs (Testmandant)', role: t.role as any, employmentType: (t as any).empType || 'INTERNAL', jobRoleId: t.jobRoleId, individualBillingRate: (t as any).indBilling, individualCostRate: (t as any).indCost, isDefault: true }
        ];

        if (t.id === 'u-2' || t.id === 'u-3') {
          memberships.push(
            { orgId: org2, orgName: 'NovaTech Solutions GmbH', role: 'PROJECT_MANAGER', employmentType: 'INTERNAL', jobRoleId: 'role-nova-pm', individualBillingRate: 180, individualCostRate: 90 }
          );
        } else if (t.id === 'u-5' || t.id === 'u-8') {
          memberships.push(
            { orgId: org2, orgName: 'NovaTech Solutions GmbH', role: 'EMPLOYEE', employmentType: 'INTERNAL', jobRoleId: 'role-nova-dev', individualBillingRate: 160, individualCostRate: 80 },
            { orgId: org3, orgName: 'Helios Digital Advisory AG', role: 'EMPLOYEE', employmentType: 'EXTERNAL', individualBillingRate: 190, individualCostRate: 95 }
          );
        }
      }

      return {
        id: t.id,
        orgId: userOrgId,
        name: t.name,
        email: t.email,
        role: t.role as any,
        employmentType: ((t as any).empType || 'INTERNAL') as any,
        companyName: (t as any).company,
        partnerId: (t as any).partnerId,
        partnerName: (t as any).partnerName,
        externalType: (t as any).externalType,
        contactPerson: (t as any).contactPerson,
        contactPhone: (t as any).contactPhone,
        contactEmail: (t as any).contactEmail,
        billingEmail: (t as any).billingEmail,
        street: (t as any).street,
        zip: (t as any).zip,
        city: (t as any).city,
        country: (t as any).country,
        taxId: (t as any).taxId,
        jobRoleId: userJobRoleId,
        individualBillingRate: (t as any).indBilling,
        individualCostRate: (t as any).indCost,
        weeklyTargetHours: t.targetH,
        dailyTargetHours: t.targetH / 5,
        workDays: [1, 2, 3, 4, 5],
        holidayCalendar: 'DE-BE',
        language: idx % 3 === 2 ? 'en' : 'de',
        status: 'ACTIVE',
        memberships,
        createdAt: '2025-01-01T09:00:00.000Z'
      };
    });

    const orgId = orgTest;

    // 2.5 Partners
    this.partners = [
      {
        id: 'partner-1',
        orgId: org1,
        name: 'DevContractors EU GmbH',
        partnerNumber: 'PART-001',
        contactPerson: 'David Schmitt',
        contactPhone: '+49 30 55443322',
        contactEmail: 'd.schmitt@devcontractors.eu',
        billingEmail: 'rechnung@devcontractors.eu',
        street: 'Friedrichstraße 120',
        zip: '10117',
        city: 'Berlin',
        country: 'Deutschland',
        phone: '+49 30 55443300',
        website: 'https://devcontractors.eu',
        taxId: 'DE289348123',
        defaultHourlyRate: 95.00,
        notes: 'Full-Stack Entwicklung und Cloud Infrastruktur Partner.',
        status: 'ACTIVE',
        createdAt: '2025-01-05T08:00:00Z'
      },
      {
        id: 'partner-2',
        orgId: org1,
        name: 'Braun IT-Security Partners GbR',
        partnerNumber: 'PART-002',
        contactPerson: 'Christian Braun',
        contactPhone: '+49 89 77889900',
        contactEmail: 'c.braun@braun-security.com',
        billingEmail: 'invoicing@braun-security.com',
        street: 'Maximilianstraße 45',
        zip: '80539',
        city: 'München',
        country: 'Deutschland',
        phone: '+49 89 77889901',
        website: 'https://braun-security.com',
        taxId: 'DE312456789',
        defaultHourlyRate: 110.00,
        notes: 'Spezialisten für IT-Sicherheitsaudits, Penetrationstests und DSGVO-Audits.',
        status: 'ACTIVE',
        createdAt: '2025-01-08T09:00:00Z'
      },
      {
        id: 'partner-3',
        orgId: org1,
        name: 'Keller PM Advisory Services',
        partnerNumber: 'PART-003',
        contactPerson: 'Michael Keller',
        contactPhone: '+49 40 33221100',
        contactEmail: 'm.keller@keller-pm-services.de',
        billingEmail: 'accounting@keller-pm-services.de',
        street: 'Neuer Wall 18',
        zip: '20354',
        city: 'Hamburg',
        country: 'Deutschland',
        phone: '+49 40 33221101',
        website: 'https://keller-pm-services.de',
        taxId: 'DE298765432',
        defaultHourlyRate: 125.00,
        notes: 'Agile Projektbegleitung, Scrum Master und Program-Management.',
        status: 'ACTIVE',
        createdAt: '2025-01-10T10:00:00Z'
      },
      {
        id: 'partner-nov-1',
        orgId: org2,
        name: 'Alpine Code Crafters GmbH',
        partnerNumber: 'NOV-PART-01',
        contactPerson: 'Florian Huber',
        contactPhone: '+49 89 12345678',
        contactEmail: 'florian@alpinecode.de',
        billingEmail: 'billing@alpinecode.de',
        street: 'Leopoldstraße 88',
        zip: '80802',
        city: 'München',
        country: 'Deutschland',
        taxId: 'DE388291029',
        defaultHourlyRate: 105.00,
        status: 'ACTIVE',
        createdAt: '2025-02-05T09:00:00Z'
      }
    ];

    // 3. Clients
    this.clients = [
      // Org Test (Insight Arcs Testmandant) Clients
      { id: 'c-1', orgId: orgTest, name: 'MedTech Solutions AG', clientNumber: 'KND-1001', contactPerson: 'Dr. Michael Hansen', email: 'hansen@medtech-sol.de', status: 'ACTIVE', createdAt: '2025-01-10T10:00:00Z' },
      { id: 'c-2', orgId: orgTest, name: 'FinSecure Bank SE', clientNumber: 'KND-1002', contactPerson: 'Claudia von Berg', email: 'c.berg@finsecure.de', status: 'ACTIVE', createdAt: '2025-01-12T11:00:00Z' },
      { id: 'c-3', orgId: orgTest, name: 'LogiChain Mobility GmbH', clientNumber: 'KND-1003', contactPerson: 'Ralf Richter', email: 'r.richter@logichain.com', status: 'ACTIVE', createdAt: '2025-01-15T09:30:00Z' },
      { id: 'c-4', orgId: orgTest, name: 'GreenEnergy Systems AG', clientNumber: 'KND-1004', contactPerson: 'Sarah Vogt', email: 'vogt@greenenergy.de', status: 'ACTIVE', createdAt: '2025-02-01T08:00:00Z' },
      { id: 'c-5', orgId: orgTest, name: 'Insight Arcs (Intern)', clientNumber: 'INT-0001', contactPerson: 'Internal Operations', email: 'ops@insightarcs.de', status: 'ACTIVE', createdAt: '2025-01-01T08:00:00Z' },

      // Org 2 (NovaTech Solutions) Clients
      { id: 'c-nov-1', orgId: org2, name: 'Bavaria Automotive Group', clientNumber: 'NOV-KND-01', contactPerson: 'Maximilian Huber', email: 'm.huber@bavaria-auto.de', status: 'ACTIVE', createdAt: '2025-02-05T09:00:00Z' },
      { id: 'c-nov-2', orgId: org2, name: 'Munich Quantum Labs', clientNumber: 'NOV-KND-02', contactPerson: 'Prof. Dr. Clara Eder', email: 'eder@quantum-muc.de', status: 'ACTIVE', createdAt: '2025-02-10T10:00:00Z' },

      // Org 3 (Helios Digital Advisory) Clients
      { id: 'c-hel-1', orgId: org3, name: 'Hanseatic Port Logistics AG', clientNumber: 'HEL-KND-01', contactPerson: 'Thorsten Jensen', email: 'jensen@hanse-port.de', status: 'ACTIVE', createdAt: '2025-03-05T09:00:00Z' },
    ];

    // 4. Projects with Project Managers and Team Allocations
    this.projects = [
      {
        id: 'p-1',
        orgId: orgTest,
        clientId: 'c-1',
        clientName: 'MedTech Solutions AG',
        name: 'AI-Clinical-Workflow Assistant',
        projectNumber: 'PRJ-2025-01',
        projectType: 'CUSTOMER_PROJECT',
        isBillableDefault: true,
        projectManagerId: 'u-2',
        projectManagerName: 'Laura Klein',
        managerUserIds: ['u-2'],
        billingModel: 'TIME_AND_MATERIAL',
        budgetHours: 250,
        status: 'ACTIVE',
        requireApproval: true,
        requiredFields: { description: true, task: true, breaks: false },
        restrictToAssignedMembers: true,
        assignedUserIds: ['u-1', 'u-2', 'u-4', 'u-5', 'u-6'],
        allowPmViewCosts: true,
        memberRates: [
          { id: 'pmr-1', projectId: 'p-1', userId: 'u-1', hourlyBillingRate: 230, hourlyCostRate: 110 },
          { id: 'pmr-2', projectId: 'p-1', userId: 'u-2', hourlyBillingRate: 175, hourlyCostRate: 85 }
        ],
        createdAt: '2025-01-15T09:00:00Z'
      },
      {
        id: 'p-2',
        orgId: orgTest,
        clientId: 'c-2',
        clientName: 'FinSecure Bank SE',
        name: 'Banking Core Cloud Migration',
        projectNumber: 'PRJ-2025-02',
        projectType: 'CUSTOMER_PROJECT',
        isBillableDefault: true,
        projectManagerId: 'u-3',
        projectManagerName: 'Markus Weber',
        managerUserIds: ['u-3'],
        billingModel: 'FIXED_PRICE',
        totalFixedPrice: 85000,
        budgetHours: 500,
        status: 'ACTIVE',
        requireApproval: true,
        requiredFields: { description: true, task: true, breaks: true },
        restrictToAssignedMembers: true,
        assignedUserIds: ['u-1', 'u-3', 'u-7', 'u-8', 'u-9', 'u-10'],
        allowPmViewCosts: false,
        memberRates: [],
        fixedPriceAllocations: [
          { id: 'fpa-1', projectId: 'p-2', title: 'Phase 1: Architektur & PoC', amount: 25000, targetDate: '2025-03-31', status: 'PAID' },
          { id: 'fpa-2', projectId: 'p-2', title: 'Phase 2: Core Microservices', amount: 35000, targetDate: '2025-07-31', status: 'INVOICED' },
          { id: 'fpa-3', projectId: 'p-2', title: 'Phase 3: Rollout & Cutover', amount: 25000, targetDate: '2025-11-30', status: 'PLANNED' },
        ],
        createdAt: '2025-01-20T10:00:00Z'
      },
      {
        id: 'p-3',
        orgId: orgTest,
        clientId: 'c-3',
        clientName: 'LogiChain Mobility GmbH',
        name: 'Fleet Telematics Cloud Hub',
        projectNumber: 'PRJ-2025-03',
        projectType: 'CUSTOMER_PROJECT',
        isBillableDefault: true,
        projectManagerId: 'u-2',
        projectManagerName: 'Laura Klein',
        managerUserIds: ['u-2'],
        billingModel: 'TIME_AND_MATERIAL',
        budgetHours: 320,
        status: 'ACTIVE',
        requireApproval: false,
        requiredFields: { description: true, task: false, breaks: false },
        restrictToAssignedMembers: true,
        assignedUserIds: ['u-1', 'u-2', 'u-4', 'u-11', 'u-12', 'u-13'],
        allowPmViewCosts: true,
        memberRates: [],
        createdAt: '2025-02-01T14:00:00Z'
      },
      {
        id: 'p-4',
        orgId: orgTest,
        clientId: 'c-4',
        clientName: 'GreenEnergy Systems AG',
        name: 'Solar Yield Forecast Engine',
        projectNumber: 'PRJ-2025-04',
        projectType: 'CUSTOMER_PROJECT',
        isBillableDefault: true,
        projectManagerId: 'u-21',
        projectManagerName: 'Michael Keller',
        managerUserIds: ['u-21'],
        billingModel: 'TIME_AND_MATERIAL',
        budgetHours: 200,
        status: 'ACTIVE',
        requireApproval: true,
        requiredFields: { description: true, task: true, breaks: false },
        restrictToAssignedMembers: true,
        assignedUserIds: ['u-1', 'u-21', 'u-5', 'u-13', 'u-14', 'u-15'],
        allowPmViewCosts: true,
        memberRates: [],
        createdAt: '2025-03-01T08:00:00Z'
      },
      {
        id: 'p-5',
        orgId: orgTest,
        clientId: 'c-5',
        clientName: 'Insight Arcs (Intern)',
        name: 'Allgemeine Verwaltung & Weiterbildung',
        projectNumber: 'INT-ADM-01',
        projectType: 'INTERNAL_PROJECT',
        isBillableDefault: false,
        allowInternalRebilling: true,
        projectManagerId: 'u-1',
        projectManagerName: 'Dr. Andreas Behrens',
        managerUserIds: ['u-1'],
        billingModel: 'TIME_AND_MATERIAL',
        status: 'ACTIVE',
        requireApproval: false,
        requiredFields: { description: false, task: false, breaks: false },
        restrictToAssignedMembers: false,
        assignedUserIds: [],
        allowPmViewCosts: true,
        memberRates: [],
        createdAt: '2025-01-01T08:00:00Z'
      },

      // Org 2 (NovaTech) Projects
      {
        id: 'p-nov-1',
        orgId: org2,
        clientId: 'c-nov-1',
        clientName: 'Bavaria Automotive Group',
        name: 'Autonomous Driving Sensor Data Ingestion',
        projectNumber: 'NOV-2025-01',
        projectType: 'CUSTOMER_PROJECT',
        isBillableDefault: true,
        projectManagerId: 'u-2',
        projectManagerName: 'Laura Klein',
        managerUserIds: ['u-2'],
        billingModel: 'TIME_AND_MATERIAL',
        budgetHours: 400,
        status: 'ACTIVE',
        requireApproval: true,
        requiredFields: { description: true, task: true, breaks: false },
        restrictToAssignedMembers: true,
        assignedUserIds: ['u-1', 'u-2', 'u-5'],
        memberRates: [
          { id: 'pmr-nov-1', projectId: 'p-nov-1', userId: 'u-1', hourlyBillingRate: 240, hourlyCostRate: 120 }
        ],
        createdAt: '2025-02-15T08:00:00Z'
      },

      // Org 3 (Helios) Projects
      {
        id: 'p-hel-1',
        orgId: org3,
        clientId: 'c-hel-1',
        clientName: 'Hanseatic Port Logistics AG',
        name: 'Digital Port Twin Strategy & Roadmap',
        projectNumber: 'HEL-2025-01',
        projectType: 'CUSTOMER_PROJECT',
        isBillableDefault: true,
        projectManagerId: 'u-3',
        projectManagerName: 'Markus Weber',
        managerUserIds: ['u-3'],
        billingModel: 'FIXED_PRICE',
        totalFixedPrice: 120000,
        budgetHours: 600,
        status: 'ACTIVE',
        requireApproval: true,
        requiredFields: { description: true, task: true, breaks: false },
        restrictToAssignedMembers: true,
        assignedUserIds: ['u-1', 'u-3', 'u-8'],
        memberRates: [],
        createdAt: '2025-03-10T08:00:00Z'
      }
    ];

    // 5. Tasks
    this.tasks = [
      { id: 't-1', projectId: 'p-1', name: 'Architektur & Schnittstellen-Design', isBillableDefault: true, budgetHours: 60, status: 'ACTIVE' },
      { id: 't-2', projectId: 'p-1', name: 'LLM Prompt-Engineering & Test', isBillableDefault: true, budgetHours: 100, status: 'ACTIVE' },
      { id: 't-3', projectId: 'p-1', name: 'Backend Integration & Security Audit', isBillableDefault: true, budgetHours: 90, status: 'ACTIVE' },
      { id: 't-4', projectId: 'p-2', name: 'Legacy Code Analyse', isBillableDefault: true, budgetHours: 80, status: 'ACTIVE' },
      { id: 't-5', projectId: 'p-2', name: 'Cloud Native Refactoring', isBillableDefault: true, budgetHours: 280, status: 'ACTIVE' },
      { id: 't-6', projectId: 'p-2', name: 'E2E Testing & Performance-Validierung', isBillableDefault: true, budgetHours: 140, status: 'ACTIVE' },
      { id: 't-7', projectId: 'p-3', name: 'Kafka Data Streaming Pipeline', isBillableDefault: true, budgetHours: 160, status: 'ACTIVE' },
      { id: 't-8', projectId: 'p-3', name: 'Frontend Telematics Dashboard', isBillableDefault: true, budgetHours: 160, status: 'ACTIVE' },
      { id: 't-9', projectId: 'p-4', name: 'Wetterdaten-Konnektor & Ingestion', isBillableDefault: true, budgetHours: 70, status: 'ACTIVE' },
      { id: 't-10', projectId: 'p-4', name: 'ML-Modelltraining & Validierung', isBillableDefault: true, budgetHours: 130, status: 'ACTIVE' },
      { id: 't-11', projectId: 'p-5', name: 'Interne Teambesprechung & Standup', isBillableDefault: false, status: 'ACTIVE' },
      { id: 't-12', projectId: 'p-5', name: 'Zertifizierung & Schulung', isBillableDefault: false, status: 'ACTIVE' },

      // Org 2 Tasks
      { id: 't-nov-1', projectId: 'p-nov-1', name: 'Sensor Telemetrie Architektur', isBillableDefault: true, budgetHours: 80, status: 'ACTIVE' },
      { id: 't-nov-2', projectId: 'p-nov-1', name: 'Edge Gateway Protokolle', isBillableDefault: true, budgetHours: 120, status: 'ACTIVE' },

      // Org 3 Tasks
      { id: 't-hel-1', projectId: 'p-hel-1', name: 'Strategie-Workshop & Stakeholder-Interviews', isBillableDefault: true, budgetHours: 150, status: 'ACTIVE' },
    ];

    // 6. Time Entries (Sample 2025 and 2026 data)
    this.timeEntries = [
      {
        id: 'te-101',
        orgId,
        userId: 'u-1',
        userName: 'Dr. Andreas Behrens',
        projectId: 'p-1',
        projectName: 'AI-Clinical-Workflow Assistant',
        clientId: 'c-1',
        clientName: 'MedTech Solutions AG',
        taskId: 't-1',
        taskName: 'Architektur & Schnittstellen-Design',
        date: '2026-08-11',
        startTime: '09:00',
        endTime: '12:30',
        durationMinutes: 210,
        durationHoursDecimal: 3.5,
        breakMinutes: 0,
        description: 'FHIR API Datenfluss und Verschlüsselungsarchitektur definiert',
        isBillable: true,
        hourlyBillingRate: 230,
        calculatedAmount: 805,
        hourlyCostRate: 110,
        calculatedCost: 385,
        currency: 'EUR',
        approvalStatus: 'APPROVED',
        approvedBy: 'u-1',
        approvedAt: '2026-08-11T17:00:00Z',
        isFavorite: true,
        createdAt: '2026-08-11T12:30:00Z',
        updatedAt: '2026-08-11T17:00:00Z'
      },
      {
        id: 'te-102',
        orgId,
        userId: 'u-2',
        userName: 'Laura Klein',
        projectId: 'p-1',
        projectName: 'AI-Clinical-Workflow Assistant',
        clientId: 'c-1',
        clientName: 'MedTech Solutions AG',
        taskId: 't-2',
        taskName: 'LLM Prompt-Engineering & Test',
        date: '2026-08-12',
        startTime: '08:30',
        endTime: '13:30',
        durationMinutes: 300,
        durationHoursDecimal: 5.0,
        breakMinutes: 30,
        description: 'Evaluation von medizinischen Klassifikations-Prompts und Grounding',
        isBillable: true,
        hourlyBillingRate: 175,
        calculatedAmount: 875,
        hourlyCostRate: 85,
        calculatedCost: 425,
        currency: 'EUR',
        approvalStatus: 'APPROVED',
        approvedBy: 'u-1',
        approvedAt: '2026-08-12T18:00:00Z',
        isFavorite: true,
        createdAt: '2026-08-12T13:30:00Z',
        updatedAt: '2026-08-12T18:00:00Z'
      },
      {
        id: 'te-103',
        orgId,
        userId: 'u-3',
        userName: 'Markus Weber',
        projectId: 'p-2',
        projectName: 'Banking Core Cloud Migration',
        clientId: 'c-2',
        clientName: 'FinSecure Bank SE',
        taskId: 't-5',
        taskName: 'Cloud Native Refactoring',
        date: '2026-08-13',
        startTime: '09:00',
        endTime: '17:00',
        durationMinutes: 450,
        durationHoursDecimal: 7.5,
        breakMinutes: 30,
        description: 'Account Ledger Service auf Kubernetes migriert und Lasttests aufgesetzt',
        isBillable: true,
        hourlyBillingRate: 200,
        calculatedAmount: 1500,
        hourlyCostRate: 105,
        calculatedCost: 787.5,
        currency: 'EUR',
        approvalStatus: 'SUBMITTED',
        isFavorite: false,
        createdAt: '2026-08-13T17:00:00Z',
        updatedAt: '2026-08-13T17:00:00Z'
      },
      {
        id: 'te-104',
        orgId,
        userId: 'u-5',
        userName: 'Tobias Fischer',
        projectId: 'p-3',
        projectName: 'Fleet Telematics Cloud Hub',
        clientId: 'c-3',
        clientName: 'LogiChain Mobility GmbH',
        taskId: 't-7',
        taskName: 'Kafka Data Streaming Pipeline',
        date: '2026-08-14',
        startTime: '08:00',
        endTime: '12:00',
        durationMinutes: 240,
        durationHoursDecimal: 4.0,
        breakMinutes: 0,
        description: 'GPS Ingestion Consumer Fehlerbehandlung und Dead Letter Queue',
        isBillable: true,
        hourlyBillingRate: 130,
        calculatedAmount: 520,
        hourlyCostRate: 65,
        calculatedCost: 260,
        currency: 'EUR',
        approvalStatus: 'DRAFT',
        isFavorite: true,
        createdAt: '2026-08-14T12:00:00Z',
        updatedAt: '2026-08-14T12:00:00Z'
      },
      {
        id: 'te-105',
        orgId,
        userId: 'u-1',
        userName: 'Dr. Andreas Behrens',
        projectId: 'p-5',
        projectName: 'Allgemeine Verwaltung & Weiterbildung',
        clientId: 'c-5',
        clientName: 'Insight Arcs (Intern)',
        taskId: 't-11',
        taskName: 'Interne Teambesprechung & Standup',
        date: '2026-08-14',
        startTime: '13:00',
        endTime: '14:30',
        durationMinutes: 90,
        durationHoursDecimal: 1.5,
        breakMinutes: 0,
        description: 'Wöchentliches All-Hands Meeting und Projektstatusberichte',
        isBillable: false,
        hourlyBillingRate: 0,
        calculatedAmount: 0,
        hourlyCostRate: 110,
        calculatedCost: 165,
        currency: 'EUR',
        approvalStatus: 'APPROVED',
        createdAt: '2026-08-14T14:30:00Z',
        updatedAt: '2026-08-14T14:30:00Z'
      }
    ];

    // 7. Working Time Entries (Allgemeine Tagesarbeitszeit)
    this.workingTimeEntries = [
      {
        id: 'wte-1',
        orgId,
        userId: 'u-1',
        userName: 'Dr. Andreas Behrens',
        date: '2026-08-11',
        startTime: '08:45',
        endTime: '17:30',
        breakMinutes: 45,
        totalGrossMinutes: 525,
        totalNetMinutes: 480,
        totalNetHoursDecimal: 8.0,
        note: 'Büro München',
        createdAt: '2026-08-11T17:30:00Z',
        updatedAt: '2026-08-11T17:30:00Z'
      },
      {
        id: 'wte-2',
        orgId,
        userId: 'u-1',
        userName: 'Dr. Andreas Behrens',
        date: '2026-08-12',
        startTime: '08:30',
        endTime: '17:30',
        breakMinutes: 60,
        totalGrossMinutes: 540,
        totalNetMinutes: 480,
        totalNetHoursDecimal: 8.0,
        note: 'Home Office',
        createdAt: '2026-08-12T17:30:00Z',
        updatedAt: '2026-08-12T17:30:00Z'
      },
      {
        id: 'wte-3',
        orgId,
        userId: 'u-1',
        userName: 'Dr. Andreas Behrens',
        date: '2026-08-14',
        startTime: '08:15',
        endTime: '16:45',
        breakMinutes: 30,
        totalGrossMinutes: 510,
        totalNetMinutes: 480,
        totalNetHoursDecimal: 8.0,
        note: 'Büro München',
        createdAt: '2026-08-14T16:45:00Z',
        updatedAt: '2026-08-14T16:45:00Z'
      },
      {
        id: 'wte-4',
        orgId,
        userId: 'u-2',
        userName: 'Laura Klein',
        date: '2026-08-12',
        startTime: '08:15',
        endTime: '17:00',
        breakMinutes: 45,
        totalGrossMinutes: 525,
        totalNetMinutes: 480,
        totalNetHoursDecimal: 8.0,
        createdAt: '2026-08-12T17:00:00Z',
        updatedAt: '2026-08-12T17:00:00Z'
      }
    ];

    // 8. Forecast Entries (Q3 and Q4 2026 for comprehensive monthly/quarterly aggregated forecasting)
    this.forecasts = [
      // Project 1: AI-Clinical-Workflow Assistant (T&M) - Jul, Aug, Sep (Q3) & Q4
      {
        id: 'fc-p1-jul-u1',
        orgId,
        projectId: 'p-1',
        projectName: 'AI-Clinical-Workflow Assistant',
        userId: 'u-1',
        userName: 'Dr. Andreas Behrens',
        month: '2026-07',
        plannedHours: 45,
        appliedBillingRate: 230,
        appliedCostRate: 110,
        plannedRevenue: 10350,
        plannedCost: 4950,
        plannedMargin: 5400,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-07-01T08:00:00Z'
      },
      {
        id: 'fc-p1-jul-u2',
        orgId,
        projectId: 'p-1',
        projectName: 'AI-Clinical-Workflow Assistant',
        userId: 'u-2',
        userName: 'Laura Klein',
        month: '2026-07',
        plannedHours: 55,
        appliedBillingRate: 175,
        appliedCostRate: 85,
        plannedRevenue: 9625,
        plannedCost: 4675,
        plannedMargin: 4950,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-07-01T08:00:00Z'
      },
      {
        id: 'fc-1',
        orgId,
        projectId: 'p-1',
        projectName: 'AI-Clinical-Workflow Assistant',
        userId: 'u-1',
        userName: 'Dr. Andreas Behrens',
        month: '2026-08',
        plannedHours: 40,
        appliedBillingRate: 230,
        appliedCostRate: 110,
        plannedRevenue: 9200,
        plannedCost: 4400,
        plannedMargin: 4800,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-2',
        orgId,
        projectId: 'p-1',
        projectName: 'AI-Clinical-Workflow Assistant',
        userId: 'u-2',
        userName: 'Laura Klein',
        month: '2026-08',
        plannedHours: 60,
        appliedBillingRate: 175,
        appliedCostRate: 85,
        plannedRevenue: 10500,
        plannedCost: 5100,
        plannedMargin: 5400,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p1-aug-u4',
        orgId,
        projectId: 'p-1',
        projectName: 'AI-Clinical-Workflow Assistant',
        userId: 'u-4',
        userName: 'Sophie Becker',
        month: '2026-08',
        plannedHours: 35,
        appliedBillingRate: 165,
        appliedCostRate: 85,
        plannedRevenue: 5775,
        plannedCost: 2975,
        plannedMargin: 2800,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p1-sep-u1',
        orgId,
        projectId: 'p-1',
        projectName: 'AI-Clinical-Workflow Assistant',
        userId: 'u-1',
        userName: 'Dr. Andreas Behrens',
        month: '2026-09',
        plannedHours: 40,
        appliedBillingRate: 230,
        appliedCostRate: 110,
        plannedRevenue: 9200,
        plannedCost: 4400,
        plannedMargin: 4800,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p1-sep-u2',
        orgId,
        projectId: 'p-1',
        projectName: 'AI-Clinical-Workflow Assistant',
        userId: 'u-2',
        userName: 'Laura Klein',
        month: '2026-09',
        plannedHours: 60,
        appliedBillingRate: 175,
        appliedCostRate: 85,
        plannedRevenue: 10500,
        plannedCost: 5100,
        plannedMargin: 5400,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p1-oct-u1',
        orgId,
        projectId: 'p-1',
        projectName: 'AI-Clinical-Workflow Assistant',
        userId: 'u-1',
        userName: 'Dr. Andreas Behrens',
        month: '2026-10',
        plannedHours: 45,
        appliedBillingRate: 230,
        appliedCostRate: 110,
        plannedRevenue: 10350,
        plannedCost: 4950,
        plannedMargin: 5400,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },

      // Project 2: Banking Core Cloud Migration (Festpreis 85.000 €) - Markus Weber & Team
      {
        id: 'fc-p2-jul-u3',
        orgId,
        projectId: 'p-2',
        projectName: 'Banking Core Cloud Migration',
        userId: 'u-3',
        userName: 'Markus Weber',
        month: '2026-07',
        plannedHours: 75,
        appliedBillingRate: 200,
        appliedCostRate: 105,
        plannedRevenue: 15000,
        plannedCost: 7875,
        plannedMargin: 7125,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-07-01T08:00:00Z'
      },
      {
        id: 'fc-3',
        orgId,
        projectId: 'p-2',
        projectName: 'Banking Core Cloud Migration',
        userId: 'u-3',
        userName: 'Markus Weber',
        month: '2026-08',
        plannedHours: 80,
        appliedBillingRate: 200,
        appliedCostRate: 105,
        plannedRevenue: 16000,
        plannedCost: 8400,
        plannedMargin: 7600,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p2-aug-u7',
        orgId,
        projectId: 'p-2',
        projectName: 'Banking Core Cloud Migration',
        userId: 'u-7',
        userName: 'Dennis Wagner',
        month: '2026-08',
        plannedHours: 60,
        appliedBillingRate: 130,
        appliedCostRate: 65,
        plannedRevenue: 7800,
        plannedCost: 3900,
        plannedMargin: 3900,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p2-sep-u3',
        orgId,
        projectId: 'p-2',
        projectName: 'Banking Core Cloud Migration',
        userId: 'u-3',
        userName: 'Markus Weber',
        month: '2026-09',
        plannedHours: 80,
        appliedBillingRate: 200,
        appliedCostRate: 105,
        plannedRevenue: 16000,
        plannedCost: 8400,
        plannedMargin: 7600,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p2-oct-u3',
        orgId,
        projectId: 'p-2',
        projectName: 'Banking Core Cloud Migration',
        userId: 'u-3',
        userName: 'Markus Weber',
        month: '2026-10',
        plannedHours: 70,
        appliedBillingRate: 200,
        appliedCostRate: 105,
        plannedRevenue: 14000,
        plannedCost: 7350,
        plannedMargin: 6650,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },

      // Project 3: Fleet Telematics Cloud Hub (T&M) - Tobias Fischer
      {
        id: 'fc-p3-jul-u5',
        orgId,
        projectId: 'p-3',
        projectName: 'Fleet Telematics Cloud Hub',
        userId: 'u-5',
        userName: 'Tobias Fischer',
        month: '2026-07',
        plannedHours: 45,
        appliedBillingRate: 130,
        appliedCostRate: 65,
        plannedRevenue: 5850,
        plannedCost: 2925,
        plannedMargin: 2925,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-07-01T08:00:00Z'
      },
      {
        id: 'fc-4',
        orgId,
        projectId: 'p-3',
        projectName: 'Fleet Telematics Cloud Hub',
        userId: 'u-5',
        userName: 'Tobias Fischer',
        month: '2026-08',
        plannedHours: 50,
        appliedBillingRate: 130,
        appliedCostRate: 65,
        plannedRevenue: 6500,
        plannedCost: 3250,
        plannedMargin: 3250,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p3-sep-u5',
        orgId,
        projectId: 'p-3',
        projectName: 'Fleet Telematics Cloud Hub',
        userId: 'u-5',
        userName: 'Tobias Fischer',
        month: '2026-09',
        plannedHours: 50,
        appliedBillingRate: 130,
        appliedCostRate: 65,
        plannedRevenue: 6500,
        plannedCost: 3250,
        plannedMargin: 3250,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p3-oct-u5',
        orgId,
        projectId: 'p-3',
        projectName: 'Fleet Telematics Cloud Hub',
        userId: 'u-5',
        userName: 'Tobias Fischer',
        month: '2026-10',
        plannedHours: 50,
        appliedBillingRate: 130,
        appliedCostRate: 65,
        plannedRevenue: 6500,
        plannedCost: 3250,
        plannedMargin: 3250,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },

      // Project 4: Solar Yield Forecast Engine (T&M) - Elena Meyer & Patrick Schwarz
      {
        id: 'fc-p4-aug-u8',
        orgId,
        projectId: 'p-4',
        projectName: 'Solar Yield Forecast Engine',
        userId: 'u-8',
        userName: 'Elena Meyer',
        month: '2026-08',
        plannedHours: 40,
        appliedBillingRate: 130,
        appliedCostRate: 65,
        plannedRevenue: 5200,
        plannedCost: 2600,
        plannedMargin: 2600,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p4-aug-u13',
        orgId,
        projectId: 'p-4',
        projectName: 'Solar Yield Forecast Engine',
        userId: 'u-13',
        userName: 'Patrick Schwarz',
        month: '2026-08',
        plannedHours: 30,
        appliedBillingRate: 95,
        appliedCostRate: 45,
        plannedRevenue: 2850,
        plannedCost: 1350,
        plannedMargin: 1500,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p4-sep-u8',
        orgId,
        projectId: 'p-4',
        projectName: 'Solar Yield Forecast Engine',
        userId: 'u-8',
        userName: 'Elena Meyer',
        month: '2026-09',
        plannedHours: 45,
        appliedBillingRate: 130,
        appliedCostRate: 65,
        plannedRevenue: 5850,
        plannedCost: 2925,
        plannedMargin: 2925,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      },
      {
        id: 'fc-p4-oct-u8',
        orgId,
        projectId: 'p-4',
        projectName: 'Solar Yield Forecast Engine',
        userId: 'u-8',
        userName: 'Elena Meyer',
        month: '2026-10',
        plannedHours: 40,
        appliedBillingRate: 130,
        appliedCostRate: 65,
        plannedRevenue: 5200,
        plannedCost: 2600,
        plannedMargin: 2600,
        version: 1,
        createdBy: 'u-1',
        createdAt: '2026-08-01T08:00:00Z'
      }
    ];

    // 9. API Keys
    this.apiKeys = [
      {
        id: 'apk-1',
        orgId,
        name: 'Power Automate - Excel Sync',
        key: 'ia_live_9b83f4a01c8942b0a1d48293e8749102',
        status: 'ACTIVE',
        createdAt: '2025-02-01T10:00:00Z',
        lastUsedAt: '2026-08-14T08:00:00Z',
        permissions: ['read:time-entries', 'read:working-time', 'read:forecasts']
      }
    ];

    // 10. Audit Logs
    this.auditLogs = [
      {
        id: 'aud-1',
        orgId,
        entityType: 'TIME_ENTRY',
        entityId: 'te-101',
        action: 'APPROVE',
        userId: 'u-1',
        userName: 'Dr. Andreas Behrens',
        timestamp: '2026-08-11T17:00:00Z',
        changes: [{ field: 'approvalStatus', oldValue: 'SUBMITTED', newValue: 'APPROVED' }],
        reason: 'Monatsfreigabe'
      }
    ];
  }

  // --- Rate Hierarchy Resolver (Section 9, 24, 25) ---
  public resolveRates(userId: string, projectId?: string, targetDate?: string): {
    billingRate: number;
    costRate: number;
    billingSource: 'PROJECT_MEMBER' | 'USER_INDIVIDUAL' | 'JOB_ROLE' | 'ORG_DEFAULT';
    costSource: 'PROJECT_MEMBER' | 'USER_INDIVIDUAL' | 'JOB_ROLE' | 'ORG_DEFAULT';
    jobRoleName?: string;
  } {
    const user = this.users.find(u => u.id === userId);
    const project = projectId ? this.projects.find(p => p.id === projectId) : undefined;
    const jobRole = user?.jobRoleId ? this.jobRoles.find(r => r.id === user.jobRoleId) : undefined;

    let billingRate = this.organization.defaultHourlyBillingRate;
    let billingSource: any = 'ORG_DEFAULT';

    let costRate = this.organization.defaultHourlyCostRate;
    let costSource: any = 'ORG_DEFAULT';

    // 1. Check Job Role first as base
    if (jobRole) {
      if (jobRole.standardBillingRate > 0) {
        billingRate = jobRole.standardBillingRate;
        billingSource = 'JOB_ROLE';
      }
      if (jobRole.standardCostRate > 0) {
        costRate = jobRole.standardCostRate;
        costSource = 'JOB_ROLE';
      }
    }

    // 2. Check User Individual override
    if (user?.individualBillingRate !== undefined && user.individualBillingRate > 0) {
      billingRate = user.individualBillingRate;
      billingSource = 'USER_INDIVIDUAL';
    }
    if (user?.individualCostRate !== undefined && user.individualCostRate > 0) {
      costRate = user.individualCostRate;
      costSource = 'USER_INDIVIDUAL';
    }

    // 3. Check Project-specific Member Rate override (highest priority)
    if (project && project.memberRates) {
      const pmr = project.memberRates.find(r => r.userId === userId);
      if (pmr?.hourlyBillingRate !== undefined && pmr.hourlyBillingRate > 0) {
        billingRate = pmr.hourlyBillingRate;
        billingSource = 'PROJECT_MEMBER';
      }
      if (pmr?.hourlyCostRate !== undefined && pmr.hourlyCostRate > 0) {
        costRate = pmr.hourlyCostRate;
        costSource = 'PROJECT_MEMBER';
      }
    }

    return {
      billingRate,
      costRate,
      billingSource,
      costSource,
      jobRoleName: jobRole?.name
    };
  }

  // --- Multi-Organization / Tenant Switcher ---
  public getOrganizations(): Organization[] {
    return this.organizations;
  }

  public getActiveOrgId(): string {
    return this.activeOrgId;
  }

  public setActiveOrgId(orgId: string): Organization | null {
    const org = this.organizations.find(o => o.id === orgId);
    if (!org) return null;
    this.activeOrgId = orgId;
    this.saveToFile();
    return org;
  }

  public addOrganization(orgData: Partial<Organization>, actorId: string): Organization {
    const newOrg: Organization = {
      id: 'org-' + Math.random().toString(36).substring(2, 9),
      name: orgData.name || 'Neuer Mandant',
      code: orgData.code || `MND-${this.organizations.length + 1}`,
      defaultHourlyBillingRate: orgData.defaultHourlyBillingRate || 130,
      defaultHourlyCostRate: orgData.defaultHourlyCostRate || 65,
      defaultCurrency: orgData.defaultCurrency || 'EUR',
      stateLocation: orgData.stateLocation || 'DE-BE',
      locationCity: orgData.locationCity || 'Berlin',
      allowMobileWorkplaces: orgData.allowMobileWorkplaces ?? false,
      logoColor: orgData.logoColor || 'indigo',
      createdAt: new Date().toISOString()
    };
    this.organizations.push(newOrg);

    const internalClientId = `c-${newOrg.id}-internal`;
    this.clients.push({
      id: internalClientId,
      orgId: newOrg.id,
      name: `${newOrg.name} (Intern)`,
      clientNumber: `INT-${newOrg.code}`,
      contactPerson: 'Internal Operations',
      email: `intern@${(newOrg.code || 'org').toLowerCase().replace(/[^a-z0-9.-]/g, '-')}.local`,
      status: 'ACTIVE',
      createdAt: new Date().toISOString()
    });

    // Create default Job Roles for the new tenant
    this.jobRoles.push(
      { id: `role-${newOrg.id}-lead`, orgId: newOrg.id, name: 'Lead Consultant', standardBillingRate: 190, standardCostRate: 95, status: 'ACTIVE' },
      { id: `role-${newOrg.id}-sr`, orgId: newOrg.id, name: 'Senior Consultant', standardBillingRate: 150, standardCostRate: 75, status: 'ACTIVE' },
      { id: `role-${newOrg.id}-mid`, orgId: newOrg.id, name: 'Consultant', standardBillingRate: 120, standardCostRate: 60, status: 'ACTIVE' },
      { id: `role-${newOrg.id}-jr`, orgId: newOrg.id, name: 'Junior Consultant', standardBillingRate: 90, standardCostRate: 45, status: 'ACTIVE' }
    );

    // Add actor as admin membership
    const user = this.users.find(u => u.id === actorId);
    if (user) {
      if (!user.memberships) user.memberships = [];
      user.memberships.push({
        orgId: newOrg.id,
        orgName: newOrg.name,
        role: 'ADMIN',
        isDefault: false
      });
    }

    this.logAudit({
      entityType: 'ORGANIZATION',
      entityId: newOrg.id,
      action: 'CREATE',
      userId: actorId,
      userName: user?.name || 'Admin',
      changes: [{ field: 'name', oldValue: null, newValue: newOrg.name }],
      reason: 'Neuer Mandant im System angelegt'
    });

    return newOrg;
  }

  // --- CRUD getters (Filtered by active tenant) ---
  public getOrganization() { return this.organization; }
  
  public updateOrganization(updates: Partial<Organization>, actorId: string): Organization {
    const idx = this.organizations.findIndex(o => o.id === this.activeOrgId);
    if (idx === -1) return this.organization;

    const oldState = this.organizations[idx].stateLocation;
    const oldCity = this.organizations[idx].locationCity;
    const stateObj = updates.stateLocation ? GERMAN_STATES.find(s => s.code === updates.stateLocation) : undefined;
    
    this.organizations[idx] = {
      ...this.organizations[idx],
      ...updates,
      locationCity: updates.locationCity || (stateObj ? stateObj.name : this.organizations[idx].locationCity)
    };

    if (updates.stateLocation && updates.stateLocation !== oldState) {
      this.logAudit({
        entityType: 'ORGANIZATION',
        entityId: this.organizations[idx].id,
        action: 'UPDATE',
        userId: actorId,
        userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
        changes: [
          { field: 'stateLocation', oldValue: oldState, newValue: updates.stateLocation },
          { field: 'locationCity', oldValue: oldCity, newValue: this.organizations[idx].locationCity }
        ],
        reason: 'Unternehmensstandort und Feiertagskalender angepasst'
      });
    }

    return this.organizations[idx];
  }

  public updateOrganizationById(orgId: string, updates: Partial<Organization>, actorId: string): Organization | null {
    const idx = this.organizations.findIndex(o => o.id === orgId);
    if (idx === -1) return null;

    const stateObj = updates.stateLocation ? GERMAN_STATES.find(s => s.code === updates.stateLocation) : undefined;
    this.organizations[idx] = {
      ...this.organizations[idx],
      ...updates,
      locationCity: updates.locationCity || (stateObj ? stateObj.name : this.organizations[idx].locationCity)
    };

    this.logAudit({
      entityType: 'ORGANIZATION',
      entityId: orgId,
      action: 'UPDATE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: [{ field: 'organization', oldValue: null, newValue: updates.name || orgId }],
      reason: 'Mandanten-Einstellungen aktualisiert'
    });

    return this.organizations[idx];
  }
  
  public getActorRoleInfo(actorId?: string): { 
    user: User | null; 
    isSuperAdmin: boolean; 
    isAdmin: boolean; 
    isProjectManager: boolean; 
    isEmployee: boolean; 
    role: UserRole;
  } {
    if (!actorId) {
      return { user: null, isSuperAdmin: false, isAdmin: false, isProjectManager: false, isEmployee: false, role: 'EMPLOYEE' };
    }
    const user = this.users.find(u => u.id === actorId) || null;
    if (!user) {
      return { user: null, isSuperAdmin: false, isAdmin: false, isProjectManager: false, isEmployee: false, role: 'EMPLOYEE' };
    }
    const isSuperAdmin = user.role === 'SUPERADMIN' || user.id === 'u-1';
    
    // Check membership role in current activeOrgId or fallback to user.role
    const activeMembership = user.memberships?.find(m => m.orgId === this.activeOrgId);
    const orgRole: UserRole = isSuperAdmin ? 'SUPERADMIN' : (activeMembership?.role || user.role);
    
    const isAdmin = isSuperAdmin || orgRole === 'ADMIN';
    const isProjectManager = !isSuperAdmin && !isAdmin && orgRole === 'PROJECT_MANAGER';
    const isEmployee = !isSuperAdmin && !isAdmin && !isProjectManager;

    return { 
      user, 
      isSuperAdmin, 
      isAdmin, 
      isProjectManager, 
      isEmployee,
      role: orgRole 
    };
  }

  public getUsers(allOrgs: boolean = false) { 
    if (allOrgs) return this.users;
    // Return users that are either directly in this org or have a membership for this org
    return this.users.filter(u => u.orgId === this.activeOrgId || u.memberships?.some(m => m.orgId === this.activeOrgId));
  }
  
  public getJobRoles(allOrgs: boolean = false) { 
    if (allOrgs) return this.jobRoles;
    return this.jobRoles.filter(r => r.orgId === this.activeOrgId); 
  }

  public getPartners(actorId?: string, allOrgs: boolean = false): Partner[] {
    const roleInfo = this.getActorRoleInfo(actorId);
    if (roleInfo.isSuperAdmin && allOrgs) {
      return this.partners;
    }
    return this.partners.filter(p => p.orgId === this.activeOrgId);
  }

  public getClients(actorId?: string, allOrgs: boolean = false): Client[] { 
    const roleInfo = this.getActorRoleInfo(actorId);
    if (roleInfo.isSuperAdmin && allOrgs) {
      return this.clients;
    }
    const orgClients = this.clients.filter(c => c.orgId === this.activeOrgId);
    // SuperAdmin or Admin sees all clients in the tenant
    if (!actorId || roleInfo.isSuperAdmin || roleInfo.isAdmin) {
      return orgClients;
    }
    // Employee or Project Manager sees clients of their visible projects
    const visibleProjectClientIds = this.getProjects(actorId).map(p => p.clientId);
    return orgClients.filter(c => visibleProjectClientIds.includes(c.id));
  }

  public getProjects(actorId?: string, allOrgs: boolean = false): Project[] { 
    const roleInfo = this.getActorRoleInfo(actorId);
    if (roleInfo.isSuperAdmin && allOrgs) {
      return this.projects;
    }
    const orgProjects = this.projects.filter(p => p.orgId === this.activeOrgId);
    
    // Unrestricted or Admin/SuperAdmin sees all projects for the organization
    if (!actorId || roleInfo.isSuperAdmin || roleInfo.isAdmin) {
      return orgProjects;
    }

    // Project Manager sees strictly only their OWN projects (where they are PM or co-manager)
    if (roleInfo.isProjectManager) {
      return orgProjects
        .filter(p => p.projectManagerId === actorId || p.managerUserIds?.includes(actorId))
        .map(p => {
          if (p.allowPmViewCosts === false) {
            return {
              ...p,
              memberRates: p.memberRates?.map(mr => ({
                ...mr,
                hourlyCostRate: undefined
              }))
            };
          }
          return p;
        });
    }

    // Regular Employee sees ONLY assigned projects (or unrestricted projects if not restricted)
    return orgProjects.filter(p => 
      (p.assignedUserIds && p.assignedUserIds.includes(actorId)) ||
      (p.memberRates && p.memberRates.some(mr => mr.userId === actorId)) ||
      !p.restrictToAssignedMembers
    );
  }

  public getTasks(projectId?: string, actorId?: string): Task[] {
    const allowedProjects = this.getProjects(actorId).map(p => p.id);
    if (projectId) {
      if (actorId && !allowedProjects.includes(projectId)) {
        return [];
      }
      return this.tasks.filter(t => t.projectId === projectId);
    }
    return this.tasks.filter(t => allowedProjects.includes(t.projectId));
  }

  public getApiKeys() { return this.apiKeys.filter(k => k.orgId === this.activeOrgId); }

  public getAuditLogs(actorId?: string): AuditLogEntry[] { 
    const roleInfo = this.getActorRoleInfo(actorId);
    let list = this.auditLogs;
    if (!roleInfo.isSuperAdmin) {
      list = list.filter(a => a.orgId === this.activeOrgId);
    }
    if (actorId && !roleInfo.isSuperAdmin && !roleInfo.isAdmin) {
      if (roleInfo.isProjectManager) {
        const managedProjectIds = this.projects
          .filter(p => p.orgId === this.activeOrgId && (p.projectManagerId === actorId || p.managerUserIds?.includes(actorId)))
          .map(p => p.id);
        list = list.filter(a => a.userId === actorId || (a.entityType === 'PROJECT' && managedProjectIds.includes(a.entityId)));
      } else {
        list = list.filter(a => a.userId === actorId);
      }
    }
    return list;
  }

  // --- User / Auth ---
  public addUser(userData: Partial<User>, inviterId: string): User {
    const actorInfo = this.getActorRoleInfo(inviterId);
    
    // RBAC Rule 3 & 4: Only Superadmin can create or assign ADMIN or SUPERADMIN roles.
    // Tenant Admin can only invite EMPLOYEE or PROJECT_MANAGER.
    let requestedRole: UserRole = userData.role || 'EMPLOYEE';
    if (!actorInfo.isSuperAdmin) {
      if (requestedRole === 'SUPERADMIN' || requestedRole === 'ADMIN') {
        requestedRole = userData.role === 'PROJECT_MANAGER' ? 'PROJECT_MANAGER' : 'EMPLOYEE';
      }
    }

    const isInternal = (userData.employmentType || 'INTERNAL') === 'INTERNAL';
    const userState = (isInternal && this.organization.allowMobileWorkplaces) 
      ? (userData.stateLocation || this.organization.stateLocation || 'DE-BE')
      : (this.organization.stateLocation || 'DE-BE');

    // Resolve partner name if partnerId provided
    let partnerName = userData.partnerName;
    if (userData.partnerId && !partnerName) {
      const p = this.partners.find(part => part.id === userData.partnerId);
      if (p) partnerName = p.name;
    }

    const newUser: User = {
      id: userData.id || ('u-' + (Date.now() + Math.floor(Math.random() * 1000))),
      orgId: this.activeOrgId || this.organization.id,
      name: userData.name || 'Neuer Mitarbeiter',
      email: userData.email || '',
      role: requestedRole,
      employmentType: userData.employmentType || 'INTERNAL',
      companyName: userData.companyName || partnerName,
      partnerId: userData.partnerId,
      partnerName: partnerName,
      externalType: userData.externalType || (userData.partnerId ? 'PARTNER_EMPLOYEE' : (userData.employmentType === 'EXTERNAL' ? 'FREELANCER' : undefined)),
      contactPerson: userData.contactPerson,
      contactPhone: userData.contactPhone,
      contactEmail: userData.contactEmail,
      billingEmail: userData.billingEmail,
      street: userData.street,
      zip: userData.zip,
      city: userData.city,
      country: userData.country,
      taxId: userData.taxId,
      jobRoleId: userData.jobRoleId || 'role-mid',
      individualBillingRate: userData.individualBillingRate,
      individualCostRate: userData.individualCostRate,
      weeklyTargetHours: userData.weeklyTargetHours || 40,
      dailyTargetHours: (userData.weeklyTargetHours || 40) / 5,
      workDays: userData.workDays || [1, 2, 3, 4, 5],
      stateLocation: userState,
      holidayCalendar: userState,
      language: userData.language || 'de',
      status: userData.status || 'INVITED',
      invitationToken: 'inv-' + Math.random().toString(36).substring(2, 12),
      invitationExpiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      memberships: [
        {
          orgId: this.activeOrgId || this.organization.id,
          orgName: this.organization?.name || 'Mandant',
          role: requestedRole,
          employmentType: userData.employmentType || 'INTERNAL',
          jobRoleId: userData.jobRoleId,
          individualBillingRate: userData.individualBillingRate,
          individualCostRate: userData.individualCostRate,
          isDefault: true
        }
      ],
      createdAt: new Date().toISOString()
    };
    this.users.push(newUser);

    this.logAudit({
      entityType: 'USER',
      entityId: newUser.id,
      action: 'CREATE',
      userId: inviterId,
      userName: this.users.find(u => u.id === inviterId)?.name || 'Admin',
      changes: [{ field: 'user', oldValue: null, newValue: `${newUser.name} (${newUser.email}) [${newUser.role}]` }]
    });

    return newUser;
  }

  public updateUser(userId: string, updates: Partial<User>, actorId: string): User | null {
    const idx = this.users.findIndex(u => u.id === userId);
    if (idx === -1) return null;
    const old = { ...this.users[idx] };
    const actorInfo = this.getActorRoleInfo(actorId);

    // RBAC Rule 3 & 4: Only Superadmin can promote someone to ADMIN or SUPERADMIN, or modify a Superadmin profile.
    const sanitizedUpdates = { ...updates };
    if (!actorInfo.isSuperAdmin) {
      // Cannot modify a Superadmin or Admin unless you are Superadmin
      if (old.role === 'SUPERADMIN' || (old.role === 'ADMIN' && old.id !== actorId)) {
        delete sanitizedUpdates.role;
      }
      if (sanitizedUpdates.role === 'SUPERADMIN' || sanitizedUpdates.role === 'ADMIN') {
        sanitizedUpdates.role = old.role;
      }
    }
    
    // Zeitzonen: nur gültige IANA-Namen; leerer String = zurücksetzen auf "Automatisch (Gerät)"
    for (const key of ['timeZone', 'deviceTimeZone'] as const) {
      if (sanitizedUpdates[key] === undefined) continue;
      if (sanitizedUpdates[key] === '' || sanitizedUpdates[key] === null) {
        sanitizedUpdates[key] = undefined;
      } else if (!isValidTimeZone(sanitizedUpdates[key])) {
        throw new Error(`Ungültige Zeitzone: ${String(sanitizedUpdates[key])}`);
      }
    }

    // Check holiday location rules if stateLocation or employmentType is changed
    let stateLocation = sanitizedUpdates.stateLocation !== undefined ? sanitizedUpdates.stateLocation : this.users[idx].stateLocation;
    const empType = sanitizedUpdates.employmentType !== undefined ? sanitizedUpdates.employmentType : this.users[idx].employmentType;
    if (empType === 'EXTERNAL' || !this.organization.allowMobileWorkplaces) {
      stateLocation = this.organization.stateLocation;
    }

    // Resolve partner name if partnerId updated
    if (sanitizedUpdates.partnerId !== undefined) {
      if (sanitizedUpdates.partnerId) {
        const p = this.partners.find(part => part.id === sanitizedUpdates.partnerId);
        if (p) sanitizedUpdates.partnerName = p.name;
      } else {
        sanitizedUpdates.partnerName = undefined;
      }
    }

    this.users[idx] = { 
      ...this.users[idx], 
      ...sanitizedUpdates,
      stateLocation,
      holidayCalendar: stateLocation || this.organization.stateLocation || 'DE-BE'
    };

    // Keep memberships in sync
    if (this.users[idx].memberships) {
      this.users[idx].memberships = this.users[idx].memberships!.map(m => {
        if (m.orgId === this.activeOrgId) {
          return {
            ...m,
            role: this.users[idx].role,
            employmentType: this.users[idx].employmentType,
            jobRoleId: this.users[idx].jobRoleId,
            individualBillingRate: this.users[idx].individualBillingRate,
            individualCostRate: this.users[idx].individualCostRate
          };
        }
        return m;
      });
    }

    const changes = Object.keys(sanitizedUpdates).map(k => ({
      field: k,
      oldValue: (old as any)[k],
      newValue: (sanitizedUpdates as any)[k]
    }));

    this.logAudit({
      entityType: 'USER',
      entityId: userId,
      action: 'UPDATE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes
    });

    return this.users[idx];
  }

  public deleteUser(userId: string, actorId: string): { success: boolean; error?: string } {
    const user = this.users.find(u => u.id === userId);
    if (!user) return { success: false, error: 'Benutzer nicht gefunden' };

    const actorInfo = this.getActorRoleInfo(actorId);
    
    // RBAC Rule 3 & 4: Only Superadmin can delete Admins or Superadmins
    if ((user.role === 'SUPERADMIN' || user.role === 'ADMIN') && !actorInfo.isSuperAdmin) {
      return {
        success: false,
        error: 'Administratoren und Superadmins können nur durch einen Superadmin verwaltet oder gelöscht werden.'
      };
    }

    if (user.role === 'SUPERADMIN' && this.users.filter(u => u.role === 'SUPERADMIN').length <= 1) {
      return {
        success: false,
        error: 'Der letzte verbleibende Superadmin des Systems kann nicht gelöscht werden.'
      };
    }

    const entriesCount = this.timeEntries.filter(te => te.userId === userId).length;
    if (entriesCount > 0) {
      return {
        success: false,
        error: `Mitarbeiter "${user.name}" kann nicht gelöscht werden, da bereits ${entriesCount} Zeiteintrag/Zeiteinträge erfasst wurden (GoBD-Revisionssicherheit). Sie können das Profil stattdessen deaktivieren.`
      };
    }

    this.users = this.users.filter(u => u.id !== userId);

    this.logAudit({
      entityType: 'USER',
      entityId: userId,
      action: 'DELETE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: [{ field: 'user', oldValue: user.email, newValue: null }]
    });

    return { success: true };
  }

  // --- Job Roles CRUD ---
  public addJobRole(roleData: Partial<EmployeeJobRole>, actorId: string): EmployeeJobRole {
    const role: EmployeeJobRole = {
      id: 'role-' + (this.jobRoles.length + 1) + '-' + Math.random().toString(36).substring(2, 6),
      orgId: this.activeOrgId || this.organization.id,
      name: roleData.name || 'Neue Rolle',
      standardBillingRate: Number(roleData.standardBillingRate) || 120,
      standardCostRate: Number(roleData.standardCostRate) || 60,
      status: 'ACTIVE'
    };
    this.jobRoles.push(role);

    this.logAudit({
      entityType: 'JOB_ROLE',
      entityId: role.id,
      action: 'CREATE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: [{ field: 'name', oldValue: null, newValue: role.name }],
      reason: 'Neue fachliche Rolle für Mandanten angelegt'
    });

    return role;
  }

  public updateJobRole(roleId: string, updates: Partial<EmployeeJobRole>, actorId?: string): EmployeeJobRole | null {
    const idx = this.jobRoles.findIndex(r => r.id === roleId);
    if (idx === -1) return null;
    const old = { ...this.jobRoles[idx] };
    this.jobRoles[idx] = { 
      ...this.jobRoles[idx], 
      ...updates,
      standardBillingRate: updates.standardBillingRate !== undefined ? Number(updates.standardBillingRate) : this.jobRoles[idx].standardBillingRate,
      standardCostRate: updates.standardCostRate !== undefined ? Number(updates.standardCostRate) : this.jobRoles[idx].standardCostRate
    };

    if (actorId) {
      this.logAudit({
        entityType: 'JOB_ROLE',
        entityId: roleId,
        action: 'UPDATE',
        userId: actorId,
        userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
        changes: [{ field: 'rates', oldValue: `${old.standardBillingRate}/${old.standardCostRate}`, newValue: `${this.jobRoles[idx].standardBillingRate}/${this.jobRoles[idx].standardCostRate}` }],
        reason: 'Rollen-Stundensätze aktualisiert'
      });
    }

    return this.jobRoles[idx];
  }

  public deleteJobRole(roleId: string, actorId: string): { success: boolean; error?: string } {
    const role = this.jobRoles.find(r => r.id === roleId);
    if (!role) return { success: false, error: 'Rolle nicht gefunden' };

    const assignedUsers = this.users.filter(u => u.orgId === this.activeOrgId && u.jobRoleId === roleId);
    if (assignedUsers.length > 0) {
      return {
        success: false,
        error: `Rolle "${role.name}" kann nicht gelöscht werden, da sie noch ${assignedUsers.length} Mitarbeiter(n) im Mandanten zugeordnet ist. Bitte weisen Sie den Mitarbeitern zuerst eine andere Rolle zu.`
      };
    }

    this.jobRoles = this.jobRoles.filter(r => r.id !== roleId);

    this.logAudit({
      entityType: 'JOB_ROLE',
      entityId: roleId,
      action: 'DELETE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: [{ field: 'role', oldValue: role.name, newValue: null }],
      reason: 'Rolle gelöscht'
    });

    return { success: true };
  }

  // --- Clients & Projects ---
  public addClient(clientData: Partial<Client>): Client {
    const client: Client = {
      id: 'c-' + (this.clients.length + 1),
      orgId: this.organization.id,
      name: clientData.name || 'Neuer Kunde',
      clientNumber: clientData.clientNumber || `KND-${1000 + this.clients.length + 1}`,
      contactPerson: clientData.contactPerson,
      email: clientData.email,
      status: 'ACTIVE',
      createdAt: new Date().toISOString()
    };
    this.clients.push(client);
    return client;
  }

  public updateClient(clientId: string, updates: Partial<Client>, actorId: string): Client | null {
    const idx = this.clients.findIndex(c => c.id === clientId);
    if (idx === -1) return null;
    const old = { ...this.clients[idx] };
    this.clients[idx] = { ...this.clients[idx], ...updates };

    // If client name changed, update denormalized clientName in projects
    if (updates.name && updates.name !== old.name) {
      this.projects.forEach(p => {
        if (p.clientId === clientId) {
          p.clientName = updates.name!;
        }
      });
    }

    this.logAudit({
      entityType: 'CLIENT',
      entityId: clientId,
      action: 'UPDATE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: Object.keys(updates).map(k => ({ field: k, oldValue: (old as any)[k], newValue: (updates as any)[k] }))
    });

    return this.clients[idx];
  }

  public deleteClient(clientId: string, actorId: string): { success: boolean; error?: string } {
    const client = this.clients.find(c => c.id === clientId);
    if (!client) return { success: false, error: 'Kunde nicht gefunden' };

    const associatedProjects = this.projects.filter(p => p.clientId === clientId);
    if (associatedProjects.length > 0) {
      return {
        success: false,
        error: `Kunde "${client.name}" kann nicht gelöscht werden, da noch ${associatedProjects.length} Projekt(e) zugeordnet sind. Bitte löschen oder verschieben Sie zuerst die Projekte.`
      };
    }

    this.clients = this.clients.filter(c => c.id !== clientId);

    this.logAudit({
      entityType: 'CLIENT',
      entityId: clientId,
      action: 'DELETE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: [{ field: 'client', oldValue: client.name, newValue: null }]
    });

    return { success: true };
  }

  // --- Partners ---
  public addPartner(partnerData: Partial<Partner>, actorId: string): Partner {
    const partner: Partner = {
      id: 'partner-' + (this.partners.length + 1) + '-' + Math.random().toString(36).substring(2, 6),
      orgId: this.organization.id,
      name: partnerData.name || 'Neuer Partner',
      partnerNumber: partnerData.partnerNumber || `PART-${String(this.partners.length + 1).padStart(3, '0')}`,
      contactPerson: partnerData.contactPerson,
      contactPhone: partnerData.contactPhone,
      contactEmail: partnerData.contactEmail,
      billingEmail: partnerData.billingEmail,
      street: partnerData.street,
      zip: partnerData.zip,
      city: partnerData.city,
      country: partnerData.country || 'Deutschland',
      phone: partnerData.phone,
      website: partnerData.website,
      taxId: partnerData.taxId,
      defaultHourlyRate: partnerData.defaultHourlyRate,
      notes: partnerData.notes,
      status: partnerData.status || 'ACTIVE',
      createdAt: new Date().toISOString()
    };
    this.partners.push(partner);

    this.logAudit({
      entityType: 'PARTNER',
      entityId: partner.id,
      action: 'CREATE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: [{ field: 'partner', oldValue: null, newValue: `${partner.name} (${partner.partnerNumber})` }],
      reason: 'Neuer Partner angelegt'
    });

    return partner;
  }

  public updatePartner(partnerId: string, updates: Partial<Partner>, actorId: string): Partner | null {
    const idx = this.partners.findIndex(p => p.id === partnerId);
    if (idx === -1) return null;
    const old = { ...this.partners[idx] };
    this.partners[idx] = { 
      ...this.partners[idx], 
      ...updates,
      updatedAt: new Date().toISOString()
    };

    // If partner name changed, update denormalized partnerName in users
    if (updates.name && updates.name !== old.name) {
      this.users.forEach(u => {
        if (u.partnerId === partnerId) {
          u.partnerName = updates.name!;
          if (!u.companyName || u.companyName === old.name) {
            u.companyName = updates.name!;
          }
        }
      });
    }

    this.logAudit({
      entityType: 'PARTNER',
      entityId: partnerId,
      action: 'UPDATE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: Object.keys(updates).map(k => ({ field: k, oldValue: (old as any)[k], newValue: (updates as any)[k] })),
      reason: 'Partner-Stammdaten aktualisiert'
    });

    return this.partners[idx];
  }

  public archivePartner(partnerId: string, actorId: string): Partner | null {
    const partner = this.partners.find(p => p.id === partnerId);
    if (!partner) return null;
    partner.status = partner.status === 'ARCHIVED' ? 'ACTIVE' : 'ARCHIVED';
    partner.updatedAt = new Date().toISOString();

    this.logAudit({
      entityType: 'PARTNER',
      entityId: partnerId,
      action: 'UPDATE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: [{ field: 'status', oldValue: partner.status === 'ARCHIVED' ? 'ACTIVE' : 'ARCHIVED', newValue: partner.status }],
      reason: partner.status === 'ARCHIVED' ? 'Partner archiviert' : 'Partner reaktiviert'
    });

    return partner;
  }

  public deletePartner(partnerId: string, actorId: string): { success: boolean; error?: string } {
    const partner = this.partners.find(p => p.id === partnerId);
    if (!partner) return { success: false, error: 'Partner nicht gefunden' };

    const assignedUsers = this.users.filter(u => u.partnerId === partnerId);
    if (assignedUsers.length > 0) {
      return {
        success: false,
        error: `Partner "${partner.name}" kann nicht gelöscht werden, da ihm noch ${assignedUsers.length} externe Mitarbeiter zugeordnet sind (${assignedUsers.map(u => u.name).join(', ')}). Bitte weisen Sie die Mitarbeiter zuerst um oder archivieren Sie den Partner stattdessen.`
      };
    }

    this.partners = this.partners.filter(p => p.id !== partnerId);

    this.logAudit({
      entityType: 'PARTNER',
      entityId: partnerId,
      action: 'DELETE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: [{ field: 'partner', oldValue: partner.name, newValue: null }],
      reason: 'Partner gelöscht'
    });

    return { success: true };
  }

  public addProject(projectData: Partial<Project>, actorId: string): Project {
    const projectType: ProjectType = projectData.projectType || 'CUSTOMER_PROJECT';
    const isInternal = projectType === 'INTERNAL_PROJECT';

    // For internal projects, if no client is specified, default to internal organization client
    let client = projectData.clientId ? this.clients.find(c => c.id === projectData.clientId) : undefined;
    if (!client && isInternal) {
      client = this.clients.find(c => c.orgId === this.activeOrgId && (
        c.name.toLowerCase().includes('intern') || c.name.toLowerCase().includes(this.organization.name.toLowerCase())
      ));
      if (!client) {
        // Create an internal client if none exists
        client = this.addClient({
          name: `${this.organization.name} (Intern)`,
          clientNumber: 'INT-0001',
          contactPerson: 'Internal Operations',
          email: 'intern@' + (this.organization.code || 'org').toLowerCase() + '.local'
        });
      }
    } else if (!client) {
      client = this.clients[0];
    }

    const pm = projectData.projectManagerId ? this.users.find(u => u.id === projectData.projectManagerId) : undefined;
    const isBillableDefault = projectData.isBillableDefault !== undefined
      ? projectData.isBillableDefault
      : (isInternal ? false : true);
    const allowInternalRebilling = projectData.allowInternalRebilling !== undefined
      ? projectData.allowInternalRebilling
      : (isInternal ? true : false);

    const project: Project = {
      id: 'p-' + (this.projects.length + 1),
      orgId: this.organization.id,
      clientId: client?.id || this.clients[0]?.id || 'c-1',
      clientName: client?.name || '',
      name: projectData.name || 'Neues Projekt',
      projectNumber: projectData.projectNumber || (isInternal ? `INT-${new Date().getFullYear()}-${String(this.projects.length + 1).padStart(2, '0')}` : `PRJ-${new Date().getFullYear()}-${String(this.projects.length + 1).padStart(2, '0')}`),
      projectType,
      isBillableDefault,
      allowInternalRebilling,
      projectManagerId: projectData.projectManagerId,
      projectManagerName: pm?.name || projectData.projectManagerName,
      managerUserIds: projectData.managerUserIds || (projectData.projectManagerId ? [projectData.projectManagerId] : []),
      billingModel: projectData.billingModel || 'TIME_AND_MATERIAL',
      totalFixedPrice: projectData.totalFixedPrice,
      budgetHours: projectData.budgetHours,
      status: 'ACTIVE',
      requireApproval: projectData.requireApproval ?? true,
      requiredFields: projectData.requiredFields || { description: true, task: false, breaks: false },
      restrictToAssignedMembers: projectData.restrictToAssignedMembers ?? false,
      assignedUserIds: projectData.assignedUserIds || [],
      allowPmViewCosts: projectData.allowPmViewCosts ?? true,
      memberRates: projectData.memberRates || [],
      fixedPriceAllocations: projectData.fixedPriceAllocations || [],
      createdAt: new Date().toISOString()
    };
    this.projects.push(project);

    this.logAudit({
      entityType: 'PROJECT',
      entityId: project.id,
      action: 'CREATE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: [{ field: 'project', oldValue: null, newValue: `${project.name} (${projectType === 'INTERNAL_PROJECT' ? 'Intern' : 'Kunde'})` }]
    });

    return project;
  }

  public updateProject(projectId: string, updates: Partial<Project>, actorId: string): Project | null {
    const idx = this.projects.findIndex(p => p.id === projectId);
    if (idx === -1) return null;
    const old = { ...this.projects[idx] };
    
    if (updates.projectManagerId && !updates.projectManagerName) {
      const pm = this.users.find(u => u.id === updates.projectManagerId);
      if (pm) updates.projectManagerName = pm.name;
    }
    if (updates.projectManagerId && (!updates.managerUserIds || updates.managerUserIds.length === 0)) {
      updates.managerUserIds = [updates.projectManagerId];
    }

    if (updates.projectType && updates.projectType !== old.projectType) {
      if (updates.isBillableDefault === undefined) {
        updates.isBillableDefault = updates.projectType === 'INTERNAL_PROJECT' ? false : true;
      }
    }

    this.projects[idx] = { ...this.projects[idx], ...updates };

    this.logAudit({
      entityType: 'PROJECT',
      entityId: projectId,
      action: 'UPDATE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: Object.keys(updates).map(k => ({ field: k, oldValue: (old as any)[k], newValue: (updates as any)[k] }))
    });

    return this.projects[idx];
  }

  public deleteProject(projectId: string, actorId: string): { success: boolean; error?: string } {
    const project = this.projects.find(p => p.id === projectId);
    if (!project) return { success: false, error: 'Projekt nicht gefunden' };

    const entriesCount = this.timeEntries.filter(te => te.projectId === projectId).length;
    if (entriesCount > 0) {
      return {
        success: false,
        error: `Projekt "${project.name}" kann nicht gelöscht werden, da bereits ${entriesCount} Zeiteintrag/Zeiteinträge erfasst wurden (GoBD-Revisionssicherheit). Sie können das Projekt stattdessen archivieren oder auf inaktiv setzen.`
      };
    }

    this.projects = this.projects.filter(p => p.id !== projectId);
    this.tasks = this.tasks.filter(t => t.projectId !== projectId);

    this.logAudit({
      entityType: 'PROJECT',
      entityId: projectId,
      action: 'DELETE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
      changes: [{ field: 'project', oldValue: project.name, newValue: null }]
    });

    return { success: true };
  }

  public addTask(taskData: Partial<Task>, actorId?: string): Task {
    const task: Task = {
      id: 't-' + (this.tasks.length + 1) + '-' + Date.now().toString().slice(-4),
      projectId: taskData.projectId || this.projects[0]?.id || 'p-1',
      name: taskData.name || 'Neue Aufgabe',
      isBillableDefault: taskData.isBillableDefault ?? true,
      budgetHours: taskData.budgetHours,
      status: taskData.status || 'ACTIVE'
    };
    this.tasks.push(task);

    if (actorId) {
      this.logAudit({
        entityType: 'TASK',
        entityId: task.id,
        action: 'CREATE',
        userId: actorId,
        userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
        changes: [{ field: 'name', oldValue: null, newValue: task.name }]
      });
    }

    return task;
  }

  public updateTask(taskId: string, updates: Partial<Task>, actorId?: string): Task | null {
    const index = this.tasks.findIndex(t => t.id === taskId);
    if (index === -1) return null;

    const old = this.tasks[index];
    const updated: Task = {
      ...old,
      ...updates,
      id: old.id,
      projectId: updates.projectId || old.projectId
    };

    this.tasks[index] = updated;

    // Synchronize taskName in time entries if name changed
    if (updates.name && updates.name !== old.name) {
      this.timeEntries = this.timeEntries.map(e => {
        if (e.taskId === taskId) {
          return { ...e, taskName: updates.name };
        }
        return e;
      });
    }

    if (actorId) {
      this.logAudit({
        entityType: 'TASK',
        entityId: taskId,
        action: 'UPDATE',
        userId: actorId,
        userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
        changes: [
          { field: 'name', oldValue: old.name, newValue: updated.name },
          { field: 'isBillableDefault', oldValue: old.isBillableDefault, newValue: updated.isBillableDefault },
          { field: 'status', oldValue: old.status, newValue: updated.status }
        ]
      });
    }

    return updated;
  }

  public deleteTask(taskId: string, actorId?: string): { success: boolean; error?: string } {
    const task = this.tasks.find(t => t.id === taskId);
    if (!task) return { success: false, error: 'Aufgabe nicht gefunden' };

    const entriesCount = this.timeEntries.filter(te => te.taskId === taskId).length;
    if (entriesCount > 0) {
      return {
        success: false,
        error: `Aufgabe "${task.name}" kann nicht gelöscht werden, da bereits ${entriesCount} Zeiteintrag/Zeiteinträge darauf gebucht wurden (GoBD-Revisionsschutz). Sie können die Aufgabe stattdessen archivieren.`
      };
    }

    this.tasks = this.tasks.filter(t => t.id !== taskId);

    if (actorId) {
      this.logAudit({
        entityType: 'TASK',
        entityId: taskId,
        action: 'DELETE',
        userId: actorId,
        userName: this.users.find(u => u.id === actorId)?.name || 'Admin',
        changes: [{ field: 'task', oldValue: task.name, newValue: null }]
      });
    }

    return { success: true };
  }

  // --- Time Entries CRUD & Filtering ---
  public getTimeEntries(params?: {
    from?: string;
    to?: string;
    userId?: string;
    projectId?: string;
    clientId?: string;
    approvalStatus?: string;
    isBillable?: boolean;
    page?: number;
    limit?: number;
    updatedAfter?: string;
    allOrgs?: boolean;
  }, actorId?: string): { data: TimeEntry[]; total: number; page: number; limit: number } {
    const roleInfo = this.getActorRoleInfo(actorId);

    let list: TimeEntry[];
    if (roleInfo.isSuperAdmin && params?.allOrgs) {
      list = [...this.timeEntries];
    } else {
      list = this.timeEntries.filter(e => e.orgId === this.activeOrgId);
    }

    // Role-Based Access Control Filtering
    if (actorId && !roleInfo.isSuperAdmin && !roleInfo.isAdmin) {
      if (roleInfo.isProjectManager) {
        // Project Manager sees all entries on projects they manage PLUS their own entries on any project
        const managedProjectIds = this.projects
          .filter(p => p.orgId === this.activeOrgId && (p.projectManagerId === actorId || p.managerUserIds?.includes(actorId)))
          .map(p => p.id);

        list = list.filter(e => managedProjectIds.includes(e.projectId) || e.userId === actorId);

        // If allowPmViewCosts is false for a project, PM cannot see calculated cost / cost rate of other employees
        list = list.map(e => {
          const prj = this.projects.find(p => p.id === e.projectId);
          if (prj && prj.allowPmViewCosts === false && e.userId !== actorId) {
            return {
              ...e,
              hourlyCostRate: undefined,
              calculatedCost: undefined
            };
          }
          return e;
        });
      } else {
        // Regular Employee (internal or external) sees ONLY their own time entries without financial/revenue numbers!
        list = list.filter(e => e.userId === actorId).map(e => ({
          ...e,
          hourlyBillingRate: 0,
          calculatedAmount: 0,
          hourlyCostRate: undefined,
          calculatedCost: undefined
        }));
      }
    }

    if (params?.from) {
      list = list.filter(e => e.date >= params.from!);
    }
    if (params?.to) {
      list = list.filter(e => e.date <= params.to!);
    }
    if (params?.userId) {
      list = list.filter(e => e.userId === params.userId);
    }
    if (params?.projectId) {
      list = list.filter(e => e.projectId === params.projectId);
    }
    if (params?.clientId) {
      list = list.filter(e => e.clientId === params.clientId);
    }
    if (params?.approvalStatus) {
      list = list.filter(e => e.approvalStatus === params.approvalStatus);
    }
    if (params?.isBillable !== undefined) {
      list = list.filter(e => e.isBillable === params.isBillable);
    }
    if (params?.updatedAfter) {
      list = list.filter(e => e.updatedAt > params.updatedAfter!);
    }

    // Sort newest first
    list.sort((a, b) => (b.date + (b.startTime || '00:00')).localeCompare(a.date + (a.startTime || '00:00')));

    const total = list.length;
    const page = params?.page || 1;
    const limit = params?.limit || 100;
    const startIndex = (page - 1) * limit;
    const data = list.slice(startIndex, startIndex + limit);

    return { data, total, page, limit };
  }

  public createTimeEntry(entryData: Partial<TimeEntry>, actorId: string, clientTimeZone?: string): TimeEntry {
    const tz = this.timeZoneFor(entryData.userId || actorId, actorId, clientTimeZone);
    const bookingDate = entryData.date || localISODate(new Date(), tz);
    const periodCheck = this.isPeriodLocked(bookingDate);
    if (periodCheck.isLocked) {
      throw new Error(`GoBD-Revisionsschutz: Der Abrechnungsmonat ${bookingDate.slice(0, 7)} ist durch einen Monatsabschluss gesperrt. Neue Buchungen sind nicht mehr zulässig.`);
    }

    this.assertBookingDateAllowed(bookingDate, 'REGULAR', tz);

    const bookingUserId = entryData.userId || actorId;
    const user = this.users.find(u => u.id === bookingUserId);
    const project = this.projects.find(p => p.id === entryData.projectId);
    const client = project ? this.clients.find(c => c.id === project.clientId) : undefined;
    const task = entryData.taskId ? this.tasks.find(t => t.id === entryData.taskId) : undefined;

    if (project) {
      if (project.status === 'ARCHIVED' || project.status === 'COMPLETED') {
        throw new Error(`Das Projekt "${project.name}" ist ${project.status === 'ARCHIVED' ? 'archiviert' : 'abgeschlossen'} und für neue Buchungen gesperrt.`);
      }
      if (project.excludedUserIds && project.excludedUserIds.includes(bookingUserId)) {
        throw new Error(`Der Mitarbeiter ist aus dem Projekt "${project.name}" ausgeschlossen und für neue Buchungen gesperrt. Bisherige Buchungen bleiben unverändert erhalten.`);
      }
      if (project.restrictToAssignedMembers && (!project.assignedUserIds || !project.assignedUserIds.includes(bookingUserId))) {
        throw new Error(`Der Mitarbeiter ist dem Projekt "${project.name}" nicht als aktives Teammitglied zugewiesen.`);
      }
    }

    // Rate resolution
    const rateInfo = this.resolveRates(user?.id || actorId, project?.id, entryData.date);
    
    // Determine billable status:
    // 1. Explicit entryData flag
    // 2. Task-level flag (inherited during time booking)
    // 3. Project-level default (Internal projects = non-billable by default, Customer projects = billable)
    let isBillable: boolean;
    if (entryData.isBillable !== undefined) {
      isBillable = !!entryData.isBillable;
    } else if (task && task.isBillableDefault !== undefined) {
      isBillable = !!task.isBillableDefault;
    } else if (project) {
      isBillable = project.isBillableDefault !== undefined
        ? !!project.isBillableDefault
        : (project.projectType === 'INTERNAL_PROJECT' ? false : true);
    } else {
      isBillable = true;
    }

    const durationMinutes = entryData.durationMinutes || (
      entryData.startTime && entryData.endTime
        ? this.calculateMinutes(entryData.startTime, entryData.endTime)
        : 60
    );
    const durationHoursDecimal = Math.round((durationMinutes / 60) * 100) / 100;

    // Billing rate & amount: only active for billable entries
    const hourlyBillingRate = isBillable ? (entryData.hourlyBillingRate !== undefined ? entryData.hourlyBillingRate : rateInfo.billingRate) : 0;
    const calculatedAmount = Math.round(durationHoursDecimal * hourlyBillingRate * 100) / 100;

    // Cost rate & internal cost: ALWAYS active regardless of billability status
    const hourlyCostRate = entryData.hourlyCostRate !== undefined ? entryData.hourlyCostRate : rateInfo.costRate;
    const calculatedCost = Math.round(durationHoursDecimal * hourlyCostRate * 100) / 100;

    const entry: TimeEntry = {
      id: 'te-' + Date.now() + '-' + Math.random().toString(36).substring(2, 9),
      orgId: this.organization.id,
      userId: user?.id || actorId,
      userName: user?.name || 'Mitarbeiter',
      projectId: project?.id || '',
      projectName: project?.name || 'Allgemein',
      clientId: client?.id || '',
      clientName: client?.name || '',
      taskId: task?.id,
      taskName: task?.name,
      date: bookingDate,
      startTime: entryData.startTime,
      endTime: entryData.endTime,
      durationMinutes,
      durationHoursDecimal,
      breakMinutes: entryData.breakMinutes || 0,
      description: entryData.description || '',
      isBillable,
      hourlyBillingRate,
      calculatedAmount,
      hourlyCostRate,
      calculatedCost,
      currency: 'EUR',
      approvalStatus: entryData.approvalStatus || (project?.requireApproval ? 'DRAFT' : 'APPROVED'),
      isFavorite: entryData.isFavorite || false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    this.timeEntries.push(entry);

    this.logAudit({
      entityType: 'TIME_ENTRY',
      entityId: entry.id,
      action: 'CREATE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'User',
      changes: [{ field: 'entry', oldValue: null, newValue: `${entry.date} - ${entry.durationHoursDecimal}h` }]
    });

    return entry;
  }

  public updateTimeEntry(entryId: string, updates: Partial<TimeEntry>, actorId: string, reason?: string, clientTimeZone?: string): TimeEntry | null {
    const idx = this.timeEntries.findIndex(e => e.id === entryId);
    if (idx === -1) return null;

    const oldEntry = { ...this.timeEntries[idx] };
    const periodCheck = this.isPeriodLocked(oldEntry.date);
    if (periodCheck.isLocked) {
      throw new Error(`GoBD-Revisionsschutz: Der Eintrag liegt im abgeschlossenen und gesperrten Monat ${oldEntry.date.slice(0, 7)}. Änderungen sind gesetzlich unzulässig.`);
    }
    if (updates.date && updates.date !== oldEntry.date) {
      const newPeriodCheck = this.isPeriodLocked(updates.date);
      if (newPeriodCheck.isLocked) {
        throw new Error(`GoBD-Revisionsschutz: Das Ziel-Datum liegt im gesperrten Monat ${updates.date.slice(0, 7)}.`);
      }
    }

    const wasApproved = oldEntry.approvalStatus === 'APPROVED';

    let durationMinutes = updates.durationMinutes ?? oldEntry.durationMinutes;
    if (updates.startTime && updates.endTime) {
      // Netto-Dauer wie beim Anlegen: (Ende − Start) − Pause
      const brk = updates.breakMinutes ?? oldEntry.breakMinutes ?? 0;
      durationMinutes = Math.max(1, this.calculateMinutes(updates.startTime, updates.endTime) - brk);
    }
    if (updates.date && updates.date !== oldEntry.date) {
      this.assertBookingDateAllowed(updates.date, 'REGULAR', this.timeZoneFor(oldEntry.userId, actorId, clientTimeZone));
    }
    const durationHoursDecimal = Math.round((durationMinutes / 60) * 100) / 100;

    const isBillable = updates.isBillable ?? oldEntry.isBillable;
    const hourlyBillingRate = isBillable ? (updates.hourlyBillingRate ?? oldEntry.hourlyBillingRate) : 0;
    const calculatedAmount = Math.round(durationHoursDecimal * hourlyBillingRate * 100) / 100;
    const hourlyCostRate = updates.hourlyCostRate ?? oldEntry.hourlyCostRate ?? 65;
    const calculatedCost = Math.round(durationHoursDecimal * hourlyCostRate * 100) / 100;

    const isCorrectedAfterApproval = wasApproved;

    const updated: TimeEntry = {
      ...this.timeEntries[idx],
      ...updates,
      durationMinutes,
      durationHoursDecimal,
      isBillable,
      hourlyBillingRate,
      calculatedAmount,
      hourlyCostRate,
      calculatedCost,
      isCorrectedAfterApproval: isCorrectedAfterApproval || oldEntry.isCorrectedAfterApproval,
      correctionNote: isCorrectedAfterApproval
        ? `Nachträglich korrigiert am ${new Date().toLocaleDateString('de-DE')} durch ${this.users.find(u => u.id === actorId)?.name || 'Admin'}${reason ? `: ${reason}` : ''}`
        : oldEntry.correctionNote,
      updatedAt: new Date().toISOString()
    };

    this.timeEntries[idx] = updated;

    // Audit Logging: Section 8 requires complete audit record when editing (especially after approval)
    const changes = Object.keys(updates).map(k => ({
      field: k,
      oldValue: (oldEntry as any)[k],
      newValue: (updates as any)[k]
    })).filter(c => JSON.stringify(c.oldValue) !== JSON.stringify(c.newValue));

    if (changes.length > 0) {
      this.logAudit({
        entityType: 'TIME_ENTRY',
        entityId: entryId,
        action: wasApproved ? 'CORRECT_AFTER_APPROVAL' : 'UPDATE',
        userId: actorId,
        userName: this.users.find(u => u.id === actorId)?.name || 'User',
        changes,
        reason: reason || (wasApproved ? 'Nachträgliche Korrektur freigegebener Eintrag' : undefined)
      });
    }

    return updated;
  }

  public deleteTimeEntry(entryId: string, actorId: string): boolean {
    const idx = this.timeEntries.findIndex(e => e.id === entryId);
    if (idx === -1) return false;
    const deleted = this.timeEntries[idx];

    const periodCheck = this.isPeriodLocked(deleted.date);
    if (periodCheck.isLocked) {
      throw new Error(`GoBD-Revisionsschutz: Der Eintrag liegt im gesperrten Abrechnungsmonat ${deleted.date.slice(0, 7)} und darf nicht gelöscht werden.`);
    }

    this.timeEntries.splice(idx, 1);

    this.logAudit({
      entityType: 'TIME_ENTRY',
      entityId: entryId,
      action: 'DELETE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'User',
      changes: [{ field: 'entry', oldValue: `${deleted.date} ${deleted.description}`, newValue: null }]
    });

    return true;
  }

  public splitTimeEntry(entryId: string, parts: Array<{ durationMinutes: number; description?: string; taskId?: string }>, actorId: string): TimeEntry[] {
    const original = this.timeEntries.find(e => e.id === entryId);
    if (!original) return [];

    // Delete or replace original
    this.deleteTimeEntry(entryId, actorId);

    const created: TimeEntry[] = [];
    parts.forEach((p, i) => {
      const entry = this.createTimeEntry({
        ...original,
        id: undefined,
        durationMinutes: p.durationMinutes,
        description: p.description || `${original.description} (Teil ${i + 1})`,
        taskId: p.taskId || original.taskId,
        approvalStatus: 'DRAFT'
      }, actorId);
      created.push(entry);
    });

    return created;
  }

  public batchUpdateTimeEntries(entryIds: string[], updates: Partial<TimeEntry>, actorId: string): number {
    let count = 0;
    entryIds.forEach(id => {
      const res = this.updateTimeEntry(id, updates, actorId);
      if (res) count++;
    });
    return count;
  }

  public setApprovalStatus(entryIds: string[], status: 'APPROVED' | 'REJECTED', approverId: string): number {
    const roleInfo = this.getActorRoleInfo(approverId);
    // Regular employees cannot approve/reject
    if (roleInfo.isEmployee) {
      return 0;
    }
    const approver = roleInfo.user || this.users.find(u => u.id === approverId);
    let count = 0;
    const managedProjectIds = roleInfo.isProjectManager
      ? this.projects.filter(p => p.orgId === this.activeOrgId && (p.projectManagerId === approverId || p.managerUserIds?.includes(approverId))).map(p => p.id)
      : [];

    entryIds.forEach(id => {
      const idx = this.timeEntries.findIndex(e => e.id === id);
      if (idx !== -1) {
        const entry = this.timeEntries[idx];
        // Project managers can only approve entries for projects they manage
        if (roleInfo.isProjectManager && !managedProjectIds.includes(entry.projectId)) {
          return;
        }

        const old = this.timeEntries[idx].approvalStatus;
        this.timeEntries[idx].approvalStatus = status;
        this.timeEntries[idx].approvedBy = approver?.name || approverId;
        this.timeEntries[idx].approvedAt = new Date().toISOString();
        this.timeEntries[idx].updatedAt = new Date().toISOString();

        this.logAudit({
          entityType: 'TIME_ENTRY',
          entityId: id,
          action: status === 'APPROVED' ? 'APPROVE' : 'REJECT',
          userId: approverId,
          userName: approver?.name || 'Approver',
          changes: [{ field: 'approvalStatus', oldValue: old, newValue: status }]
        });
        count++;
      }
    });
    return count;
  }

  // --- Working Time (Allgemeine Tagesarbeitszeit - Section 20) ---
  public getWorkingTimeEntries(params?: { from?: string; to?: string; userId?: string }, actorId?: string): WorkingTimeEntry[] {
    const roleInfo = this.getActorRoleInfo(actorId);
    let list = this.workingTimeEntries.filter(w => w.orgId === this.activeOrgId);

    // Regular employees only see their own working times
    if (actorId && !roleInfo.isSuperAdmin && !roleInfo.isAdmin) {
      list = list.filter(w => w.userId === actorId);
    } else if (params?.userId) {
      list = list.filter(w => w.userId === params.userId);
    }

    if (params?.from) list = list.filter(w => w.date >= params.from!);
    if (params?.to) list = list.filter(w => w.date <= params.to!);
    list.sort((a, b) => b.date.localeCompare(a.date));
    return list;
  }

  public createOrUpdateWorkingTime(entryData: Partial<WorkingTimeEntry>, actorId: string, clientTimeZone?: string): WorkingTimeEntry {
    const tz = this.timeZoneFor(entryData.userId || actorId, actorId, clientTimeZone);
    const entryDate = entryData.date || localISODate(new Date(), tz);
    const periodCheck = this.isPeriodLocked(entryDate);
    if (periodCheck.isLocked) {
      throw new Error(`GoBD-Revisionsschutz: Die Arbeitszeit im Monat ${entryDate.slice(0, 7)} kann nicht geändert werden, da dieser Monat revisionssicher abgeschlossen und gesperrt ist.`);
    }

    const user = this.users.find(u => u.id === (entryData.userId || actorId));
    const dayType: DayType = entryData.dayType || 'REGULAR';
    const halfDay = entryData.halfDay === true;
    // Zukunftsgrenze nur für neue Einträge oder geänderte Datumswerte prüfen (Bestandsdaten bleiben editierbar)
    const prevForLimit = entryData.id ? this.workingTimeEntries.find(w => w.id === entryData.id) : undefined;
    if (!prevForLimit || prevForLimit.date !== entryDate || (prevForLimit.dayType || 'REGULAR') !== dayType) {
      this.assertBookingDateAllowed(entryDate, dayType, tz);
    }

    // Bei Ganztags-Abwesenheiten (Urlaub, Krankheit, Sonderurlaub, Elternzeit) werden keine
    // Arbeitszeiten erfasst. Nur bei regulärer Arbeitszeit oder halbtägiger Abwesenheit
    // (der gearbeitete Teil) werden Kommen/Gehen berechnet.
    const isFullDayAbsence = dayType !== 'REGULAR' && !halfDay;
    const hasTimes = !!(entryData.startTime && entryData.endTime);

    let grossMinutes = 0;
    let breakMin = 0;
    let netMinutes = 0;
    let netHours = 0;

    if (!isFullDayAbsence && hasTimes) {
      grossMinutes = this.calculateMinutes(entryData.startTime!, entryData.endTime!);
      breakMin = entryData.breakMinutes || 0;
      netMinutes = Math.max(0, grossMinutes - breakMin);
      netHours = Math.round((netMinutes / 60) * 100) / 100;
    }

    // Bearbeitungs-Modus: gezielter Update per id. Neu-Erstellen (kein id): immer neuen Eintrag anlegen (mehrere pro Tag erlaubt)
    const existingIdx = entryData.id
      ? this.workingTimeEntries.findIndex(w => w.id === entryData.id)
      : -1;

    if (existingIdx !== -1) {
      const previous = this.workingTimeEntries[existingIdx];
      // Auch das ursprüngliche Datum darf nicht in einem gesperrten Monat liegen (wie bei Projektzeiten)
      if (previous.date !== entryDate && this.isPeriodLocked(previous.date).isLocked) {
        throw new Error(`GoBD-Revisionsschutz: Der Eintrag liegt im abgeschlossenen und gesperrten Monat ${previous.date.slice(0, 7)}. Änderungen sind gesetzlich unzulässig.`);
      }
      this.workingTimeEntries[existingIdx] = {
        ...previous,
        ...entryData,
        dayType,
        halfDay,
        startTime: isFullDayAbsence ? '' : (entryData.startTime || previous.startTime || ''),
        endTime: isFullDayAbsence ? '' : (entryData.endTime || previous.endTime || ''),
        breakMinutes: breakMin,
        totalGrossMinutes: grossMinutes,
        totalNetMinutes: netMinutes,
        totalNetHoursDecimal: netHours,
        partialAbsence: dayType !== 'REGULAR' && halfDay && entryData.partialAbsence === true ? true : undefined,
        updatedAt: new Date().toISOString()
      };
      // GoBD-Nachvollziehbarkeit: Korrektur eines bestehenden Tageseintrags protokollieren
      this.logAudit({
        entityType: 'WORKING_TIME',
        entityId: previous.id,
        action: 'UPDATE',
        userId: actorId,
        userName: this.users.find(u => u.id === actorId)?.name || 'System',
        changes: [
          { field: 'dayType', oldValue: previous.dayType || 'REGULAR', newValue: dayType },
          { field: 'date', oldValue: previous.date, newValue: entryData.date }
        ]
      });
      this.saveToFile();
      return this.workingTimeEntries[existingIdx];
    } else {
      const entry: WorkingTimeEntry = {
        id: `wte-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`,
        orgId: this.organization.id,
        userId: user?.id || actorId,
        userName: user?.name,
        date: entryDate,
        dayType,
        halfDay,
        startTime: isFullDayAbsence ? '' : (entryData.startTime || '09:00'),
        endTime: isFullDayAbsence ? '' : (entryData.endTime || '17:00'),
        breakMinutes: breakMin,
        totalGrossMinutes: grossMinutes,
        totalNetMinutes: netMinutes,
        totalNetHoursDecimal: netHours,
        partialAbsence: dayType !== 'REGULAR' && halfDay && entryData.partialAbsence === true ? true : undefined,
        note: entryData.note,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      this.workingTimeEntries.push(entry);
      // GoBD-Nachvollziehbarkeit: Neuen Tageseintrag protokollieren
      this.logAudit({
        entityType: 'WORKING_TIME',
        entityId: entry.id,
        action: 'CREATE',
        userId: actorId,
        userName: this.users.find(u => u.id === actorId)?.name || 'System',
        changes: [
          { field: 'dayType', oldValue: null, newValue: dayType },
          { field: 'date', oldValue: null, newValue: entry.date }
        ]
      });
      this.saveToFile();
      return entry;
    }
  }

  public deleteWorkingTimeEntry(entryId: string, actorId: string): boolean {
    const idx = this.workingTimeEntries.findIndex(e => e.id === entryId);
    if (idx === -1) return false;
    const deleted = this.workingTimeEntries[idx];

    const periodCheck = this.isPeriodLocked(deleted.date);
    if (periodCheck.isLocked) {
      throw new Error(`GoBD-Revisionsschutz: Der Eintrag liegt im gesperrten Abrechnungsmonat ${deleted.date.slice(0, 7)} und darf nicht gelöscht werden.`);
    }

    this.workingTimeEntries.splice(idx, 1);
    this.logAudit({
      entityType: 'WORKING_TIME',
      entityId: entryId,
      action: 'DELETE',
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'User',
      changes: [{ field: 'entry', oldValue: `${deleted.date} ${deleted.dayType}`, newValue: null }]
    });
    this.saveToFile();
    return true;
  }

  // --- Working Time Summary & Sanity Check (Section 20) ---
  public getWorkingTimeSummary(userId: string, month: string, range?: { from: string; to: string }) {
    const user = this.users.find(u => u.id === userId);
    const from = range ? range.from : `${month}-01`;
    const to = range ? range.to : `${month}-31`;

    const workingEntries = this.workingTimeEntries.filter(w => w.userId === userId && w.date >= from && w.date <= to);
    const projectEntries = this.timeEntries.filter(t => t.userId === userId && t.date >= from && t.date <= to);

    const actualProjectHours = projectEntries.reduce((sum, t) => sum + t.durationHoursDecimal, 0);

    // Calculate Target hours for workdays in month, accounting for configured state holidays (e.g. Berlin Frauentag 8. März)
    const [yearStr, monthStr] = month.split('-');
    const year = parseInt(yearStr, 10);
    const m = parseInt(monthStr, 10) - 1;
    const daysInMonth = new Date(year, m + 1, 0).getDate();
    const startDate = range ? range.from : `${month}-01`;
    const endDate = range ? range.to : `${month}-${String(daysInMonth).padStart(2, '0')}`;
    const userWorkDays = user?.workDays || [1, 2, 3, 4, 5];
    const stateCode = this.organization.stateLocation || 'DE-BE';
    const dailyTargetHours = user?.dailyTargetHours || 8.0;

    const workdaysData = getWorkingDaysInRange(startDate, endDate, stateCode, userWorkDays);
    const targetWorkDays = workdaysData.totalWorkdays;

    // --- Arbeitszeit-Art-Logik (Anrechnung von Abwesenheiten & Neutralisierung bei Elternzeit) ---
    // Set der regulären Arbeitstage (nur Werktage, keine Feiertage) für die Neutralisierung.
    const workdayDatesSet = new Set(workdaysData.workdayDates || []);

    let actualWorkedHours = 0;   // Tatsächlich gearbeitete Netto-Stunden (Regulär + halbtägige Abwesenheit)
    let creditedHours = 0;       // Angerechnete Stunden aus Urlaub/Krankheit/Sonderurlaub
    let creditedDays = 0;        // Anzahl angerechneter Abwesenheitstage (Halbtag zählt 0,5)
    let parentalLeaveDays = 0;   // Anzahl Elternzeit-Tage auf regulären Arbeitstagen (neutralisiert)
    let partialParentalHours = 0; // Teilzeitige Elternzeit (Stunden) reduziert die Sollzeit

    workingEntries.forEach(w => {
      const dt: DayType = w.dayType || 'REGULAR';
      const isHalf = w.halfDay === true;
      if (dt !== 'REGULAR' && w.partialAbsence) {
        // Teilzeitige Abwesenheit: Start/Ende beschreiben die Abwesenheit selbst
        if (dt === 'PARENTAL_LEAVE') {
          partialParentalHours += w.totalNetHoursDecimal;
        } else {
          creditedHours += w.totalNetHoursDecimal;
          creditedDays += dailyTargetHours > 0 ? w.totalNetHoursDecimal / dailyTargetHours : 0;
        }
        return;
      }
      if (dt === 'REGULAR') {
        actualWorkedHours += w.totalNetHoursDecimal;
      } else if (dt === 'PARENTAL_LEAVE') {
        // Elternzeit neutralisiert die Sollzeit dieses Tages (weder Soll noch Ist).
        if (workdayDatesSet.has(w.date)) {
          parentalLeaveDays += 1;
        }
        // Bei halbtägiger Elternzeit wird der gearbeitete Teil dennoch als Ist gezählt.
        if (isHalf) {
          actualWorkedHours += w.totalNetHoursDecimal;
        }
      } else {
        // VACATION / SICK / SPECIAL_LEAVE: angerechnet (Saldo neutral)
        if (isHalf) {
          creditedHours += 0.5 * dailyTargetHours;
          creditedDays += 0.5;
          actualWorkedHours += w.totalNetHoursDecimal; // gearbeitete Hälfte zählt zusätzlich
        } else if (workdayDatesSet.has(w.date)) {
          // Ganztägige Abwesenheit wird nur an Soll-Arbeitstagen angerechnet (nicht an Wochenenden/Feiertagen)
          creditedHours += dailyTargetHours;
          creditedDays += 1;
        }
      }
    });

    // Elternzeit reduziert die effektive Sollzeit (halbtägige Elternzeit = halber Tag Soll).
    const parentalHalfDays = workingEntries.filter(
      w => (w.dayType === 'PARENTAL_LEAVE') && w.halfDay === true && !w.partialAbsence && workdayDatesSet.has(w.date)
    ).length;
    const parentalReductionDays = parentalLeaveDays - (parentalHalfDays * 0.5);
    const effectiveTargetDays = Math.max(0, targetWorkDays - parentalReductionDays);

    const targetHoursTotal = Math.round(Math.max(0, effectiveTargetDays * dailyTargetHours - partialParentalHours) * 100) / 100;
    const actualWorkingHours = actualWorkedHours + creditedHours;
    const balanceHours = Math.round((actualWorkingHours - targetHoursTotal) * 100) / 100;

    // Gesamt-Ist für die einheitliche Zeiterfassung: Projektzeiten + Arbeitszeit ohne Projekt + angerechnete Abwesenheiten.
    // Altdaten (vor der Zusammenführung) enthalten oft eine reguläre Tagesarbeitszeit als "Rahmen" (z. B. 09–17 Uhr),
    // innerhalb derer zusätzlich Projektzeiten gebucht wurden. Damit diese Stunden nicht doppelt zählen, wird die
    // zeitliche Überschneidung zwischen regulärer Arbeitszeit und Projektzeiten je Tag abgezogen.
    const overlapMinutes = StorageService.computeWorkProjectOverlapMinutes(
      workingEntries.filter(w => (w.dayType || 'REGULAR') === 'REGULAR'),
      projectEntries
    );
    const totalActualHours = Math.round((actualProjectHours + actualWorkingHours - overlapMinutes / 60) * 100) / 100;
    const totalBalanceHours = Math.round((totalActualHours - targetHoursTotal) * 100) / 100;

    // Daily Sanity Check: Warn if project time > working time
    const daysMap = new Map<string, { workH: number; projectH: number }>();
    workingEntries.forEach(w => {
      const d = daysMap.get(w.date) || { workH: 0, projectH: 0 };
      d.workH += w.totalNetHoursDecimal;
      daysMap.set(w.date, d);
    });
    projectEntries.forEach(t => {
      const d = daysMap.get(t.date) || { workH: 0, projectH: 0 };
      d.projectH += t.durationHoursDecimal;
      daysMap.set(t.date, d);
    });

    const sanityDiscrepancies: Array<{ date: string; workHours: number; projectHours: number; diff: number }> = [];
    daysMap.forEach((v, date) => {
      if (v.projectH > v.workH && v.workH > 0) {
        sanityDiscrepancies.push({
          date,
          workHours: v.workH,
          projectHours: v.projectH,
          diff: Math.round((v.projectH - v.workH) * 100) / 100
        });
      }
    });

    return {
      userId,
      userName: user?.name,
      month,
      from: startDate,
      to: endDate,
      stateLocation: stateCode,
      holidaysInMonth: workdaysData.holidaysInRange,
      targetWorkDays,
      effectiveTargetDays: Math.round(effectiveTargetDays * 100) / 100,
      targetHoursTotal,
      actualWorkingHours: Math.round(actualWorkingHours * 100) / 100,
      actualWorkedHours: Math.round(actualWorkedHours * 100) / 100,
      creditedHours: Math.round(creditedHours * 100) / 100,
      creditedDays: Math.round(creditedDays * 100) / 100,
      parentalLeaveDays: Math.round(parentalReductionDays * 100) / 100,
      actualProjectHours: Math.round(actualProjectHours * 100) / 100,
      balanceHours,
      isOvertime: balanceHours > 0,
      dailyTargetHours,
      totalActualHours,
      totalBalanceHours,
      sanityDiscrepancies
    };
  }

  // --- Forecast Planning (Plan vs. Ist - Section 21) ---
  public getForecasts(month?: string, projectId?: string, actorId?: string): ForecastEntry[] {
    const roleInfo = this.getActorRoleInfo(actorId);
    let list = this.forecasts.filter(f => f.orgId === this.activeOrgId);

    if (actorId && !roleInfo.isSuperAdmin && !roleInfo.isAdmin) {
      if (roleInfo.isProjectManager) {
        const managedProjectIds = this.projects
          .filter(p => p.orgId === this.activeOrgId && (p.projectManagerId === actorId || p.managerUserIds?.includes(actorId)))
          .map(p => p.id);
        list = list.filter(f => managedProjectIds.includes(f.projectId) || f.userId === actorId);
      } else {
        list = list.filter(f => f.userId === actorId);
      }
    }

    if (month) list = list.filter(f => f.month === month);
    if (projectId) list = list.filter(f => f.projectId === projectId);
    return list;
  }

  public saveForecast(entry: Partial<ForecastEntry>, actorId: string): ForecastEntry {
    const user = this.users.find(u => u.id === entry.userId);
    const project = this.projects.find(p => p.id === entry.projectId);

    // Rate resolution at time of forecast planning
    const rates = this.resolveRates(entry.userId!, entry.projectId, `${entry.month}-01`);
    const appliedBillingRate = project?.billingModel === 'FIXED_PRICE' ? 0 : rates.billingRate;
    const appliedCostRate = rates.costRate;

    const plannedHours = entry.plannedHours || 0;
    const plannedRevenue = project?.billingModel === 'FIXED_PRICE'
      ? (project.totalFixedPrice || 0)
      : Math.round(plannedHours * appliedBillingRate * 100) / 100;
    const plannedCost = Math.round(plannedHours * appliedCostRate * 100) / 100;
    const plannedMargin = plannedRevenue - plannedCost;

    // Check existing version
    const activeOrg = this.activeOrgId || this.organization.id;
    const existing = this.forecasts.filter(f => f.orgId === activeOrg && f.projectId === entry.projectId && f.userId === entry.userId && f.month === entry.month);
    const nextVersion = existing.length > 0 ? Math.max(...existing.map(e => e.version)) + 1 : 1;
    const previousPlannedHours = existing.length > 0 ? existing.sort((a, b) => b.version - a.version)[0].plannedHours : undefined;

    const newForecast: ForecastEntry = {
      id: 'fc-' + (Date.now() + Math.floor(Math.random() * 1000)),
      orgId: activeOrg,
      projectId: entry.projectId!,
      projectName: project?.name || '',
      userId: entry.userId!,
      userName: user?.name || '',
      month: entry.month || new Date().toISOString().substring(0, 7),
      plannedHours,
      appliedBillingRate,
      appliedCostRate,
      plannedRevenue,
      plannedCost,
      plannedMargin,
      version: nextVersion,
      changeReason: entry.changeReason || (nextVersion === 1 ? 'INITIAL_PLANNING' : 'OTHER'),
      changeNote: entry.changeNote || '',
      createdBy: actorId,
      createdAt: new Date().toISOString()
    };

    this.forecasts.push(newForecast);

    const actorUser = this.users.find(u => u.id === actorId);
    this.logAudit({
      entityType: 'FORECAST',
      entityId: newForecast.id,
      action: nextVersion === 1 ? 'CREATE' : 'UPDATE',
      userId: actorId,
      userName: actorUser?.name || 'Admin',
      changes: [
        {
          field: 'plannedHours',
          oldValue: previousPlannedHours !== undefined ? `${previousPlannedHours}h` : null,
          newValue: `${plannedHours}h`
        },
        {
          field: 'version',
          oldValue: previousPlannedHours !== undefined ? `v${nextVersion - 1}` : null,
          newValue: `v${nextVersion}`
        },
        {
          field: 'changeReason',
          oldValue: null,
          newValue: newForecast.changeReason || 'INITIAL_PLANNING'
        }
      ],
      reason: newForecast.changeNote || `Forecast ${newForecast.changeReason || 'Planung'}`
    });

    return newForecast;
  }

  public getForecastHistory(projectId?: string, userId?: string, month?: string): ForecastAuditHistoryItem[] {
    let list = this.forecasts.filter(f => f.orgId === this.activeOrgId);
    if (projectId) list = list.filter(f => f.projectId === projectId);
    if (userId) list = list.filter(f => f.userId === userId);
    if (month) list = list.filter(f => f.month === month);

    // Sort by createdAt descending
    list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return list.map(f => {
      const creator = this.users.find(u => u.id === f.createdBy);
      const prev = this.forecasts.find(
        other => other.orgId === this.activeOrgId && other.projectId === f.projectId && other.userId === f.userId && other.month === f.month && other.version === f.version - 1
      );
      return {
        id: f.id,
        forecastId: f.id,
        projectId: f.projectId,
        projectName: f.projectName,
        userId: f.userId,
        userName: f.userName,
        month: f.month,
        plannedHours: f.plannedHours,
        previousPlannedHours: prev ? prev.plannedHours : undefined,
        version: f.version,
        changeReason: f.changeReason,
        changeNote: f.changeNote,
        createdById: f.createdBy,
        createdByName: creator?.name || 'System',
        createdAt: f.createdAt
      };
    });
  }

  /**
   * Lese-Daten für das Mehrmonats-Planungsraster: neueste Planversion je Projekt × Person × Monat
   * (Rollenfilter wie getForecasts), Ist-Stunden für vergangene/laufende Monate und die
   * Kapazität je Person und Monat aus getEmployeeCapacitySummary. Keine Finanzwerte.
   */
  public getForecastGrid(fromMonth: string, monthCount: number, actorId?: string): ForecastGridResponse {
    const count = Math.min(24, Math.max(1, Math.floor(monthCount) || 6));
    const currentMonth = localISODate().substring(0, 7);
    const start = isMonthKey(fromMonth) ? fromMonth : currentMonth;
    const months = monthRange(start, count);
    const monthSet = new Set(months);

    const latest = new Map<string, ForecastEntry>();
    this.getForecasts(undefined, undefined, actorId)
      .filter(f => monthSet.has(f.month))
      .forEach(f => {
        const key = `${f.projectId}__${f.userId}__${f.month}`;
        const prev = latest.get(key);
        if (!prev || prev.version < f.version) latest.set(key, f);
      });

    const rowsMap = new Map<string, ForecastGridRowMeta>();
    const cells: ForecastGridCell[] = [];
    latest.forEach(fc => {
      const project = this.projects.find(p => p.id === fc.projectId);
      if (!project) return;
      const rowKey = `${fc.projectId}__${fc.userId}`;
      if (!rowsMap.has(rowKey)) {
        const user = this.users.find(u => u.id === fc.userId);
        rowsMap.set(rowKey, {
          projectId: project.id,
          projectName: project.name,
          clientId: project.clientId,
          clientName: project.clientName || this.clients.find(c => c.id === project.clientId)?.name || '',
          billingModel: project.billingModel || 'TIME_AND_MATERIAL',
          userId: fc.userId,
          userName: user?.name || fc.userName || fc.userId,
        });
      }
      const cell: ForecastGridCell = { projectId: fc.projectId, userId: fc.userId, month: fc.month, plannedHours: fc.plannedHours };
      if (fc.month <= currentMonth) {
        const [y, m] = fc.month.split('-').map(n => parseInt(n, 10));
        const to = `${fc.month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
        const actual = this.timeEntries
          .filter(t => t.orgId === this.activeOrgId && t.projectId === fc.projectId && t.userId === fc.userId && t.date >= `${fc.month}-01` && t.date <= to)
          .reduce((sum, t) => sum + t.durationHoursDecimal, 0);
        cell.actualHours = Math.round(actual * 10) / 10;
      }
      cells.push(cell);
    });

    const visibleUserIds = new Set(Array.from(rowsMap.values()).map(r => r.userId));
    const capacity: ForecastCapacityMap = {};
    if (visibleUserIds.size > 0) {
      months.forEach(month => {
        const summary = this.getEmployeeCapacitySummary({ periodType: 'MONTH', periodKey: month });
        summary.employees.forEach((e: any) => {
          if (!visibleUserIds.has(e.userId)) return;
          (capacity[e.userId] ||= {})[month] = {
            capacityHours: e.targetCapacityHours,
            plannedHours: e.totalPlannedHours,
            isOverbooked: e.isOverbooked,
            overbookingHours: e.overbookingHours,
          };
        });
      });
    }

    return { months, currentMonth, rows: Array.from(rowsMap.values()), cells, capacity };
  }

  public getForecastPlanVsActual(month: string): ForecastComparisonItem[] {
    const list: ForecastComparisonItem[] = [];
    const [yearStr, monthStr] = month.split('-');
    const year = parseInt(yearStr, 10);
    const m = parseInt(monthStr, 10) - 1;
    const daysInMonth = new Date(year, m + 1, 0).getDate();
    const startDate = `${month}-01`;
    const endDate = `${month}-${String(daysInMonth).padStart(2, '0')}`;
    const stateCode = this.organization.stateLocation || 'DE-BE';

    // Calculate passed workdays in month for extrapolation taking into account state holidays
    const today = new Date();
    const todayStr = localISODate(today);
    const isCurrentMonth = today.getFullYear() === year && today.getMonth() === m;

    const workdaysInfo = getWorkingDaysInRange(startDate, endDate, stateCode);
    const totalWorkDays = workdaysInfo.totalWorkdays;
    const passedWorkDays = isCurrentMonth
      ? workdaysInfo.workdayDates.filter(d => d <= todayStr).length
      : (endDate < todayStr ? totalWorkDays : 0);

    const extrapolationFactor = (passedWorkDays > 0 && isCurrentMonth) ? (totalWorkDays / passedWorkDays) : 1;

    // Group active forecasts by project & user (latest version) for current organization only
    const activeForecasts = this.forecasts.filter(f => f.orgId === this.activeOrgId && f.month === month);
    const map = new Map<string, ForecastEntry>();
    activeForecasts.forEach(f => {
      const key = `${f.projectId}_${f.userId}`;
      const prev = map.get(key);
      if (!prev || prev.version < f.version) {
        map.set(key, f);
      }
    });

    map.forEach(fc => {
      const project = this.projects.find(p => p.id === fc.projectId);
      const from = `${month}-01`;
      const to = `${month}-${daysInMonth}`;
      const actualEntries = this.timeEntries.filter(t => t.orgId === this.activeOrgId && t.projectId === fc.projectId && t.userId === fc.userId && t.date >= from && t.date <= to);

      const actualHoursSoFar = actualEntries.reduce((sum, e) => sum + e.durationHoursDecimal, 0);
      const actualRevenueSoFar = actualEntries.reduce((sum, e) => sum + e.calculatedAmount, 0);
      const actualCostSoFar = actualEntries.reduce((sum, e) => sum + (e.calculatedCost || 0), 0);

      const extrapolatedHoursMonthEnd = Math.round(actualHoursSoFar * extrapolationFactor * 10) / 10;
      const extrapolatedRevenueMonthEnd = Math.round(actualRevenueSoFar * extrapolationFactor * 100) / 100;
      const extrapolatedCostMonthEnd = Math.round(actualCostSoFar * extrapolationFactor * 100) / 100;

      const deviationHours = fc.plannedHours > 0 ? ((extrapolatedHoursMonthEnd - fc.plannedHours) / fc.plannedHours) * 100 : 0;
      const deviationRevenue = fc.plannedRevenue > 0 ? ((extrapolatedRevenueMonthEnd - fc.plannedRevenue) / fc.plannedRevenue) * 100 : 0;
      const deviationCost = fc.plannedCost > 0 ? ((extrapolatedCostMonthEnd - fc.plannedCost) / fc.plannedCost) * 100 : 0;

      const isHoursThresholdExceeded = Math.abs(deviationHours) >= this.thresholdPercent;
      const isRevenueThresholdExceeded = Math.abs(deviationRevenue) >= this.thresholdPercent;
      const isCostThresholdExceeded = Math.abs(deviationCost) >= this.thresholdPercent;
      const isThresholdExceeded = isHoursThresholdExceeded || isRevenueThresholdExceeded || isCostThresholdExceeded;

      list.push({
        projectId: fc.projectId,
        projectName: fc.projectName,
        userId: fc.userId,
        userName: fc.userName,
        month: fc.month,
        billingModel: project?.billingModel || 'TIME_AND_MATERIAL',
        plannedHours: fc.plannedHours,
        plannedRevenue: fc.plannedRevenue,
        plannedCost: fc.plannedCost,
        actualHoursSoFar: Math.round(actualHoursSoFar * 10) / 10,
        actualRevenueSoFar: Math.round(actualRevenueSoFar * 100) / 100,
        actualCostSoFar: Math.round(actualCostSoFar * 100) / 100,
        extrapolatedHoursMonthEnd,
        extrapolatedRevenueMonthEnd,
        extrapolatedCostMonthEnd,
        hoursDeviationPercent: Math.round(deviationHours * 10) / 10,
        revenueDeviationPercent: Math.round(deviationRevenue * 10) / 10,
        costDeviationPercent: Math.round(deviationCost * 10) / 10,
        isHoursThresholdExceeded,
        isRevenueThresholdExceeded,
        isCostThresholdExceeded,
        isThresholdExceeded,
        changeReason: fc.changeReason,
        changeNote: fc.changeNote,
        version: fc.version
      });
    });

    return list;
  }

  /**
   * Aggregated Project Forecast Planning with Period Filters (Monthly, Quarterly, Yearly, Custom)
   * Includes revenue (€), margin (€ / %), costs, capacity, holiday calibration, and drilldowns.
   */
  public getProjectForecastSummary(options: {
    periodType?: 'MONTH' | 'QUARTER' | 'HALF_YEAR' | 'YEAR' | 'CUSTOM';
    periodKey?: string;
    clientId?: string;
    billingModel?: string;
    search?: string;
    thresholdPercent?: number;
  }) {
    const periodType = options.periodType || 'MONTH';
    const periodKey = options.periodKey || localISODate().substring(0, 7);
    const threshold = options.thresholdPercent !== undefined ? options.thresholdPercent : this.thresholdPercent;
    const stateCode = this.organization.stateLocation || 'DE-BE';

    const monthNamesDE = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
    const monthShortDE = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];

    let months: string[] = [];
    let startDate = '';
    let endDate = '';
    let periodLabel = '';

    if (periodType === 'MONTH' || /^\d{4}-\d{2}$/.test(periodKey)) {
      const [yStr, mStr] = periodKey.split('-');
      const y = parseInt(yStr, 10);
      const m = parseInt(mStr, 10);
      const days = new Date(y, m, 0).getDate();
      months = [periodKey];
      startDate = `${periodKey}-01`;
      endDate = `${periodKey}-${String(days).padStart(2, '0')}`;
      periodLabel = `${monthNamesDE[m - 1]} ${y}`;
    } else if (periodType === 'QUARTER' || /^\d{4}-Q[1-4]$/.test(periodKey)) {
      const y = parseInt(periodKey.substring(0, 4), 10);
      const q = parseInt(periodKey.substring(6, 7), 10);
      if (q === 1) {
        months = [`${y}-01`, `${y}-02`, `${y}-03`];
        startDate = `${y}-01-01`;
        endDate = `${y}-03-31`;
        periodLabel = `Q1 ${y} (Jan - Mär)`;
      } else if (q === 2) {
        months = [`${y}-04`, `${y}-05`, `${y}-06`];
        startDate = `${y}-04-01`;
        endDate = `${y}-06-30`;
        periodLabel = `Q2 ${y} (Apr - Jun)`;
      } else if (q === 3) {
        months = [`${y}-07`, `${y}-08`, `${y}-09`];
        startDate = `${y}-07-01`;
        endDate = `${y}-09-30`;
        periodLabel = `Q3 ${y} (Jul - Sep)`;
      } else {
        months = [`${y}-10`, `${y}-11`, `${y}-12`];
        startDate = `${y}-10-01`;
        endDate = `${y}-12-31`;
        periodLabel = `Q4 ${y} (Okt - Dez)`;
      }
    } else if (periodType === 'HALF_YEAR' || /^\d{4}-H[1-2]$/.test(periodKey)) {
      const y = parseInt(periodKey.substring(0, 4), 10);
      const h = parseInt(periodKey.substring(6, 7), 10);
      if (h === 1) {
        months = [`${y}-01`, `${y}-02`, `${y}-03`, `${y}-04`, `${y}-05`, `${y}-06`];
        startDate = `${y}-01-01`;
        endDate = `${y}-06-30`;
        periodLabel = `H1 ${y} (1. Halbjahr)`;
      } else {
        months = [`${y}-07`, `${y}-08`, `${y}-09`, `${y}-10`, `${y}-11`, `${y}-12`];
        startDate = `${y}-07-01`;
        endDate = `${y}-12-31`;
        periodLabel = `H2 ${y} (2. Halbjahr)`;
      }
    } else if (periodType === 'YEAR' || /^\d{4}$/.test(periodKey)) {
      const y = parseInt(periodKey.substring(0, 4), 10);
      months = Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, '0')}`);
      startDate = `${y}-01-01`;
      endDate = `${y}-12-31`;
      periodLabel = `Gesamtjahr ${y}`;
    } else {
      months = ['2026-08'];
      startDate = '2026-08-01';
      endDate = '2026-08-31';
      periodLabel = 'August 2026';
    }

    // Workdays in the entire period with holiday awareness
    const periodWorkdaysInfo = getWorkingDaysInRange(startDate, endDate, stateCode);
    const totalWorkdaysInPeriod = periodWorkdaysInfo.totalWorkdays;

    const today = new Date();
    const todayStr = localISODate(today);
    const isPastPeriod = endDate < todayStr;
    const isFuturePeriod = startDate > todayStr;
    const passedWorkdaysInPeriod = isPastPeriod
      ? totalWorkdaysInPeriod
      : isFuturePeriod
        ? 0
        : periodWorkdaysInfo.workdayDates.filter(d => d <= todayStr).length;

    const periodExtrapolationFactor = (passedWorkdaysInPeriod > 0 && !isPastPeriod && !isFuturePeriod)
      ? (totalWorkdaysInPeriod / passedWorkdaysInPeriod)
      : 1;

    // Filter active contracted projects of current organization only (Requirement: vorerst nur beauftragte Projekte)
    let projectList = this.projects.filter(p => p.orgId === this.activeOrgId && p.status === 'ACTIVE' && p.clientId !== 'c-5');

    if (options.clientId) {
      projectList = projectList.filter(p => p.clientId === options.clientId);
    }
    if (options.billingModel) {
      projectList = projectList.filter(p => p.billingModel === options.billingModel);
    }
    if (options.search) {
      const s = options.search.toLowerCase();
      projectList = projectList.filter(p =>
        p.name.toLowerCase().includes(s) ||
        p.projectNumber.toLowerCase().includes(s) ||
        p.clientName.toLowerCase().includes(s)
      );
    }

    const projectsSummary: ProjectForecastSummary[] = [];

    projectList.forEach(project => {
      // 1. Gather all forecast entries for this project in the period
      const projectForecasts = this.forecasts.filter(f => f.orgId === this.activeOrgId && f.projectId === project.id && months.includes(f.month));
      // Deduplicate to latest version per user per month
      const forecastMap = new Map<string, ForecastEntry>();
      projectForecasts.forEach(f => {
        const key = `${f.month}_${f.userId}`;
        const existing = forecastMap.get(key);
        if (!existing || existing.version < f.version) {
          forecastMap.set(key, f);
        }
      });
      const activePeriodForecasts = Array.from(forecastMap.values());

      // 2. Gather all actual time entries for this project in the period
      // Rule: Non-billable hours are considered in Forecast/Capacity management ONLY for Time-&-Material projects (not for Fixed Price projects).
      const isTmProject = project.billingModel === 'TIME_AND_MATERIAL';
      const actualEntries = this.timeEntries.filter(
        t => t.orgId === this.activeOrgId &&
             t.projectId === project.id && 
             t.date >= startDate && 
             t.date <= endDate &&
             (isTmProject ? true : t.isBillable)
      );

      const actualHoursSoFar = Math.round(actualEntries.reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
      const actualRevenueSoFar = Math.round(actualEntries.reduce((sum, e) => sum + e.calculatedAmount, 0) * 100) / 100;
      const actualCostSoFar = Math.round(actualEntries.reduce((sum, e) => sum + (e.calculatedCost || 0), 0) * 100) / 100;
      const actualMarginSoFar = Math.round((actualRevenueSoFar - actualCostSoFar) * 100) / 100;
      const actualMarginPercentSoFar = actualRevenueSoFar > 0 ? Math.round((actualMarginSoFar / actualRevenueSoFar) * 1000) / 10 : 0;

      // 3. Calculate Planned Totals
      let plannedHours = 0;
      let plannedRevenue = 0;
      let plannedCost = 0;

      activePeriodForecasts.forEach(fc => {
        plannedHours += fc.plannedHours;
        plannedRevenue += fc.plannedRevenue;
        plannedCost += fc.plannedCost;
      });

      plannedHours = Math.round(plannedHours * 10) / 10;
      plannedRevenue = Math.round(plannedRevenue * 100) / 100;
      plannedCost = Math.round(plannedCost * 100) / 100;
      const plannedMargin = Math.round((plannedRevenue - plannedCost) * 100) / 100;
      const plannedMarginPercent = plannedRevenue > 0 ? Math.round((plannedMargin / plannedRevenue) * 1000) / 10 : 0;

      // 4. Extrapolations (Hochrechnungen)
      let extrapolatedHoursEnd = 0;
      let extrapolatedRevenueEnd = 0;
      let extrapolatedCostEnd = 0;

      if (isPastPeriod) {
        extrapolatedHoursEnd = actualHoursSoFar;
        extrapolatedRevenueEnd = actualRevenueSoFar;
        extrapolatedCostEnd = actualCostSoFar;
      } else if (isFuturePeriod) {
        extrapolatedHoursEnd = plannedHours;
        extrapolatedRevenueEnd = plannedRevenue;
        extrapolatedCostEnd = plannedCost;
      } else {
        // Ongoing period: monthly weighted extrapolation
        let extHours = 0;
        let extRev = 0;
        let extCost = 0;

        months.forEach(m => {
          const [mY, mM] = m.split('-').map(Number);
          const mDays = new Date(mY, mM, 0).getDate();
          const mStart = `${m}-01`;
          const mEnd = `${m}-${String(mDays).padStart(2, '0')}`;
          const mEntries = actualEntries.filter(t => t.date >= mStart && t.date <= mEnd);
          const mActualH = mEntries.reduce((sum, e) => sum + e.durationHoursDecimal, 0);
          const mActualRev = mEntries.reduce((sum, e) => sum + e.calculatedAmount, 0);
          const mActualCost = mEntries.reduce((sum, e) => sum + (e.calculatedCost || 0), 0);

          const mForecasts = activePeriodForecasts.filter(f => f.month === m);
          const mPlannedH = mForecasts.reduce((sum, f) => sum + f.plannedHours, 0);
          const mPlannedRev = mForecasts.reduce((sum, f) => sum + f.plannedRevenue, 0);
          const mPlannedCost = mForecasts.reduce((sum, f) => sum + f.plannedCost, 0);

          if (mEnd < todayStr) {
            // Past month in quarter
            extHours += mActualH;
            extRev += mActualRev;
            extCost += mActualCost;
          } else if (mStart > todayStr) {
            // Future month in quarter
            extHours += mPlannedH;
            extRev += mPlannedRev;
            extCost += mPlannedCost;
          } else {
            // Current month in quarter
            const mWorkdaysInfo = getWorkingDaysInRange(mStart, mEnd, stateCode);
            const mPassedWorkdays = mWorkdaysInfo.workdayDates.filter(d => d <= todayStr).length;
            const mFactor = (mPassedWorkdays > 0) ? (mWorkdaysInfo.totalWorkdays / mPassedWorkdays) : 1;
            extHours += mActualH * mFactor;
            extRev += mActualRev * mFactor;
            extCost += mActualCost * mFactor;
          }
        });

        extrapolatedHoursEnd = Math.round(extHours * 10) / 10;
        extrapolatedRevenueEnd = Math.round(extRev * 100) / 100;
        extrapolatedCostEnd = Math.round(extCost * 100) / 100;
      }

      // For Fixed Price, revenue is the fixed price allocation/total
      if (project.billingModel === 'FIXED_PRICE') {
        extrapolatedRevenueEnd = project.totalFixedPrice || plannedRevenue;
      }

      const extrapolatedMarginEnd = Math.round((extrapolatedRevenueEnd - extrapolatedCostEnd) * 100) / 100;
      const extrapolatedMarginPercentEnd = extrapolatedRevenueEnd > 0
        ? Math.round((extrapolatedMarginEnd / extrapolatedRevenueEnd) * 1000) / 10
        : 0;

      // 5. Deviations & Alerts (Hours, Revenue, Cost)
      const hoursDeviationPercent = plannedHours > 0
        ? Math.round(((extrapolatedHoursEnd - plannedHours) / plannedHours) * 1000) / 10
        : 0;
      const revenueDeviationPercent = plannedRevenue > 0
        ? Math.round(((extrapolatedRevenueEnd - plannedRevenue) / plannedRevenue) * 1000) / 10
        : 0;
      const costDeviationPercent = plannedCost > 0
        ? Math.round(((extrapolatedCostEnd - plannedCost) / plannedCost) * 1000) / 10
        : 0;

      const isHoursThresholdExceeded = Math.abs(hoursDeviationPercent) >= threshold;
      const isRevenueThresholdExceeded = Math.abs(revenueDeviationPercent) >= threshold;
      const isCostThresholdExceeded = Math.abs(costDeviationPercent) >= threshold;
      const isThresholdExceeded = isHoursThresholdExceeded || isRevenueThresholdExceeded || isCostThresholdExceeded;

      const alertSeverity = isThresholdExceeded
        ? 'CRITICAL'
        : (Math.abs(hoursDeviationPercent) >= 10 || Math.abs(costDeviationPercent) >= 10 || Math.abs(revenueDeviationPercent) >= 10)
          ? 'WARNING'
          : 'OK';

      const remainingBudgetHours = project.budgetHours ? Math.round(Math.max(0, project.budgetHours - actualHoursSoFar) * 10) / 10 : undefined;
      const hoursBurnPercent = project.budgetHours ? Math.round((actualHoursSoFar / project.budgetHours) * 100) : undefined;

      // Fixed Price and Milestone Metrics
      const fixedPriceAllocations = project.fixedPriceAllocations || [];
      const invoicedMilestonesTotal = Math.round(fixedPriceAllocations.filter(m => m.status === 'INVOICED' || m.status === 'PAID').reduce((sum, m) => sum + m.amount, 0) * 100) / 100;
      const paidMilestonesTotal = Math.round(fixedPriceAllocations.filter(m => m.status === 'PAID').reduce((sum, m) => sum + m.amount, 0) * 100) / 100;
      const plannedMilestonesTotal = Math.round(fixedPriceAllocations.filter(m => m.status === 'PLANNED').reduce((sum, m) => sum + m.amount, 0) * 100) / 100;

      const remainingFixedPriceBudget = project.billingModel === 'FIXED_PRICE' && project.totalFixedPrice
        ? Math.round(Math.max(0, project.totalFixedPrice - actualCostSoFar) * 100) / 100
        : undefined;

      let completionPercentagePoC: number | undefined = undefined;
      if (project.billingModel === 'FIXED_PRICE') {
        if (project.totalFixedPrice && project.totalFixedPrice > 0 && fixedPriceAllocations.length > 0) {
          completionPercentagePoC = Math.min(100, Math.round((invoicedMilestonesTotal / project.totalFixedPrice) * 100));
        } else if (project.budgetHours && project.budgetHours > 0) {
          completionPercentagePoC = Math.min(100, Math.round((actualHoursSoFar / project.budgetHours) * 100));
        }
      }

      const milestonesSummary = fixedPriceAllocations.map(m => ({
        id: m.id,
        title: m.title,
        amount: m.amount,
        targetDate: m.targetDate,
        period: m.period,
        status: m.status,
        percentageOfTotal: (project.totalFixedPrice && project.totalFixedPrice > 0)
          ? Math.round((m.amount / project.totalFixedPrice) * 1000) / 10
          : 0,
        isPaidOrInvoiced: m.status === 'INVOICED' || m.status === 'PAID'
      }));

      // 6. Member Breakdown
      const userIds = new Set<string>();
      activePeriodForecasts.forEach(f => userIds.add(f.userId));
      actualEntries.forEach(e => userIds.add(e.userId));

      const teamBreakdown = Array.from(userIds).map(uid => {
        const userObj = this.users.find(u => u.id === uid);
        const roleObj = userObj?.jobRoleId ? this.jobRoles.find(r => r.id === userObj.jobRoleId) : undefined;
        const uForecasts = activePeriodForecasts.filter(f => f.userId === uid);
        const uEntries = actualEntries.filter(t => t.userId === uid);

        const uPlannedH = Math.round(uForecasts.reduce((sum, f) => sum + f.plannedHours, 0) * 10) / 10;
        const uPlannedRev = Math.round(uForecasts.reduce((sum, f) => sum + f.plannedRevenue, 0) * 100) / 100;
        const uPlannedCost = Math.round(uForecasts.reduce((sum, f) => sum + f.plannedCost, 0) * 100) / 100;
        const uPlannedMargin = Math.round((uPlannedRev - uPlannedCost) * 100) / 100;

        const uActualH = Math.round(uEntries.reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
        const uActualRev = Math.round(uEntries.reduce((sum, e) => sum + e.calculatedAmount, 0) * 100) / 100;
        const uActualCost = Math.round(uEntries.reduce((sum, e) => sum + (e.calculatedCost || 0), 0) * 100) / 100;
        const uActualMargin = Math.round((uActualRev - uActualCost) * 100) / 100;

        const uExtrapolatedH = isPastPeriod
          ? uActualH
          : isFuturePeriod
            ? uPlannedH
            : Math.round(uActualH * periodExtrapolationFactor * 10) / 10;

        const uDevPercent = uPlannedH > 0 ? Math.round(((uExtrapolatedH - uPlannedH) / uPlannedH) * 1000) / 10 : 0;
        const isExceeded = Math.abs(uDevPercent) >= threshold;

        const rates = this.resolveRates(uid, project.id);

        return {
          userId: uid,
          userName: userObj?.name || 'Mitarbeiter',
          jobRoleName: roleObj?.name,
          hourlyBillingRate: rates.billingRate,
          hourlyCostRate: rates.costRate,
          plannedHours: uPlannedH,
          actualHours: uActualH,
          extrapolatedHours: uExtrapolatedH,
          plannedRevenue: uPlannedRev,
          plannedCost: uPlannedCost,
          plannedMargin: uPlannedMargin,
          actualRevenue: uActualRev,
          actualCost: uActualCost,
          actualMargin: uActualMargin,
          hoursDeviationPercent: uDevPercent,
          revenueDeviationPercent: uPlannedRev > 0 ? Math.round(((uActualRev - uPlannedRev) / uPlannedRev) * 1000) / 10 : 0,
          costDeviationPercent: uPlannedCost > 0 ? Math.round(((uActualCost - uPlannedCost) / uPlannedCost) * 1000) / 10 : 0,
          isExceeded
        };
      });

      // 7. Monthly Breakdown
      const monthlyBreakdown = months.map(m => {
        const [mY, mM] = m.split('-').map(Number);
        const mDays = new Date(mY, mM, 0).getDate();
        const mStart = `${m}-01`;
        const mEnd = `${m}-${String(mDays).padStart(2, '0')}`;

        const mEntries = actualEntries.filter(t => t.date >= mStart && t.date <= mEnd);
        const mForecasts = activePeriodForecasts.filter(f => f.month === m);

        const mPlannedH = Math.round(mForecasts.reduce((sum, f) => sum + f.plannedHours, 0) * 10) / 10;
        const mPlannedRev = Math.round(mForecasts.reduce((sum, f) => sum + f.plannedRevenue, 0) * 100) / 100;
        const mPlannedCost = Math.round(mForecasts.reduce((sum, f) => sum + f.plannedCost, 0) * 100) / 100;

        const mActualH = Math.round(mEntries.reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
        const mActualRev = Math.round(mEntries.reduce((sum, e) => sum + e.calculatedAmount, 0) * 100) / 100;
        const mActualCost = Math.round(mEntries.reduce((sum, e) => sum + (e.calculatedCost || 0), 0) * 100) / 100;

        const mWorkdays = getWorkingDaysInRange(mStart, mEnd, stateCode);
        const mPassed = mWorkdays.workdayDates.filter(d => d <= todayStr).length;
        const mFactor = (mPassed > 0 && mStart <= todayStr && mEnd >= todayStr) ? (mWorkdays.totalWorkdays / mPassed) : 1;
        const mExtrapolatedH = (mEnd < todayStr) ? mActualH : (mStart > todayStr) ? mPlannedH : Math.round(mActualH * mFactor * 10) / 10;

        return {
          month: m,
          monthLabel: `${monthShortDE[mM - 1]} ${mY}`,
          plannedHours: mPlannedH,
          actualHours: mActualH,
          extrapolatedHours: mExtrapolatedH,
          plannedRevenue: mPlannedRev,
          actualRevenue: mActualRev,
          plannedCost: mPlannedCost,
          actualCost: mActualCost,
          plannedMargin: Math.round((mPlannedRev - mPlannedCost) * 100) / 100
        };
      });

      projectsSummary.push({
        projectId: project.id,
        projectNumber: project.projectNumber,
        projectName: project.name,
        clientId: project.clientId,
        clientName: project.clientName,
        billingModel: project.billingModel,
        status: project.status,
        budgetHours: project.budgetHours,
        totalFixedPrice: project.totalFixedPrice,
        periodType,
        periodKey,
        periodLabel,
        startDate,
        endDate,
        totalWorkdaysInPeriod,
        passedWorkdaysInPeriod,
        plannedHours,
        actualHoursSoFar,
        extrapolatedHoursEnd,
        remainingBudgetHours,
        hoursBurnPercent,
        plannedRevenue,
        plannedCost,
        plannedMargin,
        plannedMarginPercent,
        actualRevenueSoFar,
        actualCostSoFar,
        actualMarginSoFar,
        actualMarginPercentSoFar,
        extrapolatedRevenueEnd,
        extrapolatedCostEnd,
        extrapolatedMarginEnd,
        extrapolatedMarginPercentEnd,
        hoursDeviationPercent,
        revenueDeviationPercent,
        costDeviationPercent,
        isHoursThresholdExceeded,
        isRevenueThresholdExceeded,
        isCostThresholdExceeded,
        isThresholdExceeded,
        alertSeverity,
        remainingFixedPriceBudget,
        completionPercentagePoC,
        milestonesSummary,
        invoicedMilestonesTotal,
        paidMilestonesTotal,
        plannedMilestonesTotal,
        teamBreakdown,
        monthlyBreakdown
      });
    });

    // 8. Overall KPI Aggregations across all projects
    const totalPlannedHours = Math.round(projectsSummary.reduce((sum, p) => sum + p.plannedHours, 0) * 10) / 10;
    const totalActualHours = Math.round(projectsSummary.reduce((sum, p) => sum + p.actualHoursSoFar, 0) * 10) / 10;
    const totalExtrapolatedHours = Math.round(projectsSummary.reduce((sum, p) => sum + p.extrapolatedHoursEnd, 0) * 10) / 10;

    const totalPlannedRevenue = Math.round(projectsSummary.reduce((sum, p) => sum + p.plannedRevenue, 0) * 100) / 100;
    const totalActualRevenue = Math.round(projectsSummary.reduce((sum, p) => sum + p.actualRevenueSoFar, 0) * 100) / 100;
    const totalExtrapolatedRevenue = Math.round(projectsSummary.reduce((sum, p) => sum + p.extrapolatedRevenueEnd, 0) * 100) / 100;

    const totalPlannedCost = Math.round(projectsSummary.reduce((sum, p) => sum + p.plannedCost, 0) * 100) / 100;
    const totalActualCost = Math.round(projectsSummary.reduce((sum, p) => sum + p.actualCostSoFar, 0) * 100) / 100;
    const totalExtrapolatedCost = Math.round(projectsSummary.reduce((sum, p) => sum + p.extrapolatedCostEnd, 0) * 100) / 100;

    const totalPlannedMargin = Math.round((totalPlannedRevenue - totalPlannedCost) * 100) / 100;
    const totalActualMargin = Math.round((totalActualRevenue - totalActualCost) * 100) / 100;
    const totalExtrapolatedMargin = Math.round((totalExtrapolatedRevenue - totalExtrapolatedCost) * 100) / 100;

    const plannedMarginPercent = totalPlannedRevenue > 0 ? Math.round((totalPlannedMargin / totalPlannedRevenue) * 1000) / 10 : 0;
    const actualMarginPercent = totalActualRevenue > 0 ? Math.round((totalActualMargin / totalActualRevenue) * 1000) / 10 : 0;
    const extrapolatedMarginPercent = totalExtrapolatedRevenue > 0 ? Math.round((totalExtrapolatedMargin / totalExtrapolatedRevenue) * 1000) / 10 : 0;

    const criticalProjectsCount = projectsSummary.filter(p => p.isThresholdExceeded).length;

    const stateObj = GERMAN_STATES.find(s => s.code === stateCode);

    return {
      periodType,
      periodKey,
      periodLabel,
      startDate,
      endDate,
      stateLocation: stateCode,
      locationCity: this.organization.locationCity || stateObj?.name || 'Berlin',
      holidaysInPeriod: periodWorkdaysInfo.holidaysInRange,
      totalWorkdaysInPeriod,
      passedWorkdaysInPeriod,
      extrapolationFactor: Math.round(periodExtrapolationFactor * 100) / 100,
      kpis: {
        totalPlannedHours,
        totalActualHours,
        totalExtrapolatedHours,
        totalPlannedRevenue,
        totalActualRevenue,
        totalExtrapolatedRevenue,
        totalPlannedCost,
        totalActualCost,
        totalExtrapolatedCost,
        totalPlannedMargin,
        totalActualMargin,
        totalExtrapolatedMargin,
        plannedMarginPercent,
        actualMarginPercent,
        extrapolatedMarginPercent,
        criticalProjectsCount,
        totalProjectsCount: projectsSummary.length
      },
      projects: projectsSummary
    };
  }

  /**
   * Cross-Project Employee Capacity & Overbooking Analysis (Plan vs. Ist pro Mitarbeiter)
   * Evaluates each user's workload across all parallel projects against individual weekly/daily target hours
   * taking into account federal state holiday calendars and working days.
   */
  public getEmployeeCapacitySummary(options: {
    periodType?: 'MONTH' | 'QUARTER' | 'HALF_YEAR' | 'YEAR';
    periodKey?: string;
    employmentType?: string;
    search?: string;
    thresholdPercent?: number;
  }) {
    const periodType = options.periodType || 'MONTH';
    const periodKey = options.periodKey || localISODate().substring(0, 7);
    const defaultStateCode = this.organization.stateLocation || 'DE-BE';

    const monthNamesDE = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];

    let months: string[] = [];
    let startDate = '';
    let endDate = '';
    let periodLabel = '';

    if (periodType === 'MONTH' || /^\d{4}-\d{2}$/.test(periodKey)) {
      const [yStr, mStr] = periodKey.split('-');
      const y = parseInt(yStr, 10);
      const m = parseInt(mStr, 10);
      const days = new Date(y, m, 0).getDate();
      months = [periodKey];
      startDate = `${periodKey}-01`;
      endDate = `${periodKey}-${String(days).padStart(2, '0')}`;
      periodLabel = `${monthNamesDE[m - 1]} ${y}`;
    } else if (periodType === 'QUARTER' || /^\d{4}-Q[1-4]$/.test(periodKey)) {
      const y = parseInt(periodKey.substring(0, 4), 10);
      const q = parseInt(periodKey.substring(6, 7), 10);
      if (q === 1) {
        months = [`${y}-01`, `${y}-02`, `${y}-03`];
        startDate = `${y}-01-01`;
        endDate = `${y}-03-31`;
        periodLabel = `Q1 ${y} (Jan - Mär)`;
      } else if (q === 2) {
        months = [`${y}-04`, `${y}-05`, `${y}-06`];
        startDate = `${y}-04-01`;
        endDate = `${y}-06-30`;
        periodLabel = `Q2 ${y} (Apr - Jun)`;
      } else if (q === 3) {
        months = [`${y}-07`, `${y}-08`, `${y}-09`];
        startDate = `${y}-07-01`;
        endDate = `${y}-09-30`;
        periodLabel = `Q3 ${y} (Jul - Sep)`;
      } else {
        months = [`${y}-10`, `${y}-11`, `${y}-12`];
        startDate = `${y}-10-01`;
        endDate = `${y}-12-31`;
        periodLabel = `Q4 ${y} (Okt - Dez)`;
      }
    } else if (periodType === 'HALF_YEAR' || /^\d{4}-H[1-2]$/.test(periodKey)) {
      const y = parseInt(periodKey.substring(0, 4), 10);
      const h = parseInt(periodKey.substring(6, 7), 10);
      if (h === 1) {
        months = [`${y}-01`, `${y}-02`, `${y}-03`, `${y}-04`, `${y}-05`, `${y}-06`];
        startDate = `${y}-01-01`;
        endDate = `${y}-06-30`;
        periodLabel = `H1 ${y} (1. Halbjahr)`;
      } else {
        months = [`${y}-07`, `${y}-08`, `${y}-09`, `${y}-10`, `${y}-11`, `${y}-12`];
        startDate = `${y}-07-01`;
        endDate = `${y}-12-31`;
        periodLabel = `H2 ${y} (2. Halbjahr)`;
      }
    } else {
      const y = parseInt(periodKey.substring(0, 4), 10) || 2026;
      months = Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, '0')}`);
      startDate = `${y}-01-01`;
      endDate = `${y}-12-31`;
      periodLabel = `Gesamtjahr ${y}`;
    }

    const today = new Date();
    const todayStr = localISODate(today);
    const isPastPeriod = endDate < todayStr;
    const isFuturePeriod = startDate > todayStr;

    // Filter users of current organization only
    let userList = this.getUsers().filter(u => u.status === 'ACTIVE');
    if (options.employmentType) {
      userList = userList.filter(u => u.employmentType === options.employmentType);
    }
    if (options.search) {
      const s = options.search.toLowerCase();
      userList = userList.filter(u =>
        u.name.toLowerCase().includes(s) ||
        u.email.toLowerCase().includes(s) ||
        (u.companyName && u.companyName.toLowerCase().includes(s))
      );
    }

    const employeesSummary: any[] = [];

    userList.forEach(user => {
      const userState = user.stateLocation || defaultStateCode;
      const workdaysInfo = getWorkingDaysInRange(startDate, endDate, userState);
      const targetWorkdaysInPeriod = workdaysInfo.totalWorkdays;
      const passedWorkdays = isPastPeriod
        ? targetWorkdaysInPeriod
        : isFuturePeriod
          ? 0
          : workdaysInfo.workdayDates.filter(d => d <= todayStr).length;

      const extrapolationFactor = (passedWorkdays > 0 && !isPastPeriod && !isFuturePeriod)
        ? (targetWorkdaysInPeriod / passedWorkdays)
        : 1;

      const dailyTarget = user.dailyTargetHours || (user.weeklyTargetHours ? Math.round((user.weeklyTargetHours / 5) * 10) / 10 : 8);
      const targetCapacityHours = Math.round(targetWorkdaysInPeriod * dailyTarget * 10) / 10;

      // 1. Gather all forecast entries for this user in the period across all active contracted projects for this organization
      const userForecasts = this.forecasts.filter(f => f.orgId === this.activeOrgId && f.userId === user.id && months.includes(f.month));
      // Deduplicate to latest version per project per month
      const forecastMap = new Map<string, ForecastEntry>();
      userForecasts.forEach(f => {
        const key = `${f.month}_${f.projectId}`;
        const existing = forecastMap.get(key);
        if (!existing || existing.version < f.version) {
          forecastMap.set(key, f);
        }
      });
      const activeUserForecasts = Array.from(forecastMap.values());

      // 2. Gather all actual time entries for this user in period in this organization
      const userActualEntries = this.timeEntries.filter(
        t => t.orgId === this.activeOrgId && t.userId === user.id && t.date >= startDate && t.date <= endDate
      );

      // 3. Project breakdown for this user
      const projectIds = new Set<string>();
      activeUserForecasts.forEach(f => projectIds.add(f.projectId));
      userActualEntries.forEach(t => projectIds.add(t.projectId));

      let totalPlannedHours = 0;
      let totalActualHours = 0;
      let totalExtrapolatedHours = 0;
      let totalPlannedRevenue = 0;
      let totalPlannedCost = 0;
      let totalActualRevenue = 0;
      let totalActualCost = 0;

      const projectAllocations: any[] = [];

      projectIds.forEach(pId => {
        const project = this.projects.find(p => p.id === pId);
        if (!project || project.status === 'ARCHIVED' || project.clientId === 'c-5') return;

        const pForecasts = activeUserForecasts.filter(f => f.projectId === pId);
        const isTmProject = project.billingModel === 'TIME_AND_MATERIAL';
        const pActualEntries = userActualEntries.filter(t => t.projectId === pId && (isTmProject ? true : t.isBillable));

        const pPlannedH = Math.round(pForecasts.reduce((sum, f) => sum + f.plannedHours, 0) * 10) / 10;
        const pPlannedRev = Math.round(pForecasts.reduce((sum, f) => sum + f.plannedRevenue, 0) * 100) / 100;
        const pPlannedCost = Math.round(pForecasts.reduce((sum, f) => sum + f.plannedCost, 0) * 100) / 100;
        const pPlannedMargin = Math.round((pPlannedRev - pPlannedCost) * 100) / 100;

        const pActualH = Math.round(pActualEntries.reduce((sum, t) => sum + t.durationHoursDecimal, 0) * 10) / 10;
        const pActualRev = Math.round(pActualEntries.reduce((sum, t) => sum + t.calculatedAmount, 0) * 100) / 100;
        const pActualCost = Math.round(pActualEntries.reduce((sum, t) => sum + (t.calculatedCost || 0), 0) * 100) / 100;
        const pActualMargin = Math.round((pActualRev - pActualCost) * 100) / 100;

        const pExtrapolatedH = isPastPeriod
          ? pActualH
          : isFuturePeriod
            ? pPlannedH
            : Math.round(pActualH * extrapolationFactor * 10) / 10;

        totalPlannedHours += pPlannedH;
        totalActualHours += pActualH;
        totalExtrapolatedHours += pExtrapolatedH;
        totalPlannedRevenue += pPlannedRev;
        totalPlannedCost += pPlannedCost;
        totalActualRevenue += pActualRev;
        totalActualCost += pActualCost;

        projectAllocations.push({
          projectId: project.id,
          projectNumber: project.projectNumber,
          projectName: project.name,
          clientName: project.clientName,
          billingModel: project.billingModel,
          plannedHours: pPlannedH,
          actualHours: pActualH,
          extrapolatedHours: pExtrapolatedH,
          plannedRevenue: pPlannedRev,
          plannedCost: pPlannedCost,
          plannedMargin: pPlannedMargin,
          actualRevenue: pActualRev,
          actualCost: pActualCost,
          actualMargin: pActualMargin
        });
      });

      totalPlannedHours = Math.round(totalPlannedHours * 10) / 10;
      totalActualHours = Math.round(totalActualHours * 10) / 10;
      totalExtrapolatedHours = Math.round(totalExtrapolatedHours * 10) / 10;
      totalPlannedRevenue = Math.round(totalPlannedRevenue * 100) / 100;
      totalPlannedCost = Math.round(totalPlannedCost * 100) / 100;
      const totalPlannedMargin = Math.round((totalPlannedRevenue - totalPlannedCost) * 100) / 100;
      totalActualRevenue = Math.round(totalActualRevenue * 100) / 100;
      totalActualCost = Math.round(totalActualCost * 100) / 100;
      const totalActualMargin = Math.round((totalActualRevenue - totalActualCost) * 100) / 100;

      // Capacity Utilization & Overbooking Check
      const capacityUtilizationPlannedPercent = targetCapacityHours > 0
        ? Math.round((totalPlannedHours / targetCapacityHours) * 1000) / 10
        : 0;
      const capacityUtilizationActualPercent = targetCapacityHours > 0
        ? Math.round((totalActualHours / targetCapacityHours) * 1000) / 10
        : 0;
      const capacityUtilizationExtrapolatedPercent = targetCapacityHours > 0
        ? Math.round((totalExtrapolatedHours / targetCapacityHours) * 1000) / 10
        : 0;

      const isOverbooked = totalPlannedHours > targetCapacityHours;
      const overbookingHours = Math.round(Math.max(0, totalPlannedHours - targetCapacityHours) * 10) / 10;
      const freeCapacityHours = Math.round(Math.max(0, targetCapacityHours - totalPlannedHours) * 10) / 10;

      const roleObj = user.jobRoleId ? this.jobRoles.find(r => r.id === user.jobRoleId) : undefined;

      employeesSummary.push({
        userId: user.id,
        userName: user.name,
        userEmail: user.email,
        role: user.role,
        employmentType: user.employmentType,
        companyName: user.companyName,
        jobRoleName: roleObj?.name,
        weeklyTargetHours: user.weeklyTargetHours || 40,
        dailyTargetHours: dailyTarget,
        stateLocation: userState,
        targetWorkdaysInPeriod,
        targetCapacityHours,
        totalPlannedHours,
        totalActualHours,
        totalExtrapolatedHours,
        capacityUtilizationPlannedPercent,
        capacityUtilizationActualPercent,
        capacityUtilizationExtrapolatedPercent,
        isOverbooked,
        overbookingHours,
        freeCapacityHours,
        totalPlannedRevenue,
        totalPlannedCost,
        totalPlannedMargin,
        totalActualRevenue,
        totalActualCost,
        totalActualMargin,
        projects: projectAllocations
      });
    });

    // Summary KPIs
    const totalCapacityHours = Math.round(employeesSummary.reduce((sum, e) => sum + e.targetCapacityHours, 0) * 10) / 10;
    const totalPlannedHoursAll = Math.round(employeesSummary.reduce((sum, e) => sum + e.totalPlannedHours, 0) * 10) / 10;
    const totalActualHoursAll = Math.round(employeesSummary.reduce((sum, e) => sum + e.totalActualHours, 0) * 10) / 10;
    const totalOverbookedCount = employeesSummary.filter(e => e.isOverbooked).length;
    const overallUtilizationPercent = totalCapacityHours > 0
      ? Math.round((totalPlannedHoursAll / totalCapacityHours) * 1000) / 10
      : 0;

    return {
      periodType,
      periodKey,
      periodLabel,
      startDate,
      endDate,
      stateLocation: defaultStateCode,
      kpis: {
        totalEmployeesCount: employeesSummary.length,
        totalOverbookedCount,
        totalCapacityHours,
        totalPlannedHours: totalPlannedHoursAll,
        totalActualHours: totalActualHoursAll,
        overallUtilizationPercent
      },
      employees: employeesSummary
    };
  }

  // --- Datenimport (Konzept docs/KONZEPT_DATENIMPORT.md, Phasen 1–4) ---

  /** Sucht Mitarbeitende zu einem Import-Datensatz (E-Mail vor Name; zuerst in der aktiven Organisation). */
  private findImportUser(rec: { userRef: string; userEmail?: string }): { user?: User; inOrg: boolean } {
    const orgId = this.organization.id;
    const ref = rec.userRef.trim().toLowerCase();
    const email = (rec.userEmail || '').trim().toLowerCase();
    const byEmail = (u: User) => !!email && !!u.email && u.email.toLowerCase() === email;
    const byName = (u: User) => u.name.toLowerCase() === ref || (!!u.email && u.email.toLowerCase() === ref);
    const inOrgUsers = this.users.filter(u => this.isUserInOrg(u, orgId));
    const inOrg = inOrgUsers.find(byEmail) || inOrgUsers.find(byName);
    if (inOrg) return { user: inOrg, inOrg: true };
    return { user: this.users.find(byEmail) || this.users.find(byName), inOrg: false };
  }

  private isUserInOrg(u: User, orgId: string): boolean {
    return u.orgId === orgId || !!u.memberships?.some(m => m.orgId === orgId);
  }

  /** Schlüssel einer Person im Import (E-Mail bevorzugt, sonst Name) in Kleinbuchstaben. */
  private importUserKey(rec: { userRef: string; userEmail?: string }): string {
    return (rec.userEmail || rec.userRef).trim().toLowerCase();
  }

  // ---- Gemerkte Zuordnungen (Aliase, Konzept §4) ----

  public getImportAliases(): ImportAlias[] {
    return [...(this.organization.importAliases || [])];
  }

  private aliasLookup(kind: ImportAliasKind, ref: string | undefined): string | undefined {
    if (!ref) return undefined;
    const key = ref.trim().toLowerCase();
    return (this.organization.importAliases || []).find(a => a.kind === kind && a.ref === key)?.targetId;
  }

  public deleteImportAlias(kind: ImportAliasKind, ref: string): boolean {
    const org = this.organization;
    const before = (org.importAliases || []).length;
    org.importAliases = (org.importAliases || []).filter(a => !(a.kind === kind && a.ref === ref.trim().toLowerCase()));
    const changed = org.importAliases.length !== before;
    if (changed) this.saveToFile();
    return changed;
  }

  /** Speichert Zuordnungen als Aliase (nur auf vorhandene Datensätze, nicht für „neu anlegen"/„überspringen"). */
  private rememberImportMappings(mappings: ImportMappings, actorId: string): number {
    const org = this.organization;
    const aliases = [...(org.importAliases || [])];
    let count = 0;
    const put = (kind: ImportAliasKind, ref: string, targetId: string) => {
      if (!targetId || targetId.startsWith('__')) return;
      const key = ref.trim().toLowerCase();
      const idx = aliases.findIndex(a => a.kind === kind && a.ref === key);
      const alias: ImportAlias = { kind, ref: key, targetId, createdAt: new Date().toISOString(), createdBy: actorId };
      if (idx >= 0) { if (aliases[idx].targetId === targetId) return; aliases[idx] = alias; } else aliases.push(alias);
      count++;
    };
    for (const [ref, id] of Object.entries(mappings.users || {})) if (this.users.some(u => u.id === id)) put('user', ref, id);
    for (const [ref, id] of Object.entries(mappings.projects || {})) if (this.projects.some(p => p.id === id)) put('project', ref, id);
    for (const [ref, id] of Object.entries(mappings.clients || {})) if (this.clients.some(c => c.id === id)) put('client', ref, id);
    if (count > 0) org.importAliases = aliases;
    return count;
  }

  // ---- Mandantenspezifische Import-Schemas (Tabelle import_schemas, Konzept §3.4) ----

  public listImportSchemas(): { builtin: ImportSchema[]; tenant: StoredImportSchema[] } {
    const orgId = this.organization.id;
    return {
      builtin: BUILTIN_SCHEMAS,
      tenant: this.importSchemas.filter(s => s.orgId === orgId).sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  public getStoredImportSchema(id: string): StoredImportSchema | undefined {
    return this.importSchemas.find(s => s.id === id && s.orgId === this.organization.id);
  }

  /** Eingebautes oder mandantenspezifisches Schema per ID. */
  public getImportSchemaById(id: string): ImportSchema | undefined {
    return BUILTIN_SCHEMAS.find(b => b.id === id) || this.getStoredImportSchema(id)?.schema;
  }

  /**
   * Speichert ein (validiertes) Schema für den aktiven Mandanten. Gleiche ID → neue Version,
   * die bisherige Fassung bleibt in `previousVersions` erhalten (max. 20).
   */
  public saveImportSchema(schema: ImportSchema, actorId: string, opts: { headers?: string[] } = {}): StoredImportSchema {
    const orgId = this.organization.id;
    const now = new Date().toISOString();
    const existing = schema.id && !schema.id.startsWith('builtin-') ? this.getStoredImportSchema(schema.id) : undefined;
    const headerFp = schema.headerFingerprint || (opts.headers?.length ? headerFingerprint(opts.headers) : undefined);
    if (existing) {
      const version = existing.version + 1;
      existing.previousVersions = [
        { version: existing.version, schema: existing.schema, updatedAt: existing.updatedAt, updatedBy: existing.updatedBy },
        ...(existing.previousVersions || []),
      ].slice(0, 20);
      existing.schema = { ...schema, id: existing.id, version, headerFingerprint: headerFp };
      existing.version = version;
      existing.name = schema.name;
      existing.source = schema.source;
      existing.headerFingerprint = headerFp;
      existing.updatedAt = now;
      existing.updatedBy = actorId;
      this.saveToFile();
      return existing;
    }
    const id = `isc-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const rec: StoredImportSchema = {
      id, orgId, name: schema.name, source: schema.source, version: 1, headerFingerprint: headerFp,
      schema: { ...schema, id, version: 1, headerFingerprint: headerFp },
      createdAt: now, createdBy: actorId, updatedAt: now, updatedBy: actorId,
    };
    this.importSchemas.push(rec);
    this.saveToFile();
    return rec;
  }

  public deleteImportSchema(id: string): boolean {
    const orgId = this.organization.id;
    const before = this.importSchemas.length;
    this.importSchemas = this.importSchemas.filter(s => !(s.id === id && s.orgId === orgId));
    const changed = this.importSchemas.length !== before;
    if (changed) this.saveToFile();
    return changed;
  }

  /** Automatische Schema-Erkennung über die Spaltenköpfe: zuerst Mandanten-Schemas, dann eingebaute. */
  public detectImportSchema(headers: string[]): SchemaDetection | null {
    const tenant = this.listImportSchemas().tenant.map(s => s.schema as ImportSchema);
    return detectSchema(headers, [...tenant, ...BUILTIN_SCHEMAS]);
  }

  /** Gleiche Datei bereits importiert (und nicht rückgängig gemacht)? */
  public findBatchByChecksum(checksum: string | undefined): ImportBatch | undefined {
    if (!checksum) return undefined;
    return (this.organization.importBatches || []).find(b => b.fileChecksum === checksum && !b.revertedAt);
  }

  // ---- Stammdaten-Zuordnung (Assistent Schritt 4) ----

  public analyzeImportMasterData(input: ImportInput, actorId: string): MasterDataAnalysis {
    const { rows } = this.toSchemaRows(input);
    const orgId = this.organization.id;
    const actor = this.getActorRoleInfo(actorId);
    const users = new Map<string, MasterDataRef>();
    const projects = new Map<string, MasterDataRef>();
    const clients = new Map<string, MasterDataRef>();
    const bump = (map: Map<string, MasterDataRef>, key: string, label: string, match: () => { id?: string; type: MasterDataRef['matchType'] }) => {
      const cur = map.get(key);
      if (cur) { cur.rowCount++; return; }
      const m = match();
      map.set(key, { ref: key, label, rowCount: 1, matchedId: m.id, matchType: m.type });
    };
    for (const r of rows) {
      const rec = r.record;
      if (r.ignored || !rec) continue;
      const uKey = this.importUserKey(rec);
      bump(users, uKey, rec.userEmail && rec.userEmail.toLowerCase() !== rec.userRef.toLowerCase() ? `${rec.userRef} <${rec.userEmail}>` : rec.userRef, () => {
        const alias = this.aliasLookup('user', uKey) || this.aliasLookup('user', rec.userRef);
        if (alias && this.users.some(u => u.id === alias)) return { id: alias, type: 'alias' };
        const f = this.findImportUser(rec);
        return f.user && f.inOrg ? { id: f.user.id, type: 'exact' } : { type: 'none' };
      });
      if (rec.target !== 'TIME_ENTRY') continue;
      if (rec.projectRef) {
        const pKey = rec.projectRef.trim().toLowerCase();
        bump(projects, pKey, rec.projectRef.trim(), () => {
          const alias = this.aliasLookup('project', pKey);
          if (alias && this.projects.some(p => p.id === alias && p.orgId === orgId)) return { id: alias, type: 'alias' };
          const p = this.projects.find(pr => pr.orgId === orgId && pr.name.toLowerCase() === pKey);
          return p ? { id: p.id, type: 'exact' } : { type: 'none' };
        });
      }
      if (rec.clientRef) {
        const cKey = rec.clientRef.trim().toLowerCase();
        bump(clients, cKey, rec.clientRef.trim(), () => {
          const alias = this.aliasLookup('client', cKey);
          if (alias && this.clients.some(c => c.id === alias && c.orgId === orgId)) return { id: alias, type: 'alias' };
          const c = this.clients.find(cl => cl.orgId === orgId && cl.name.toLowerCase() === cKey);
          return c ? { id: c.id, type: 'exact' } : { type: 'none' };
        });
      }
    }
    const sort = (m: Map<string, MasterDataRef>) => [...m.values()].sort((a, b) => a.label.localeCompare(b.label));
    return { users: sort(users), projects: sort(projects), clients: sort(clients), canCreateUsers: actor.isSuperAdmin };
  }

  /** Protokolliert einen Import bzw. dessen Rücknahme in der GoBD-Hash-Kette. */
  private logImportAudit(batch: ImportBatch, action: 'IMPORT' | 'REVERT_IMPORT', actorId: string, extra: AuditLogEntry['changes'] = []) {
    this.logAudit({
      entityType: 'IMPORT_BATCH',
      entityId: batch.id,
      action,
      userId: actorId,
      userName: this.users.find(u => u.id === actorId)?.name || 'System',
      changes: [
        { field: 'source', oldValue: null, newValue: batch.source },
        { field: 'fileName', oldValue: null, newValue: batch.fileName || null },
        { field: 'fileChecksum', oldValue: null, newValue: batch.fileChecksum || null },
        { field: 'target', oldValue: null, newValue: batch.target },
        { field: 'importedCount', oldValue: null, newValue: batch.importedCount },
        { field: 'skippedCount', oldValue: null, newValue: batch.skippedCount },
        { field: 'errorCount', oldValue: null, newValue: batch.errorCount },
        ...extra,
      ],
      reason: action === 'IMPORT' ? `Datenimport ${batch.source}${batch.fileName ? ` (${batch.fileName})` : ''}` : `Import ${batch.id} rückgängig gemacht`,
    });
  }

  /**
   * Gemeinsame Import-Pipeline für Probelauf und Ausführung.
   * - Probelauf (`dryRun`): schreibt nichts, liefert Status je Zeile.
   * - Ausführung: legt Einträge mit Freigabestatus „zur Freigabe" (SUBMITTED) an und protokolliert einen Batch
   *   samt Audit-Eintrag (Prüfsumme der Datei).
   */
  private processImportRows(
    rowResults: SchemaRowResult[],
    actorId: string,
    opts: {
      source: string; schemaId?: string; fileName?: string; dryRun: boolean; target?: ImportTarget;
      mappings?: ImportMappings; rememberMappings?: boolean; fileChecksum?: string;
    }
  ): { result: ImportDryRunResult; report: ClockifyImportReport } {
    const org = this.organization;
    const orgId = org.id;
    const actor = this.getActorRoleInfo(actorId);
    const batchId = `imp-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const mappings = opts.mappings || {};
    const mapOf = (kind: 'users' | 'projects' | 'clients', key: string | undefined): string | undefined =>
      key ? mappings[kind]?.[key.trim().toLowerCase()] : undefined;

    const report: ClockifyImportReport = {
      totalRows: 0, importedEntries: 0, skippedDuplicates: 0, errors: [],
      createdClients: [], createdProjects: [], createdTasks: [], createdUsers: [],
      timestamp: new Date().toISOString(),
    };
    const result: ImportDryRunResult = {
      totalRows: 0,
      counts: { NEW: 0, DUPLICATE: 0, ERROR: 0, WARNING: 0, SKIPPED: 0 },
      totalMinutes: 0,
      rows: [],
      wouldCreate: { clients: [], projects: [], tasks: [], users: [] },
    };
    const already = this.findBatchByChecksum(opts.fileChecksum);
    if (already) result.fileAlreadyImported = { batchId: already.id, createdAt: already.createdAt, fileName: already.fileName };
    const addUnique = (list: string[], v: string) => { if (!list.includes(v)) list.push(v); };

    // Fingerabdrücke bestehender Einträge (gespeichert oder berechnet – auch für manuell erfasste Zeiten)
    const existingTe = new Set<string>();
    for (const e of this.timeEntries) {
      if (e.orgId !== orgId) continue;
      if (e.fingerprint) existingTe.add(e.fingerprint);
      existingTe.add(fingerprintOfTimeEntry(e));
    }
    const existingWt = new Set<string>();
    for (const w of this.workingTimeEntries) {
      if (w.orgId !== orgId) continue;
      if (w.fingerprint) existingWt.add(w.fingerprint);
      existingWt.add(fingerprintOfWorkingTime(w));
    }
    const seenInFile = new Set<string>();
    const pendingUsers = new Map<string, string>();
    let timeEntryCount = 0;
    let workingTimeCount = 0;
    let createdUserCount = 0;

    for (const r of rowResults) {
      if (r.ignored) continue;
      result.totalRows++;
      report.totalRows++;

      const pushError = (messages: string[], raw?: unknown) => {
        result.rows.push({ rowNumber: r.rowNumber, status: 'ERROR', messages });
        result.counts.ERROR++;
        report.errors.push({ row: r.rowNumber, error: messages.join('; '), data: raw });
      };
      const pushSkipped = (message: string) => {
        result.rows.push({ rowNumber: r.rowNumber, status: 'SKIPPED', messages: [message] });
        result.counts.SKIPPED++;
      };
      const pushDuplicate = (message: string, fingerprint?: string) => {
        result.rows.push({ rowNumber: r.rowNumber, status: 'DUPLICATE', messages: [message], fingerprint });
        result.counts.DUPLICATE++;
        report.skippedDuplicates++;
      };

      if (!r.record || r.errors.length > 0) { pushError(r.errors.length ? r.errors : ['Zeile konnte nicht gelesen werden']); continue; }
      const rec = r.record;
      const warnings = [...r.warnings];

      try {
        const userKey = this.importUserKey(rec);
        const isExternal = !!(rec.userGroup && !rec.userGroup.toLowerCase().includes('insight arcs'));
        const costRate = rec.hourlyCostRate ?? (isExternal ? rec.hourlyBillingRate : undefined);

        // --- Stammdaten: Mitarbeitende anlegen (nur Superadmins, Entscheidung §12) ---
        if (rec.target === 'MASTER_DATA') {
          if (!actor.isSuperAdmin) throw new Error('Nur Superadmins dürfen Mitarbeitende importieren');
          if (mapOf('users', userKey) === '__skip__') { pushSkipped('Per Zuordnung übersprungen'); continue; }
          const found = this.findImportUser(rec);
          if ((found.user && found.inOrg) || pendingUsers.has(userKey)) {
            pushDuplicate('Mitarbeitende sind bereits vorhanden');
            continue;
          }
          if (!rec.userEmail) warnings.push('Keine E-Mail-Adresse – Einladung muss später ergänzt werden');
          if (opts.dryRun) {
            addUnique(result.wouldCreate.users, found.user ? `${found.user.name} (Zuordnung)` : rec.userRef);
          } else if (found.user) {
            const u = found.user;
            if (!u.memberships) u.memberships = [];
            u.memberships.push({
              orgId, orgName: org.name, role: 'EMPLOYEE', employmentType: isExternal ? 'EXTERNAL' : 'INTERNAL',
              individualBillingRate: rec.hourlyBillingRate, individualCostRate: costRate, isDefault: false,
            });
            createdUserCount++;
            report.importedEntries++;
          } else {
            const created = this.addUser({
              name: rec.userRef, email: rec.userEmail || '', role: 'EMPLOYEE', status: 'INVITED',
              employmentType: isExternal ? 'EXTERNAL' : 'INTERNAL', companyName: isExternal ? rec.userGroup : undefined,
              individualBillingRate: rec.hourlyBillingRate, individualCostRate: costRate,
            }, actorId);
            report.createdUsers.push(created.name);
            createdUserCount++;
            report.importedEntries++;
          }
          pendingUsers.set(userKey, 'pending');
          this.pushImportRow(result, r.rowNumber, warnings, rec, '');
          continue;
        }

        // 1. Mitarbeitende zuordnen: explizite Zuordnung → gemerkter Alias → Name/E-Mail
        const mappedUser = mapOf('users', userKey) ?? mapOf('users', rec.userRef) ?? this.aliasLookup('user', userKey) ?? this.aliasLookup('user', rec.userRef);
        if (mappedUser === '__skip__') { pushSkipped('Per Zuordnung übersprungen'); continue; }
        let userId: string;
        let tzUserId: string | undefined;
        const found = this.findImportUser(rec);
        const mappedUserObj = mappedUser && !mappedUser.startsWith('__') ? this.users.find(u => u.id === mappedUser) : undefined;
        if (mappedUser && !mappedUser.startsWith('__') && !(mappedUserObj && this.isUserInOrg(mappedUserObj, orgId))) {
          throw new Error(`Die Zuordnung für „${rec.userRef}" verweist auf keine Person dieser Organisation`);
        }
        if (mappedUserObj) {
          userId = mappedUserObj.id; tzUserId = userId;
        } else if (found.user && found.inOrg) {
          userId = found.user.id; tzUserId = userId;
        } else if (pendingUsers.has(userKey)) {
          userId = pendingUsers.get(userKey)!;
          tzUserId = userId.startsWith('new-user:') ? undefined : userId;
        } else if (!actor.isSuperAdmin) {
          throw new Error(`Mitarbeitende „${rec.userRef}" sind in dieser Organisation nicht vorhanden. Bitte zuerst anlegen bzw. zuordnen – nur Superadmins dürfen beim Import neue Mitarbeitende anlegen.`);
        } else if (found.user) {
          // Bestehende Person aus einer anderen Organisation: Mitgliedschaft ergänzen
          userId = found.user.id; tzUserId = userId;
          if (opts.dryRun) {
            addUnique(result.wouldCreate.users, `${found.user.name} (Zuordnung)`);
          } else {
            const u = found.user;
            if (!u.memberships) u.memberships = [];
            if (!u.memberships.some(m => m.orgId === orgId)) {
              u.memberships.push({
                orgId, orgName: org.name, role: 'EMPLOYEE',
                employmentType: isExternal ? 'EXTERNAL' : 'INTERNAL',
                individualBillingRate: rec.hourlyBillingRate, individualCostRate: costRate, isDefault: false,
              });
            }
          }
          pendingUsers.set(userKey, userId);
        } else if (opts.dryRun) {
          userId = `new-user:${userKey}`;
          addUnique(result.wouldCreate.users, rec.userRef);
          pendingUsers.set(userKey, userId);
        } else {
          const created = this.addUser({
            name: rec.userRef,
            email: rec.userEmail || '',
            role: 'EMPLOYEE',
            status: 'INVITED',
            employmentType: isExternal ? 'EXTERNAL' : 'INTERNAL',
            companyName: isExternal ? rec.userGroup : undefined,
            individualBillingRate: rec.hourlyBillingRate,
            individualCostRate: costRate,
          }, actorId);
          userId = created.id; tzUserId = userId;
          report.createdUsers.push(created.name);
          pendingUsers.set(userKey, userId);
        }
        const tz = this.timeZoneFor(tzUserId || actorId, actorId);
        const sourceRef = `${opts.source}${opts.fileName ? ':' + opts.fileName : ''}#${rec.rowNumber}`;

        if (rec.target === 'TIME_ENTRY') {
          if (this.isPeriodLocked(rec.date).isLocked) throw new Error(`Der Monat ${rec.date.slice(0, 7)} ist abgeschlossen und gesperrt`);
          this.assertBookingDateAllowed(rec.date, 'REGULAR', tz);
          // 2. Projekt: Zuordnung/Alias → Name; Kunde nur, wenn das Projekt nicht direkt zugeordnet ist
          const projectName = rec.projectRef!.trim();
          const mappedProject = mapOf('projects', projectName) ?? this.aliasLookup('project', projectName);
          if (mappedProject === '__skip__') { pushSkipped('Per Zuordnung übersprungen'); continue; }
          let project = mappedProject && !mappedProject.startsWith('__')
            ? this.projects.find(p => p.id === mappedProject && p.orgId === orgId)
            : undefined;
          if (mappedProject && !mappedProject.startsWith('__') && !project) throw new Error(`Die Zuordnung für Projekt „${projectName}" ist ungültig`);
          let clientId = project?.clientId || '';
          if (!project) {
            const clientName = (rec.clientRef || 'Standard Kunde').trim();
            if (!rec.clientRef) warnings.push('Kunde fehlt – „Standard Kunde" wird verwendet');
            const mappedClient = rec.clientRef ? (mapOf('clients', clientName) ?? this.aliasLookup('client', clientName)) : undefined;
            let client = mappedClient && !mappedClient.startsWith('__')
              ? this.clients.find(c => c.id === mappedClient && c.orgId === orgId)
              : this.clients.find(c => c.orgId === orgId && c.name.toLowerCase() === clientName.toLowerCase());
            clientId = client?.id || `new-client:${clientName.toLowerCase()}`;
            if (!client) {
              if (opts.dryRun) addUnique(result.wouldCreate.clients, clientName);
              else { client = this.addClient({ name: clientName }); clientId = client.id; report.createdClients.push(clientName); }
            }
            project = this.projects.find(p => p.orgId === orgId && p.name.toLowerCase() === projectName.toLowerCase());
          }
          let projectId = project?.id || `new-project:${projectName.toLowerCase()}`;
          if (project && (project.status === 'ARCHIVED' || project.status === 'COMPLETED')) {
            throw new Error(`Das Projekt „${project.name}" ist ${project.status === 'ARCHIVED' ? 'archiviert' : 'abgeschlossen'} und für neue Buchungen gesperrt`);
          }
          if (!project) {
            if (opts.dryRun) addUnique(result.wouldCreate.projects, projectName);
            else {
              project = this.addProject({ name: projectName, clientId, billingModel: 'TIME_AND_MATERIAL' }, actorId);
              projectId = project.id;
              report.createdProjects.push(projectName);
            }
          }
          let task: Task | undefined;
          if (rec.taskRef) {
            task = project ? this.tasks.find(t => t.projectId === project!.id && t.name.toLowerCase() === rec.taskRef!.toLowerCase()) : undefined;
            if (!task) {
              if (opts.dryRun) addUnique(result.wouldCreate.tasks, `${projectName} / ${rec.taskRef}`);
              else {
                task = this.addTask({ projectId, name: rec.taskRef, isBillableDefault: rec.isBillable });
                report.createdTasks.push(rec.taskRef);
              }
            }
          }

          // 3. Duplikatprüfung (einheitlicher Fingerabdruck)
          const fpBase = { userId, date: rec.date, startTime: rec.startTime, durationMinutes: rec.durationMinutes, projectId };
          const fingerprint = computeFingerprint({ ...fpBase, source: opts.source, externalId: rec.externalId });
          const legacyFp = computeFingerprint(fpBase);
          if (existingTe.has(fingerprint) || existingTe.has(legacyFp) || seenInFile.has(fingerprint) || seenInFile.has(legacyFp)) {
            pushDuplicate('Eintrag ist bereits vorhanden', fingerprint);
            continue;
          }
          seenInFile.add(fingerprint); seenInFile.add(legacyFp);

          if (!opts.dryRun) {
            const entry = this.createTimeEntry({
              userId,
              projectId,
              clientId: project?.clientId || clientId,
              taskId: task?.id,
              date: rec.date,
              startTime: rec.startTime,
              endTime: rec.endTime,
              durationMinutes: rec.durationMinutes,
              breakMinutes: rec.breakMinutes,
              description: rec.description || '',
              isBillable: rec.isBillable,
              hourlyBillingRate: rec.hourlyBillingRate,
              hourlyCostRate: costRate,
              approvalStatus: 'SUBMITTED',
            }, actorId);
            entry.importBatchId = batchId;
            entry.fingerprint = fingerprint;
            entry.sourceRef = sourceRef;
            timeEntryCount++;
            report.importedEntries++;
          }
          this.pushImportRow(result, r.rowNumber, warnings, rec, fingerprint);
        } else {
          // Arbeitszeit oder Abwesenheit (HR-Zeiträume werden auf Arbeitstage aufgeteilt)
          const dayType: DayType | undefined = rec.target === 'ABSENCE'
            ? (rec.dayType && rec.dayType !== 'REGULAR' ? rec.dayType : undefined)
            : 'REGULAR';
          if (!dayType) throw new Error('Abwesenheitsart fehlt (z. B. Urlaub, Krankheit)');
          if (dayType === 'REGULAR' && !(rec.startTime && rec.endTime)) throw new Error('Für Arbeitszeit sind Start- und Endzeit erforderlich');
          const halfDay = dayType !== 'REGULAR' && rec.halfDay === true;
          let dates = [rec.date];
          if (dayType !== 'REGULAR' && rec.dateTo && rec.dateTo > rec.date) {
            const state = (tzUserId && this.users.find(u => u.id === tzUserId)?.stateLocation) || org.stateLocation || 'DE-BE';
            dates = getWorkingDaysInRange(rec.date, rec.dateTo, state).workdayDates;
            if (dates.length === 0) throw new Error('Im Zeitraum liegen keine Arbeitstage (Wochenende/Feiertage)');
          }
          const lockedDates = dates.filter(d => this.isPeriodLocked(d).isLocked);
          if (lockedDates.length > 0) throw new Error(`Der Monat ${lockedDates[0].slice(0, 7)} ist abgeschlossen und gesperrt`);
          for (const d of dates) this.assertBookingDateAllowed(d, dayType, tz);
          const net = dayType === 'REGULAR' ? Math.max(0, minutesBetween(rec.startTime!, rec.endTime!) - (rec.breakMinutes || 0)) : 0;

          const newDates: Array<{ date: string; fingerprint: string }> = [];
          let dupDays = 0;
          let firstFp = '';
          for (const d of dates) {
            const legacyFp = fingerprintOfWorkingTime({ userId, date: d, startTime: rec.startTime, totalNetMinutes: net, dayType, halfDay });
            const fingerprint = rec.externalId
              ? computeFingerprint({ source: opts.source, externalId: dates.length > 1 ? `${rec.externalId}#${d}` : rec.externalId, userId, date: d, durationMinutes: net })
              : legacyFp;
            if (!firstFp) firstFp = fingerprint;
            if (existingWt.has(fingerprint) || existingWt.has(legacyFp) || seenInFile.has(fingerprint) || seenInFile.has(legacyFp)) { dupDays++; continue; }
            seenInFile.add(fingerprint); seenInFile.add(legacyFp);
            newDates.push({ date: d, fingerprint });
          }
          if (newDates.length === 0) { pushDuplicate(dates.length > 1 ? `Alle ${dates.length} Tage sind bereits vorhanden` : 'Eintrag ist bereits vorhanden', firstFp); continue; }
          if (dates.length > 1) warnings.push(`${newDates.length} Arbeitstage${dupDays ? `, ${dupDays} bereits vorhanden` : ''}`);

          if (!opts.dryRun) {
            for (const nd of newDates) {
              const wt = this.createOrUpdateWorkingTime({
                userId,
                date: nd.date,
                dayType,
                halfDay,
                startTime: rec.startTime,
                endTime: rec.endTime,
                breakMinutes: rec.breakMinutes || 0,
                note: rec.description || undefined,
              }, actorId);
              wt.importBatchId = batchId;
              wt.fingerprint = nd.fingerprint;
              wt.sourceRef = sourceRef;
              workingTimeCount++;
              report.importedEntries++;
            }
          }
          // Mehrtägige Zeiträume: Information, keine Warnung im eigentlichen Sinn
          const status: ImportRowStatus = warnings.length > (dates.length > 1 ? 1 : 0) ? 'WARNING' : 'NEW';
          const { raw: _raw, ...recordWithoutRaw } = rec;
          result.rows.push({ rowNumber: r.rowNumber, status, messages: warnings, record: recordWithoutRaw as ImportRecord, fingerprint: newDates[0].fingerprint });
          result.counts[status]++;
        }
      } catch (err: any) {
        pushError([err?.message || 'Unbekannter Fehler'], rec.raw);
      }
    }

    if (!opts.dryRun) {
      if (opts.rememberMappings && opts.mappings) this.rememberImportMappings(opts.mappings, actorId);
      if (timeEntryCount + workingTimeCount + createdUserCount > 0) {
        const batch: ImportBatch = {
          id: batchId,
          orgId,
          source: opts.source,
          schemaId: opts.schemaId,
          fileName: opts.fileName,
          fileChecksum: opts.fileChecksum,
          target: createdUserCount > 0 && timeEntryCount + workingTimeCount === 0 ? 'MASTER_DATA'
            : opts.target === 'MASTER_DATA' ? (timeEntryCount > 0 ? 'TIME_ENTRY' : 'WORKING_TIME')
            : opts.target || (timeEntryCount > 0 ? 'TIME_ENTRY' : 'WORKING_TIME'),
          createdBy: actorId,
          createdByName: actor.user?.name,
          createdAt: new Date().toISOString(),
          timeEntryCount,
          workingTimeCount,
          createdUserCount: createdUserCount || undefined,
          importedCount: timeEntryCount + workingTimeCount + createdUserCount,
          skippedCount: report.skippedDuplicates,
          errorCount: report.errors.length,
        };
        org.importBatches = [...(org.importBatches || []), batch];
        report.batchId = batchId;
        this.logImportAudit(batch, 'IMPORT', actorId);
      }
      this.saveToFile();
    }
    report.rowResults = result.rows;
    return { result, report };
  }

  private pushImportRow(result: ImportDryRunResult, rowNumber: number, warnings: string[], rec: ImportRecord, fingerprint: string) {
    const status: ImportRowStatus = warnings.length > 0 ? 'WARNING' : 'NEW';
    const { raw: _raw, ...recordWithoutRaw } = rec;
    result.rows.push({ rowNumber, status, messages: warnings, record: recordWithoutRaw as ImportRecord, fingerprint: fingerprint || undefined });
    result.counts[status]++;
    result.totalMinutes += rec.durationMinutes || 0;
  }

  /** Wandelt Zeilen (Objekte) oder CSV-Text anhand eines Schemas in Zeilenergebnisse um. */
  private toSchemaRows(input: ImportInput): { schema: ImportSchema; rows: SchemaRowResult[] } {
    const schema = input.schema || CLOCKIFY_CSV_SCHEMA;
    if (typeof input.csv === 'string') {
      const parsed = parseCsvObjects(input.csv, schema.delimiter || 'auto', schema.headerRow || 1);
      return { schema, rows: applySchema(schema, parsed.rows) };
    }
    const rows = (input.rows || []).map((data, i) => ({ lineNumber: input.lineNumbers?.[i] ?? i + 2, data: data || {} }));
    return { schema, rows: applySchema(schema, rows) };
  }

  /** Probelauf: prüft alle Zeilen, ohne etwas zu speichern. */
  public dryRunImport(input: ImportInput, actorId: string): ImportDryRunResult {
    const { schema, rows } = this.toSchemaRows(input);
    return this.processImportRows(rows, actorId, {
      source: schema.source, schemaId: schema.id, dryRun: true, target: schema.target,
      mappings: input.mappings, fileChecksum: input.fileChecksum,
    }).result;
  }

  /** Ausführung mit beliebigem (validiertem) Schema. */
  public executeImport(input: ImportInput & { fileName?: string }, actorId: string): ClockifyImportReport {
    const { schema, rows } = this.toSchemaRows(input);
    return this.processImportRows(rows, actorId, {
      source: schema.source, schemaId: schema.id, fileName: input.fileName, dryRun: false, target: schema.target,
      mappings: input.mappings, rememberMappings: input.rememberMappings, fileChecksum: input.fileChecksum,
    }).report;
  }

  /** Clockify-PDF-Import mit expliziter Mitarbeitenden-/Projektzuordnung (einheitlicher Fingerabdruck + Batch). */
  public importClockifyPdfEntries(
    entries: Array<{ userName: string; date: string; startTime?: string; endTime?: string; description?: string; projectTask?: string; isBillable?: boolean }>,
    opts: {
      importType: 'working-time' | 'time-entries';
      userMapping: Record<string, string>;
      projectMapping: Record<string, { projectId: string; clientId?: string }>;
      skipDuplicates: boolean;
      fileName?: string;
      fileChecksum?: string;
      mapDayType: (projectTask: string) => string;
    },
    actorId: string
  ): { imported: number; skipped: number; errors: string[]; batchId?: string } {
    const org = this.organization;
    const orgId = org.id;
    const batchId = `imp-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const source = 'clockify-pdf';
    let imported = 0;
    let skipped = 0;
    const errors: string[] = [];
    const existing = new Set<string>();
    if (opts.importType === 'working-time') {
      for (const w of this.workingTimeEntries) if (w.orgId === orgId) { existing.add(fingerprintOfWorkingTime(w)); if (w.fingerprint) existing.add(w.fingerprint); }
    } else {
      for (const e of this.timeEntries) if (e.orgId === orgId) { existing.add(fingerprintOfTimeEntry(e)); if (e.fingerprint) existing.add(e.fingerprint); }
    }

    entries.forEach((entry, idx) => {
      const label = `${entry.date} ${entry.userName}`;
      try {
        const userId = opts.userMapping[entry.userName];
        if (!userId) { skipped++; return; }
        const date = parseDate(entry.date, 'auto');
        if (!date.ok) throw new Error(date.error);
        const start = parseTime(entry.startTime);
        const end = parseTime(entry.endTime);
        if (!start.ok) throw new Error(start.error);
        if (!end.ok) throw new Error(end.error);
        const sourceRef = `${source}${opts.fileName ? ':' + opts.fileName : ''}#${idx + 1}`;

        if (opts.importType === 'working-time') {
          const dayType = (opts.mapDayType(entry.projectTask || '') || 'REGULAR') as DayType;
          if (dayType === 'REGULAR' && !(start.value && end.value)) throw new Error('Start- und Endzeit fehlen');
          const net = dayType === 'REGULAR' ? minutesBetween(start.value!, end.value!) : 0;
          const fingerprint = fingerprintOfWorkingTime({ userId, date: date.value, startTime: start.value, totalNetMinutes: net, dayType });
          if (opts.skipDuplicates && existing.has(fingerprint)) { skipped++; return; }
          existing.add(fingerprint);
          const wt = this.createOrUpdateWorkingTime({
            userId, date: date.value, dayType, halfDay: false,
            startTime: start.value, endTime: end.value, breakMinutes: 0,
            note: (entry.description || '') + (entry.projectTask ? ` (${entry.projectTask})` : ''),
          }, actorId);
          wt.importBatchId = batchId; wt.fingerprint = fingerprint; wt.sourceRef = sourceRef;
          imported++;
        } else {
          const mapping = opts.projectMapping?.[entry.projectTask || ''];
          if (!mapping?.projectId) { skipped++; return; }
          const project = this.projects.find(p => p.id === mapping.projectId && p.orgId === orgId);
          if (!project) { skipped++; return; }
          if (!(start.value && end.value)) throw new Error('Start- und Endzeit fehlen');
          const durationMinutes = minutesBetween(start.value, end.value);
          if (durationMinutes <= 0) throw new Error('Ende liegt nicht nach dem Start');
          const fingerprint = computeFingerprint({ userId, date: date.value, startTime: start.value, durationMinutes, projectId: project.id });
          if (opts.skipDuplicates && existing.has(fingerprint)) { skipped++; return; }
          existing.add(fingerprint);
          const te = this.createTimeEntry({
            userId, projectId: project.id, clientId: mapping.clientId || project.clientId,
            date: date.value, startTime: start.value, endTime: end.value, durationMinutes,
            description: entry.description || '', isBillable: entry.isBillable, breakMinutes: 0,
            approvalStatus: 'SUBMITTED',
          }, actorId);
          te.importBatchId = batchId; te.fingerprint = fingerprint; te.sourceRef = sourceRef;
          imported++;
        }
      } catch (e: any) {
        errors.push(`${label}: ${e?.message || 'Fehler'}`);
      }
    });

    let recordedBatchId: string | undefined;
    if (imported > 0) {
      const actor = this.getActorRoleInfo(actorId);
      const isWt = opts.importType === 'working-time';
      const pdfBatch: ImportBatch = {
        id: batchId, orgId, source, fileName: opts.fileName,
        target: isWt ? 'WORKING_TIME' : 'TIME_ENTRY',
        createdBy: actorId, createdByName: actor.user?.name, createdAt: new Date().toISOString(),
        timeEntryCount: isWt ? 0 : imported, workingTimeCount: isWt ? imported : 0,
        importedCount: imported, skippedCount: skipped, errorCount: errors.length,
        fileChecksum: opts.fileChecksum,
      };
      org.importBatches = [...(org.importBatches || []), pdfBatch];
      this.logImportAudit(pdfBatch, 'IMPORT', actorId);
      recordedBatchId = batchId;
    }
    this.saveToFile();
    return { imported, skipped, errors, batchId: recordedBatchId };
  }

  /** Import-Historie der aktiven Organisation (neueste zuerst) inkl. Rückgängig-Status. */
  public getImportBatches(now: Date = new Date()): ImportBatchView[] {
    const org = this.organization;
    return [...(org.importBatches || [])]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(batch => {
        const dates = [
          ...this.timeEntries.filter(e => e.importBatchId === batch.id).map(e => e.date),
          ...this.workingTimeEntries.filter(w => w.importBatchId === batch.id).map(w => w.date),
        ].sort();
        const check = canUndoImportBatch(batch, dates, d => this.isPeriodLocked(d).isLocked, now);
        return {
          ...batch,
          dateFrom: dates[0],
          dateTo: dates[dates.length - 1],
          canUndo: check.allowed,
          undoBlockedReason: check.allowed === false ? check.reason : undefined,
          undoDeadline: new Date(new Date(batch.createdAt).getTime() + IMPORT_UNDO_WINDOW_DAYS * 86400000).toISOString(),
        };
      });
  }

  /**
   * Macht einen Import rückgängig: löscht alle Einträge des Batches (mit Audit-Log).
   * Nur innerhalb von 5 Tagen und nur, wenn kein betroffener Zeitraum gesperrt ist.
   * Beim Import angelegte Stammdaten (Kunden, Projekte, Mitarbeitende) bleiben erhalten.
   */
  public undoImportBatch(batchId: string, actorId: string, now: Date = new Date()):
    { ok: true; batch: ImportBatch; deletedTimeEntries: number; deletedWorkingTimes: number }
    | { ok: false; reason: 'NOT_FOUND' | 'ALREADY_REVERTED' | 'EXPIRED' | 'PERIOD_LOCKED' | 'NOT_SUPPORTED'; lockedDates?: string[] } {
    const org = this.organization;
    const batch = (org.importBatches || []).find(b => b.id === batchId);
    if (!batch) return { ok: false, reason: 'NOT_FOUND' };
    const teIds = this.timeEntries.filter(e => e.importBatchId === batchId).map(e => e.id);
    const wtIds = this.workingTimeEntries.filter(w => w.importBatchId === batchId).map(w => w.id);
    const dates = [
      ...this.timeEntries.filter(e => e.importBatchId === batchId).map(e => e.date),
      ...this.workingTimeEntries.filter(w => w.importBatchId === batchId).map(w => w.date),
    ];
    const check = canUndoImportBatch(batch, dates, d => this.isPeriodLocked(d).isLocked, now);
    if (check.allowed === false) return { ok: false, reason: check.reason, lockedDates: check.lockedDates };

    let deletedTimeEntries = 0;
    let deletedWorkingTimes = 0;
    for (const id of teIds) if (this.deleteTimeEntry(id, actorId)) deletedTimeEntries++;
    for (const id of wtIds) if (this.deleteWorkingTimeEntry(id, actorId)) deletedWorkingTimes++;
    batch.revertedAt = now.toISOString();
    batch.revertedBy = actorId;
    batch.revertedByName = this.users.find(u => u.id === actorId)?.name;
    this.logImportAudit(batch, 'REVERT_IMPORT', actorId, [
      { field: 'deletedTimeEntries', oldValue: null, newValue: deletedTimeEntries },
      { field: 'deletedWorkingTimes', oldValue: null, newValue: deletedWorkingTimes },
    ]);
    this.saveToFile();
    return { ok: true, batch, deletedTimeEntries, deletedWorkingTimes };
  }

  /**
   * Provides aggregated and granular billable vs. non-billable hour sums, rates, and costs
   * across projects, users, and clients as a pure data export/API.
   * - Kostensatz-Erfassung bleibt unabhängig vom Billable-Status immer aktiv
   * - Kundenabrechnungssatz greift ausschließlich bei billable Buchungen
   */
  public getBillableSummary(options?: {
    from?: string;
    to?: string;
    projectId?: string;
    userId?: string;
    clientId?: string;
    projectType?: 'CUSTOMER_PROJECT' | 'INTERNAL_PROJECT';
  }): BillableSummaryReport {
    let list = this.timeEntries.filter(t => t.orgId === this.activeOrgId);

    if (options?.from) {
      list = list.filter(t => t.date >= options.from!);
    }
    if (options?.to) {
      list = list.filter(t => t.date <= options.to!);
    }
    if (options?.projectId) {
      list = list.filter(t => t.projectId === options.projectId);
    }
    if (options?.userId) {
      list = list.filter(t => t.userId === options.userId);
    }
    if (options?.clientId) {
      list = list.filter(t => t.clientId === options.clientId);
    }
    if (options?.projectType) {
      const matchingProjIds = this.projects
        .filter(p => p.orgId === this.activeOrgId && (p.projectType || 'CUSTOMER_PROJECT') === options.projectType)
        .map(p => p.id);
      list = list.filter(t => matchingProjIds.includes(t.projectId));
    }

    const totalHours = Math.round(list.reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
    const billableHours = Math.round(list.filter(e => e.isBillable).reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
    const nonBillableHours = Math.round(list.filter(e => !e.isBillable).reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
    const billableSharePercent = totalHours > 0 ? Math.round((billableHours / totalHours) * 1000) / 10 : 0;

    // Billing amount is generated exclusively by billable hours
    const totalBillingAmount = Math.round(list.filter(e => e.isBillable).reduce((sum, e) => sum + e.calculatedAmount, 0) * 100) / 100;

    // Internal cost rate calculation is always active for ALL hours (billable + non-billable)
    const totalInternalCost = Math.round(list.reduce((sum, e) => sum + (e.calculatedCost || 0), 0) * 100) / 100;
    const grossMargin = Math.round((totalBillingAmount - totalInternalCost) * 100) / 100;
    const grossMarginPercent = totalBillingAmount > 0 ? Math.round((grossMargin / totalBillingAmount) * 1000) / 10 : 0;

    const totals: BillableSummaryTotals = {
      totalHours,
      billableHours,
      nonBillableHours,
      billableSharePercent,
      totalBillingAmount,
      totalInternalCost,
      grossMargin,
      grossMarginPercent
    };

    // By Project Breakdown
    const activeProjects = this.projects.filter(p => p.orgId === this.activeOrgId);
    const byProject: BillableProjectSummary[] = activeProjects
      .filter(p => {
        if (options?.projectId && p.id !== options.projectId) return false;
        if (options?.clientId && p.clientId !== options.clientId) return false;
        if (options?.projectType && (p.projectType || 'CUSTOMER_PROJECT') !== options.projectType) return false;
        return true;
      })
      .map(p => {
        const pEntries = list.filter(e => e.projectId === p.id);
        const pHours = Math.round(pEntries.reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
        const pBillableHours = Math.round(pEntries.filter(e => e.isBillable).reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
        const pNonBillableHours = Math.round(pEntries.filter(e => !e.isBillable).reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
        const pBillableSharePercent = pHours > 0 ? Math.round((pBillableHours / pHours) * 1000) / 10 : 0;

        const pBillingAmount = Math.round(pEntries.filter(e => e.isBillable).reduce((sum, e) => sum + e.calculatedAmount, 0) * 100) / 100;
        const pCost = Math.round(pEntries.reduce((sum, e) => sum + (e.calculatedCost || 0), 0) * 100) / 100;
        const pMargin = Math.round((pBillingAmount - pCost) * 100) / 100;
        const pMarginPercent = pBillingAmount > 0 ? Math.round((pMargin / pBillingAmount) * 1000) / 10 : 0;

        const effectiveBillingRate = pBillableHours > 0 ? Math.round((pBillingAmount / pBillableHours) * 100) / 100 : 0;
        const effectiveCostRate = pHours > 0 ? Math.round((pCost / pHours) * 100) / 100 : 0;

        return {
          projectId: p.id,
          projectNumber: p.projectNumber,
          projectName: p.name,
          projectType: p.projectType || 'CUSTOMER_PROJECT',
          billingModel: p.billingModel,
          clientId: p.clientId,
          clientName: p.clientName || '',
          totalHours: pHours,
          billableHours: pBillableHours,
          nonBillableHours: pNonBillableHours,
          billableSharePercent: pBillableSharePercent,
          effectiveBillingRate,
          effectiveCostRate,
          totalBillingAmount: pBillingAmount,
          totalInternalCost: pCost,
          margin: pMargin,
          marginPercent: pMarginPercent
        };
      })
      .filter(p => p.totalHours > 0 || (options?.projectId && p.projectId === options.projectId));

    // By User Breakdown
    const activeUsers = this.getUsers();
    const byUser: BillableUserSummary[] = activeUsers
      .filter(u => {
        if (options?.userId && u.id !== options.userId) return false;
        return true;
      })
      .map(u => {
        const uEntries = list.filter(e => e.userId === u.id);
        const uHours = Math.round(uEntries.reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
        const uBillableHours = Math.round(uEntries.filter(e => e.isBillable).reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
        const uNonBillableHours = Math.round(uEntries.filter(e => !e.isBillable).reduce((sum, e) => sum + e.durationHoursDecimal, 0) * 10) / 10;
        const uBillableSharePercent = uHours > 0 ? Math.round((uBillableHours / uHours) * 1000) / 10 : 0;

        const uBillingAmount = Math.round(uEntries.filter(e => e.isBillable).reduce((sum, e) => sum + e.calculatedAmount, 0) * 100) / 100;
        const uCost = Math.round(uEntries.reduce((sum, e) => sum + (e.calculatedCost || 0), 0) * 100) / 100;
        const uMargin = Math.round((uBillingAmount - uCost) * 100) / 100;

        const role = this.jobRoles.find(r => r.id === u.jobRoleId);

        return {
          userId: u.id,
          userName: u.name,
          userRole: u.role,
          employmentType: u.employmentType,
          jobRoleName: role?.name,
          totalHours: uHours,
          billableHours: uBillableHours,
          nonBillableHours: uNonBillableHours,
          billableSharePercent: uBillableSharePercent,
          totalBillingAmount: uBillingAmount,
          totalInternalCost: uCost,
          margin: uMargin
        };
      })
      .filter(u => u.totalHours > 0 || (options?.userId && u.userId === options.userId));

    return {
      organization: this.organization.name,
      queryPeriod: { from: options?.from, to: options?.to },
      totals,
      byProject,
      byUser,
      generatedAt: new Date().toISOString()
    };
  }

  // --- API Key Management (Section 12.3) ---
  public createApiKey(name: string): ApiKey {
    const key: ApiKey = {
      id: 'apk-' + Date.now(),
      orgId: this.organization.id,
      name,
      key: 'ia_live_' + Math.random().toString(36).substring(2) + Math.random().toString(36).substring(2),
      status: 'ACTIVE',
      createdAt: new Date().toISOString(),
      permissions: ['read:time-entries', 'read:working-time', 'read:forecasts']
    };
    this.apiKeys.push(key);
    this.saveToFile();
    return key;
  }

  public revokeApiKey(keyId: string): boolean {
    const key = this.apiKeys.find(k => k.id === keyId);
    if (!key) return false;
    key.status = 'REVOKED';
    this.saveToFile();
    return true;
  }

  public validateApiKey(apiKeyString: string): boolean {
    const found = this.apiKeys.find(k => k.key === apiKeyString && k.status === 'ACTIVE');
    if (found) {
      found.lastUsedAt = new Date().toISOString();
      this.saveToFile();
      return true;
    }
    return false;
  }

  // --- GoBD Period Locking & Revisionssicherheit ---
  public getPeriodLocks(orgId?: string): PeriodLock[] {
    const targetOrgId = orgId || this.activeOrgId;
    return this.periodLocks.filter(p => p.orgId === targetOrgId);
  }

  public isPeriodLocked(dateOrPeriodKey: string, orgId?: string): { isLocked: boolean; lock?: PeriodLock } {
    const targetOrgId = orgId || this.activeOrgId;
    const periodKey = dateOrPeriodKey.length === 7 ? dateOrPeriodKey : dateOrPeriodKey.slice(0, 7);
    const lock = this.periodLocks.find(p => p.orgId === targetOrgId && p.periodKey === periodKey && p.status === 'LOCKED');
    return { isLocked: !!lock, lock };
  }

  public lockPeriod(params: { periodKey: string; reason?: string; actorId: string }): PeriodLock {
    const { periodKey, reason, actorId } = params;
    const actor = this.users.find(u => u.id === actorId);
    const roleInfo = this.getActorRoleInfo(actorId);

    if (!roleInfo.isAdmin && !roleInfo.isSuperAdmin) {
      throw new Error('Nur Administratoren können GoBD-Monatsabschlüsse durchführen und Perioden sperren.');
    }

    // Check if already locked
    const existingIdx = this.periodLocks.findIndex(p => p.orgId === this.activeOrgId && p.periodKey === periodKey);
    
    // Calculate aggregate snapshot at lock time
    const entriesInPeriod = this.timeEntries.filter(e => e.orgId === this.activeOrgId && e.date.startsWith(periodKey));
    const totalHours = entriesInPeriod.reduce((sum, e) => sum + e.durationHoursDecimal, 0);
    const totalBillingAmount = entriesInPeriod.reduce((sum, e) => sum + (e.calculatedAmount || 0), 0);
    const totalInternalCost = entriesInPeriod.reduce((sum, e) => sum + (e.calculatedCost || 0), 0);

    // Compute digital signature hash of the snapshot
    const hashData = `${this.activeOrgId}|${periodKey}|${entriesInPeriod.length}|${totalHours.toFixed(2)}|${totalBillingAmount.toFixed(2)}|${totalInternalCost.toFixed(2)}`;
    const digitalSignatureHash = crypto.createHash('sha256').update(hashData).digest('hex');

    const newLock: PeriodLock = {
      id: 'lock-' + periodKey + '-' + Date.now().toString().slice(-4),
      orgId: this.activeOrgId,
      periodKey,
      status: 'LOCKED',
      reason: reason || 'GoBD-Monatsabschluss & Revisionssperre',
      lockedByUserId: actorId,
      lockedByUserName: actor?.name || 'Administrator',
      lockedAt: new Date().toISOString(),
      digitalSignatureHash,
      entriesCount: entriesInPeriod.length,
      totalHours: Math.round(totalHours * 100) / 100,
      totalBillingAmount: Math.round(totalBillingAmount * 100) / 100,
      totalInternalCost: Math.round(totalInternalCost * 100) / 100,
      complianceStatus: 'COMPLIANT'
    };

    if (existingIdx !== -1) {
      this.periodLocks[existingIdx] = newLock;
    } else {
      this.periodLocks.push(newLock);
    }

    this.logAudit({
      entityType: 'PERIOD_LOCK',
      entityId: newLock.id,
      action: 'LOCK_PERIOD',
      userId: actorId,
      userName: actor?.name || 'Administrator',
      changes: [{ field: 'status', oldValue: 'OPEN', newValue: 'LOCKED' }],
      reason: reason || `Monatsabschluss für Periode ${periodKey} mit ${entriesInPeriod.length} Buchungen abgeschlossen (${totalHours.toFixed(1)} Std.).`
    });

    this.saveToFile();
    return newLock;
  }

  public unlockPeriod(params: { periodKey: string; reason: string; actorId: string }): PeriodLock {
    const { periodKey, reason, actorId } = params;
    const actor = this.users.find(u => u.id === actorId);
    const roleInfo = this.getActorRoleInfo(actorId);

    if (!roleInfo.isAdmin && !roleInfo.isSuperAdmin) {
      throw new Error('Nur Administratoren können eine gesperrte Periode entsperren.');
    }

    if (!reason || reason.trim().length < 5) {
      throw new Error('Für die Aufhebung einer GoBD-Revisionssperre ist eine nachvollziehbare Begründung (mindestens 5 Zeichen) gesetzlich vorgeschrieben.');
    }

    const lock = this.periodLocks.find(p => p.orgId === this.activeOrgId && p.periodKey === periodKey);
    if (!lock || lock.status !== 'LOCKED') {
      throw new Error(`Die Periode ${periodKey} ist derzeit nicht gesperrt.`);
    }

    lock.status = 'OPEN';
    lock.unlockedAt = new Date().toISOString();
    lock.unlockedByUserId = actorId;
    lock.unlockedByUserName = actor?.name || 'Administrator';
    lock.unlockReason = reason.trim();

    this.logAudit({
      entityType: 'PERIOD_LOCK',
      entityId: lock.id,
      action: 'UNLOCK_PERIOD',
      userId: actorId,
      userName: actor?.name || 'Administrator',
      changes: [{ field: 'status', oldValue: 'LOCKED', newValue: 'OPEN' }],
      reason: `Sperre aufgehoben: ${reason.trim()}`
    });

    this.saveToFile();
    return lock;
  }

  public verifyAuditHashChain(orgId?: string): AuditHashVerificationReport {
    const targetOrgId = orgId || this.activeOrgId;
    const logs = this.auditLogs.filter(l => l.orgId === targetOrgId).slice().reverse(); // Oldest first
    const tamperedIds: string[] = [];

    let runningPreviousHash = 'GENESIS_INSIGHT_ARCS_2026';

    for (const log of logs) {
      if (log.previousHash && log.previousHash !== runningPreviousHash) {
        tamperedIds.push(log.id);
      }

      // Verify log's own hash if present
      if (log.hash) {
        const payload = `${log.previousHash || runningPreviousHash}|${log.id}|${log.timestamp}|${log.orgId}|${log.entityType}|${log.entityId}|${log.action}|${log.userId}|${JSON.stringify(log.changes || [])}|${log.reason || ''}`;
        const calculatedHash = crypto.createHash('sha256').update(payload).digest('hex');
        if (calculatedHash !== log.hash) {
          tamperedIds.push(log.id);
        }
        runningPreviousHash = log.hash;
      } else {
        runningPreviousHash = log.id;
      }
    }

    return {
      isChainValid: tamperedIds.length === 0,
      totalEntriesChecked: logs.length,
      tamperedEntryIds: tamperedIds,
      headHash: runningPreviousHash,
      genesisTimestamp: logs[0]?.timestamp || new Date().toISOString(),
      verifiedAt: new Date().toISOString()
    };
  }

  public generateGoBDCertificate(periodKey: string, actorId: string): GoBDComplianceCertificate {
    const actor = this.users.find(u => u.id === actorId);
    const org = this.organization;
    const entriesInPeriod = this.timeEntries.filter(e => e.orgId === this.activeOrgId && e.date.startsWith(periodKey));
    const workingDays = this.workingTimeEntries.filter(w => w.orgId === this.activeOrgId && w.date.startsWith(periodKey));

    const totalHours = entriesInPeriod.reduce((sum, e) => sum + e.durationHoursDecimal, 0);
    const totalBillableHours = entriesInPeriod.filter(e => e.isBillable).reduce((sum, e) => sum + e.durationHoursDecimal, 0);
    const totalNonBillableHours = totalHours - totalBillableHours;
    const totalRevenue = entriesInPeriod.reduce((sum, e) => sum + (e.calculatedAmount || 0), 0);
    const totalCost = entriesInPeriod.reduce((sum, e) => sum + (e.calculatedCost || 0), 0);
    const grossMargin = totalRevenue - totalCost;
    const grossMarginPercent = totalRevenue > 0 ? (grossMargin / totalRevenue) * 100 : 0;

    // ArbZG Compliance Check
    let maxDailyViolations = 0;
    let breakTimeViolations = 0;

    const userDailyMinutes: Record<string, Record<string, number>> = {};
    for (const e of entriesInPeriod) {
      if (!userDailyMinutes[e.userId]) userDailyMinutes[e.userId] = {};
      userDailyMinutes[e.userId][e.date] = (userDailyMinutes[e.userId][e.date] || 0) + e.durationMinutes;
    }

    for (const userId in userDailyMinutes) {
      for (const date in userDailyMinutes[userId]) {
        const min = userDailyMinutes[userId][date];
        if (min > 600) maxDailyViolations++;
        if (min > 360 && !workingDays.some(w => w.userId === userId && w.date === date && (w.breakMinutes || 0) >= 30)) {
          breakTimeViolations++;
        }
      }
    }

    const certData = `${org.id}|${periodKey}|${entriesInPeriod.length}|${totalHours.toFixed(2)}|${totalRevenue.toFixed(2)}|${Date.now()}`;
    const digitalSignatureSha256 = crypto.createHash('sha256').update(certData).digest('hex');

    const report = this.verifyAuditHashChain();

    return {
      certificateId: 'GOBD-CERT-' + periodKey + '-' + crypto.randomBytes(4).toString('hex').toUpperCase(),
      organizationId: org.id,
      organizationName: org.name,
      periodKey,
      periodLabel: new Date(periodKey + '-01').toLocaleDateString('de-DE', { month: 'long', year: 'numeric' }),
      issueTimestamp: new Date().toISOString(),
      auditedByUserName: actor?.name || 'Compliance Auditor',
      auditedByUserId: actorId,
      digitalSignatureSha256,
      metrics: {
        totalBookings: entriesInPeriod.length,
        totalWorkingDays: workingDays.length,
        totalBillableHours: Math.round(totalBillableHours * 100) / 100,
        totalNonBillableHours: Math.round(totalNonBillableHours * 100) / 100,
        totalHours: Math.round(totalHours * 100) / 100,
        totalRevenue: Math.round(totalRevenue * 100) / 100,
        totalCost: Math.round(totalCost * 100) / 100,
        grossMargin: Math.round(grossMargin * 100) / 100,
        grossMarginPercent: Math.round(grossMarginPercent * 10) / 10
      },
      arbzgCompliance: {
        maxDailyHoursViolationsCount: maxDailyViolations,
        breakTimeViolationsCount: breakTimeViolations,
        isArbzgCompliant: maxDailyViolations === 0
      },
      hashChainHead: report.headHash
    };
  }

  // --- Helpers ---
  /**
   * Summe der zeitlichen Überschneidung (Minuten) zwischen regulären Arbeitszeit-Einträgen und Projektzeiten
   * desselben Tages. Einträge ohne Start/Ende werden ignoriert (keine Überschneidung bestimmbar).
   * Über Mitternacht laufende Intervalle werden bis 24:00 des Buchungstages verlängert.
   */
  public static computeWorkProjectOverlapMinutes(
    work: Array<{ date: string; startTime?: string; endTime?: string; breakMinutes?: number; totalNetMinutes?: number }>,
    project: Array<{ date: string; startTime?: string; endTime?: string; durationMinutes?: number }>
  ): number {
    const toMin = (s?: string) => {
      if (!s || !/^\d{1,2}:\d{2}$/.test(s)) return null;
      const [h, m] = s.split(':').map(Number);
      return h * 60 + m;
    };
    const interval = (s?: string, e?: string): [number, number] | null => {
      const a = toMin(s), b = toMin(e);
      if (a === null || b === null || a === b) return null;
      return [a, b > a ? b : b + 1440];
    };
    const merge = (list: Array<[number, number]>) => {
      const sorted = [...list].sort((x, y) => x[0] - y[0]);
      const out: Array<[number, number]> = [];
      for (const iv of sorted) {
        const last = out[out.length - 1];
        if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
        else out.push([iv[0], iv[1]]);
      }
      return out;
    };
    const byDate = new Map<string, { w: Array<[number, number]>; p: Array<[number, number]>; wNet: number; pDur: number }>();
    const slot = (d: string) => {
      if (!byDate.has(d)) byDate.set(d, { w: [], p: [], wNet: 0, pDur: 0 });
      return byDate.get(d)!;
    };
    work.forEach(w => {
      const iv = interval(w.startTime, w.endTime);
      if (!iv) return;
      const s = slot(w.date);
      s.w.push(iv);
      s.wNet += w.totalNetMinutes ?? Math.max(0, iv[1] - iv[0] - (w.breakMinutes || 0));
    });
    project.forEach(p => {
      const iv = interval(p.startTime, p.endTime);
      if (!iv) return;
      const s = slot(p.date);
      s.p.push(iv);
      s.pDur += p.durationMinutes ?? (iv[1] - iv[0]);
    });
    let total = 0;
    byDate.forEach(s => {
      if (!s.w.length || !s.p.length) return;
      const wm = merge(s.w), pm = merge(s.p);
      let ov = 0;
      for (const a of wm) for (const b of pm) ov += Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]));
      // Nie mehr abziehen als die tatsächlich gezählten Minuten (Pausen innerhalb des Rahmens)
      total += Math.min(ov, s.wNet, s.pDur);
    });
    return total;
  }

  /**
   * Zukunftsgrenze für Buchungen (identisch mit der Eingabemaske):
   * Urlaub und Elternzeit dürfen beliebig weit im Voraus geplant werden,
   * alle anderen Einträge höchstens bis zum Ende des Folgemonats.
   */
  public assertBookingDateAllowed(date: string, dayType: DayType = 'REGULAR', tz: string = DEFAULT_TIME_ZONE) {
    if (dayType === 'VACATION' || dayType === 'PARENTAL_LEAVE') return;
    const max = maxFutureBookingDate(localISODate(new Date(), tz));
    if (date > max) {
      throw new Error(`Buchungen sind höchstens bis ${max} im Voraus möglich (Ausnahme: Urlaub und Elternzeit).`);
    }
  }

  /**
   * Zeitzone, in der "heute" und die Zukunftsgrenze für einen Mitarbeiter bestimmt werden:
   * Profil-Zeitzone → zuletzt erkannte Gerätezeitzone → Gerätezeitzone der aktuellen Anfrage
   * (nur wenn der Mitarbeiter selbst bucht) → deutsche Zeit.
   */
  public timeZoneFor(userId: string | undefined, actorId?: string, clientTimeZone?: string): string {
    const user = userId ? this.users.find(u => u.id === userId) : undefined;
    const requestTz = userId && userId === actorId && isValidTimeZone(clientTimeZone) ? clientTimeZone : DEFAULT_TIME_ZONE;
    return userTimeZone(user, requestTz);
  }

  private calculateMinutes(start: string, end: string): number {
    try {
      const [sh, sm] = start.split(':').map(Number);
      const [eh, em] = end.split(':').map(Number);
      let min = (eh * 60 + em) - (sh * 60 + sm);
      if (min < 0) min += 24 * 60; // Overnight handling
      return min;
    } catch {
      return 60;
    }
  }

  /**
   * Audit-Eintrag für persönliche API-Tokens (Erstellen, Widerrufen) und
   * MCP-Tool-Aufrufe. Läuft über dieselbe SHA-256-Hash-Kette wie alle anderen
   * Audit-Einträge.
   */
  public logApiTokenEvent(params: {
    actorId: string;
    tokenId: string;
    action: 'CREATE' | 'REVOKE' | 'MCP_TOOL_CALL';
    changes?: AuditLogEntry['changes'];
    reason?: string;
  }): void {
    this.logAudit({
      entityType: 'API_TOKEN',
      entityId: params.tokenId,
      action: params.action,
      userId: params.actorId,
      userName: this.users.find(u => u.id === params.actorId)?.name || params.actorId,
      changes: params.changes || [],
      reason: params.reason
    });
  }

  private logAudit(entry: Omit<AuditLogEntry, 'id' | 'orgId' | 'timestamp'>) {
    const id = `aud-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    const timestamp = new Date().toISOString();
    const orgId = this.organization.id;

    // Cryptographic Chain Hashing (GoBD-konformer Manipulationsnachweis)
    const latestLog = this.auditLogs[0];
    const previousHash = latestLog ? (latestLog.hash || latestLog.id) : 'GENESIS_INSIGHT_ARCS_2026';

    const payload = `${previousHash}|${id}|${timestamp}|${orgId}|${entry.entityType}|${entry.entityId}|${entry.action}|${entry.userId}|${JSON.stringify(entry.changes || [])}|${entry.reason || ''}`;
    const hash = crypto.createHash('sha256').update(payload).digest('hex');

    this.auditLogs.unshift({
      id,
      orgId,
      timestamp,
      ...entry,
      hash,
      previousHash
    });
    this.saveToFile();
  }
}

export const storage = new StorageService();
