import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  FileSpreadsheet,
  Link2,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import type { AuditLogEntry, AuditVerificationResult } from '@cloner/shared';
import { api } from '../api/client';
import '../styles/forge.css';
import '../styles/enterprise.css';

export interface AuditTrailViewProps {
  onToast: (message: string, isError?: boolean) => void;
}

const SOURCE_FILTERS: Array<{
  id: 'all' | AuditLogEntry['appSource'];
  label: string;
}> = [
  { id: 'all', label: 'All Sources' },
  { id: 'capture', label: 'Capture' },
  { id: 'workforce', label: 'Workforce' },
  { id: 'runtime', label: 'Runtime' },
  { id: 'admin', label: 'Admin' },
];

function outcomeTagClass(outcome: AuditLogEntry['outcome']): string {
  switch (outcome) {
    case 'success':
      return 'tag-ready';
    case 'blocked':
    case 'rejected':
      return 'tag-signal';
    case 'warning':
      return 'tag-amber';
  }
}

function sourceTagClass(source: AuditLogEntry['appSource']): string {
  switch (source) {
    case 'capture':
      return 'tag-signal';
    case 'workforce':
      return 'tag-slate';
    case 'runtime':
      return 'tag-ready';
    case 'admin':
      return 'tag-amber';
  }
}

