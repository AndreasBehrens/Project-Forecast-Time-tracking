// Persönliche API-Tokens für den MCP-Zugang.
//
// - Klartext-Token: "iat_" + 43 Zeichen base64url (32 Zufallsbytes). Er wird nur
//   einmal bei der Erstellung zurückgegeben und nie gespeichert.
// - Gespeichert werden SHA-256-Hash, ein Anzeige-Präfix und die Metadaten.
// - Ein Token erbt Rolle und Sichtbarkeit seines Nutzers; gesperrte oder
//   gelöschte Nutzer erhalten keinen Zugriff.
//
// Die Tabelle api_tokens wird – wie import_schemas – idempotent per
// CREATE TABLE IF NOT EXISTS angelegt, weil das Deployment keine
// Prisma-Migrationen ausführt (Migration liegt trotzdem unter prisma/migrations).

import crypto from 'crypto';
import { z } from 'zod';
import type { User } from '../../src/types.js';

export const API_TOKEN_PREFIX = 'iat_';
export const API_TOKEN_DISPLAY_PREFIX_LENGTH = 12; // "iat_" + 8 Zeichen
export const API_TOKEN_EXPIRY_OPTIONS = [30, 90, 365] as const;
export const MAX_ACTIVE_TOKENS_PER_USER = 20;

export type ApiTokenScope = 'read';
export type ApiTokenStatus = 'ACTIVE' | 'EXPIRED' | 'REVOKED';

export interface ApiTokenRecord {
  id: string;
  userId: string;
  orgId: string | null;
  name: string;
  tokenHash: string;
  prefix: string;
  scope: string;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  revokedBy: string | null;
}

