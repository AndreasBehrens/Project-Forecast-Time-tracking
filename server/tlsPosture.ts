/**
 * Post-Quanten-Lagebild der Node-Laufzeit (siehe docs/POST_QUANTUM_INVENTAR.md, PQ-004).
 *
 * Ab Node 22.20 (gebündeltes OpenSSL 3.5) bietet Node bei TLS 1.3 standardmäßig den
 * hybriden Schlüsselaustausch X25519MLKEM768 (ML-KEM, FIPS 203) an. Ältere Laufzeiten
 * (z. B. Node 20 mit OpenSSL 3.0) handeln nur klassisches ECDHE aus.
 *
 * Das Ergebnis wird nur ins Server-Log geschrieben, nicht über öffentliche Endpunkte
 * ausgegeben.
 */
export const MIN_NODE_VERSION = '22.20.0';
export const MIN_OPENSSL_VERSION = '3.5.0';
export const HYBRID_TLS_GROUP = 'X25519MLKEM768';

export interface TlsPostureInput {
  /** z. B. "22.20.0" oder "v20.20.2" */
  node: string;
  /** z. B. "3.5.2" oder "3.0.13+quic" */
  openssl?: string;
}

export interface TlsPosture {
  nodeVersion: string;
  opensslVersion: string;
  hybridTlsDefault: boolean;
  warnings: string[];
}

/** Zerlegt "v22.20.0", "3.0.13+quic" o. Ä. in [major, minor, patch]; null bei unlesbarer Eingabe. */
export function parseVersion(raw: string | undefined): [number, number, number] | null {
  if (!raw) return null;
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(raw.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/** true, wenn `actual` >= `minimum`; false bei unlesbarer Version. */
export function versionAtLeast(actual: string | undefined, minimum: string): boolean {
  const a = parseVersion(actual);
  const m = parseVersion(minimum);
  if (!a || !m) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== m[i]) return a[i] > m[i];
  }
  return true;
}

/** Reine Bewertung ohne Seiteneffekte (testbar). */
export function evaluateTlsPosture(input: TlsPostureInput): TlsPosture {
  const nodeOk = versionAtLeast(input.node, MIN_NODE_VERSION);
  const opensslOk = versionAtLeast(input.openssl, MIN_OPENSSL_VERSION);
  const warnings: string[] = [];

  if (!nodeOk) {
    warnings.push(
      `Node ${input.node} ist älter als ${MIN_NODE_VERSION}: kein hybrider TLS-Schlüsselaustausch ` +
        `(${HYBRID_TLS_GROUP}). Bitte Node 22 LTS (>= ${MIN_NODE_VERSION}) oder 24 LTS installieren.`,
    );
  }
  if (!opensslOk) {
    warnings.push(
      `OpenSSL ${input.openssl ?? 'unbekannt'} ist älter als ${MIN_OPENSSL_VERSION}: ` +
        `${HYBRID_TLS_GROUP} (ML-KEM, FIPS 203) nicht verfügbar.`,
    );
  }

  return {
    nodeVersion: input.node,
    opensslVersion: input.openssl ?? 'unbekannt',
    hybridTlsDefault: nodeOk && opensslOk,
    warnings,
  };
}

/** Bewertet die laufende Laufzeit und schreibt das Ergebnis ins Log. Wirft nie. */
export function logTlsPosture(
  logger: Pick<Console, 'info' | 'warn'> = console,
  versions: NodeJS.ProcessVersions = process.versions,
): TlsPosture {
  const posture = evaluateTlsPosture({ node: versions.node, openssl: versions.openssl });
  const details = {
    node: posture.nodeVersion,
    openssl: posture.opensslVersion,
    hybridTlsDefault: posture.hybridTlsDefault,
  };
  if (posture.warnings.length === 0) {
    logger.info('[PQ] Laufzeit unterstützt hybriden TLS-Schlüsselaustausch', details);
  } else {
    for (const warning of posture.warnings) logger.warn(`[PQ] ${warning}`);
    logger.info('[PQ] Laufzeit-Details', details);
  }
  return posture;
}