function escapeCsvCell(value: unknown): string {
  const str = String(value ?? '');
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function AuditTrailView({ onToast }: AuditTrailViewProps) {
  const [entries, setEntries] = useState<AuditLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verification, setVerification] =
    useState<AuditVerificationResult | null>(null);

  const [sourceFilter, setSourceFilter] = useState<
    'all' | AuditLogEntry['appSource']
  >('all');
  const [searchQuery, setSearchQuery] = useState('');

  const loadAuditLogs = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setLoadError(null);
      try {
        const list = await api.listAuditLogs(250);
        setEntries(list);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Failed to load audit ledger';
        setLoadError(msg);
        onToast(msg, true);
      } finally {
        setLoading(false);
      }
    },
    [onToast]
  );

  useEffect(() => {
    let cancelled = false;
    async function init() {
      setLoadError(null);
      try {
        const list = await api.listAuditLogs(250);
        if (!cancelled) setEntries(list);
      } catch (err) {
        if (!cancelled) {
          const msg =
            err instanceof Error ? err.message : 'Failed to load audit ledger';
          setLoadError(msg);
          onToast(msg, true);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, [onToast]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (sourceFilter !== 'all' && entry.appSource !== sourceFilter) {
        return false;
      }
      if (!q) return true;
      return (
        entry.actorName.toLowerCase().includes(q) ||
        entry.actorRole.toLowerCase().includes(q) ||
        entry.action.toLowerCase().includes(q) ||
        entry.summary.toLowerCase().includes(q) ||
        entry.resourceId.toLowerCase().includes(q) ||
        entry.entryHash.toLowerCase().includes(q)
      );
    });
  }, [entries, sourceFilter, searchQuery]);

  async function handleVerifyChain() {
    setVerifying(true);
    try {
      const res = await api.verifyAuditChain();
      setVerification(res);
      if (res.valid) {
        onToast(
          `SHA-256 hash chain intact — ${res.checkedEntries}/${res.totalEntries} entries verified.`
        );
      } else {
        onToast(
          `Tamper alert! Hash chain mismatch detected at sequence #${res.brokenAtSeq}.`,
          true
        );
      }
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to verify hash chain',
        true
      );
    } finally {
      setVerifying(false);
    }
  }

  function triggerDownload(content: string, filename: string, mime: string) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    onToast(`Exported ${filename}`);
  }

  function handleExportSiemJson() {
    const payload = {
      schema: 'echoform.siem.audit.v1',
      exportedAt: new Date().toISOString(),
      verification: verification ?? undefined,
      entryCount: filteredEntries.length,
      entries: filteredEntries,
    };
    const stamp = new Date().toISOString().slice(0, 10);
    triggerDownload(
      JSON.stringify(payload, null, 2),
      `echoform-siem-audit-${stamp}.json`,
      'application/json'
    );
  }

  function handleExportCsv() {
    const headers = [
      'seq',
      'timestamp',
      'actorName',
      'actorRole',
      'appSource',
      'action',
      'resourceType',
      'resourceId',
      'outcome',
      'summary',
      'prevHash',
      'entryHash',
    ];
    const rows = filteredEntries.map((e) =>
      [
        e.seq,
        e.timestamp,
        e.actorName,
        e.actorRole,
        e.appSource,
        e.action,
        e.resourceType,
        e.resourceId,
        e.outcome,
        e.summary,
        e.prevHash,
        e.entryHash,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
    const stamp = new Date().toISOString().slice(0, 10);
    triggerDownload(
      [headers.join(','), ...rows].join('\n'),
      `echoform-audit-ledger-${stamp}.csv`,
      'text/csv'
    );
  }

  async function handleCopyHash(hash: string) {
    try {
      await navigator.clipboard.writeText(hash);
      onToast(`Copied SHA-256 hash ${hash.slice(0, 16)}…`);
    } catch {
      onToast('Clipboard access failed.', true);
    }
  }

  return (
    <div className="forge-stage">
      <div className="stage-intro">
        <div className="stage-intro-copy">
          <span className="stage-eyebrow">
            Echoform Workforce · Tamper-Evident Ledger
          </span>
          <h1 className="stage-heading">
            Immutable Hash-Chained Audit Trail
          </h1>
          <p className="stage-description">
            Append-only SHA-256 cryptographic ledger linking every Capture
            handoff, Agent synthesis, Policy update, Maker-Checker decision, and
            Live Bank system mutation for SOC 2 / SOX / internal audit review.
          </p>
        </div>

        <div className="stage-actions">
          <button
            id="btn-verify-audit-chain"
            type="button"
            className="btn btn-ready"
            disabled={verifying}
            onClick={() => void handleVerifyChain()}
          >
            {verifying ? (
              <span className="spinner" />
            ) : (
              <ShieldCheck size={15} />
            )}
            Verify Hash Chain Integrity
          </button>
          <button
            id="btn-export-audit-json"
            type="button"
            className="btn btn-sm"
            onClick={handleExportSiemJson}
            disabled={filteredEntries.length === 0}
          >
            <Download size={13} />
            Export SIEM JSON
          </button>
          <button
            id="btn-export-audit-csv"
            type="button"
            className="btn btn-sm"
            onClick={handleExportCsv}
            disabled={filteredEntries.length === 0}
          >
            <FileSpreadsheet size={13} />
            Export CSV
          </button>
          <button
            id="btn-refresh-audit-trail"
            type="button"
            className="btn btn-sm"
            onClick={() => void loadAuditLogs(true)}
          >
            <RefreshCw size={13} />
            Refresh
          </button>
        </div>
      </div>

      {/* Cryptographic Chain Verification Banner */}
      {verification && (
        <div
          className={`ent-banner ${
            verification.valid ? 'is-ready' : 'is-signal'
          }`}
          role="status"
        >
          <div className="ent-banner-copy">
            {verification.valid ? (
              <CheckCircle2
                size={20}
                color="var(--accent-ready)"
                style={{ flexShrink: 0, marginTop: 1 }}
              />
            ) : (
              <AlertTriangle
                size={20}
                color="var(--accent-signal)"
                style={{ flexShrink: 0, marginTop: 1 }}
              />
            )}
            <div>
              <div className="ent-banner-title">
                {verification.valid
                  ? `VERIFIED · SHA-256 INTACT (${verification.checkedEntries}/${verification.totalEntries} entries verified)`
                  : `INTEGRITY FAILURE — Chain Broken at Sequence #${verification.brokenAtSeq}`}
              </div>
              <div className="ent-banner-desc mono">
                Head Hash: {verification.headHash} · Verified at{' '}
                {new Date(verification.verifiedAt).toLocaleTimeString()}
              </div>
            </div>
          </div>
          <span
            className={`tag mono ${
              verification.valid ? 'tag-ready' : 'tag-signal'
            }`}
          >
            {verification.valid ? 'CHAIN VALID' : 'TAMPER DETECTED'}
          </span>
        </div>
      )}

      {/* Filter Toolbar */}
      <div className="library-toolbar">
        <div className="search-box">
          <Search size={15} className="search-box-icon" />
          <input
            id="audit-search-input"
            type="search"
            className="input"
            placeholder="Search actor, action, resource ID, summary, or hash…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        <div
          className="filter-pills"
          role="group"
          aria-label="Filter audit entries by source"
        >
          {SOURCE_FILTERS.map((f) => (
            <button
              key={f.id}
              id={`audit-filter-${f.id}`}
              type="button"
              className={`filter-pill ${
                sourceFilter === f.id ? 'is-active' : ''
              }`}
              onClick={() => setSourceFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* Audit Table */}
      {loading ? (
        <div className="panel">
          <div className="empty-state">
            <span className="spinner" />
            <h3>Loading immutable audit ledger…</h3>
          </div>
        </div>
      ) : loadError && entries.length === 0 ? (
        <div className="panel" role="alert">
          <div className="empty-state">
            <ShieldAlert size={26} />
            <h3>Unable to load audit ledger</h3>
            <p>{loadError}</p>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void loadAuditLogs(false)}
            >
              Retry
            </button>
          </div>
        </div>
      ) : filteredEntries.length === 0 ? (
        <div className="panel">
          <div className="empty-state">
            <Link2 size={26} />
            <h3>No audit entries match your filter</h3>
            <p>
              Actions across Echoform Capture, Workforce, Admin, and Runtime are
              automatically appended and SHA-256 hash-chained here.
            </p>
          </div>
        </div>
      ) : (
        <div className="audit-table-wrap">
          <table className="audit-table">
            <thead>
              <tr>
                <th>Seq</th>
                <th>Timestamp</th>
                <th>Actor & Role</th>
                <th>Source</th>
                <th>Action</th>
                <th>Summary</th>
                <th>Outcome</th>
                <th>SHA-256 Hash Chain</th>
              </tr>
            </thead>
            <tbody>
              {filteredEntries.map((entry) => (
                <tr key={entry.id}>
                  <td className="mono" style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>
                    #{entry.seq}
                  </td>
                  <td
                    className="mono"
                    style={{
                      fontSize: '0.7rem',
                      color: 'var(--ink-muted)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {new Date(entry.timestamp).toLocaleString()}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <div style={{ fontWeight: 600 }}>{entry.actorName}</div>
                    <span className="tag mono" style={{ marginTop: 3 }}>
                      {entry.actorRole}
                    </span>
                  </td>
                  <td>
                    <span className={`tag ${sourceTagClass(entry.appSource)}`}>
                      {entry.appSource}
                    </span>
                  </td>
                  <td>
                    <div className="mono" style={{ fontWeight: 600, fontSize: '0.72rem' }}>
                      {entry.action}
                    </div>
                    <div
                      className="mono"
                      style={{ fontSize: '0.67rem', color: 'var(--ink-muted)' }}
                    >
                      {entry.resourceType}:{entry.resourceId.slice(0, 12)}
                    </div>
                  </td>
                  <td style={{ maxWidth: 340, lineHeight: 1.45 }}>
                    {entry.summary}
                  </td>
                  <td>
                    <span className={`tag ${outcomeTagClass(entry.outcome)}`}>
                      {entry.outcome}
                    </span>
                  </td>
                  <td>
                    <button
                      type="button"
                      className="hash-chain-pill"
                      title={`Prev: ${entry.prevHash}\nEntry: ${entry.entryHash}\nClick to copy entry hash`}
                      onClick={() => void handleCopyHash(entry.entryHash)}
                    >
                      <span>{entry.prevHash.slice(0, 7)}</span>
                      <span>→</span>
                      <strong style={{ color: 'var(--ink-primary)' }}>
                        {entry.entryHash.slice(0, 10)}
                      </strong>
                      <Copy size={10} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