/** Öffentliche Darstellung (ohne Hash) für REST-API und UI. */
export interface ApiTokenView {
  id: string;
  userId: string;
  userName?: string;
  name: string;
  prefix: string;
  scope: string;
  status: ApiTokenStatus;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface ApiTokenRepository {
  create(record: ApiTokenRecord): Promise<void>;
  findByHash(tokenHash: string): Promise<ApiTokenRecord | null>;
  findById(id: string): Promise<ApiTokenRecord | null>;
  /** Ohne Filter: alle Tokens. Mit userIds: nur Tokens dieser Nutzer. */
  list(filter?: { userIds?: string[] }): Promise<ApiTokenRecord[]>;
  revoke(id: string, revokedBy: string, at: Date): Promise<void>;
  touch(id: string, at: Date): Promise<void>;
}

export const CreateApiTokenSchema = z.object({
  name: z.string().trim().min(1, 'Name ist erforderlich').max(80, 'Name ist zu lang (max. 80 Zeichen)'),
  expiresInDays: z.coerce
    .number()
    .refine((d) => (API_TOKEN_EXPIRY_OPTIONS as readonly number[]).includes(d), 'Ablauf muss 30, 90 oder 365 Tage betragen'),
});

export function hashApiToken(plain: string): string {
  return crypto.createHash('sha256').update(plain, 'utf8').digest('hex');
}

export function generateApiTokenSecret(): string {
  return API_TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
}

export function tokenStatus(record: ApiTokenRecord, now: Date = new Date()): ApiTokenStatus {
  if (record.revokedAt) return 'REVOKED';
  if (record.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';
  return 'ACTIVE';
}

export function toApiTokenView(record: ApiTokenRecord, userName?: string, now: Date = new Date()): ApiTokenView {
  return {
    id: record.id,
    userId: record.userId,
    userName,
    name: record.name,
    prefix: record.prefix,
    scope: record.scope,
    status: tokenStatus(record, now),
    createdAt: record.createdAt.toISOString(),
    expiresAt: record.expiresAt.toISOString(),
    lastUsedAt: record.lastUsedAt ? record.lastUsedAt.toISOString() : null,
    revokedAt: record.revokedAt ? record.revokedAt.toISOString() : null,
  };
}

/** Erstellt einen Token; liefert Klartext (einmalig) und Datensatz. */
export async function createApiToken(
  repo: ApiTokenRepository,
  params: { userId: string; orgId?: string | null; name: string; expiresInDays: number; now?: Date }
): Promise<{ plainToken: string; record: ApiTokenRecord }> {
  const now = params.now ?? new Date();
  const plainToken = generateApiTokenSecret();
  const record: ApiTokenRecord = {
    id: 'tok-' + crypto.randomUUID(),
    userId: params.userId,
    orgId: params.orgId ?? null,
    name: params.name,
    tokenHash: hashApiToken(plainToken),
    prefix: plainToken.slice(0, API_TOKEN_DISPLAY_PREFIX_LENGTH),
    scope: 'read',
    createdAt: now,
    expiresAt: new Date(now.getTime() + params.expiresInDays * 24 * 60 * 60 * 1000),
    lastUsedAt: null,
    revokedAt: null,
    revokedBy: null,
  };
  await repo.create(record);
  return { plainToken, record };
}

export type ApiTokenAuthFailure = 'MISSING' | 'MALFORMED' | 'UNKNOWN' | 'REVOKED' | 'EXPIRED' | 'USER_INACTIVE';

export type ApiTokenAuthResult =
  | { ok: true; record: ApiTokenRecord; user: User }
  | { ok: false; reason: ApiTokenAuthFailure };

/** Liest "Authorization: Bearer <token>" (nur iat_-Tokens). */
export function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

/**
 * Prüft einen Klartext-Token: bekannt, nicht widerrufen, nicht abgelaufen und
 * gehört zu einem vorhandenen, nicht gesperrten Nutzer.
 */
export async function authenticateApiToken(
  repo: ApiTokenRepository,
  plainToken: string | null,
  findUser: (userId: string) => User | undefined,
  now: Date = new Date()
): Promise<ApiTokenAuthResult> {
  if (!plainToken) return { ok: false, reason: 'MISSING' };
  if (!plainToken.startsWith(API_TOKEN_PREFIX) || plainToken.length < 20 || plainToken.length > 200) {
    return { ok: false, reason: 'MALFORMED' };
  }
  const record = await repo.findByHash(hashApiToken(plainToken));
  if (!record) return { ok: false, reason: 'UNKNOWN' };
  const status = tokenStatus(record, now);
  if (status === 'REVOKED') return { ok: false, reason: 'REVOKED' };
  if (status === 'EXPIRED') return { ok: false, reason: 'EXPIRED' };
  const user = findUser(record.userId);
  if (!user || user.status === 'SUSPENDED') return { ok: false, reason: 'USER_INACTIVE' };
  return { ok: true, record, user };
}

// ---------------------------------------------------------------------------
// Repository-Implementierungen
// ---------------------------------------------------------------------------

/** Flüchtige Implementierung für Tests. */
export class InMemoryApiTokenRepository implements ApiTokenRepository {
  private records: ApiTokenRecord[] = [];

  async create(record: ApiTokenRecord) {
    this.records.push({ ...record });
  }
  async findByHash(tokenHash: string) {
    const r = this.records.find((x) => x.tokenHash === tokenHash);
    return r ? { ...r } : null;
  }
  async findById(id: string) {
    const r = this.records.find((x) => x.id === id);
    return r ? { ...r } : null;
  }
  async list(filter?: { userIds?: string[] }) {
    const list = filter?.userIds ? this.records.filter((r) => filter.userIds!.includes(r.userId)) : this.records;
    return list.map((r) => ({ ...r })).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }
  async revoke(id: string, revokedBy: string, at: Date) {
    const r = this.records.find((x) => x.id === id);
    if (r && !r.revokedAt) {
      r.revokedAt = at;
      r.revokedBy = revokedBy;
    }
  }
  async touch(id: string, at: Date) {
    const r = this.records.find((x) => x.id === id);
    if (r) r.lastUsedAt = at;
  }
}

/** PostgreSQL-Implementierung (Prisma). Prisma wird erst bei Benutzung geladen. */
export class PrismaApiTokenRepository implements ApiTokenRepository {
  private ready: Promise<void> | null = null;

  private async client() {
    const { prisma } = await import('../prismaStore.js');
    if (!this.ready) {
      this.ready = (async () => {
        await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "api_tokens" (
          "id" TEXT NOT NULL,
          "userId" TEXT NOT NULL,
          "orgId" TEXT,
          "name" TEXT NOT NULL,
          "tokenHash" TEXT NOT NULL,
          "prefix" TEXT NOT NULL,
          "scope" TEXT NOT NULL DEFAULT 'read',
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "expiresAt" TIMESTAMP(3) NOT NULL,
          "lastUsedAt" TIMESTAMP(3),
          "revokedAt" TIMESTAMP(3),
          "revokedBy" TEXT,
          CONSTRAINT "api_tokens_pkey" PRIMARY KEY ("id")
        )`);
        await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "api_tokens_tokenHash_key" ON "api_tokens"("tokenHash")`);
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "api_tokens_userId_idx" ON "api_tokens"("userId")`);
      })().catch((err) => {
        this.ready = null; // beim nächsten Aufruf erneut versuchen
        throw err;
      });
    }
    await this.ready;
    return prisma;
  }

  async create(record: ApiTokenRecord) {
    const prisma = await this.client();
    await prisma.apiToken.create({ data: record });
  }
  async findByHash(tokenHash: string) {
    const prisma = await this.client();
    return prisma.apiToken.findUnique({ where: { tokenHash } });
  }
  async findById(id: string) {
    const prisma = await this.client();
    return prisma.apiToken.findUnique({ where: { id } });
  }
  async list(filter?: { userIds?: string[] }) {
    const prisma = await this.client();
    return prisma.apiToken.findMany({
      where: filter?.userIds ? { userId: { in: filter.userIds } } : undefined,
      orderBy: { createdAt: 'desc' },
    });
  }
  async revoke(id: string, revokedBy: string, at: Date) {
    const prisma = await this.client();
    await prisma.apiToken.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: at, revokedBy } });
  }
  async touch(id: string, at: Date) {
    const prisma = await this.client();
    await prisma.apiToken.update({ where: { id }, data: { lastUsedAt: at } });
  }
}
