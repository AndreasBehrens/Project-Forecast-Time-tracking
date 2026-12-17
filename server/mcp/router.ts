// MCP-Endpunkt (/mcp) – Streamable HTTP Transport, zustandslos (stateless).
//
// Jede POST-Anfrage bekommt einen frischen McpServer + Transport. Es gibt keine
// Session-IDs, daher funktioniert der Endpunkt hinter jedem Reverse-Proxy ohne
// Sticky Sessions. Antworten werden als JSON (nicht als SSE-Stream) geliefert
// (enableJsonResponse), was Proxy-Buffering unkritisch macht.
//
// Authentifizierung ausschließlich über persönliche API-Tokens
// ("Authorization: Bearer iat_…"); JWTs der Browser-Session werden hier NICHT
// akzeptiert und /api bleibt unverändert.

import express, { type Request, type Response, type NextFunction } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { StorageService } from '../storage.js';
import type { User } from '../../src/types.js';
import { authenticateApiToken, extractBearerToken, type ApiTokenRecord, type ApiTokenRepository } from './apiTokens.js';
import { registerReadTools } from './tools.js';

export const MCP_SERVER_NAME = 'insight-arcs-time-tracking';
export const MCP_SERVER_VERSION = '1.0.0';

/** Einfaches Festfenster-Rate-Limit im Speicher (pro Schlüssel). */
export class FixedWindowRateLimiter {
  private hits = new Map<string, { windowStart: number; count: number }>();
  constructor(private readonly max: number, private readonly windowMs: number) {}

  /** Liefert null, wenn erlaubt, sonst Sekunden bis zum nächsten Fenster. */
  hit(key: string, now: number = Date.now()): number | null {
    const cur = this.hits.get(key);
    if (!cur || now - cur.windowStart >= this.windowMs) {
      this.hits.set(key, { windowStart: now, count: 1 });
      if (this.hits.size > 10_000) this.prune(now);
      return null;
    }
    cur.count += 1;
    if (cur.count > this.max) return Math.max(1, Math.ceil((cur.windowStart + this.windowMs - now) / 1000));
    return null;
  }

  private prune(now: number) {
    for (const [k, v] of this.hits) if (now - v.windowStart >= this.windowMs) this.hits.delete(k);
  }
}

export interface McpRouterOptions {
  storage: StorageService;
  tokenRepository: ApiTokenRepository;
  /** Anfragen pro Token und Minute (Standard: MCP_RATE_LIMIT_PER_MINUTE oder 60). */
  rateLimitPerMinute?: number;
}

interface AuthedRequest extends Request {
  mcpAuth?: { record: ApiTokenRecord; user: User };
}

function jsonRpcError(res: Response, status: number, code: number, message: string) {
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}

export function createMcpRouter(options: McpRouterOptions): express.Router {
  const { storage, tokenRepository } = options;
  const perMinute = options.rateLimitPerMinute ?? (Number(process.env.MCP_RATE_LIMIT_PER_MINUTE) || 60);
  const tokenLimiter = new FixedWindowRateLimiter(perMinute, 60_000);
  // Bremst Ausprobieren ungültiger Tokens pro IP.
  const failedAuthLimiter = new FixedWindowRateLimiter(30, 60_000);
  const router = express.Router();

  const unauthorized = (res: Response, message: string) => {
    res.setHeader('WWW-Authenticate', 'Bearer realm="mcp"');
    jsonRpcError(res, 401, -32001, message);
  };

  const authenticate = async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const ip = req.ip || 'unknown';
      const result = await authenticateApiToken(
        tokenRepository,
        extractBearerToken(req.headers.authorization),
        (userId) => storage.getUsers(true).find((u) => u.id === userId)
      );
      if ('reason' in result) {
        console.warn('[MCP] Zugriff abgelehnt', { reason: result.reason, ip });
        const retryAfter = failedAuthLimiter.hit(ip);
        if (retryAfter !== null) {
          res.setHeader('Retry-After', String(retryAfter));
          return jsonRpcError(res, 429, -32002, 'Zu viele fehlgeschlagene Anmeldeversuche. Bitte später erneut versuchen.');
        }
        const message =
          result.reason === 'EXPIRED'
            ? 'API-Token ist abgelaufen.'
            : result.reason === 'REVOKED'
              ? 'API-Token wurde widerrufen.'
              : result.reason === 'USER_INACTIVE'
                ? 'Der zugehörige Nutzer ist nicht aktiv.'
                : 'Gültiger API-Token erforderlich (Authorization: Bearer iat_…).';
        return unauthorized(res, message);
      }
      const retryAfter = tokenLimiter.hit(result.record.id);
      if (retryAfter !== null) {
        res.setHeader('Retry-After', String(retryAfter));
        return jsonRpcError(res, 429, -32002, `Rate-Limit erreicht (max. ${perMinute} Anfragen pro Minute).`);
      }
      tokenRepository.touch(result.record.id, new Date()).catch((err) => {
        console.error('[MCP] lastUsedAt konnte nicht aktualisiert werden:', err);
      });
      req.mcpAuth = { record: result.record, user: result.user };
      next();
    } catch (err) {
      next(err);
    }
  };

  router.post('/', authenticate, async (req: AuthedRequest, res: Response) => {
    const { record, user } = req.mcpAuth!;
    const server = new McpServer(
      { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
      {
        instructions:
          'Lesender Zugriff auf die Insight Arcs Zeiterfassung (Kunden, Projekte, Zeiteinträge, Auswertungen, Arbeitszeiten, Forecast). ' +
          'Alle Daten werden mit den Rechten des Token-Inhabers gefiltert. Datumsangaben im Format YYYY-MM-DD.',
      }
    );
    registerReadTools(server, {
      storage,
      user,
      token: record,
      onToolCall: (toolName, args) => {
        try {
          storage.logApiTokenEvent({
            actorId: user.id,
            tokenId: record.id,
            action: 'MCP_TOOL_CALL',
            changes: [
              { field: 'tool', oldValue: null, newValue: toolName },
              { field: 'arguments', oldValue: null, newValue: JSON.stringify(args).slice(0, 500) },
            ],
            reason: `MCP-Tool "${toolName}" über API-Token ${record.prefix}… (${record.name})`,
          });
        } catch (err) {
          console.error('[MCP] Audit-Eintrag fehlgeschlagen:', err);
        }
      },
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[MCP] Fehler bei der Verarbeitung:', err);
      if (!res.headersSent) jsonRpcError(res, 500, -32603, 'Interner Serverfehler');
    }
  });

  // Zustandsloser Betrieb: kein SSE-Kanal (GET) und keine Sessions (DELETE).
  const methodNotAllowed = (_req: Request, res: Response) => {
    res.setHeader('Allow', 'POST');
    jsonRpcError(res, 405, -32000, 'Methode nicht erlaubt (zustandsloser MCP-Server, nur POST).');
  };
  router.get('/', authenticate, methodNotAllowed);
  router.delete('/', authenticate, methodNotAllowed);

  return router;
}
