import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  evaluateTlsPosture,
  logTlsPosture,
  parseVersion,
  versionAtLeast,
  MIN_NODE_VERSION,
} from '../../server/tlsPosture.js';

const root = path.resolve(__dirname, '../..');

describe('Post-Quanten-Lagebild der Laufzeit (PQ-004)', () => {
  it('liest Versionen mit Präfix und Suffix', () => {
    expect(parseVersion('v20.20.2')).toEqual([20, 20, 2]);
    expect(parseVersion('3.0.13+quic')).toEqual([3, 0, 13]);
    expect(parseVersion('3.5')).toEqual([3, 5, 0]);
    expect(parseVersion('')).toBeNull();
    expect(parseVersion(undefined)).toBeNull();
    expect(parseVersion('abc')).toBeNull();
  });

  it('vergleicht Versionen numerisch statt als Text', () => {
    expect(versionAtLeast('22.20.0', '22.20.0')).toBe(true);
    expect(versionAtLeast('22.9.0', '22.20.0')).toBe(false);
    expect(versionAtLeast('22.100.0', '22.20.0')).toBe(true);
    expect(versionAtLeast('24.0.0', '22.20.0')).toBe(true);
    expect(versionAtLeast(undefined, '3.5.0')).toBe(false);
  });

  it('Node 20 mit OpenSSL 3.0 (heutiger Server) → Warnungen, kein hybrides TLS', () => {
    const p = evaluateTlsPosture({ node: '20.20.2', openssl: '3.0.13+quic' });
    expect(p.hybridTlsDefault).toBe(false);
    expect(p.warnings).toHaveLength(2);
    expect(p.warnings.join(' ')).toContain('X25519MLKEM768');
  });

  it('Node 22.20 mit OpenSSL 3.5.2 → hybrides TLS, keine Warnung', () => {
    const p = evaluateTlsPosture({ node: '22.20.0', openssl: '3.5.2' });
    expect(p.hybridTlsDefault).toBe(true);
    expect(p.warnings).toEqual([]);
  });

  it('Node 24 mit OpenSSL 3.5 → hybrides TLS', () => {
    expect(evaluateTlsPosture({ node: 'v24.11.1', openssl: '3.5.4' }).hybridTlsDefault).toBe(true);
  });

  it('fehlende OpenSSL-Angabe gilt als nicht ausreichend', () => {
    const p = evaluateTlsPosture({ node: '22.20.0' });
    expect(p.hybridTlsDefault).toBe(false);
    expect(p.opensslVersion).toBe('unbekannt');
  });

  it('logTlsPosture schreibt nur ins Log und wirft nicht', () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const old = logTlsPosture(logger, { node: '20.20.2', openssl: '3.0.13' } as NodeJS.ProcessVersions);
    expect(old.hybridTlsDefault).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(2);

    const ok = { info: vi.fn(), warn: vi.fn() };
    logTlsPosture(ok, { node: '22.20.0', openssl: '3.5.2' } as NodeJS.ProcessVersions);
    expect(ok.warn).not.toHaveBeenCalled();
    expect(ok.info).toHaveBeenCalledTimes(1);
  });

  it('package.json und .nvmrc legen Node >= 22.20 fest', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.engines?.node).toBe(`>=${MIN_NODE_VERSION}`);
    expect(readFileSync(path.join(root, '.nvmrc'), 'utf8').trim()).toBe('22');
  });
});
