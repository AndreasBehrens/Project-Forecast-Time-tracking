import { describe, it, expect, beforeAll, vi } from 'vitest';
import request from 'supertest';
import express, { type Express } from 'express';
import { generateJwtToken } from '../../server/authService.js';
import { storage } from '../../server/storage.js';
import { InMemoryApiTokenRepository, createApiToken } from '../../server/mcp/apiTokens.js';

vi.mock('../../server/prismaStore.js', () => ({
  saveAll: vi.fn().mockResolvedValue(undefined),
  loadAll: vi.fn().mockResolvedValue(null),
  prisma: { $disconnect: vi.fn() },
}));

import { createApp } from '../../server/app.js';
import { createMcpRouter } from '../../server/mcp/router.js';

process.env.JWT_SECRET ||= 'integration-test-secret-with-at-least-32-bytes';

let app: Express;
const repo = new InMemoryApiTokenRepository();
const ACCEPT = 'application/json, text/event-stream';

function jwtFor(userId: string) {
  const user = storage.getUsers(true).find((u) => u.id === userId)!;
  return generateJwtToken(user, storage.getActiveOrgId()).token;
}

function rpc(token: string | null, method: string, params: Record<string, unknown> = {}, id = 1) {
  const req = request(app).post('/mcp').set('Accept', ACCEPT).set('Content-Type', 'application/json');
  if (token) req.set('Authorization', `Bearer ${token}`);
  return req.send({ jsonrpc: '2.0', id, method, params });
}

function toolCall(token: string, name: string, args: Record<string, unknown> = {}) {
  return rpc(token, 'tools/call', { name, arguments: args });
}

function parseToolJson(res: request.Response) {
  expect(res.status).toBe(200);
  expect(res.body.result?.isError).toBeFalsy();
  return JSON.parse(res.body.result.content[0].text);
}

async function createTokenViaApi(userId: string, name = 'Abacus', expiresInDays = 30): Promise<string> {
  const res = await request(app)
    .post('/api/api-tokens')
    .set('Authorization', `Bearer ${jwtFor(userId)}`)
    .send({ name, expiresInDays });
  expect(res.status).toBe(201);
  return res.body.token;
}

beforeAll(async () => {
  const s = storage as any;
  const orgId = storage.getActiveOrgId();
  const base = { orgId, weeklyTargetHours: 40, dailyTargetHours: 8, workDays: [1, 2, 3, 4, 5], language: 'de', createdAt: '2026-01-01T00:00:00Z' };
  s.users.push(
    { ...base, id: 'u-mcp-emp', name: 'Erika Mitarbeiterin', email: 'erika@example.com', role: 'EMPLOYEE', status: 'ACTIVE' },
    { ...base, id: 'u-mcp-other', name: 'Otto Kollege', email: 'otto@example.com', role: 'EMPLOYEE', status: 'ACTIVE' },
    { ...base, id: 'u-mcp-susp', name: 'Gesperrt', email: 'gesperrt@example.com', role: 'EMPLOYEE', status: 'ACTIVE' }
  );
  const entry = (id: string, userId: string, userName: string, minutes: number) => ({
    id, orgId, userId, userName, projectId: 'p-mcp', projectName: 'MCP-Projekt', clientId: 'c-mcp', clientName: 'MCP-Kunde',
    date: '2026-03-10', durationMinutes: minutes, durationHoursDecimal: minutes / 60, breakMinutes: 0, description: 'Test',
    isBillable: true, hourlyBillingRate: 100, calculatedAmount: (minutes / 60) * 100, currency: 'EUR', approvalStatus: 'APPROVED',
    createdAt: '2026-03-10T10:00:00Z', updatedAt: '2026-03-10T10:00:00Z',
  });
  s.timeEntries.push(entry('te-mcp-1', 'u-mcp-emp', 'Erika Mitarbeiterin', 120), entry('te-mcp-2', 'u-mcp-other', 'Otto Kollege', 60));
  app = await createApp({ serveStatic: false, apiTokenRepository: repo });
});

