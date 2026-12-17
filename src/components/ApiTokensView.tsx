import React, { useCallback, useEffect, useState } from 'react';
import { useApp } from '../context/AppContext';
import { KeyRound, Copy, Check, Plus, Trash2, AlertTriangle, Plug } from 'lucide-react';

type ApiTokenStatus = 'ACTIVE' | 'EXPIRED' | 'REVOKED';

interface ApiTokenView {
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

const EXPIRY_OPTIONS = [30, 90, 365] as const;

async function readError(res: Response, fallback: string): Promise<string> {
  try {
    const body = await res.json();
    return typeof body?.error === 'string' ? body.error : fallback;
  } catch {
    return fallback;
  }
}

export const ApiTokensView: React.FC = () => {
  const { t, currentUser, language } = useApp();
  const isSuperAdmin = currentUser?.role === 'SUPERADMIN' || currentUser?.id === 'u-1';
  const isAdmin = isSuperAdmin || currentUser?.role === 'ADMIN';

  const [tokens, setTokens] = useState<ApiTokenView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const [name, setName] = useState('');
  const [expiresInDays, setExpiresInDays] = useState<number>(90);
  const [creating, setCreating] = useState(false);
  const [plainToken, setPlainToken] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const mcpUrl = `${window.location.origin}/mcp`;
  const headerExample = 'Authorization: Bearer iat_…';
  const locale = language === 'en' ? 'en-GB' : 'de-DE';
  const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : t.apiTokNever);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/api-tokens${showAll ? '?all=true' : ''}`);
      if (!res.ok) throw new Error(await readError(res, t.apiTokLoadError));
      setTokens(await res.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : t.apiTokLoadError);
    } finally {
      setLoading(false);
    }
  }, [showAll, t.apiTokLoadError]);

  useEffect(() => {
    load();
  }, [load]);

  const copy = (text: string, key: string) => {
    navigator.clipboard?.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(prev => (prev === key ? null : prev)), 2000);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError(t.apiTokNameRequired);
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const res = await fetch('/api/api-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), expiresInDays })
      });
      if (!res.ok) throw new Error(await readError(res, t.apiTokCreateError));
      const body = await res.json();
      setPlainToken(body.token);
      setName('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : t.apiTokCreateError);
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (token: ApiTokenView) => {
    if (!window.confirm(t.apiTokRevokeConfirm)) return;
    setError(null);
    try {
      const res = await fetch(`/api/api-tokens/${encodeURIComponent(token.id)}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(await readError(res, t.apiTokRevokeError));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : t.apiTokRevokeError);
    }
  };

  const statusBadge = (status: ApiTokenStatus) => {
    const map: Record<ApiTokenStatus, { label: string; cls: string }> = {
      ACTIVE: { label: t.apiTokStatusActive, cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
      EXPIRED: { label: t.apiTokStatusExpired, cls: 'bg-amber-50 text-amber-700 border-amber-200' },
      REVOKED: { label: t.apiTokStatusRevoked, cls: 'bg-slate-100 text-slate-600 border-slate-200' }
    };
    const { label, cls } = map[status];
    return <span className={`inline-flex px-2 py-0.5 rounded-full border text-[11px] font-semibold ${cls}`}>{label}</span>;
  };

  return (
    <div className="space-y-6">
      <div className="flex items-start gap-3">
        <div className="p-2.5 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-100">
          <KeyRound className="w-5 h-5" />
        </div>
        <div>
          <h2 className="text-xl font-bold text-slate-900">{t.apiTokTitle}</h2>
          <p className="text-sm text-slate-600 mt-1 max-w-3xl">{t.apiTokIntro}</p>
        </div>
      </div>

      {/* MCP-Verbindungshinweis */}
      <div className="bg-slate-900 text-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-white">
          <Plug className="w-4 h-4 text-emerald-400" /> {t.apiTokTransportHint}
        </div>
        {[
          { key: 'url', label: t.apiTokMcpUrl, value: mcpUrl },
          { key: 'header', label: t.apiTokHeader, value: headerExample }
        ].map(row => (
          <div key={row.key} className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-3">
            <span className="text-xs uppercase tracking-wide text-slate-400 w-32 shrink-0">{row.label}</span>
            <code className="flex-1 font-mono text-xs bg-slate-800 rounded px-2 py-1.5 break-all">{row.value}</code>
            <button
              type="button"
              onClick={() => copy(row.value, row.key)}
              className="self-start sm:self-auto inline-flex items-center gap-1 text-xs px-2 py-1 rounded bg-slate-700 hover:bg-slate-600"
            >
              {copied === row.key ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              {copied === row.key ? t.apiTokCopied : t.apiTokCopy}
            </button>
          </div>
        ))}
      </div>

      {error && (
        <div className="flex items-center gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}

      {/* Einmalige Anzeige des Klartext-Tokens */}
      {plainToken && (
        <div className="bg-amber-50 border border-amber-300 rounded-xl p-4 space-y-3">
          <div className="flex items-start gap-2 text-sm text-amber-900 font-medium">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> {t.apiTokOnceWarning}
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <code className="flex-1 font-mono text-xs bg-white border border-amber-200 rounded px-2 py-2 break-all select-all">{plainToken}</code>
            <button
              type="button"
              onClick={() => copy(plainToken, 'plain')}
              className="inline-flex items-center justify-center gap-1 text-sm px-3 py-2 rounded-lg bg-emerald-600 text-white hover:bg-emerald-700"
            >
              {copied === 'plain' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              {copied === 'plain' ? t.apiTokCopied : t.apiTokCopy}
            </button>
          </div>
          <button type="button" onClick={() => setPlainToken(null)} className="text-sm text-amber-900 underline">
            {t.apiTokDone}
          </button>
        </div>
      )}

      {/* Token erstellen */}
      <form onSubmit={handleCreate} className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <h3 className="text-sm font-semibold text-slate-800">{t.apiTokCreateTitle}</h3>
        <div className="flex flex-col md:flex-row gap-3 md:items-end">
          <label className="flex-1 text-xs text-slate-600 space-y-1">
            <span>{t.apiTokName}</span>
            <input
              type="text"
              value={name}
              maxLength={80}
              onChange={e => setName(e.target.value)}
              placeholder={t.apiTokNamePlaceholder}
              className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </label>
          <label className="text-xs text-slate-600 space-y-1">
            <span>{t.apiTokExpiry}</span>
            <select
              value={expiresInDays}
              onChange={e => setExpiresInDays(Number(e.target.value))}
              className="w-full md:w-40 border border-slate-300 rounded-lg px-3 py-2 text-sm text-slate-900 bg-white"
            >
              {EXPIRY_OPTIONS.map(d => (
                <option key={d} value={d}>{d} {t.apiTokDays}</option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            disabled={creating}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 disabled:opacity-60"
          >
            <Plus className="w-4 h-4" /> {creating ? t.apiTokCreating : t.apiTokCreate}
          </button>
        </div>
      </form>

      {/* Token-Liste */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 py-3 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-800">{t.apiTokListTitle}</h3>
          {isAdmin && (
            <label className="inline-flex items-center gap-2 text-xs text-slate-600">
              <input type="checkbox" checked={showAll} onChange={e => setShowAll(e.target.checked)} />
              {t.apiTokShowAll}
            </label>
          )}
        </div>
        {loading ? (
          <div className="p-4 text-sm text-slate-500">…</div>
        ) : tokens.length === 0 ? (
          <div className="p-4 text-sm text-slate-500">{t.apiTokEmpty}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wide">
                <tr>
                  <th className="text-left px-4 py-2">{t.apiTokColName}</th>
                  {showAll && <th className="text-left px-4 py-2">{t.apiTokColUser}</th>}
                  <th className="text-left px-4 py-2">{t.apiTokColPrefix}</th>
                  <th className="text-left px-4 py-2">{t.apiTokColCreated}</th>
                  <th className="text-left px-4 py-2">{t.apiTokColExpires}</th>
                  <th className="text-left px-4 py-2">{t.apiTokColLastUsed}</th>
                  <th className="text-left px-4 py-2">{t.apiTokColStatus}</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {tokens.map(tok => (
                  <tr key={tok.id} className="text-slate-700">
                    <td className="px-4 py-2 font-medium text-slate-900">{tok.name}</td>
                    {showAll && <td className="px-4 py-2">{tok.userName || tok.userId}</td>}
                    <td className="px-4 py-2 font-mono text-xs">{tok.prefix}…</td>
                    <td className="px-4 py-2 whitespace-nowrap">{fmt(tok.createdAt)}</td>
                    <td className="px-4 py-2 whitespace-nowrap">{fmt(tok.expiresAt)}</td>
                    <td className="px-4 py-2 whitespace-nowrap">{fmt(tok.lastUsedAt)}</td>
                    <td className="px-4 py-2">{statusBadge(tok.status)}</td>
                    <td className="px-4 py-2 text-right">
                      {tok.status === 'ACTIVE' && (
                        <button
                          type="button"
                          onClick={() => handleRevoke(tok)}
                          className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded border border-red-200 text-red-700 hover:bg-red-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> {t.apiTokRevoke}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
