# Post-Quanten-Inventar: AndreasBehrens/Project-Forecast-Time-tracking

Gescannt am 22.12.2026 auf Branch `test`, Commit `c16dc76`. Erstellt mit statischer Analyse (Scanner, Codesuche, Lesen von Doku und Workflows).

**Geprüft:** das ganze Repository, also Server (`server/`, `server.ts`), Frontend (`src/`), Prisma-Schema und Migrationen, Tests, `scripts/`, `docs/`, die GitHub-Workflows (`.github/workflows/`), `DEPLOYMENT.md`, `package.json` und `package-lock.json`.

**Nicht erreichbar von hier:**
- der laufende Server (netcup-VPS, nginx, systemd)
- die tatsächliche `DATABASE_URL`
- die Cloudflare-Einstellungen
- die GitHub-Secrets
- Coolify (im Repo gibt es dafür keine Konfiguration)

**Vertraulich:** Diese Datei ist eine Karte der schwächsten Stellen. Das Repository muss privat bleiben. Sie enthält keine Secrets, Schlüssel oder Hostnamen außer der öffentlichen Domain.

## Zusammenfassung

Der App-Code selbst nutzt **keine** asymmetrische Kryptografie, die ein Quantencomputer bricht.
- Login-Tokens (JWT) werden mit HMAC-SHA256 (`HS256`) signiert.
- Passwörter liegen als bcrypt-Hashes.
- MCP-API-Tokens und Passwort-Reset-Tokens sind 256-Bit-Zufallswerte und werden als SHA-256-Hash gespeichert.
- Die Audit-Kette nutzt SHA-256.

Keines davon ist von den Post-Quanten-Standards betroffen.

Betroffen ist der **Transportweg**. Das HTTPS der Live-App wird laut `DEPLOYMENT.md` von nginx 1.24 auf Ubuntu 24.04 terminiert. Dort ist OpenSSL 3.0 im Einsatz, und das kennt keinen hybriden Schlüsselaustausch (`X25519MLKEM768`). Mitgeschnittener Verkehr könnte später entschlüsselt werden („Harvest now, decrypt later“). Betroffen wären:
- Passwörter beim Login
- Login-Tokens und API-Tokens
- personenbezogene Arbeitszeit- und Abwesenheitsdaten (u. a. Krankheit, Elternzeit) sowie Stundensätze

Die Behebung liegt in der Server-Infrastruktur, nicht im Code. Im Code lässt sich nur die Node-Laufzeit festlegen und prüfen (PQ-004). Node 20 ist seit April 2026 ohne Support.

| Stufe | Einträge | Umgesetzt | Offen, im Code lösbar | Braucht eine Person |
| ---- | ---- | ---- | ---- | ---- |
| Hoch | 1 | 0 | 0 | 1 |
| Mittel | 2 | 0 | 0 | 2 |
| Niedrig | 2 | 1 (in Review) | 0 | 1 |

## Befunde

Die Reihenfolge innerhalb einer Stufe ist eine Einschätzung.