describe('REST: persönliche API-Tokens', () => {
  it('erstellt einen Token, liefert den Klartext einmalig und listet ihn ohne Hash', async () => {
    const res = await request(app)
      .post('/api/api-tokens')
      .set('Authorization', `Bearer ${jwtFor('u-mcp-emp')}`)
      .send({ name: 'Mein Abacus', expiresInDays: 90 });
    expect(res.status).toBe(201);
    expect(res.body.token).toMatch(/^iat_/);
    expect(res.body.apiToken.prefix).toBe(res.body.token.slice(0, 12));

    const list = await request(app).get('/api/api-tokens').set('Authorization', `Bearer ${jwtFor('u-mcp-emp')}`);
    expect(list.status).toBe(200);
    const mine = list.body.find((t: any) => t.id === res.body.apiToken.id);
    expect(mine).toMatchObject({ name: 'Mein Abacus', status: 'ACTIVE', scope: 'read' });
    expect(JSON.stringify(list.body)).not.toContain(res.body.token);
    expect(mine.tokenHash).toBeUndefined();
  });

  it('lehnt ungültige Laufzeit ab und verlangt eine Browser-Session', async () => {
    const bad = await request(app)
      .post('/api/api-tokens')
      .set('Authorization', `Bearer ${jwtFor('u-mcp-emp')}`)
      .send({ name: 'X', expiresInDays: 5 });
    expect(bad.status).toBe(422);
    const anon = await request(app).get('/api/api-tokens');
    expect(anon.status).toBe(401);
  });

  it('Mitarbeiter können fremde Tokens weder sehen noch widerrufen, Admins schon', async () => {
    await createTokenViaApi('u-mcp-other', 'Ottos Token');
    const otherList = await repo.list({ userIds: ['u-mcp-other'] });
    const otherId = otherList[0].id;

    const empAll = await request(app).get('/api/api-tokens?all=true').set('Authorization', `Bearer ${jwtFor('u-mcp-emp')}`);
    expect(empAll.body.some((t: any) => t.userId === 'u-mcp-other')).toBe(false);
    const empRevoke = await request(app).delete(`/api/api-tokens/${otherId}`).set('Authorization', `Bearer ${jwtFor('u-mcp-emp')}`);
    expect(empRevoke.status).toBe(404);

    const adminAll = await request(app).get('/api/api-tokens?all=true').set('Authorization', `Bearer ${jwtFor('u-1')}`);
    expect(adminAll.body.some((t: any) => t.id === otherId)).toBe(true);
    const adminRevoke = await request(app).delete(`/api/api-tokens/${otherId}`).set('Authorization', `Bearer ${jwtFor('u-1')}`);
    expect(adminRevoke.status).toBe(200);
    expect(adminRevoke.body.status).toBe('REVOKED');
  });
});

