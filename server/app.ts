import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import path from 'path';
import bcrypt from 'bcrypt';
import { expressjwt } from 'express-jwt';
import {EmailClient} from '@azure/communication-email';
import { createServer as createViteServer } from 'vite';
import { storage, localISODate } from './storage.js';
import { isValidTimeZone } from '../src/utils/timeZone.js';
import { GERMAN_STATES, getGermanHolidays, getWorkingDaysInRange, resolveUserHolidayState } from './holidays.js';
import { generateJwtToken, getJwtSecret, JWT_ISSUER, verifyJwtToken } from './authService.js';
import {
  CreateTimeEntrySchema,
  UpdateTimeEntrySchema,
  CreateWorkingTimeSchema,
  CreateForecastSchema,
  PeriodLockSchema
} from './validationSchemas.js';
import { apiNotFoundHandler, errorHandler } from './http/errorHandler.js';
import { asyncHandler } from './http/asyncHandler.js';
import { validateBody } from './http/validate.js';
import { BadRequestError, ForbiddenError, NotFoundError } from './http/errors.js';
import { createSessionContext } from './http/session.js';
import { consumePasswordResetToken, createPasswordResetToken, clearPasswordResetToken } from './passwordResetTokens.js';
import multer from 'multer';
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import { parseClockifyPdfText, mapDayType } from './clockifyPdfParser.js';
import { BUILTIN_SCHEMAS, CLOCKIFY_CSV_SCHEMA, deriveSchemaFromCsv, deriveSchemaFromRows, resolveColumns, importSchemaJsonSchema, validateImportSchema, type ImportSchema } from './import/schema.js';
import { parseImportFile, sha256 } from './import/fileParser.js';
import { createMcpRouter } from './mcp/router.js';
import {
  CreateApiTokenSchema,
  MAX_ACTIVE_TOKENS_PER_USER,
  PrismaApiTokenRepository,
  createApiToken,
  toApiTokenView,
  tokenStatus,
  type ApiTokenRepository
} from './mcp/apiTokens.js';
import { buildClockifyXlsx, buildTimesheetXlsx, aggregateByTask, safeFilePart, XLSX_MIME, generateDetailedTimeReport, normalizeDateParam } from './xlsxExports.js';

export interface CreateAppOptions {
  /**
   * Steuert, ob statische Assets bzw. der Vite-Dev-Server eingebunden werden.
   * In Tests auf `false` gesetzt, um den vollständigen Vite-Start zu vermeiden.
   */
  serveStatic?: boolean;
  /** Speicher für persönliche API-Tokens (MCP). Standard: PostgreSQL via Prisma; in Tests In-Memory. */
  apiTokenRepository?: ApiTokenRepository;
}

/**
 * Erstellt die Express-App inkl. Middleware, API-Routen und zentraler
 * Fehlerbehandlung – aber OHNE `listen()`, Datenbank-Initialisierung oder
 * Graceful-Shutdown. Dadurch ist die App isoliert (z. B. via supertest) testbar,
 * während {@link file://../server.ts} den Produktiv-Bootstrap übernimmt.
 */