### PQ-001: HTTPS der Live-App ohne hybriden Schlüsselaustausch (hoch, offen)
- **Wo:** `DEPLOYMENT.md:16-23` (Let's Encrypt, nginx 1.24.0, Ubuntu 24.04.4; Architektur: Internet → nginx :443 → Node :3000) und `DEPLOYMENT.md:42-46` (nginx-Konfiguration liegt nur auf dem Server)
- **Was:** TLS-Schlüsselaustausch ECDHE (X25519 / P-256), klassisch. Ubuntu 24.04 liefert OpenSSL 3.0.13. Hybride Gruppen gibt es erst ab OpenSSL 3.5.
- **Schützt:**
  - Passwörter, JWTs (7 Tage gültig) und MCP-API-Tokens (bis 365 Tage)
  - personenbezogene Arbeitszeit- und Abwesenheitsdaten, Stundensätze
  - Diese Daten sind über viele Jahre schutzbedürftig. Die App wirbt selbst mit „10 Jahre Aufbewahrung“.
- **Verantwortlich:** externe Server-Konfiguration
- **Beleg:** `stated` (`DEPLOYMENT.md`) und `default` (OpenSSL-Version von Ubuntu 24.04). Der Server selbst wurde nicht geprüft.
- **Ziel:** `X25519MLKEM768` bevorzugt, klassische Gruppen weiter angeboten
- **Aufgabe für den Server-Admin:** siehe „Braucht eine Person“

### PQ-002: SSH-Deploy aus GitHub Actions (mittel, offen)
- **Wo:**
  - `.github/workflows/deploy-test.yml:22-28`
  - `.github/workflows/deploy-production.yml:22-28`
  - `DEPLOYMENT.md:168-177`
- **Was:**
  - Schlüsselaustausch: SSH per `appleboy/ssh-action@v1.2.2` (Go, `golang.org/x/crypto/ssh`) gegen OpenSSH auf Ubuntu 24.04 (9.6p1). OpenSSH 9.6 kennt kein `mlkem768x25519-sha256`. Der Go-Client kennt kein `sntrup761x25519-sha512`. Ausgehandelt wird daher wahrscheinlich `curve25519-sha256`, also klassisch.
  - Signaturen: Host-Key und Deploy-Key, Typ unbekannt (RSA oder Ed25519).
- **Schützt:** Deploy-Sitzung (Befehle, Build-Ausgaben). Keine `.env`-Übertragung, aber Zugang mit Root-nahen Rechten (`systemctl`). Der Deploy-Key ist langlebig.
- **Verantwortlich:** externe Server-Konfiguration und GitHub-Secrets
- **Beleg:** `code` (Workflows gelesen) und `default` (OpenSSH-Version von Ubuntu 24.04, nicht geprüft)
- **Ziel:** `mlkem768x25519-sha256` (ab OpenSSH 9.9) bzw. `sntrup761x25519-sha512`
- **Aufgabe für den Server-Admin:** siehe „Braucht eine Person“. Eine Workflow-Änderung allein hilft nicht, solange der Server kein ML-KEM anbietet.

### PQ-003: TLS-Zertifikat von Let's Encrypt (mittel, offen)
- **Wo:** `DEPLOYMENT.md:16`, `DEPLOYMENT.md:106-109`
- **Was:** Signatur, ECDSA oder RSA (certbot-Standard, nicht geprüft)
- **Schützt:** Echtheit der Domain `timetracking.insightarcs.com`. Gültig 90 Tage, wird automatisch erneuert, Austausch daher schnell möglich.
- **Verantwortlich:** extern (Zertifizierungsstelle)
- **Beleg:** `stated`
- **Ziel:** ML-DSA-Zertifikate, sobald Let's Encrypt und die Browser sie unterstützen. Heute nicht verfügbar, also beobachten.
- **Aufgabe für den Server-Admin:** keine Änderung jetzt. Erneuerung weiter automatisch laufen lassen.

### PQ-004: Node-Laufzeit 20 mit OpenSSL 3.0 (niedrig, im Code umgesetzt – in Review; Server-Teil offen)
- **Wo:**
  - `DEPLOYMENT.md:18` (Node.js 20.20.2)
  - `package.json` (kein `engines`-Feld, keine `.nvmrc`)
- **Was:** Node 20 bündelt OpenSSL 3.0, also kein `X25519MLKEM768` für TLS, das aus dem Node-Prozess heraus aufgebaut wird. Node ab 22.20.0 bündelt OpenSSL 3.5 und bietet `X25519MLKEM768` standardmäßig an. Quellen: Node-Release-Notes 22.20.0 vom 24.09.2025, abgerufen am 22.12.2026.
- **Gegenprobe:** lokal Node 22.23.4 mit OpenSSL 3.5.9.
- **Wichtig:** Der Node-Prozess baut nach aktuellem Code keine ausgehenden TLS-Verbindungen selbst auf. Prisma nutzt eine eigene Query-Engine. Daher heute nur geringe Wirkung. Node 20 ist aber seit 30.04.2026 ohne Sicherheits-Updates.
- **Verantwortlich:** Konfiguration im Repo (Mindestversion) und Server (installierte Version)
- **Beleg:** `stated` und `default`
- **Ziel:** Node ≥ 22.20 (LTS) bzw. 24 LTS
- **Upgrade im Code (umgesetzt auf Branch `post-quantum-upgrade`, PR gegen `test`):**
  - `engines.node >=22.20.0` in `package.json` und eine `.nvmrc`
  - neues Modul `server/tlsPosture.ts`, das beim Serverstart die OpenSSL-Version und die Verfügbarkeit des hybriden Schlüsselaustauschs prüft und bei Node < 22.20 bzw. OpenSSL < 3.5 eine Warnung loggt (nur im Log, nicht in der öffentlichen `/api/health`)
  - Unit-Tests
  - **Keine neue Abhängigkeit.** Nicht blockierend: `npm install` warnt mit Node 20 nur, bricht nicht ab. Logins, JWTs und API-Tokens bleiben unverändert.
  - **Nachweis:** `npx tsc --noEmit`, `npx vitest run` (249/249 grün, davon 8 neue in `tests/unit/tlsPosture.test.ts`) und `npm run build` lokal mit Node 22.23.4 / OpenSSL 3.5.9 grün. Auf dem Server nicht geprüft.
  - **Rückgängig:** den Commit revertieren.
  - Hinweis: `crypto.getCurves()` listet die hybride TLS-Gruppe nicht auf; die Prüfung erfolgt daher über die Versionen von Node und OpenSSL.
- **Rest für den Server-Admin:** Node auf dem Server aktualisieren.

### PQ-005: Postgres-Verbindung (niedrig, Prüfung nötig)
- **Wo:**
  - `prisma/schema.prisma:28-29` (`url = env("DATABASE_URL")`)
  - `.env.example:` (Inhalt nicht gelesen, nur Variablenname aus dem Schema)
- **Was:** unbekannt. Läuft Postgres lokal auf demselben Server (Socket oder localhost), gibt es keinen Netzwerkweg und keinen Befund. Ist Postgres entfernt erreichbar, läuft der TLS-Schlüsselaustausch über die Prisma-Engine bzw. die System-OpenSSL (3.0): klassisch.
- **Schützt:** sämtliche App-Daten
- **Verantwortlich:** externe Server-Konfiguration
- **Beleg:** keiner, das Secret wurde bewusst nicht gelesen
- **Aufgabe für den Server-Admin:** prüfen, ob der Host in `DATABASE_URL` `localhost` bzw. ein Socket ist

## Braucht eine Person

### nginx mit hybridem TLS, zu PQ-001 (Server-Admin)
1. Prüfen, was heute ausgehandelt wird:
   `openssl s_client -connect timetracking.insightarcs.com:443 -groups X25519MLKEM768` mit einem OpenSSL ≥ 3.5, z. B. lokal auf einem Mac mit Homebrew-OpenSSL. Die Ausgabe zeigt die ausgehandelte Gruppe.
2. Einen der folgenden Wege wählen:
   - **a) Betriebssystem:** Upgrade auf ein Ubuntu-Release mit OpenSSL ≥ 3.5. Bei 26.04 LTS vorher prüfen: `apt-cache policy openssl`.
   - **b) nginx-Build:** nginx gegen OpenSSL ≥ 3.5 bauen oder aus einem Paket beziehen, das es mitbringt.
   - **c) Cloudflare-Proxy:** Cloudflare-Proxy (orange Wolke) aktivieren. Cloudflare bietet Browsern bereits hybrides TLS an. Die Strecke Cloudflare → Server bleibt aber klassisch, bis Weg a oder b umgesetzt ist. Außerdem auf das DNS-01-Verfahren für Let's Encrypt achten.
