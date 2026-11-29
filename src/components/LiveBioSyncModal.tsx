import React, { useEffect, useState } from 'react';
import {
  Activity,
  Check,
  Code2,
  Copy,
  Download,
  Play,
  RefreshCw,
  Server,
  Square,
  Wifi,
  WifiOff,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import { useAppStore } from '../store';
import { authFetch } from '../lib/authSession';

interface LiveBioSyncModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const POLL_INTERVAL_OPTIONS = [
  { label: '5s (Real-time)', value: 5 },
  { label: '10s (Standard)', value: 10 },
  { label: '30s (Balanced)', value: 30 },
  { label: 'Manual Only', value: 0 }
];

function formatBridgeTime(val?: string | null): string {
  if (!val) return 'Never';
  const d = new Date(val.includes(' ') && !val.includes('T') ? val.replace(' ', 'T') : val);
  if (isNaN(d.getTime())) return String(val);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const LiveBioSyncModal: React.FC<LiveBioSyncModalProps> = ({ isOpen, onClose }) => {
  const {
    liveBridgeUrl,
    liveBridgeIntervalSec,
    liveBridgeRunning,
    liveBridgeIsSyncing,
    liveBridgeLastSyncedId,
    liveBridgeSessionSyncedCount,
    liveBridgeTotalSyncedCount,
    liveBridgeDevices,
    liveBridgeLastCheckAt,
    liveBridgeLastSyncAt,
    liveBridgeError,
    setLiveBridgeUrl,
    setLiveBridgeIntervalSec,
    startLiveBridgeSync,
    stopLiveBridgeSync,
    syncLiveBridgeNow,
    refreshBridgeDeviceStatus
  } = useAppStore();

  const [urlDraft, setUrlDraft] = useState(liveBridgeUrl);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [isRefreshingStatus, setIsRefreshingStatus] = useState(false);
  const [showPythonPanel, setShowPythonPanel] = useState(false);
  const [bridgeScriptContent, setBridgeScriptContent] = useState<string>('');
  const [isLoadingScript, setIsLoadingScript] = useState(false);
  const [copiedScript, setCopiedScript] = useState(false);

  useEffect(() => {
    setUrlDraft(liveBridgeUrl);
  }, [liveBridgeUrl]);

  useEffect(() => {
    if (!isOpen) return;
    setIsRefreshingStatus(true);
    refreshBridgeDeviceStatus()
      .catch(() => {})
      .finally(() => setIsRefreshingStatus(false));
  }, [isOpen]);

  const loadBridgeScript = async (): Promise<string> => {
    if (bridgeScriptContent) return bridgeScriptContent;
    setIsLoadingScript(true);
    try {
      const res = await authFetch('/api/zk/bridge-script');
      const data = await res.json();
      if (res.ok && data?.content) {
        setBridgeScriptContent(data.content);
        return data.content;
      }
      throw new Error(data?.error || 'Could not load zk_bridge.py');
    } finally {
      setIsLoadingScript(false);
    }
  };

  useEffect(() => {
    if (isOpen && showPythonPanel && !bridgeScriptContent) {
      loadBridgeScript().catch(() => {});
    }
  }, [isOpen, showPythonPanel]);

  if (!isOpen) return null;

  const handleSaveBridgeUrl = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setUrlError(null);
    try {
      await setLiveBridgeUrl(urlDraft);
      toast.success('Live Bridge API URL updated');
      setIsRefreshingStatus(true);
      await refreshBridgeDeviceStatus(urlDraft);
      setIsRefreshingStatus(false);
    } catch (err: any) {
      const msg = err?.message || 'Enter a valid http:// or https:// URL';
      setUrlError(msg);
      toast.error(msg);
    }
  };

  const handleToggleLiveSync = async () => {
    try {
      if (urlDraft.trim() && urlDraft.trim().replace(/\/+$/, '') !== liveBridgeUrl) {
        await setLiveBridgeUrl(urlDraft);
      }
      if (liveBridgeRunning) {
        await stopLiveBridgeSync();
        toast.info('Live Bio Sync paused');
      } else {
        await startLiveBridgeSync();
        toast.success(
          liveBridgeIntervalSec > 0
            ? `Live Bio Sync started (${liveBridgeIntervalSec}s polling)`
            : 'Live Bio Sync enabled (Manual trigger mode)'
        );
      }
    } catch (err: any) {
      toast.error(err?.message || 'Unable to update Live Bio Sync state');
    }
  };

  const handleSyncNow = async () => {
    try {
      if (urlDraft.trim() && urlDraft.trim().replace(/\/+$/, '') !== liveBridgeUrl) {
        await setLiveBridgeUrl(urlDraft);
      }
      await syncLiveBridgeNow(false);
    } catch (err: any) {
      toast.error(err?.message || 'Bridge sync failed');
    }
  };

  const handleRefreshDevices = async () => {
    setIsRefreshingStatus(true);
    try {
      if (urlDraft.trim() && urlDraft.trim().replace(/\/+$/, '') !== liveBridgeUrl) {
        await setLiveBridgeUrl(urlDraft);
      }
      await refreshBridgeDeviceStatus(urlDraft);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to check device health');
    } finally {
      setIsRefreshingStatus(false);
    }
  };

  const handleCopyScript = async () => {
    try {
      const text = await loadBridgeScript();
      await navigator.clipboard.writeText(text);
      setCopiedScript(true);
      toast.success('Copied zk_bridge.py to clipboard');
      window.setTimeout(() => setCopiedScript(false), 2000);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to copy zk_bridge.py');
    }
  };

  const handleDownloadScript = async () => {
    try {
      const text = await loadBridgeScript();
      const blob = new Blob([text], { type: 'text/x-python;charset=utf-8' });
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = 'zk_bridge.py';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(href);
      toast.success('Downloaded zk_bridge.py');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to download zk_bridge.py');
    }
  };

  const onlineCount = liveBridgeDevices.filter((d) => d.online).length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4 overflow-y-auto">
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xl max-w-4xl w-full my-6 overflow-hidden">
        {/* Modal Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 rounded-lg border border-emerald-200 dark:border-emerald-900/60">
              <Activity className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  Live Bio Sync — Python ZKTeco Bridge
                </h2>
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide ${
                    liveBridgeRunning
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                      : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      liveBridgeRunning ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'
                    }`}
                  />
                  {liveBridgeRunning ? 'Live Polling Active' : 'Paused'}
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Incremental attendance sync via <code className="font-mono text-[11px]">GET /api/attendance/new?after_id={liveBridgeLastSyncedId}</code> with deduplication on (SN, User ID, Timestamp).
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            aria-label="Close Live Bio Sync modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5 max-h-[80vh] overflow-y-auto">
          {/* Controls Bar */}
          <form onSubmit={handleSaveBridgeUrl} className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end bg-slate-50 dark:bg-slate-800/40 p-4 rounded-xl border border-slate-200 dark:border-slate-800">
            <div className="md:col-span-5 space-y-1">
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Bridge API URL
              </label>
              <div className="flex gap-1.5">
                <input
                  type="url"
                  value={urlDraft}
                  onChange={(e) => setUrlDraft(e.target.value)}
                  placeholder="http://localhost:8000"
                  className="flex-1 h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                />
                <button
                  type="submit"
                  className="px-3 h-9 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors cursor-pointer"
                >
                  Apply
                </button>
              </div>
              {urlError && <p className="text-[11px] text-rose-600">{urlError}</p>}
            </div>

            <div className="md:col-span-3 space-y-1">
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Polling Interval
              </label>
              <select
                value={liveBridgeIntervalSec}
                onChange={(e) => setLiveBridgeIntervalSec(Number(e.target.value))}
                className="w-full h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
              >
                {POLL_INTERVAL_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-4 flex items-center gap-2 justify-end">
              <button
                type="button"
                onClick={handleToggleLiveSync}
                className={`h-9 px-3.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                  liveBridgeRunning
                    ? 'bg-rose-600 hover:bg-rose-700 text-white'
                    : 'bg-emerald-600 hover:bg-emerald-700 text-white'
                }`}
              >
                {liveBridgeRunning ? <Square className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                {liveBridgeRunning ? 'Stop Live Sync' : 'Start Live Sync'}
              </button>

              <button
                type="button"
                onClick={handleSyncNow}
                disabled={liveBridgeIsSyncing}
                className="h-9 px-3.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${liveBridgeIsSyncing ? 'animate-spin' : ''}`} />
                {liveBridgeIsSyncing ? 'Syncing...' : 'Sync Now'}
              </button>
            </div>
          </form>

          {/* Live Feed Counters */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Total Synced Punches
              </span>
              <span className="mt-1 block text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                {liveBridgeTotalSyncedCount.toLocaleString()}
              </span>
            </div>

            <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
                New This Session
              </span>
              <span className="mt-1 block text-xl font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">
                +{liveBridgeSessionSyncedCount.toLocaleString()}
              </span>
            </div>

            <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Last Synced Cursor (ID)
              </span>
              <span className="mt-1 block text-xl font-bold font-mono text-indigo-600 dark:text-indigo-400 tabular-nums">
                #{liveBridgeLastSyncedId}
              </span>
            </div>

            <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Terminals Online
              </span>
              <span className="mt-1 block text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                {onlineCount} / {liveBridgeDevices.length}
              </span>
              <span className="text-[10px] text-slate-400 block mt-0.5 truncate">
                {liveBridgeLastSyncAt
                  ? `Last new punch: ${formatBridgeTime(liveBridgeLastSyncAt)}`
                  : liveBridgeLastCheckAt
                    ? `Checked: ${formatBridgeTime(liveBridgeLastCheckAt)}`
                    : 'Not polled yet'}
              </span>
            </div>
          </div>

          {liveBridgeError && (
            <div className="p-3 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300 text-xs flex items-center justify-between gap-3">
              <span>{liveBridgeError}</span>
              <button
                type="button"
                onClick={() => setShowPythonPanel(true)}
                className="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-semibold whitespace-nowrap cursor-pointer"
              >
                Setup zk_bridge.py
              </button>
            </div>
          )}

          {/* Device Health Status Table */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-4 py-3 bg-slate-50 dark:bg-slate-800/50 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Server className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100">
                  Biometric Terminal Health Status
                </h3>
              </div>
              <button
                type="button"
                onClick={handleRefreshDevices}
                disabled={isRefreshingStatus}
                className="text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3 h-3 ${isRefreshingStatus ? 'animate-spin' : ''}`} />
                Refresh Status
              </button>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 bg-white dark:bg-slate-900">
                    <th className="py-2.5 px-4">Device Name</th>
                    <th className="py-2.5 px-4">Serial Number (SN)</th>
                    <th className="py-2.5 px-4">IP Address</th>
                    <th className="py-2.5 px-4">Last Punch Timestamp</th>
                    <th className="py-2.5 px-4">Last Sync Time</th>
                    <th className="py-2.5 px-4 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  {liveBridgeDevices.map((dev) => (
                    <tr key={dev.sn} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/30">
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">{dev.device_name}</div>
                        <div className="text-[11px] text-slate-400">{dev.model}</div>
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                        {dev.sn}
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                        {dev.device_ip}:{dev.port || 4370}
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                        {formatBridgeTime(dev.last_punch_timestamp)}
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                        {formatBridgeTime(dev.last_sync_time)}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <span
                          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold ${
                            dev.online
                              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                              : 'bg-rose-100 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300'
                          }`}
                        >
                          {dev.online ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
                          {dev.online ? 'Online' : 'Offline'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Companion Python Sync Server (zk_bridge.py) */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/30 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100 flex items-center gap-2">
                  <Code2 className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                  Companion Local Python Sync Server (`zk_bridge.py`)
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Run on the office LAN PC with <code className="font-mono">pip install pyzk fastapi uvicorn</code> then <code className="font-mono">python zk_bridge.py</code>.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowPythonPanel((v) => !v)}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  {showPythonPanel ? 'Hide Script' : 'View Script'}
                </button>
                <button
                  type="button"
                  onClick={handleCopyScript}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5 cursor-pointer"
                >
                  {copiedScript ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedScript ? 'Copied' : 'Copy Code'}
                </button>
                <button
                  type="button"
                  onClick={handleDownloadScript}
                  className="px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download zk_bridge.py
                </button>
              </div>
            </div>

            {showPythonPanel && (
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-950 text-slate-100 p-3 max-h-72 overflow-auto">
                {isLoadingScript ? (
                  <p className="text-xs font-mono text-slate-400">Loading zk_bridge.py...</p>
                ) : (
                  <pre className="text-[11px] font-mono whitespace-pre leading-relaxed">
                    {bridgeScriptContent}
                  </pre>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