describe('MCP-Endpunkt /mcp', () => {
  it('liefert 401 ohne, mit ungültigem oder mit Browser-JWT', async () => {
    const none = await rpc(null, 'tools/list');
    expect(none.status).toBe(401);
    expect(none.headers['www-authenticate']).toContain('Bearer');
    expect((await rpc('iat_ungueltigertoken1234567890', 'tools/list')).status).toBe(401);
    expect((await rpc(jwtFor('u-1'), 'tools/list')).status).toBe(401);
    expect((await request(app).get('/mcp')).status).toBe(401);
  });

  it('initialize + tools/list + tools/call (whoami) funktionieren', async () => {
    const token = await createTokenViaApi('u-mcp-emp');
    const init = await rpc(token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'vitest', version: '1.0.0' },
    });
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe('insight-arcs-time-tracking');
    expect(init.body.result.capabilities.tools).toBeDefined();

    const list = await rpc(token, 'tools/list', {}, 2);
    expect(list.status).toBe(200);
    const names = list.body.result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining([
      'whoami', 'list_clients', 'list_projects', 'list_users', 'list_time_entries', 'time_summary', 'list_working_time', 'list_forecasts',
    ]));
    expect(list.body.result.tools.every((t: any) => t.annotations?.readOnlyHint === true)).toBe(true);

    const who = parseToolJson(await toolCall(token, 'whoami'));
    expect(who.user).toMatchObject({ id: 'u-mcp-emp', role: 'EMPLOYEE' });
  });

  it('Mitarbeiter-Token sieht nur eigene Zeiteinträge ohne Beträge, Admin-Token alle', async () => {
    const empToken = await createTokenViaApi('u-mcp-emp');
    const emp = parseToolJson(await toolCall(empToken, 'list_time_entries', { from: '2026-03-01', to: '2026-03-31' }));
    expect(emp.entries.map((e: any) => e.id)).toEqual(['te-mcp-1']);
    expect(emp.entries[0].calculatedAmount).toBeUndefined();
    const empFiltered = parseToolJson(await toolCall(empToken, 'list_time_entries', { from: '2026-03-01', to: '2026-03-31', userId: 'u-mcp-other' }));
    expect(empFiltered.total).toBe(0);
    const empSummary = parseToolJson(await toolCall(empToken, 'time_summary', { from: '2026-03-01', to: '2026-03-31', groupBy: 'user' }));
    expect(empSummary.groups).toHaveLength(1);
    expect(empSummary.totals.totalHours).toBe(2);
    expect(empSummary.totals.amount).toBeUndefined();
    const empUsers = parseToolJson(await toolCall(empToken, 'list_users'));
    expect(empUsers.users.map((u: any) => u.id)).toEqual(['u-mcp-emp']);

    const adminToken = await createTokenViaApi('u-1');
    const admin = parseToolJson(await toolCall(adminToken, 'list_time_entries', { from: '2026-03-01', to: '2026-03-31' }));
    expect(admin.entries.map((e: any) => e.id).sort()).toEqual(['te-mcp-1', 'te-mcp-2']);
    const adminSummary = parseToolJson(await toolCall(adminToken, 'time_summary', { from: '2026-03-01', to: '2026-03-31', groupBy: 'project' }));
    expect(adminSummary.totals).toMatchObject({ totalHours: 3, amount: 300 });
  });

  it('validiert Eingaben (Schema) und Zeitraum', async () => {
    const token = await createTokenViaApi('u-mcp-emp');
    const badDate = await toolCall(token, 'list_time_entries', { from: '03/2026', to: '2026-03-31' });
    expect(badDate.body.result?.isError ?? Boolean(badDate.body.error)).toBe(true);
    const reversed = await toolCall(token, 'list_time_entries', { from: '2026-04-01', to: '2026-03-01' });
    expect(reversed.body.result.isError).toBe(true);
  });

  it('protokolliert Tool-Aufrufe im Audit-Log und aktualisiert lastUsedAt', async () => {
    const token = await createTokenViaApi('u-mcp-emp', 'Audit-Test');
    parseToolJson(await toolCall(token, 'list_projects'));
    const log = storage.getAuditLogs().find((a) => a.entityType === 'API_TOKEN' && a.action === 'MCP_TOOL_CALL');
    expect(log).toBeDefined();
    expect(log!.userId).toBe('u-mcp-emp');
    expect(log!.changes.find((c) => c.field === 'tool')?.newValue).toBe('list_projects');
    await new Promise((r) => setTimeout(r, 5));
    const rec = (await repo.list({ userIds: ['u-mcp-emp'] })).find((r) => r.name === 'Audit-Test');
    expect(rec?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('widerrufene, abgelaufene Tokens und gesperrte Nutzer erhalten 401', async () => {
    const token = await createTokenViaApi('u-mcp-emp', 'Widerruf');
    const rec = (await repo.list({ userIds: ['u-mcp-emp'] })).find((r) => r.name === 'Widerruf')!;
    const del = await request(app).delete(`/api/api-tokens/${rec.id}`).set('Authorization', `Bearer ${jwtFor('u-mcp-emp')}`);
    expect(del.status).toBe(200);
    expect((await rpc(token, 'tools/list')).status).toBe(401);

    const expired = await createApiToken(repo, {
      userId: 'u-mcp-emp', name: 'Alt', expiresInDays: 30, now: new Date(Date.now() - 31 * 86_400_000),
    });
    expect((await rpc(expired.plainToken, 'tools/list')).status).toBe(401);

    const suspToken = await createTokenViaApi('u-mcp-susp');
    expect((await rpc(suspToken, 'tools/list')).status).toBe(200);
    (storage.getUsers(true).find((u) => u.id === 'u-mcp-susp') as any).status = 'SUSPENDED';
    expect((await rpc(suspToken, 'tools/list')).status).toBe(401);
  });

  it('begrenzt Anfragen pro Token (429)', async () => {
    const limitedRepo = new InMemoryApiTokenRepository();
    const { plainToken } = await createApiToken(limitedRepo, { userId: 'u-mcp-emp', name: 'Limit', expiresInDays: 30 });
    const mini = express();
    mini.use(express.json());
    mini.use('/mcp', createMcpRouter({ storage, tokenRepository: limitedRepo, rateLimitPerMinute: 2 }));
    const call = () =>
      request(mini).post('/mcp').set('Accept', ACCEPT).set('Authorization', `Bearer ${plainToken}`)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
    const limited = await call();
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
  });
});