3. In der nginx-Konfiguration keine klassische Kurvenliste festschreiben. Falls `ssl_ecdh_curve` gesetzt ist, ab OpenSSL 3.5 `X25519MLKEM768:X25519:prime256v1` verwenden. Voraussetzung: `ssl_protocols` enthält `TLSv1.3`.
4. Gestaffelt ausrollen. Der ClientHello wird etwa 1 kB größer, und alte Middleboxen können ihn verwerfen.
- **Prüfen:** Schritt 1 erneut, die Gruppe muss `X25519MLKEM768` lauten.
- **Warum eine Person:** Das ist eine Änderung am Produktionssystem.

### SSH mit ML-KEM, zu PQ-002 (Server-Admin)
1. Auf dem Server `ssh -V` prüfen. Ab OpenSSH 9.9 ist `mlkem768x25519-sha256` verfügbar, ab 10.0 Standard.
2. Nach dem OS-Upgrade sicherstellen, dass `KexAlgorithms` in `sshd_config` nicht klassisch festgelegt ist.
3. Prüfen, ob die verwendete `appleboy/ssh-action`-Version `mlkem768x25519-sha256` aushandelt (Changelog von drone-ssh / `x/crypto`). Danach die Action-Version anheben.
4. Typ des Deploy-Keys prüfen: `ssh-keygen -l -f <öffentlicher Schlüssel>`. RSA unter 3072 Bit ersetzen. Für Post-Quanten-Signaturen gibt es in OpenSSH noch keinen Standard, also beobachten.
- **Warum eine Person:** Es geht um Schlüssel und ein Produktionssystem.

### Node auf dem Server aktualisieren, zu PQ-004 (Server-Admin)
1. Node 22 LTS (≥ 22.20) oder 24 LTS installieren (NodeSource / apt) und `node -p process.versions.openssl` prüfen. Erwartet wird 3.5.x.
2. Danach `npm install && npm run build` ausführen und den Dienst neu starten.
- **Warum eine Person:** Das ist eine Änderung am Produktionssystem.

### DATABASE_URL prüfen, zu PQ-005 (Server-Admin)
Prüfen, ob der Host lokal ist. Ist er entfernt: TLS erzwingen (`sslmode=require`) und den Server-Teil wie bei PQ-001 behandeln.

## Bereits Post-Quanten bzw. nicht betroffen

