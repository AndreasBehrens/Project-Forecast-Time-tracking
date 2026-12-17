import { describe, it, expect } from 'vitest';
import {
  API_TOKEN_PREFIX,
  InMemoryApiTokenRepository,
  CreateApiTokenSchema,
  authenticateApiToken,
  createApiToken,
  extractBearerToken,
  generateApiTokenSecret,
  hashApiToken,
  toApiTokenView,
} from '../../server/mcp/apiTokens.js';
import { FixedWindowRateLimiter } from '../../server/mcp/router.js';
import type { User } from '../../src/types.js';

const activeUser = { id: 'u-a', name: 'Aktiv', status: 'ACTIVE' } as User;
const suspendedUser = { id: 'u-s', name: 'Gesperrt', status: 'SUSPENDED' } as User;
const findUser = (id: string) => [activeUser, suspendedUser].find((u) => u.id === id);

describe('API-Tokens: Erzeugung und Hash', () => {
  it('erzeugt Tokens mit Präfix iat_ und ausreichend Entropie', () => {
    const a = generateApiTokenSecret();
    const b = generateApiTokenSecret();
    expect(a.startsWith(API_TOKEN_PREFIX)).toBe(true);
    expect(a.length).toBeGreaterThanOrEqual(40);
    expect(a).not.toBe(b);
  });

  it('hasht deterministisch mit SHA-256 (hex)', () => {
    expect(hashApiToken('iat_test')).toBe(hashApiToken('iat_test'));
    expect(hashApiToken('iat_test')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashApiToken('iat_test')).not.toBe(hashApiToken('iat_test2'));
  });

  it('speichert nur Hash und Anzeige-Präfix, nie den Klartext', async () => {
    const repo = new InMemoryApiTokenRepository();
    const { plainToken, record } = await createApiToken(repo, { userId: 'u-a', name: 'Test', expiresInDays: 30 });
    expect(record.tokenHash).toBe(hashApiToken(plainToken));
    expect(record.prefix).toBe(plainToken.slice(0, 12));
    expect(JSON.stringify(await repo.list())).not.toContain(plainToken);
    const view = toApiTokenView(record);
    expect(view).not.toHaveProperty('tokenHash');
    expect(view.status).toBe('ACTIVE');
    expect(record.scope).toBe('read');
    expect(record.expiresAt.getTime() - record.createdAt.getTime()).toBe(30 * 86_400_000);
  });

  it('validiert Name und erlaubte Laufzeiten', () => {
    expect(CreateApiTokenSchema.safeParse({ name: 'Abacus', expiresInDays: 90 }).success).toBe(true);
    expect(CreateApiTokenSchema.safeParse({ name: 'Abacus', expiresInDays: 7 }).success).toBe(false);
    expect(CreateApiTokenSchema.safeParse({ name: '  ', expiresInDays: 30 }).success).toBe(false);
  });
});

describe('API-Tokens: Authentifizierung', () => {
  it('akzeptiert gültige Tokens aktiver Nutzer', async () => {
    const repo = new InMemoryApiTokenRepository();
    const { plainToken } = await createApiToken(repo, { userId: 'u-a', name: 'T', expiresInDays: 30 });
    const res = await authenticateApiToken(repo, plainToken, findUser);
    expect(res.ok).toBe(true);
  });

  it('lehnt fehlende, fremde, falsch formatierte Tokens ab', async () => {
    const repo = new InMemoryApiTokenRepository();
    expect(await authenticateApiToken(repo, null, findUser)).toEqual({ ok: false, reason: 'MISSING' });
    expect(await authenticateApiToken(repo, 'eyJhbGciOi.jwt.token', findUser)).toEqual({ ok: false, reason: 'MALFORMED' });
    expect(await authenticateApiToken(repo, generateApiTokenSecret(), findUser)).toEqual({ ok: false, reason: 'UNKNOWN' });
  });

  it('lehnt widerrufene Tokens ab', async () => {
    const repo = new InMemoryApiTokenRepository();
    const { plainToken, record } = await createApiToken(repo, { userId: 'u-a', name: 'T', expiresInDays: 30 });
    await repo.revoke(record.id, 'u-a', new Date());
    expect(await authenticateApiToken(repo, plainToken, findUser)).toEqual({ ok: false, reason: 'REVOKED' });
    expect(toApiTokenView((await repo.findById(record.id))!).status).toBe('REVOKED');
  });

  it('lehnt abgelaufene Tokens ab', async () => {
    const repo = new InMemoryApiTokenRepository();
    const created = new Date('2026-01-01T00:00:00Z');
    const { plainToken } = await createApiToken(repo, { userId: 'u-a', name: 'T', expiresInDays: 30, now: created });
    expect((await authenticateApiToken(repo, plainToken, findUser, new Date('2026-01-30T00:00:00Z'))).ok).toBe(true);
    expect(await authenticateApiToken(repo, plainToken, findUser, new Date('2026-01-31T00:00:01Z'))).toEqual({ ok: false, reason: 'EXPIRED' });
  });

  it('lehnt Tokens gesperrter oder gelöschter Nutzer ab', async () => {
    const repo = new InMemoryApiTokenRepository();
    const s = await createApiToken(repo, { userId: 'u-s', name: 'T', expiresInDays: 30 });
    const g = await createApiToken(repo, { userId: 'u-geloescht', name: 'T', expiresInDays: 30 });
    expect(await authenticateApiToken(repo, s.plainToken, findUser)).toEqual({ ok: false, reason: 'USER_INACTIVE' });
    expect(await authenticateApiToken(repo, g.plainToken, findUser)).toEqual({ ok: false, reason: 'USER_INACTIVE' });
  });

  it('liest den Bearer-Header', () => {
    expect(extractBearerToken('Bearer iat_abc')).toBe('iat_abc');
    expect(extractBearerToken('bearer   iat_abc ')).toBe('iat_abc');
    expect(extractBearerToken('Basic xyz')).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();
  });
});

describe('MCP-Rate-Limit', () => {
  it('begrenzt pro Schlüssel und Zeitfenster', () => {
    const limiter = new FixedWindowRateLimiter(2, 60_000);
    expect(limiter.hit('t1', 0)).toBeNull();
    expect(limiter.hit('t1', 1)).toBeNull();
    expect(limiter.hit('t1', 2)).toBeGreaterThan(0);
    expect(limiter.hit('t2', 2)).toBeNull();
    expect(limiter.hit('t1', 60_001)).toBeNull();
  });
});
