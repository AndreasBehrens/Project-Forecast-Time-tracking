# MCP-Server (Model Context Protocol) – lesender Zugriff per API-Token

Die Zeiterfassung stellt unter **`/mcp`** einen MCP-Server bereit. Externe KI-Werkzeuge wie
**Abacus.ai** (als Remote-MCP-Client) können damit **lesend** auf Kunden, Projekte, Zeiteinträge,
Arbeitszeiten und Forecasts zugreifen – immer mit den Rechten des Nutzers, dem der Token gehört.

- Transport: **Streamable HTTP**, zustandslos (keine Sessions, kein Sticky-Routing nötig)
- Antworten als JSON (kein SSE-Stream); `GET`/`DELETE /mcp` liefern `405`
- Nur **lesende** Werkzeuge, keine Änderungen an Daten möglich
- SDK: offizielles `@modelcontextprotocol/sdk`

## 1. Token erstellen

1. In der App anmelden → Navigation **„API-Zugänge“** (Bereich „System & Mandanten“, mobil im Menü „Mehr“).
2. Bezeichnung eingeben (z. B. „Abacus.ai Auswertung“) und Gültigkeit wählen: **30, 90 oder 365 Tage**.
3. **Token erstellen** → der Klartext-Token (`iat_…`) wird **genau einmal** angezeigt. Sofort kopieren
   und sicher ablegen (z. B. im Passwort-Manager oder direkt im Abacus.ai-Connector).
4. In der Liste sind danach nur noch Präfix, Erstellt, Läuft ab, Zuletzt genutzt und Status sichtbar.
   Über **Widerrufen** wird der Token sofort ungültig.

Admins können über „Tokens aller Nutzer anzeigen“ die Tokens aller Nutzer des aktiven Mandanten
(Superadmin: aller Mandanten) sehen und widerrufen. Pro Nutzer sind max. 20 aktive Tokens erlaubt.

REST-Endpunkte (normale Login-Session, nicht per API-Token):

| Methode | Pfad | Zweck |
|---|---|---|
| `GET` | `/api/api-tokens` | Eigene Tokens (`?all=true`: Admin-Sicht) |
| `POST` | `/api/api-tokens` | Token erstellen, Body `{ "name": "…", "expiresInDays": 30 \| 90 \| 365 }` → `201 { token, apiToken }` |
| `DELETE` | `/api/api-tokens/:id` | Token widerrufen |

## 2. Einrichtung in Abacus.ai

Einen neuen **Remote-MCP-Server** (MCP-Connector) anlegen:

| Feld | Wert |
|---|---|
| URL | `https://<host>/mcp` – Produktion: `https://timetracking.insightarcs.com/mcp`, Test: `http://timetracking-test.insightarcs.com/mcp` |
| Transport | Streamable HTTP (bzw. „HTTP“) |
| Header | `Authorization: Bearer iat_…` (der kopierte Token) |

Falls die Oberfläche eine JSON-Konfiguration erwartet:

```json
{
  "mcpServers": {
    "insight-arcs-zeiterfassung": {
      "url": "https://timetracking.insightarcs.com/mcp",
      "headers": { "Authorization": "Bearer iat_…" }
    }
  }
}
```

Schnelltest per curl:

```bash
curl -s -X POST https://<host>/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Authorization: Bearer iat_…' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Ohne bzw. mit ungültigem, abgelaufenem oder widerrufenem Token antwortet der Server mit **401**.

## 3. Werkzeuge (Tools)

Alle Tools sind als `readOnlyHint` markiert, haben zod-Eingabeschemata und beachten dieselben
Sichtbarkeitsregeln wie die App (siehe `docs/ACCESS_RULES.md`). Datumsangaben im Format `YYYY-MM-DD`,
Monate `YYYY-MM`; Zeiträume max. ca. 3 Jahre.

| Tool | Parameter | Inhalt / Rechte |
|---|---|---|
| `whoami` | – | Nutzer des Tokens (Name, Rolle, Mandant) und Token-Infos (Präfix, Ablauf, Scope) |
| `list_clients` | `status` (ACTIVE/ARCHIVED/ALL) | Sichtbare Kunden |
| `list_projects` | `clientId?`, `status?` (ACTIVE/ON_HOLD/COMPLETED/ARCHIVED/ALL) | Admins alle, PM eigene Projekte, Mitarbeiter zugewiesene/offene Projekte |
| `list_users` | – | Admins alle Nutzer des Mandanten, PM sich selbst + Projektmitglieder, Mitarbeiter nur sich selbst |
| `list_time_entries` | `from`, `to`, `projectId?`, `clientId?`, `userId?`, `approvalStatus?`, `billable?`, `limit` (≤ 500, Std. 100), `page` | Zeiteinträge; Mitarbeiter nur eigene, PM eigene + verwaltete Projekte |
| `time_summary` | `from`, `to`, `groupBy` (project/client/user/month), `projectId?`, `clientId?`, `userId?` | Summen (Stunden, abrechenbare Stunden, Beträge) je Gruppe |
| `list_working_time` | `from`, `to`, `userId?` | Tagesarbeitszeit (Kommen/Gehen, Pausen, Abwesenheiten); Admins alle, sonst nur eigene |
| `list_forecasts` | `fromMonth?`, `toMonth?`, `projectId?`, `userId?` | Geplante Stunden pro Projekt/Nutzer/Monat |

Beträge (Umsatz/Stundensätze) werden für Mitarbeiter nicht ausgegeben; Forecast-Kosten und -Marge
nur für Admins.

## 4. Sicherheit

- **Einmalige Anzeige:** Der Klartext-Token wird nur bei der Erstellung zurückgegeben. Gespeichert wird
  ausschließlich der **SHA-256-Hash** (Tabelle `api_tokens`); zur Anzeige dient nur das Präfix.
- **Rechte:** Ein Token erbt Rolle und Sichtbarkeit seines Nutzers. Wird der Nutzer gesperrt
  (`SUSPENDED`) oder gelöscht, ist der Token sofort wirkungslos (401).
- **Ablauf & Widerruf:** Tokens laufen nach 30/90/365 Tagen ab und können jederzeit widerrufen werden.
- **Nur lesend:** Scope `read`, keine schreibenden Tools.
- **Audit-Log:** Erstellen (`CREATE`), Widerrufen (`REVOKE`) und **jeder Tool-Aufruf**
  (`MCP_TOOL_CALL`, Entität `API_TOKEN`, mit Token-Präfix, Tool und Parametern) werden im bestehenden,
  hash-verketteten Audit-Log protokolliert. `lastUsedAt` wird bei jeder Nutzung aktualisiert.
- **Rate-Limit:** Standard **60 Anfragen pro Minute und Token** (Umgebungsvariable
  `MCP_RATE_LIMIT_PER_MINUTE`), zusätzlich 30 fehlgeschlagene Authentifizierungen pro Minute und IP.
  Überschreitung → `429`. Das Limit wird im Speicher des Node-Prozesses gezählt.
- **HTTPS verwenden:** Tokens sind Bearer-Credentials. Die Test-Umgebung ist derzeit nur per HTTP
  erreichbar – dort keine produktiven Tokens verwenden.
- Tokens nicht in Repos, Tickets oder Chats ablegen; bei Verdacht sofort widerrufen.

## 5. Hinweise für Reverse-Proxy (Coolify/Traefik bzw. nginx)

Nur zur Dokumentation – am Server wurde dafür **nichts geändert**. Da der Server zustandslos mit
JSON-Antworten arbeitet, funktioniert `/mcp` in der Regel ohne Anpassung. Für längere Abfragen bzw.
falls künftig Streaming (SSE) genutzt wird, empfiehlt sich:

- **Kein Response-Buffering** für `/mcp` (nginx: `proxy_buffering off;`, Coolify/Traefik: keine
  Buffering-Middleware auf diese Route legen).
- **Ausreichende Timeouts:** z. B. `proxy_read_timeout 300s;` / `proxy_send_timeout 300s;`
  (Traefik: `respondingTimeouts` entsprechend), mindestens 60 s.
- Den Header **`Authorization` unverändert weiterreichen** (nicht entfernen oder überschreiben).
- Keine Caches auf `/mcp` (POST-Anfragen, personalisierte Antworten).

Beispiel nginx:

```nginx
location /mcp {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
    proxy_buffering off;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}
```

## 6. Technik

- Code: `server/mcp/apiTokens.ts` (Token, Hash, Prüfung, Repository), `server/mcp/tools.ts`
  (Tools), `server/mcp/router.ts` (Endpunkt, Auth, Rate-Limit, Audit), UI: `src/components/ApiTokensView.tsx`.
- Datenbank: Prisma-Modell `ApiToken` → Tabelle `api_tokens`. Da das Deploy keine Migrationen
  ausführt, legt der Server die Tabelle beim ersten Zugriff idempotent an (`CREATE TABLE IF NOT EXISTS`);
  das gleiche SQL liegt in `prisma/migrations/2_api_tokens/migration.sql`.
- Tests: `tests/unit/apiTokens.test.ts`, `tests/integration/mcp.test.ts`.