export async function createApp(options: CreateAppOptions = {}): Promise<express.Express> {
  const { serveStatic = true } = options;
  const apiTokenRepository: ApiTokenRepository = options.apiTokenRepository ?? new PrismaApiTokenRepository();
  const app = express();
  const jwtSecret = getJwtSecret();
  let requestTraceSequence = 0;

  app.use((req, res, next) => {
    const traceId = `${process.pid}-${++requestTraceSequence}`;
    const requestPath = req.originalUrl.split('?')[0];
    const startedAt = Date.now();
    console.info('[HTTP_TRACE] request received', {
      traceId,
      method: req.method,
      host: req.get('host'),
      path: requestPath
    });
    res.once('finish', () => {
      console.info('[HTTP_TRACE] response sent', {
        traceId,
        method: req.method,
        path: requestPath,
        status: res.statusCode,
        durationMs: Date.now() - startedAt
      });
    });
    next();
  });

  // Trust the single nginx reverse proxy in front of this app so that
  // req.ip and rate-limiters see the real visitor address from X-Forwarded-For,
  // and req.secure reflects X-Forwarded-Proto (important for secure cookies).
  app.set('trust proxy', 1);

  // --- CORS-HAERTUNG (Section: Security Hardening) ---
  // Erlaubte Origins werden zur Laufzeit aus der Umgebungsvariable ALLOWED_ORIGINS
  // (kommagetrennte Liste) eingelesen. Fallback fuer die Entwicklung.
  const DEFAULT_ALLOWED_ORIGINS = ['http://localhost:3000', 'http://localhost:4200'];
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  const effectiveAllowedOrigins = allowedOrigins.length > 0 ? allowedOrigins : DEFAULT_ALLOWED_ORIGINS;

  const corsOptions: cors.CorsOptions = {
    origin: (origin, callback) => {
      // Requests ohne Origin-Header (z. B. curl, Server-zu-Server, gleiche Herkunft) zulassen.
      if (!origin) {
        return callback(null, true);
      }
      if (effectiveAllowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`CORS: Origin '${origin}' ist nicht erlaubt`));
    },
    // Credentials nur bei definierten (whitelisted) Origins aktiv – kein Wildcard mit Credentials.
    credentials: true
  };

  app.use(cors(corsOptions));
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // Session-/Auth-Schicht (ausgelagert nach ./http/session.ts).
  // Kapselt die simulierte Session (currentUserId) sowie die Helfer
  // getActorId, requireApiKey und requireAdminAuth in einer klar
  // abgegrenzten Einheit (Trennung der Belange).
  const session = createSessionContext();
  const { getActorId, requireApiKey, requireAdminAuth, requireAuthenticatedUser } = session;

  const verifyBearerJwt = expressjwt({
    secret: jwtSecret,
    algorithms: ['HS256'],
    issuer: JWT_ISSUER,
    requestProperty: 'auth'
  });
  const publicApiPaths = new Set([
    '/api/health',
    '/api/auth/login',
    '/api/auth/password-reset/request',
    '/api/auth/password-reset/complete'
  ]);
  app.use('/api', (req, res, next) => {
    const requestPath = req.originalUrl.split('?')[0];
    if (publicApiPaths.has(requestPath) || requestPath === '/api/v1' || requestPath.startsWith('/api/v1/')) {
      return next();
    }
    console.debug('[AUTH_TRACE] request authentication started', {
      method: req.method,
      path: requestPath,
      hasAuthorization: Boolean(req.headers.authorization)
    });
    verifyBearerJwt(req, res, (error) => {
      if (error) {
        const causeName = (error as Error & { inner?: { name?: unknown } }).inner?.name;
        console.warn('[AUTH_TRACE] bearer token rejected', {
          method: req.method,
          path: requestPath,
          errorName: error.name,
          causeName: typeof causeName === 'string' ? causeName : undefined
        });
        return next(error);
      }
      const actorId = getActorId(req);
      console.debug('[AUTH_TRACE] bearer token verified', {
        method: req.method,
        path: requestPath,
        actorId
      });
      requireAuthenticatedUser(req, res, next);
    });
  });
  // Gerätezeitzone des Browsers (Header X-Time-Zone) – nur Fallback, wenn im Profil keine Zeitzone steht
  const clientTimeZone = (req: express.Request): string | undefined => {
    const tz = req.header('x-time-zone');
    return isValidTimeZone(tz) ? tz : undefined;
  };

  // Entfernt sicherheitsrelevante Felder (passwordHash) aus User-Objekten,
  // bevor sie in API-Responses zurückgegeben werden. passwordHash darf NIE
  // den Server verlassen.
  const stripSensitive = <T extends { passwordHash?: string } | null | undefined>(user: T): T => {
    if (!user) return user;
    const { passwordHash, ...rest } = user as { passwordHash?: string };
    // passwordHash selbst verlässt den Server nie; stattdessen ein boolesches
    // Flag hasPassword, damit das Frontend eine gesetzte Passwort-Pflicht anzeigen kann.
    return { ...rest, hasPassword: !!passwordHash } as unknown as T;
  };
  const stripSensitiveList = <T extends { passwordHash?: string }>(users: T[]): T[] =>
    users.map(u => stripSensitive(u));

  // Admin-Routenschutz vor allen /admin- und /api/admin-Routen aktivieren.
  app.use('/admin', requireAdminAuth);
  app.use('/api/admin', requireAdminAuth);

  // -------------------------------------------------------------
  // INTERNAL APPLICATION API ROUTES
  // -------------------------------------------------------------

  // Health & Compliance Status
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      service: 'Insight Arcs Zeiterfassung & Arbeitszeit API',
      euHostingLocation: 'Germany (netcup RZ Nürnberg)',
      database: 'PostgreSQL (persistent)',
      auditRetention: '10 years GoBD & ArbZG compliant',
      securityEngine: 'JWT HMAC-SHA256 & SHA-256 Audit Blockchain',
      timestamp: new Date().toISOString()
    });
  });

  // Database status endpoint for UI modal
  app.get('/api/database/status', (req, res) => {
    const dbUrl = process.env.DATABASE_URL || '';
    const dbHost = dbUrl.includes('@') ? dbUrl.split('@')[1]?.split('/')[0] || 'localhost:5432' : 'localhost:5432';
    
    res.json({
      database: 'timetracking_prod',
      host: dbHost,
      type: 'PostgreSQL',
      version: '16',
      entities: {
        organizations: storage.getOrganizations().length,
        users: storage.getUsers(true).length,
        projects: storage.getProjects().length,
        timeEntries: storage.getTimeEntries({ allOrgs: true }).total,
        workingTimes: storage.getWorkingTimeEntries({}, 'system').length,
        auditLogs: storage.getAuditLogs().length,
        periodLocks: storage.getPeriodLocks().length
      }
    });
  });

  // Auth / Session Login, Logout, Switching & Organization Management
  app.get('/api/auth/me', (req, res) => {
    const targetId = getActorId(req);
    const allUsers = storage.getUsers(true);
    const user = targetId ? (allUsers.find(u => u.id === targetId) || null) : null;
    const org = user ? storage.getOrganization() : null;

    let tokenData = null;
    if (user && org) {
      tokenData = generateJwtToken(user, org.id, org.name);
    }
    console.debug('[AUTH_TRACE] current-user lookup', {
      foundUser: Boolean(user),
      actorId: targetId || undefined,
      foundOrganization: Boolean(org)
    });
    
    res.json({
      user: stripSensitive(user),
      organization: org,
      organizations: storage.getOrganizations(),
      activeOrgId: storage.getActiveOrgId(),
      roles: storage.getJobRoles(),
      token: tokenData?.token
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const { email, userId } = req.body;
    const lookupMethod = userId ? 'userId' : email ? 'email' : 'missing';
    const allUsers = storage.getUsers(true);
    let user = null;

    if (userId) {
      user = allUsers.find(u => u.id === userId);
    } else if (email) {
      const cleanEmail = email.trim().toLowerCase();
      user = allUsers.find(u => u.email.trim().toLowerCase() === cleanEmail);
    }

    if (!user) {
      console.warn('[AUTH_TRACE] login rejected: account not found', { lookupMethod });
      return res.status(401).json({
        success: false,
        error: 'Kein Benutzer mit diesen Anmeldedaten gefunden. Bitte prüfen Sie Ihre E-Mail oder nutzen Sie die Profilauswahl.'
      });
    }

    const { password } = req.body;
    if (!user.passwordHash) {
      console.warn('[AUTH_TRACE] login rejected: password is not configured', {
        userId: user.id,
        passwordProvided: Boolean(password)
      });
      return res.status(401).json({
        success: false,
        error: 'Für dieses Konto ist noch kein Passwort eingerichtet. Bitte kontaktieren Sie einen Administrator.'
      });
    }

    if (!password) {
      console.warn('[AUTH_TRACE] login rejected: password missing', { userId: user.id });
      return res.status(401).json({
        success: false,
        error: 'Ungültige Anmeldedaten.'
      });
    }

    const bcryptHashInfo = /^\$(2[aby])\$(\d{2})\$/.exec(user.passwordHash);
    console.debug('[AUTH_TRACE] password hash loaded for comparison', {
      userId: user.id,
      hashLength: user.passwordHash.length,
      bcryptFormatValid: Boolean(bcryptHashInfo),
      bcryptVariant: bcryptHashInfo?.[1],
      bcryptCost: bcryptHashInfo ? Number(bcryptHashInfo[2]) : undefined,
      passwordProvided: Boolean(password),
      passwordType: typeof password
    });

    let passwordMatches = false;
    try {
      passwordMatches = bcrypt.compareSync(String(password), user.passwordHash);
    } catch (error) {
      console.error('[AUTH_TRACE] bcrypt comparison threw', {
        userId: user.id,
        errorName: error instanceof Error ? error.name : 'UnknownError'
      });
      return res.status(401).json({ success: false, error: 'Ungültige Anmeldedaten.' });
    }

    console.info('[AUTH_TRACE] bcrypt comparison completed', {
      userId: user.id,
      passwordMatches
    });

    if (!passwordMatches) {
      console.warn('[AUTH_TRACE] login rejected: password mismatch', {
        userId: user.id,
        passwordConfigured: true,
        passwordProvided: true
      });
      return res.status(401).json({
        success: false,
        error: 'Ungültige Anmeldedaten.'
      });
    }

    const firstMembership = user.memberships?.[0];
    if (!firstMembership?.orgId) {
      console.warn('[AUTH_TRACE] login rejected: account has no organization membership', { userId: user.id });
      return res.status(403).json({
        success: false,
        error: 'Für dieses Konto ist keine Unternehmenszugehörigkeit eingerichtet.'
      });
    }

    const org = storage.setActiveOrgId(firstMembership.orgId);
    if (!org) {
      console.warn('[AUTH_TRACE] login rejected: first membership organization not found', {
        userId: user.id,
        organizationId: firstMembership.orgId
      });
      return res.status(403).json({
        success: false,
        error: 'Die erste Unternehmenszugehörigkeit dieses Kontos ist ungültig.'
      });
    }

    const tokenData = generateJwtToken(user, org.id, org.name);
    console.info('[AUTH_TRACE] login succeeded', {
      userId: user.id,
      organizationId: org.id
    });

    res.json({
      success: true,
      user: stripSensitive(user),
      organization: org,
      activeOrgId: storage.getActiveOrgId(),
      token: tokenData.token,
      expiresAt: tokenData.payload.exp
    });
  });

  app.post('/api/auth/password-reset/request', asyncHandler(async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email) {
      return res.status(400).json({ success: false, error: 'Bitte geben Sie Ihre E-Mail-Adresse ein.' });
    }

    const connectionString = process.env['COMMUNICATION_SERVICES_CONNECTION_STRING'];
    if (!connectionString) {
      console.error('[AUTH_TRACE] password reset email unavailable: Azure Communication Services is not configured');
      return res.status(503).json({ success: false, error: 'Der E-Mail-Versand ist derzeit nicht verfügbar.' });
    }
    const client = new EmailClient(connectionString);

    const user = storage.getUsers(true).find(candidate => candidate.email.trim().toLowerCase() === email);
    if (user) {
      const { token } = createPasswordResetToken(user.id);
      const appUrl = (process.env.APP_URL || 'https://timetracking.insightarcs.com').replace(/\/$/, '');
      const resetUrl = `${appUrl}/#reset-password=${encodeURIComponent(token)}`;
      const emailMessage = {
        senderAddress: "DoNotReply@timetracking.insightarcs.com",
        content: {
          subject: 'Passwort zurücksetzen',
          plainText: `Zum Zurücksetzen Ihres Passworts öffnen Sie innerhalb von 30 Minuten diesen Link:\n\n${resetUrl}\n\nFalls Sie die Rücksetzung nicht angefordert haben, ignorieren Sie diese E-Mail.`,
          html: `<p>Zum Zurücksetzen Ihres Passworts öffnen Sie innerhalb von 30 Minuten diesen Link:</p><p><a href="${resetUrl}">Passwort zurücksetzen</a></p><p>Falls Sie die Rücksetzung nicht angefordert haben, ignorieren Sie diese E-Mail.</p>`,
        },
        recipients: {
          to: [{ address: user.email, displayName: user.name || 'Benutzer' }],
        },
      };
      try {
        const poller = await client.beginSend(emailMessage);
        const result = await poller.pollUntilDone();
        console.log('[AUTH_TRACE] password reset email sent', result);
      } catch (error) {
        clearPasswordResetToken(user.id);
        console.error('[AUTH_TRACE] password reset email delivery failed', {
          userId: user.id,
          errorName: error instanceof Error ? error.name : 'UnknownError'
        });
        return res.status(503).json({ success: false, error: 'Der E-Mail-Versand ist derzeit nicht verfügbar.' });
      }
    }

    res.json({ success: true, message: 'Falls ein Konto mit dieser E-Mail existiert, wurde ein Link zum Zurücksetzen versandt.' });
  }));

  app.post('/api/auth/password-reset/complete', (req, res) => {
    const { token, password } = req.body as { token?: string; password?: string };
    if (typeof password !== 'string' || password.length < 12) {
      return res.status(400).json({ success: false, error: 'Das neue Passwort muss mindestens 12 Zeichen lang sein.' });
    }

    const userId = consumePasswordResetToken(token || '');
    if (!userId) {
      return res.status(400).json({ success: false, error: 'Der Link ist ungültig oder abgelaufen. Fordern Sie einen neuen Link an.' });
    }

    const hash = bcrypt.hashSync(password, 12);
    const updated = storage.updateUser(userId, { passwordHash: hash, requirePasswordChange: false }, userId);
    if (!updated) {
      return res.status(400).json({ success: false, error: 'Der Link ist ungültig oder abgelaufen. Fordern Sie einen neuen Link an.' });
    }

    console.info('[AUTH_TRACE] password reset completed', { userId });
    res.json({ success: true, message: 'Passwort aktualisiert. Sie können sich jetzt anmelden.' });
  });

  // Passwort für einen Nutzer setzen (nur Superadmin). Der Superadmin
  // verteilt temporäre Passwörter manuell; der Nutzer muss es beim
  // nächsten Login ändern (requirePasswordChange).
  app.post('/api/users/:id/set-password', (req, res) => {
    const actorId = getActorId(req);
    const actor = storage.getUsers(true).find(u => u.id === actorId);
    if (!actor || actor.role !== 'SUPERADMIN') {
      return res.status(403).json({ success: false, error: 'Nur der Superadmin darf Passwörter setzen.' });
    }

    const target = storage.getUsers(true).find(u => u.id === req.params.id);
    if (!target) {
      return res.status(404).json({ success: false, error: 'Benutzer nicht gefunden.' });
    }

    const { password } = req.body as { password?: string };
    if (!password || String(password).length < 8) {
      return res.status(400).json({ success: false, error: 'Das Passwort muss mindestens 8 Zeichen lang sein.' });
    }

    const hash = bcrypt.hashSync(String(password), 12);
    storage.updateUser(target.id, { passwordHash: hash, requirePasswordChange: true }, actorId as string);

    res.json({
      success: true,
      message: 'Passwort wurde gesetzt. Der Nutzer muss es beim nächsten Login ändern.'
    });
  });

  // Passwort-Pflicht für einen Nutzer entfernen (nur Superadmin).
  app.delete('/api/users/:id/password', (req, res) => {
    const actorId = getActorId(req);
    const actor = storage.getUsers(true).find(u => u.id === actorId);
    if (!actor || actor.role !== 'SUPERADMIN') {
      return res.status(403).json({ success: false, error: 'Nur der Superadmin darf die Passwort-Pflicht entfernen.' });
    }

    const target = storage.getUsers(true).find(u => u.id === req.params.id);
    if (!target) {
      return res.status(404).json({ success: false, error: 'Benutzer nicht gefunden.' });
    }

    storage.updateUser(target.id, { passwordHash: undefined, requirePasswordChange: false }, actorId as string);

    res.json({
      success: true,
      message: 'Passwort-Pflicht für diesen Nutzer entfernt.'
    });
  });

  app.post('/api/auth/verify-token', (req, res) => {
    const { token } = req.body;
    const result = verifyJwtToken(token);
    res.json(result);
  });

  app.post('/api/auth/logout', (req, res) => {
    res.json({ success: true, message: 'Erfolgreich abgemeldet' });
  });

  app.get('/api/auth/available-users', (req, res) => {
    const allUsers = storage.getUsers(true);
    res.json(stripSensitiveList(allUsers));
  });

  app.post('/api/auth/switch-user', (req, res) => {
    // Nur Admins dürfen in andere Accounts wechseln.
    // Die API-JWT-Middleware hat den Aufrufer bereits authentifiziert.
    const actorId = getActorId(req);
    const actorRole = storage.getActorRoleInfo(actorId);
    if (!actorRole.user || (!actorRole.isSuperAdmin && !actorRole.isAdmin)) {
      console.warn('[AUTH_TRACE] user switch denied', {
        actorId: actorId || undefined,
        foundActor: Boolean(actorRole.user),
        role: actorRole.role
      });
      return res.status(403).json({ error: 'Nur Admins dürfen Nutzer wechseln.' });
    }
    const { userId } = req.body;
    const allUsers = storage.getUsers(true);
    const user = allUsers.find(u => u.id === userId);
    if (!user) {
      console.warn('[AUTH_TRACE] user switch target not found', { actorId });
      return res.status(404).json({ error: 'User not found' });
    }
    // Check if user has membership in current activeOrgId, if not switch to user's default/first org
    const userMemberships = user.memberships || [];
    const hasCurrentOrg = user.orgId === storage.getActiveOrgId() || userMemberships.some(m => m.orgId === storage.getActiveOrgId());
    if (!hasCurrentOrg && userMemberships.length > 0) {
      storage.setActiveOrgId(userMemberships[0].orgId);
    } else if (!hasCurrentOrg && user.orgId) {
      storage.setActiveOrgId(user.orgId);
    }
    const tokenData = generateJwtToken(user, storage.getActiveOrgId(), storage.getOrganization().name);
    console.info('[AUTH_TRACE] user switch succeeded', { actorId, targetUserId: user.id });
    res.json({ 
      success: true, 
      activeUser: stripSensitive(user), 
      organization: storage.getOrganization(),
      activeOrgId: storage.getActiveOrgId(),
      token: tokenData.token,
      expiresAt: tokenData.payload.exp
    });
  });

  // Organization & Multi-Tenant Switcher (Section 2, 4)
  app.get('/api/organizations', (req, res) => {
    res.json(storage.getOrganizations());
  });

  app.post('/api/organizations', (req, res) => {
    const actorId = getActorId(req);
    const newOrg = storage.addOrganization(req.body, actorId);
    res.status(201).json(newOrg);
  });

  app.put('/api/organizations/:id', (req, res) => {
    const actorId = getActorId(req);
    const updated = storage.updateOrganizationById(req.params.id, req.body, actorId);
    if (!updated) return res.status(404).json({ error: 'Organization not found' });
    res.json(updated);
  });

  app.post('/api/organizations/switch', (req, res) => {
    const { orgId } = req.body;
    const org = storage.setActiveOrgId(orgId);
    if (!org) {
      return res.status(404).json({ error: 'Organization not found' });
    }
    res.json({
      success: true,
      activeOrgId: orgId,
      organization: org
    });
  });

  app.get('/api/organization', (req, res) => {
    res.json(storage.getOrganization());
  });

  app.put('/api/organization', (req, res) => {
    const actorId = getActorId(req);
    const updated = storage.updateOrganization(req.body, actorId);
    res.json(updated);
  });

  // German States & Feiertage (Berlin & alle Bundesländer)
  app.get('/api/german-states', (req, res) => {
    res.json(GERMAN_STATES);
  });

  app.get('/api/holidays', (req, res) => {
    const year = parseInt((req.query.year as string) || String(new Date().getFullYear()), 10);
    const actorId = getActorId(req);
    const targetUserId = (req.query.userId as string) || actorId;
    const user = targetUserId ? storage.getUsers(true).find(u => u.id === targetUserId) : null;
    const org = storage.getOrganization();
    const stateCode = (req.query.state as string) || resolveUserHolidayState(user, org);
    const holidays = getGermanHolidays(year, stateCode);
    res.json({
      year,
      stateCode,
      holidays
    });
  });

  // Users & Invitations (Section 4)
  app.get('/api/users', (req, res) => {
    const { allOrgs } = req.query as { allOrgs?: string };
    res.json(stripSensitiveList(storage.getUsers(allOrgs === 'true')));
  });

  app.post('/api/users/invite', (req, res) => {
    const actorId = getActorId(req);
    const newUser = storage.addUser(req.body, actorId);
    const appUrl = process.env.APP_URL || 'https://timetracking.insightarcs.com';
    res.status(201).json({
      success: true,
      user: newUser,
      invitationLink: `${appUrl}/join?token=${newUser.invitationToken}`,
      message: `Einladungs-E-Mail wurde an ${newUser.email} simuliert versandt.`
    });
  });

  app.put('/api/users/:id', (req, res) => {
    const actorId = getActorId(req);
    try {
      const updated = storage.updateUser(req.params.id, req.body, actorId);
      if (!updated) return res.status(404).json({ error: 'User not found' });
      res.json(stripSensitive(updated));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Update failed' });
    }
  });

  app.delete('/api/users/:id', (req, res) => {
    const actorId = getActorId(req);
    const result = storage.deleteUser(req.params.id, actorId);
    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }
    res.json({ success: true, message: 'Mitarbeiter erfolgreich gelöscht' });
  });

  // Fachliche Mitarbeiterrollen (Section 24)
  app.get('/api/employee-roles', (req, res) => {
    const { allOrgs } = req.query as { allOrgs?: string };
    res.json(storage.getJobRoles(allOrgs === 'true'));
  });

  app.post('/api/employee-roles', (req, res) => {
    const actorId = getActorId(req);
    const role = storage.addJobRole(req.body, actorId);
    res.status(201).json(role);
  });

  app.put('/api/employee-roles/:id', (req, res) => {
    const actorId = getActorId(req);
    const role = storage.updateJobRole(req.params.id, req.body, actorId);
    if (!role) return res.status(404).json({ error: 'Role not found' });
    res.json(role);
  });

  app.delete('/api/employee-roles/:id', (req, res) => {
    const actorId = getActorId(req);
    const result = storage.deleteJobRole(req.params.id, actorId);
    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }
    res.json({ success: true, message: 'Rolle erfolgreich gelöscht' });
  });

  // Clients & Projects & Tasks (Section 6)
  app.get('/api/clients', (req, res) => {
    const actorId = getActorId(req);
    const { allOrgs } = req.query as { allOrgs?: string };
    res.json(storage.getClients(actorId, allOrgs === 'true'));
  });

  app.post('/api/clients', (req, res) => {
    const client = storage.addClient(req.body);
    res.status(201).json(client);
  });

  app.put('/api/clients/:id', (req, res) => {
    const actorId = getActorId(req);
    const updated = storage.updateClient(req.params.id, req.body, actorId);
    if (!updated) return res.status(404).json({ error: 'Client not found' });
    res.json(updated);
  });

  app.delete('/api/clients/:id', (req, res) => {
    const actorId = getActorId(req);
    const result = storage.deleteClient(req.params.id, actorId);
    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }
    res.json({ success: true, message: 'Kunde erfolgreich gelöscht' });
  });

  // Partners / Externe Dienstleister (Section Partner)
  app.get('/api/partners', (req, res) => {
    const actorId = getActorId(req);
    const { allOrgs } = req.query as { allOrgs?: string };
    res.json(storage.getPartners(actorId, allOrgs === 'true'));
  });

  app.post('/api/partners', (req, res) => {
    const actorId = getActorId(req);
    const partner = storage.addPartner(req.body, actorId);
    res.status(201).json(partner);
  });

  app.put('/api/partners/:id', (req, res) => {
    const actorId = getActorId(req);
    const updated = storage.updatePartner(req.params.id, req.body, actorId);
    if (!updated) return res.status(404).json({ error: 'Partner not found' });
    res.json(updated);
  });

  app.post('/api/partners/:id/archive', (req, res) => {
    const actorId = getActorId(req);
    const updated = storage.archivePartner(req.params.id, actorId);
    if (!updated) return res.status(404).json({ error: 'Partner not found' });
    res.json(updated);
  });

  app.delete('/api/partners/:id', (req, res) => {
    const actorId = getActorId(req);
    const result = storage.deletePartner(req.params.id, actorId);
    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }
    res.json({ success: true, message: 'Partner erfolgreich gelöscht' });
  });

  app.get('/api/projects', (req, res) => {
    const actorId = getActorId(req);
    const { allOrgs } = req.query as { allOrgs?: string };
    res.json(storage.getProjects(actorId, allOrgs === 'true'));
  });

  app.post('/api/projects', (req, res) => {
    const actorId = getActorId(req);
    const project = storage.addProject(req.body, actorId);
    res.status(201).json(project);
  });

  app.put('/api/projects/:id', (req, res) => {
    const actorId = getActorId(req);
    const project = storage.updateProject(req.params.id, req.body, actorId);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    res.json(project);
  });

  app.delete('/api/projects/:id', (req, res) => {
    const actorId = getActorId(req);
    const result = storage.deleteProject(req.params.id, actorId);
    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }
    res.json({ success: true, message: 'Projekt erfolgreich gelöscht' });
  });

  app.get('/api/tasks', (req, res) => {
    const actorId = getActorId(req);
    const { projectId } = req.query as { projectId?: string };
    res.json(storage.getTasks(projectId, actorId));
  });

  app.post('/api/tasks', (req, res) => {
    const actorId = getActorId(req);
    const task = storage.addTask(req.body, actorId);
    res.status(201).json(task);
  });

  app.put('/api/tasks/:id', (req, res) => {
    const actorId = getActorId(req);
    const task = storage.updateTask(req.params.id, req.body, actorId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    res.json(task);
  });

  app.delete('/api/tasks/:id', (req, res) => {
    const actorId = getActorId(req);
    const result = storage.deleteTask(req.params.id, actorId);
    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }
    res.json({ success: true, message: 'Aufgabe erfolgreich gelöscht' });
  });

  // Rate Hierarchy Resolver Endpoint (Section 9, 24, 25)
  app.get('/api/rate-hierarchy/resolve', (req, res) => {
    const { userId, projectId, date } = req.query as { userId: string; projectId?: string; date?: string };
    if (!userId) return res.status(400).json({ error: 'userId is required' });
    const resolved = storage.resolveRates(userId, projectId, date);
    res.json(resolved);
  });

  // Time Entries (Section 7)
  app.get('/api/time-entries', (req, res) => {
    const actorId = getActorId(req);
    const { from, to, userId, projectId, clientId, approvalStatus, isBillable, page, limit, updatedAfter, allOrgs } = req.query as any;
    const result = storage.getTimeEntries({
      from,
      to,
      userId,
      projectId,
      clientId,
      approvalStatus,
      isBillable: isBillable !== undefined ? isBillable === 'true' : undefined,
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 100,
      updatedAfter,
      allOrgs: allOrgs === 'true'
    }, actorId);
    res.json(result);
  });

  // Buchen für andere Mitarbeiter ist nur ADMIN / SUPERADMIN / PROJECT_MANAGER erlaubt
  const assertMayBookFor = (actorId: string, targetUserId?: string) => {
    if (!targetUserId || targetUserId === actorId) return;
    const roleInfo = storage.getActorRoleInfo(actorId);
    if (!roleInfo.isSuperAdmin && !roleInfo.isAdmin && !roleInfo.isProjectManager) {
      throw new ForbiddenError('Keine Berechtigung, Zeiten für andere Mitarbeiter zu erfassen.');
    }
  };

  app.post('/api/time-entries', validateBody(CreateTimeEntrySchema), (req, res, next) => {
    try {
      const actorId = getActorId(req);
      assertMayBookFor(actorId, req.body.userId);
      const entry = storage.createTimeEntry(req.body, actorId, clientTimeZone(req));
      res.status(201).json(entry);
    } catch (err: any) {
      next(err instanceof ForbiddenError ? err : new BadRequestError(err.message || 'Fehler beim Erstellen der Zeiterfassung'));
    }
  });

  app.put('/api/time-entries/:id', validateBody(UpdateTimeEntrySchema), (req, res, next) => {
    try {
      const actorId = getActorId(req);
      const { reason, ...updates } = req.body;
      const entry = storage.updateTimeEntry(req.params.id, updates, actorId, reason, clientTimeZone(req));
      if (!entry) throw new NotFoundError('Zeiteintrag nicht gefunden');
      res.json(entry);
    } catch (err: any) {
      next(err instanceof NotFoundError ? err : new BadRequestError(err.message || 'Fehler beim Aktualisieren der Zeiterfassung'));
    }
  });

  app.delete('/api/time-entries/:id', (req, res, next) => {
    try {
      const actorId = getActorId(req);
      const ok = storage.deleteTimeEntry(req.params.id, actorId);
      if (!ok) throw new NotFoundError('Zeiteintrag nicht gefunden');
      res.json({ success: true });
    } catch (err: any) {
      next(err instanceof NotFoundError ? err : new BadRequestError(err.message || 'Fehler beim Löschen des Zeiteintrags'));
    }
  });

  app.post('/api/time-entries/split', (req, res) => {
    const actorId = getActorId(req);
    const { entryId, parts } = req.body;
    const result = storage.splitTimeEntry(entryId, parts, actorId);
    res.json({ success: true, createdEntries: result });
  });

  app.post('/api/time-entries/batch-update', (req, res) => {
    const actorId = getActorId(req);
    const { entryIds, updates } = req.body;
    const count = storage.batchUpdateTimeEntries(entryIds, updates, actorId);
    res.json({ success: true, updatedCount: count });
  });

  // Approvals & Audit (Section 8)
  app.post('/api/time-entries/approve', (req, res) => {
    const actorId = getActorId(req);
    const { entryIds, status } = req.body;
    const count = storage.setApprovalStatus(entryIds, status || 'APPROVED', actorId);
    res.json({ success: true, approvedCount: count });
  });

  app.get('/api/audit-logs', (req, res) => {
    const actorId = getActorId(req);
    res.json(storage.getAuditLogs(actorId));
  });

  // GoBD Revisionssicherheit, Period Locking & Hash-Chain Verifikation
  app.get('/api/gobd/period-locks', (req, res) => {
    res.json(storage.getPeriodLocks());
  });

  app.post('/api/gobd/lock-period', (req, res) => {
    const actorId = getActorId(req);
    const { periodKey, reason } = req.body;
    if (!periodKey || !/^\d{4}-\d{2}$/.test(periodKey)) {
      return res.status(400).json({ error: 'Ungültiges Periodenformat. Erwartet wird YYYY-MM.' });
    }
    try {
      const lock = storage.lockPeriod({ periodKey, reason, actorId });
      res.json({ success: true, lock });
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Fehler beim Sperren der Periode' });
    }
  });

  app.post('/api/gobd/unlock-period', (req, res) => {
    const actorId = getActorId(req);
    const { periodKey, reason } = req.body;
    if (!periodKey || !reason) {
      return res.status(400).json({ error: 'Periode und gesetzlich vorgeschriebener Entsperr-Grund sind erforderlich.' });
    }
    try {
      const lock = storage.unlockPeriod({ periodKey, reason, actorId });
      res.json({ success: true, lock });
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Fehler beim Entsperren der Periode' });
    }
  });

  app.get('/api/gobd/verify-hash-chain', (req, res) => {
    const report = storage.verifyAuditHashChain();
    res.json(report);
  });

  app.get('/api/gobd/certificate/:periodKey', (req, res) => {
    const actorId = getActorId(req);
    const { periodKey } = req.params;
    if (!periodKey || !/^\d{4}-\d{2}$/.test(periodKey)) {
      return res.status(400).json({ error: 'Ungültiges Periodenformat (YYYY-MM erwartet).' });
    }
    const cert = storage.generateGoBDCertificate(periodKey, actorId);
    res.json(cert);
  });

  // Working Time (Section 20)
  app.get('/api/working-time', (req, res) => {
    const actorId = getActorId(req);
    const { from, to, userId } = req.query as any;
    res.json(storage.getWorkingTimeEntries({ from, to, userId }, actorId));
  });

  app.post('/api/working-time', validateBody(CreateWorkingTimeSchema), (req, res, next) => {
    try {
      const actorId = getActorId(req);
      assertMayBookFor(actorId, req.body.userId);
      const entry = storage.createOrUpdateWorkingTime(req.body, actorId, clientTimeZone(req));
      res.json(entry);
    } catch (err: any) {
      next(err instanceof ForbiddenError ? err : new BadRequestError(err.message || 'Fehler beim Speichern der Arbeitszeit'));
    }
  });

  app.delete('/api/working-time/:id', (req, res, next) => {
    try {
      const actorId = getActorId(req);
      const ok = storage.deleteWorkingTimeEntry(req.params.id, actorId);
      if (!ok) throw new NotFoundError('Arbeitszeit-Eintrag nicht gefunden');
      res.json({ success: true });
    } catch (err: any) {
      next(err instanceof NotFoundError ? err : new BadRequestError(err.message || 'Fehler beim Löschen des Arbeitszeit-Eintrags'));
    }
  });

  // --- Allgemeiner Datenimport (docs/KONZEPT_DATENIMPORT.md, Phase 1) ---
  /** Importe dürfen nur Admins und Superadmins ausführen. */
  const resolveImportActor = (req: Request, res: Response): string | null => {
    const actorId = getActorId(req);
    if (!actorId) {
      res.status(401).json({ error: 'Nicht authentifiziert.' });
      return null;
    }
    const info = storage.getActorRoleInfo(actorId);
    if (!info.user || !(info.isSuperAdmin || info.isAdmin)) {
      res.status(403).json({ error: 'Keine Berechtigung für Importe.' });
      return null;
    }
    return actorId;
  };

  /** Liest ein optionales Schema aus dem Body; ungültig → 400 mit Fehlerliste. */
  const readImportSchema = (raw: unknown, res: Response, schemaId?: unknown): ImportSchema | null | undefined => {
    if ((raw === undefined || raw === null || raw === '') && typeof schemaId === 'string' && schemaId) raw = schemaId;
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw === 'string') {
      const found = storage.getImportSchemaById(raw);
      if (found) return found;
      res.status(404).json({ error: 'Schema nicht gefunden.' });
      return null;
    }
    const v = validateImportSchema(raw);
    if (v.valid === false) {
      res.status(400).json({ error: 'Schema-Datei ist ungültig.', errors: v.errors });
      return null;
    }
    return v.schema;
  };

  // Schema-Entwurf aus einer Musterdatei ableiten (Body: { csv, name?, source? } oder multipart „file")
  const uploadSample = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
  app.post('/api/import/schemas/derive', uploadSample.single('file'), async (req, res) => {
    if (!resolveImportActor(req, res)) return;
    try {
      if (req.file) {
        const parsed = await parseImportFile(req.file.buffer, req.file.originalname || '', { sheet: req.body?.sheet });
        return res.json(deriveSchemaFromRows(parsed.headers, parsed.rows.map(r => r.data), {
          name: req.body?.name, source: req.body?.source, delimiter: parsed.delimiter, fileType: parsed.fileType,
        }));
      }
    } catch (err: any) {
      return res.status(400).json({ error: 'Datei konnte nicht gelesen werden: ' + (err?.message || 'Unbekannter Fehler') });
    }
    const csv = req.body?.csv as string | undefined;
    if (typeof csv !== 'string' || !csv.trim()) {
      return res.status(400).json({ error: 'Keine Musterdatei (CSV/XLSX) übergeben.' });
    }
    res.json(deriveSchemaFromCsv(csv, { name: req.body?.name, source: req.body?.source }));
  });

  // Datei (CSV/XLSX) einlesen: Kopfzeile, Zeilen, Prüfsumme, automatische Schema-Erkennung
  app.post('/api/import/parse', uploadSample.single('file'), async (req, res) => {
    if (!resolveImportActor(req, res)) return;
    if (!req.file) return res.status(400).json({ error: 'Keine Datei hochgeladen.' });
    try {
      const delimiter = [',', ';', '\t', 'auto'].includes(req.body?.delimiter) ? req.body.delimiter : 'auto';
      const parsed = await parseImportFile(req.file.buffer, req.file.originalname || '', {
        delimiter, sheet: typeof req.body?.sheet === 'string' && req.body.sheet ? req.body.sheet : undefined,
      });
      const detection = storage.detectImportSchema(parsed.headers);
      const derived = deriveSchemaFromRows(parsed.headers, parsed.rows.map(r => r.data), {
        name: (req.file.originalname || 'Import').replace(/\.[^.]+$/, ''), delimiter: parsed.delimiter, fileType: parsed.fileType,
      });
      const previous = storage.findBatchByChecksum(parsed.checksum);
      // Spaltenzuordnung je verfügbarem Schema (für den Zuordnungs-Editor im Assistenten)
      const available = storage.listImportSchemas();
      const resolved: Record<string, Record<string, string>> = { __derived__: resolveColumns(derived.schema, parsed.headers) as Record<string, string> };
      for (const sc of [...available.builtin, ...available.tenant.map(t => t.schema as ImportSchema)]) {
        if (sc.id) resolved[sc.id] = resolveColumns(sc, parsed.headers) as Record<string, string>;
      }
      res.json({
        fileName: req.file.originalname,
        fileType: parsed.fileType,
        checksum: parsed.checksum,
        encoding: parsed.encoding,
        delimiter: parsed.delimiter,
        sheetNames: parsed.sheetNames,
        sheet: parsed.sheet,
        headers: parsed.headers,
        rowCount: parsed.rows.length,
        rows: parsed.rows.map(r => r.data),
        lineNumbers: parsed.rows.map(r => r.lineNumber),
        detection,
        derived,
        resolved,
        fileAlreadyImported: previous ? { batchId: previous.id, createdAt: previous.createdAt, fileName: previous.fileName } : null,
      });
    } catch (err: any) {
      res.status(400).json({ error: 'Datei konnte nicht gelesen werden: ' + (err?.message || 'Unbekannter Fehler') });
    }
  });

  // Gespeicherte Schemas des Mandanten + eingebaute Schemas
  app.get('/api/import/schemas', (req, res) => {
    if (!resolveImportActor(req, res)) return;
    res.json(storage.listImportSchemas());
  });

  // Schema speichern (neu oder neue Version bei gleicher ID). Body: { schema, headers? }
  app.post('/api/import/schemas', (req, res) => {
    const actorId = resolveImportActor(req, res);
    if (!actorId) return;
    const raw = req.body?.schema ?? req.body;
    const v = validateImportSchema(raw);
    if (v.valid === false) return res.status(400).json({ error: 'Schema-Datei ist ungültig.', errors: v.errors });
    const headers = Array.isArray(req.body?.headers) ? req.body.headers.filter((h: unknown) => typeof h === 'string') : undefined;
    res.status(201).json(storage.saveImportSchema(v.schema, actorId, { headers }));
  });

  // Schema als JSON-Datei herunterladen (eingebaut oder mandantenspezifisch)
  app.get('/api/import/schemas/:id/download', (req, res) => {
    if (!resolveImportActor(req, res)) return;
    const schema = storage.getImportSchemaById(req.params.id);
    if (!schema) return res.status(404).json({ error: 'Schema nicht gefunden.' });
    const fileBase = String(schema.name || schema.id || 'schema').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'schema';
    res.setHeader('Content-Disposition', `attachment; filename="import-schema-${fileBase}.json"`);
    res.json(schema);
  });

  app.delete('/api/import/schemas/:id', (req, res) => {
    if (!resolveImportActor(req, res)) return;
    if (!storage.deleteImportSchema(req.params.id)) return res.status(404).json({ error: 'Schema nicht gefunden.' });
    res.json({ success: true });
  });

  // Gemerkte Stammdaten-Zuordnungen (Aliase)
  app.get('/api/import/aliases', (req, res) => {
    if (!resolveImportActor(req, res)) return;
    res.json(storage.getImportAliases());
  });

  app.delete('/api/import/aliases', (req, res) => {
    if (!resolveImportActor(req, res)) return;
    const kind = (req.query.kind ?? req.body?.kind) as string;
    const ref = (req.query.ref ?? req.body?.ref) as string;
    if (!['user', 'project', 'client'].includes(kind) || typeof ref !== 'string' || !ref) {
      return res.status(400).json({ error: 'kind (user|project|client) und ref erforderlich.' });
    }
    if (!storage.deleteImportAlias(kind as 'user' | 'project' | 'client', ref)) return res.status(404).json({ error: 'Zuordnung nicht gefunden.' });
    res.json({ success: true });
  });

  // Schema-Datei prüfen (Body: das Schema-Objekt)
  app.post('/api/import/schemas/validate', (req, res) => {
    if (!resolveImportActor(req, res)) return;
    const v = validateImportSchema(req.body);
    if (v.valid === false) return res.json({ valid: false, errors: v.errors });
    res.json({ valid: true, errors: [], schema: v.schema });
  });

  // Vorlage herunterladen (Standard: eingebautes Schema „Clockify CSV"); ?format=jsonschema liefert das JSON Schema
  app.get('/api/import/schemas/template', (req, res) => {
    if (!resolveImportActor(req, res)) return;
    if (req.query.format === 'jsonschema') {
      res.setHeader('Content-Disposition', 'attachment; filename="import-schema.schema.json"');
      return res.json(importSchemaJsonSchema());
    }
    const builtin = BUILTIN_SCHEMAS.find(b => b.id === req.query.builtin) || CLOCKIFY_CSV_SCHEMA;
    const { id: _id, ...template } = builtin;
    res.setHeader('Content-Disposition', `attachment; filename="import-schema-${template.source}.json"`);
    res.json({ ...template, name: `${template.name} (Vorlage)` });
  });

  /** Body → ImportInput (Zeilen, Zeilennummern, Zuordnungen, Prüfsumme). */
  const buildImportInput = (body: any, schema: ImportSchema | undefined) => ({
    rows: Array.isArray(body?.rows) ? body.rows : undefined,
    csv: typeof body?.csv === 'string' ? body.csv : undefined,
    lineNumbers: Array.isArray(body?.lineNumbers) ? body.lineNumbers.filter((n: unknown) => typeof n === 'number') : undefined,
    schema,
    mappings: body?.mappings && typeof body.mappings === 'object' ? body.mappings : undefined,
    rememberMappings: body?.rememberMappings === true,
    fileChecksum: typeof body?.fileChecksum === 'string' ? body.fileChecksum : undefined,
  });

  // Probelauf: Status je Zeile, schreibt nichts (Body: { rows } oder { csv, schema? })
  app.post('/api/import/dry-run', (req, res) => {
    const actorId = resolveImportActor(req, res);
    if (!actorId) return;
    const { rows, csv } = req.body || {};
    if (!(Array.isArray(rows) && rows.length > 0) && !(typeof csv === 'string' && csv.trim())) {
      return res.status(400).json({ error: 'Zeilen (rows) oder CSV-Inhalt (csv) erforderlich.' });
    }
    const schema = readImportSchema(req.body.schema, res, req.body.schemaId);
    if (schema === null) return;
    res.json(storage.dryRunImport(buildImportInput(req.body, schema), actorId));
  });

  // Stammdaten-Abgleich: welche Mitarbeitenden/Projekte/Kunden sind bekannt, per Alias oder unbekannt?
  app.post('/api/import/master-data', (req, res) => {
    const actorId = resolveImportActor(req, res);
    if (!actorId) return;
    const { rows, csv } = req.body || {};
    if (!(Array.isArray(rows) && rows.length > 0) && !(typeof csv === 'string' && csv.trim())) {
      return res.status(400).json({ error: 'Zeilen (rows) oder CSV-Inhalt (csv) erforderlich.' });
    }
    const schema = readImportSchema(req.body.schema, res, req.body.schemaId);
    if (schema === null) return;
    res.json(storage.analyzeImportMasterData(buildImportInput(req.body, schema), actorId));
  });

  // Import mit beliebigem Schema ausführen (Body: { csv | rows, schema?, fileName? })
  app.post('/api/import/execute', (req, res) => {
    const actorId = resolveImportActor(req, res);
    if (!actorId) return;
    const { rows, csv, fileName } = req.body || {};
    if (!(Array.isArray(rows) && rows.length > 0) && !(typeof csv === 'string' && csv.trim())) {
      return res.status(400).json({ error: 'Zeilen (rows) oder CSV-Inhalt (csv) erforderlich.' });
    }
    const schema = readImportSchema(req.body.schema, res, req.body.schemaId);
    if (schema === null) return;
    if (schema?.target === 'MASTER_DATA' && !storage.getActorRoleInfo(actorId).isSuperAdmin) {
      return res.status(403).json({ error: 'Mitarbeitende dürfen nur Superadmins importieren.' });
    }
    res.json(storage.executeImport({
      ...buildImportInput(req.body, schema),
      fileName: typeof fileName === 'string' ? fileName : undefined,
    }, actorId));
  });

  // Import-Historie
  app.get('/api/import/batches', (req, res) => {
    if (!resolveImportActor(req, res)) return;
    res.json(storage.getImportBatches());
  });

  // Import rückgängig machen (nur innerhalb von 5 Tagen und ohne gesperrten Zeitraum)
  app.delete('/api/import/batches/:id', (req, res, next) => {
    const actorId = resolveImportActor(req, res);
    if (!actorId) return;
    try {
      const r = storage.undoImportBatch(req.params.id, actorId);
      if (r.ok === false) {
        const messages: Record<string, string> = {
          NOT_FOUND: 'Import nicht gefunden.',
          ALREADY_REVERTED: 'Dieser Import wurde bereits rückgängig gemacht.',
          EXPIRED: 'Ein Import kann nur innerhalb von 5 Tagen rückgängig gemacht werden.',
          PERIOD_LOCKED: 'Der Import enthält Einträge in einem gesperrten Zeitraum und kann nicht rückgängig gemacht werden.',
          NOT_SUPPORTED: 'Mitarbeitenden-Importe können nicht automatisch rückgängig gemacht werden.',
        };
        return res.status(r.reason === 'NOT_FOUND' ? 404 : 409).json({ error: messages[r.reason], reason: r.reason, lockedDates: r.lockedDates });
      }
      res.json(r);
    } catch (err: any) {
      next(new BadRequestError(err?.message || 'Fehler beim Rückgängigmachen des Imports'));
    }
  });

  // --- Clockify PDF Import (Section 22) ---
  const uploadMemory = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

  // 1. PDF parsen -> Vorschau zurückgeben
  app.post('/api/import/clockify-pdf/parse', uploadMemory.single('pdf'), async (req, res, next) => {
    try {
      if (!req.file) {
        return next(new BadRequestError('Keine PDF-Datei hochgeladen'));
      }
      const pdfData = await pdfParse(req.file.buffer);
      const entries = parseClockifyPdfText(pdfData.text);
      const users = [...new Set(entries.map(e => e.userName))].sort();
      const projects = [...new Set(entries.map(e => e.projectTask).filter(Boolean))].sort();
      res.json({ entries, users, projects, totalEntries: entries.length, checksum: sha256(req.file.buffer), fileName: req.file.originalname });
    } catch (err: any) {
      next(new BadRequestError('Fehler beim Parsen der PDF: ' + (err?.message || 'Unbekannter Fehler')));
    }
  });

  // 2. Import ausführen
  app.post('/api/import/clockify-pdf/execute', (req, res, next) => {
    try {
      const actorId = getActorId(req);
      const {
        entries = [],
        importType,
        userMapping = {},
        projectMapping = {},
        skipDuplicates = true
      } = req.body as {
        entries: any[];
        importType: 'working-time' | 'time-entries';
        userMapping: Record<string, string>;
        projectMapping: Record<string, { projectId: string; clientId: string }>;
        skipDuplicates: boolean;
      };

      if (!resolveImportActor(req, res)) return;
      const fileName = typeof (req.body as any).fileName === 'string' ? (req.body as any).fileName : undefined;
      // Einheitlicher Fingerabdruck, Freigabestatus „zur Freigabe", Batch für Historie/Rückgängig
      const result = storage.importClockifyPdfEntries(entries, {
        importType, userMapping, projectMapping, skipDuplicates, fileName, mapDayType,
        fileChecksum: typeof (req.body as any).fileChecksum === 'string' ? (req.body as any).fileChecksum : undefined,
      }, actorId);
      res.json(result);
    } catch (err: any) {
      next(new BadRequestError('Fehler beim Import: ' + (err?.message || 'Unbekannter Fehler')));
    }
  });

  app.get('/api/working-time/summary', (req, res) => {
    const { userId, month, from, to } = req.query as { userId: string; month: string; from?: string; to?: string };
    const targetUserId = userId || getActorId(req);
    const targetMonth = month || localISODate(new Date(), storage.timeZoneFor(targetUserId, getActorId(req), clientTimeZone(req))).substring(0, 7);
    // Optional: beliebiger Zeitraum (from/to, YYYY-MM-DD) statt Kalendermonat
    const isoDate = /^\d{4}-\d{2}-\d{2}$/;
    const range = from && to && isoDate.test(from) && isoDate.test(to) && from <= to ? { from, to } : undefined;
    const summary = storage.getWorkingTimeSummary(targetUserId, targetMonth, range);
    res.json(summary);
  });

  // Forecast Planning (Section 21)
  app.get('/api/forecasts', (req, res) => {
    const actorId = getActorId(req);
    const { month, projectId } = req.query as any;
    res.json(storage.getForecasts(month, projectId, actorId));
  });

  app.post('/api/forecasts', validateBody(CreateForecastSchema), (req, res, next) => {
    try {
      const actorId = getActorId(req);
      const fc = storage.saveForecast(req.body, actorId);
      res.status(201).json(fc);
    } catch (err: any) {
      next(new BadRequestError(err.message || 'Fehler beim Speichern der Planung'));
    }
  });

  app.get('/api/forecasts/plan-vs-actual', (req, res) => {
    const month = (req.query.month as string) || localISODate().substring(0, 7);
    const comparison = storage.getForecastPlanVsActual(month);
    res.json({ month, comparison });
  });

  // Mehrmonats-Planungsraster (nur lesend): ?from=YYYY-MM&months=3|6|12
  app.get('/api/forecasts/grid', (req, res) => {
    const actorId = getActorId(req);
    const from = String(req.query.from || '');
    const months = parseInt(String(req.query.months || '6'), 10);
    res.json(storage.getForecastGrid(from, months, actorId));
  });

  app.get('/api/forecasts/history', (req, res) => {
    const { projectId, userId, month } = req.query as any;
    const history = storage.getForecastHistory(projectId, userId, month);
    res.json(history);
  });

  // Aggregated Project-Level Forecast Summary (Financials: Revenue, Margin, Costs with Period Filters & Berlin Holiday Calibration)
  app.get('/api/forecasts/project-summary', (req, res) => {
    const { periodType, periodKey, clientId, billingModel, search, thresholdPercent } = req.query as any;
    const summary = storage.getProjectForecastSummary({
      periodType,
      periodKey,
      clientId,
      billingModel,
      search,
      thresholdPercent: thresholdPercent ? parseFloat(thresholdPercent) : undefined
    });
    res.json(summary);
  });

  // Cross-Project Employee Capacity & Overbooking Analysis (Plan vs. Ist pro Mitarbeiter)
  app.get('/api/forecasts/employee-capacity', (req, res) => {
    const { periodType, periodKey, employmentType, search, thresholdPercent } = req.query as any;
    const summary = storage.getEmployeeCapacitySummary({
      periodType,
      periodKey,
      employmentType,
      search,
      thresholdPercent: thresholdPercent ? parseFloat(thresholdPercent) : undefined
    });
    res.json(summary);
  });

  // CSV & Excel Raw Data Export (Section 11)
  app.get('/api/export/time-entries', (req, res) => {
    const { from, to, format } = req.query as any;
    const { data } = storage.getTimeEntries({ from, to, limit: 10000 });

    if (format === 'csv') {
      const headers = [
        'ID',
        'Date',
        'User',
        'Client',
        'Project',
        'Task',
        'Description',
        'Start Time',
        'End Time',
        'Duration (h)',
        'Break (min)',
        'Billable',
        'Hourly Rate (EUR)',
        'Amount (EUR)',
        'Approval Status',
        'Corrected After Approval',
        'Updated At'
      ];

      const csvRows = [
        headers.join(';'),
        ...data.map(d => [
          `"${d.id}"`,
          `"${d.date}"`,
          `"${d.userName}"`,
          `"${d.clientName}"`,
          `"${d.projectName}"`,
          `"${d.taskName || ''}"`,
          `"${(d.description || '').replace(/"/g, '""')}"`,
          `"${d.startTime || ''}"`,
          `"${d.endTime || ''}"`,
          d.durationHoursDecimal.toFixed(2),
          d.breakMinutes,
          d.isBillable ? 'Yes' : 'No',
          d.hourlyBillingRate.toFixed(2),
          d.calculatedAmount.toFixed(2),
          `"${d.approvalStatus}"`,
          d.isCorrectedAfterApproval ? 'Yes' : 'No',
          `"${d.updatedAt}"`
        ].join(';'))
      ];

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename=zeiterfassung_${from || 'all'}_${to || 'all'}.csv`);
      return res.send(csvRows.join('\n'));
    }

    res.json(data);
  });

  // --- XLSX-Exporte (nur Admin/Superadmin/Projektmanager, explizit identifiziert) ---
  const resolveExportActor = (req: Request, res: Response): string | null => {
    const actorId = getActorId(req);
    if (!actorId) {
      res.status(401).json({ error: 'Nicht authentifiziert.' });
      return null;
    }
    const info = storage.getActorRoleInfo(actorId);
    if (!info.user || !(info.isSuperAdmin || info.isAdmin || info.isProjectManager)) {
      res.status(403).json({ error: 'Keine Berechtigung für Exporte.' });
      return null;
    }
    return actorId;
  };
  const isIsoDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
  const sendXlsx = (res: Response, buf: Buffer, filename: string) => {
    res.setHeader('Content-Type', XLSX_MIME);
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.send(buf);
  };

  // Format 1: Abrechnungsexport im Clockify-Format
  app.get('/api/export/clockify-xlsx', asyncHandler(async (req, res) => {
    const actorId = resolveExportActor(req, res);
    if (!actorId) return;
    const { from, to, projectId, userId, clientId } = req.query as Record<string, string | undefined>;
    if (!isIsoDate(from) || !isIsoDate(to) || from > to) {
      return res.status(400).json({ error: 'Ungültiger Zeitraum (from/to im Format YYYY-MM-DD).' });
    }
    const { data } = storage.getTimeEntries({
      from, to,
      projectId: projectId || undefined,
      userId: userId || undefined,
      clientId: clientId || undefined,
      limit: 100000
    }, actorId);

    const buf = await buildClockifyXlsx(data);
    const project = projectId ? storage.getProjects().find(p => p.id === projectId) : undefined;
    const clientName = project?.clientName
      || (clientId ? storage.getClients().find(c => c.id === clientId)?.name : undefined)
      || 'alle_Kunden';
    const projectName = project?.name || 'alle_Projekte';
    const period = from.slice(0, 7) === to.slice(0, 7) ? from.slice(0, 7) : `${from}_${to}`;
    sendXlsx(res, buf, `Clockify_Export_${safeFilePart(clientName)}_${safeFilePart(projectName)}_${period}.xlsx`);
  }));

  // Format 2: Bi-Weekly Timesheet pro Mitarbeiter
  app.get('/api/export/timesheet-xlsx', asyncHandler(async (req, res) => {
    const actorId = resolveExportActor(req, res);
    if (!actorId) return;
    const { from, to, userId, label, projectId } = req.query as Record<string, string | undefined>;
    if (!isIsoDate(from) || !isIsoDate(to) || from > to) {
      return res.status(400).json({ error: 'Ungültiger Zeitraum (from/to im Format YYYY-MM-DD).' });
    }
    if (!userId) return res.status(400).json({ error: 'Bitte einen Mitarbeiter auswählen.' });
    const user = storage.getUsers(true).find(u => u.id === userId);
    if (!user) return res.status(404).json({ error: 'Mitarbeiter nicht gefunden.' });

    const { data } = storage.getTimeEntries({
      from, to, userId, projectId: projectId || undefined, limit: 100000
    }, actorId);
    const sprintLabel = (label || '').trim() || from.slice(0, 7);
    const buf = await buildTimesheetXlsx({ userName: user.name, label: sprintLabel, rows: aggregateByTask(data) });
    sendXlsx(res, buf, `Bi_weekly_Time_Report_${safeFilePart(user.name).replace(/_/g, '')}_Sprint_${safeFilePart(sprintLabel)}.xlsx`);
  }));

  // Billable vs. Non-Billable Stundensummen Export / API (Anforderung: reiner Datenexport/API)
  app.get('/api/export/billable-summary', (req, res) => {
    const { from, to, projectId, userId, clientId, projectType, format } = req.query as any;
    const report = storage.getBillableSummary({
      from,
      to,
      projectId,
      userId,
      clientId,
      projectType
    });

    if (format === 'csv') {
      const projectHeaders = [
        'Projekt ID',
        'Projektnummer',
        'Projektname',
        'Projekttyp',
        'Abrechnungsmodell',
        'Auftraggeber/Kunde',
        'Gesamtstunden (h)',
        'Billable Stunden (h)',
        'Non-Billable Stunden (h)',
        'Billable-Anteil (%)',
        'Effektiver Stundensatz (EUR)',
        'Effektiver Kostensatz (EUR)',
        'Kundenabrechnungssumme (EUR)',
        'Interne Gesamtkosten (EUR)',
        'Marge (EUR)',
        'Marge (%)'
      ];

      const csvRows = [
        // Summary Block
        `"MANDANT";"${report.organization}"`,
        `"ZEITRAUM";"${report.queryPeriod.from || 'Alle'} bis ${report.queryPeriod.to || 'Alle'}"`,
        `"GESAMTSTUNDEN";"${report.totals.totalHours.toFixed(2)}"`,
        `"BILLABLE STUNDEN";"${report.totals.billableHours.toFixed(2)}"`,
        `"NON-BILLABLE STUNDEN";"${report.totals.nonBillableHours.toFixed(2)}"`,
        `"BILLABLE ANTEIL (%)";"${report.totals.billableSharePercent.toFixed(1)}%"`,
        `"ABRECHNUNGSSUMME GESAMT (EUR)";"${report.totals.totalBillingAmount.toFixed(2)}"`,
        `"INTERNE KOSTEN GESAMT (EUR)";"${report.totals.totalInternalCost.toFixed(2)}"`,
        `"BRUTTOMARGE (EUR)";"${report.totals.grossMargin.toFixed(2)}"`,
        `"MARGE (%)";"${report.totals.grossMarginPercent.toFixed(1)}%"`,
        '',
        // Project Detail Headers
        projectHeaders.join(';'),
        ...report.byProject.map(p => [
          `"${p.projectId}"`,
          `"${p.projectNumber}"`,
          `"${p.projectName}"`,
          `"${p.projectType === 'INTERNAL_PROJECT' ? 'Internes Projekt' : 'Kundenprojekt'}"`,
          `"${p.billingModel}"`,
          `"${p.clientName}"`,
          p.totalHours.toFixed(2),
          p.billableHours.toFixed(2),
          p.nonBillableHours.toFixed(2),
          `${p.billableSharePercent.toFixed(1)}%`,
          p.effectiveBillingRate.toFixed(2),
          p.effectiveCostRate.toFixed(2),
          p.totalBillingAmount.toFixed(2),
          p.totalInternalCost.toFixed(2),
          p.margin.toFixed(2),
          `${p.marginPercent.toFixed(1)}%`
        ].join(';'))
      ];

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename=billable_summary_${from || 'all'}_${to || 'all'}.csv`);
      return res.send(csvRows.join('\n'));
    }

    res.json(report);
  });

  // API Keys (Section 12.3)
  app.get('/api/api-keys', (req, res) => {
    res.json(storage.getApiKeys());
  });

  app.post('/api/api-keys', (req, res) => {
    const { name } = req.body;
    const key = storage.createApiKey(name || 'API Key');
    res.status(201).json(key);
  });

  app.delete('/api/api-keys/:id', (req, res) => {
    const ok = storage.revokeApiKey(req.params.id);
    if (!ok) return res.status(404).json({ error: 'API Key not found' });
    res.json({ success: true });
  });

  // -------------------------------------------------------------
  // EXTERNAL REST API V1 FOR POWER AUTOMATE / EXCEL / 3RD PARTY (Section 12)
  // -------------------------------------------------------------
  app.get('/api/v1/time-entries', requireApiKey, (req, res) => {
    const { from, to, userId, projectId, clientId, approvalStatus, isBillable, page, limit, updatedAfter } = req.query as any;

    const result = storage.getTimeEntries({
      from,
      to,
      userId,
      projectId,
      clientId,
      approvalStatus,
      isBillable: isBillable !== undefined ? isBillable === 'true' : undefined,
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 100,
      updatedAfter
    });

    res.json({
      organization: 'Insight Arcs GmbH',
      queryPeriod: { from: from || 'any', to: to || 'any' },
      pagination: {
        page: result.page,
        limit: result.limit,
        totalRecords: result.total,
        totalPages: Math.ceil(result.total / result.limit)
      },
      data: result.data.map(d => ({
        id: d.id,
        userId: d.userId,
        userName: d.userName,
        date: d.date,
        startTime: d.startTime || null,
        endTime: d.endTime || null,
        durationMinutes: d.durationMinutes,
        durationHoursDecimal: d.durationHoursDecimal,
        breakMinutes: d.breakMinutes,
        clientId: d.clientId,
        clientName: d.clientName,
        projectId: d.projectId,
        projectName: d.projectName,
        taskId: d.taskId || null,
        taskName: d.taskName || null,
        description: d.description,
        isBillable: d.isBillable,
        hourlyRate: d.hourlyBillingRate,
        currency: d.currency,
        calculatedAmount: d.calculatedAmount,
        approvalStatus: d.approvalStatus,
        isCorrectedAfterApproval: !!d.isCorrectedAfterApproval,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt
      }))
    });
  });

  // XLSX-Report aller Zeiteinträge im Zeitraum (Format wie Clockify-Detailreport)
  app.get('/api/v1/report/time-entries', requireApiKey, async (req, res) => {
    const { userId, projectId, clientId, approvalStatus, isBillable } = req.query as any;
    const from = normalizeDateParam(req.query.from as string | undefined);
    const to = normalizeDateParam(req.query.to as string | undefined);
    if (!from || !to) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'Query parameters "from" and "to" are required (YYYY-MM-DD).'
      });
    }
    try {
      const { data } = storage.getTimeEntries({
        from,
        to,
        userId,
        projectId,
        clientId,
        approvalStatus,
        isBillable: isBillable !== undefined ? isBillable === 'true' : undefined,
        page: 1,
        limit: 1_000_000
      });
      const buf = await generateDetailedTimeReport(data);
      sendXlsx(res, buf, `time-report-${from}-${to}.xlsx`);
    } catch (err: any) {
      console.error('[report/time-entries] XLSX-Export fehlgeschlagen:', err);
      res.status(500).json({ error: 'Report generation failed', message: err?.message || String(err) });
    }
  });

  app.get('/api/v1/working-time', requireApiKey, (req, res) => {
    const { from, to, userId } = req.query as any;
    const entries = storage.getWorkingTimeEntries({ from, to, userId });
    res.json({
      total: entries.length,
      data: entries
    });
  });

  app.get('/api/v1/forecasts', requireApiKey, (req, res) => {
    const { month } = req.query as any;
    const targetMonth = month || localISODate().substring(0, 7);
    const comparison = storage.getForecastPlanVsActual(targetMonth);
    res.json({
      month: targetMonth,
      comparison
    });
  });

  // REST API V1: Billable vs. Non-Billable Stundensummen & Margen-Export
  app.get('/api/v1/billable-summary', requireApiKey, (req, res) => {
    const { from, to, projectId, userId, clientId, projectType } = req.query as any;
    const report = storage.getBillableSummary({
      from,
      to,
      projectId,
      userId,
      clientId,
      projectType
    });
    res.json(report);
  });

  // -------------------------------------------------------------
  // DATABASE PERSISTENCE & BACKUP / IMPORT API
  // -------------------------------------------------------------
  app.get('/api/database/export', (req, res) => {
    const data = storage.exportDatabase();
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=insight_arcs_backup_${new Date().toISOString().slice(0, 10)}.json`);
    res.json(data);
  });

  app.post('/api/database/import', (req, res) => {
    const backupData = req.body;
    if (!backupData || !backupData.organizations) {
      return res.status(400).json({ error: 'Ungültiges Sicherungsdatenformat' });
    }
    const success = storage.importDatabase(backupData);
    if (success) {
      res.json({ success: true, message: 'Datenbank erfolgreich wiederhergestellt und gespeichert' });
    } else {
      res.status(500).json({ error: 'Fehler beim Wiederherstellen der Daten' });
    }
  });

  app.post('/api/database/save', (req, res) => {
    storage.saveToFile();
    res.json({ success: true, message: 'Datenbank erfolgreich auf Datenträger gespeichert' });
  });

  app.post('/api/database/reset', (req, res) => {
    storage.resetToInitialData();
    res.json({ success: true, message: 'Datenbank auf Werkseinstellungen zurückgesetzt' });
  });

  // -------------------------------------------------------------
  // PERSÖNLICHE API-TOKENS (MCP-Zugang) – Verwaltung über die Browser-Session
  // -------------------------------------------------------------
  // Admins/Superadmins dürfen Tokens aller Nutzer ihres Mandanten sehen und widerrufen.
  const apiTokenAdminUserIds = (actorId: string): string[] | null => {
    const info = storage.getActorRoleInfo(actorId);
    if (info.isSuperAdmin) return null; // alle
    if (info.isAdmin) return storage.getUsers().map(u => u.id);
    return [actorId];
  };
  const userNameOf = (userId: string) => storage.getUsers(true).find(u => u.id === userId)?.name;

  app.get('/api/api-tokens', asyncHandler(async (req, res) => {
    const actorId = getActorId(req);
    const wantAll = req.query.all === 'true';
    const scope = wantAll ? apiTokenAdminUserIds(actorId) : [actorId];
    const records = await apiTokenRepository.list(scope ? { userIds: scope } : undefined);
    res.json(records.map(r => toApiTokenView(r, userNameOf(r.userId))));
  }));

  app.post('/api/api-tokens', validateBody(CreateApiTokenSchema), asyncHandler(async (req, res) => {
    const actorId = getActorId(req);
    const actor = storage.getUsers(true).find(u => u.id === actorId);
    if (!actor) throw new ForbiddenError('Nutzer nicht gefunden');
    const own = await apiTokenRepository.list({ userIds: [actorId] });
    if (own.filter(r => tokenStatus(r) === 'ACTIVE').length >= MAX_ACTIVE_TOKENS_PER_USER) {
      throw new BadRequestError(`Maximal ${MAX_ACTIVE_TOKENS_PER_USER} aktive API-Tokens pro Nutzer`);
    }
    const { name, expiresInDays } = req.body as { name: string; expiresInDays: number };
    const { plainToken, record } = await createApiToken(apiTokenRepository, {
      userId: actorId,
      orgId: storage.getActiveOrgId(),
      name,
      expiresInDays
    });
    storage.logApiTokenEvent({
      actorId,
      tokenId: record.id,
      action: 'CREATE',
      changes: [{ field: 'apiToken', oldValue: null, newValue: `${record.prefix}… (${record.name}, ${expiresInDays} Tage)` }],
      reason: 'Persönlicher API-Token (MCP, lesend) erstellt'
    });
    res.status(201).json({ token: plainToken, apiToken: toApiTokenView(record, actor.name) });
  }));

  app.delete('/api/api-tokens/:id', asyncHandler(async (req, res) => {
    const actorId = getActorId(req);
    const record = await apiTokenRepository.findById(req.params.id);
    const scope = apiTokenAdminUserIds(actorId);
    if (!record || (scope && !scope.includes(record.userId))) {
      throw new NotFoundError('API-Token nicht gefunden');
    }
    if (!record.revokedAt) {
      await apiTokenRepository.revoke(record.id, actorId, new Date());
      storage.logApiTokenEvent({
        actorId,
        tokenId: record.id,
        action: 'REVOKE',
        changes: [{ field: 'apiToken', oldValue: `${record.prefix}… (${record.name})`, newValue: 'widerrufen' }],
        reason: record.userId === actorId ? 'Eigenen API-Token widerrufen' : `API-Token von ${userNameOf(record.userId) || record.userId} widerrufen`
      });
    }
    const updated = await apiTokenRepository.findById(record.id);
    res.json(toApiTokenView(updated || record, userNameOf(record.userId)));
  }));

  // -------------------------------------------------------------
  // API 404 – unbekannte /api-Routen liefern strukturiertes JSON
  // (muss VOR dem SPA-Catch-All stehen).
  // -------------------------------------------------------------
  app.use('/api', apiNotFoundHandler);

  // -------------------------------------------------------------
  // MCP-ENDPUNKT (Streamable HTTP, zustandslos) – Auth über persönliche
  // API-Tokens; muss VOR dem SPA-Catch-All stehen.
  // -------------------------------------------------------------
  app.use('/mcp', createMcpRouter({ storage, tokenRepository: apiTokenRepository }));

  // -------------------------------------------------------------
  // VITE / STATIC SERVING (optional, für Tests deaktivierbar)
  // -------------------------------------------------------------
  if (serveStatic) {
    if (process.env.NODE_ENV !== 'production') {
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.join(process.cwd(), 'dist');
      app.use(express.static(distPath));
      app.get('*', (req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  // -------------------------------------------------------------
  // ZENTRALE FEHLER-MIDDLEWARE (muss die LETZTE Middleware sein)
  // -------------------------------------------------------------
  app.use(errorHandler);

  return app;
}