Diese Verfahren gelten nicht als Befund und sind nur vermerkt:
- JWT mit HMAC-SHA256 (`server/authService.ts:62-77`, `:107-118`; `server/app.ts:128-132` mit `algorithms: ['HS256']`)
- bcrypt-Passwörter (`server/app.ts:313`, `:433`, `:463`)
- SHA-256 für API-Token-Hashes (`server/mcp/apiTokens.ts:73`) und Reset-Tokens (`server/passwordResetTokens.ts:14`)
- `randomBytes(32)` für Token-Erzeugung
- `timingSafeEqual`
- SHA-256 in Audit-Kette und Import-Fingerprints (`server/storage.ts`, `server/import/*`)

Hinweis zum JWT-Secret: Für die Post-Quanten-Sicherheit ist die Länge entscheidend. Mindestens 32 Bytes sind erzwungen, das genügt.

## Hygiene (kein Post-Quanten-Thema)
- Node 20 ist seit 30.04.2026 ohne Support (siehe PQ-004).
- `verifyJwtToken` akzeptiert Tokens ohne `exp` (`server/authService.ts:129`). Selbst ausgestellte Tokens haben immer `exp`, daher geringes Risiko.
- `src/firebase.ts` und `firebase-applet-config.json` sind ungenutzter Altcode. Eine Firebase-Webkonfiguration ist kein Geheimnis, aber entfernbar.
- `DEPLOYMENT.md` ist teilweise veraltet: Dort steht noch JSON-Storage statt Postgres, und das Zertifikat läuft laut Doku am 19.11.2026 ab.

## Abdeckung

| Bereich / Verzeichnis | Status | Notizen |
| ---- | ---- | ---- |
| `server/`, `server.ts` | geprüft | Scanner und Suche nach `createSign`, `publicEncrypt`, `createECDH`, `generateKeyPair`, `subtle`, `tls`, `https`: keine asymmetrische Nutzung |
| `src/` | geprüft | Keine Kryptografie außer `src/firebase.ts` (ungenutzt) |
| `prisma/` | geprüft | Nur `DATABASE_URL`, siehe PQ-005 |
| `.github/workflows/` | geprüft | SSH-Deploy, siehe PQ-002. Kein Release- oder Container-Signing. |
| `DEPLOYMENT.md`, `docs/` | geprüft | Grundlage für PQ-001 bis PQ-004 |
| Abhängigkeiten | geprüft | `jsonwebtoken` 9.0.3 (über `express-jwt`, nur HS256 genutzt), `bcrypt` 6.0.0, `@prisma/client` 6.19.3. Keine Kryptobibliothek mit RSA/EC-Nutzung im Code. |
| `tests/` | geprüft | Nur Test-Secrets für HMAC, keine Schlüssel |
| `.env`, `.env.example` | übersprungen | Sensible Dateien, nicht geöffnet |
| `dist/`, `node_modules/`, `_docx_build/`, `*_preview/`, `logs/` | übersprungen | Build-Artefakte, Abhängigkeiten, Dokumentvorschauen |
| Coolify | nicht erreichbar | Im Repo gibt es keine Coolify-Konfiguration. Laut Workflows läuft das Deploy per SSH und systemd. |

Scanner: 134 Textdateien. Übersprungen wurden `.git`, `dist`, `node_modules`, 15 Binärdateien und 2 sensible Dateien. Die Lockfiles wurden manuell gelesen.

## Prüfung nötig

| Was nicht feststeht | Prüfung | Wer |
| ---- | ---- | ---- |
| Ausgehandelte TLS-Gruppe der Live-App | `openssl s_client … -groups X25519MLKEM768` (OpenSSL ≥ 3.5) | Server-Admin |
| OpenSSL- und nginx-Version auf dem Server | `openssl version; nginx -V` | Server-Admin |
| OpenSSH-Version und Key-Typen | `ssh -V`; `ssh-keygen -l -f` | Server-Admin |
| Ob Postgres lokal läuft | Host in `DATABASE_URL` | Server-Admin |
| Cloudflare-Proxy aktiv? | Cloudflare-Dashboard | Andreas Behrens |
| Läuft wirklich Coolify oder systemd? | Server ansehen | Server-Admin |

## Grenzen
- Quellcode und Doku zeigen die Absicht. Was tatsächlich läuft, kann abweichen. Nichts davon wurde am laufenden System beobachtet.
- Cloudflare, Let's Encrypt und GitHub sind nur über ihre Dokumentation sichtbar.
- Grüne Tests zeigen nur, dass die Änderungen die vorhandenen Prüfungen bestehen. Sie zeigen nicht, dass die Migration vollständig ist.
- Dieser Bericht ist eine Migrationshilfe, keine Zertifizierung. Er kann nicht garantieren, dass jede Stelle gefunden wurde.
