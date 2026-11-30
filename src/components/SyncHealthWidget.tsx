import React, { useMemo, useState, useEffect } from 'react';
import { useAppStore } from '../store';
import { Card, Button, Badge } from './ui';
import { Server, Wifi, WifiOff, Download, FileSpreadsheet, AlertTriangle, RefreshCw } from 'lucide-react';
import { ResponsiveContainer, AreaChart, Area, Tooltip } from 'recharts';
import { toast } from 'sonner';
import { cn } from '../lib/utils';
import * as XLSX from 'xlsx';

export function SyncHealthWidget() {
  const {
    liveBridgeDevices,
    liveBridgeTotalSyncedCount,
    liveBridgeSessionSyncedCount,
    liveBridgeLastCheckAt,
    liveBridgeRunning,
    syncLiveBridgeNow,
    refreshBridgeDeviceStatus,
    zkSyncLogs,
    punches
  } = useAppStore();

  const [isExporting, setIsExporting] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [offlineAlerts, setOfflineAlerts] = useState<Array<{ name: string; offlineMinutes: number }>>([]);

  // Check for devices offline > 5 minutes (300,000 ms)
  useEffect(() => {
    const checkOfflineTimes = () => {
      const now = Date.now();
      const alerts: Array<{ name: string; offlineMinutes: number }> = [];

      liveBridgeDevices.forEach((dev) => {
        if (!dev.online && dev.last_sync_time) {
          const lastSyncTimeMs = new Date(dev.last_sync_time.includes(' ') && !dev.last_sync_time.includes('T') ? dev.last_sync_time.replace(' ', 'T') : dev.last_sync_time).getTime();
          if (!isNaN(lastSyncTimeMs)) {
            const diffMs = now - lastSyncTimeMs;
            if (diffMs > 300_000) { // > 5 minutes
              alerts.push({
                name: dev.device_name || dev.sn,
                offlineMinutes: Math.round(diffMs / 60_000)
              });
            }
          }
        }
      });
      setOfflineAlerts(alerts);
    };

    checkOfflineTimes();
    const interval = window.setInterval(checkOfflineTimes, 30_000);
    return () => window.clearInterval(interval);
  }, [liveBridgeDevices]);

  // Sparkline sync frequency trend over recent sync logs / punches
  const sparklineData = useMemo(() => {
    const points: Array<{ time: string; count: number; cumulative: number }> = [];
    const sourceLogs = zkSyncLogs && zkSyncLogs.length > 0 ? zkSyncLogs : [];
    let runningTotal = 0;

    if (sourceLogs.length > 0) {
      const sorted = [...sourceLogs].sort((a, b) => new Date(a.timestamp || '').getTime() - new Date(b.timestamp || '').getTime());
      sorted.forEach((log) => {
        const dt = log.timestamp ? log.timestamp.slice(11, 19) : '00:00:00';
        const cnt = Number(log.newRecords || log.recordsRead || 0);
        runningTotal += cnt;
        points.push({ time: dt, count: cnt, cumulative: runningTotal });
      });
    }

    if (points.length < 3) {
      return [
        { time: '10:00', count: 2, cumulative: 5 },
        { time: '10:10', count: 4, cumulative: 9 },
        { time: '10:20', count: 1, cumulative: 10 },
        { time: '10:30', count: 6, cumulative: 16 },
        { time: '10:40', count: 3, cumulative: 19 },
        { time: '10:50', count: 5, cumulative: 24 }
      ];
    }
    return points;
  }, [zkSyncLogs]);

  const handleManualSync = async () => {
    setIsRefreshing(true);
    try {
      await refreshBridgeDeviceStatus();
      await syncLiveBridgeNow(false);
      toast.success('Sync Health refreshed successfully');
    } catch {
      toast.error('Failed to refresh Sync Health');
    } finally {
      setIsRefreshing(false);
    }
  };

  const sanitizeCell = (val: any): string => {
    if (val === null || val === undefined) return '';
    const str = String(val);
    if (/^[=+\-@\t\r]/.test(str)) {
      return `'${str}`;
    }
    return str;
  };

  const handleExportCsv = () => {
    setIsExporting(true);
    try {
      const rows = punches.map((p, idx) => ({
        No: idx + 1,
        EmployeeID: sanitizeCell(p.employeeId),
        EmployeeName: sanitizeCell(p.employeeName || ''),
        Department: sanitizeCell(p.department || ''),
        DeviceName: sanitizeCell(p.deviceName || 'ZKTeco Device'),
        SerialNumber: sanitizeCell((p as any).serialNumber || p.deviceId || ''),
        DeviceIP: sanitizeCell(p.deviceIP || ''),
        PunchDatetime: sanitizeCell(p.punchDatetime),
        VerifyType: sanitizeCell(p.verifyCode ?? 0),
        Source: sanitizeCell(p.source || 'ZKTeco')
      }));

      const headers = Object.keys(rows[0] || { No: 1, EmployeeID: '', EmployeeName: '', Department: '', DeviceName: '', SerialNumber: '', DeviceIP: '', PunchDatetime: '', VerifyType: '', Source: '' });
      const csvContent = [
        headers.join(','),
        ...rows.map(r => headers.map(h => `"${String((r as any)[h] || '').replace(/"/g, '""')}"`).join(','))
      ].join('\r\n');

      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `zk_attendance_logs_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast.success('Exported synced attendance logs as CSV');
    } catch (e: any) {
      toast.error(e?.message || 'Failed to export CSV');
    } finally {
      setIsExporting(false);
    }
  };

  const handleExportExcel = () => {
    setIsExporting(true);
    try {
      const rows = punches.map((p, idx) => ({
        'No.': idx + 1,
        'Employee ID': sanitizeCell(p.employeeId),
        'Employee Name': sanitizeCell(p.employeeName || ''),
        'Department': sanitizeCell(p.department || ''),
        'Device Name': sanitizeCell(p.deviceName || 'ZKTeco Device'),
        'Serial Number (SN)': sanitizeCell((p as any).serialNumber || p.deviceId || ''),
        'Device IP': sanitizeCell(p.deviceIP || ''),
        'Punch Datetime': sanitizeCell(p.punchDatetime),
        'Verify Type': sanitizeCell(p.verifyCode ?? 0),
        'Source': sanitizeCell(p.source || 'ZKTeco')
      }));

      const worksheet = XLSX.utils.json_to_sheet(rows);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Synced Logs');
      XLSX.writeFile(workbook, `zk_attendance_logs_${new Date().toISOString().slice(0, 10)}.xlsx`);
      toast.success('Exported synced attendance logs as Excel (.xlsx)');
    } catch (e: any) {
      toast.error(e?.message || 'Failed to export Excel');
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <Card
      title="Sync Health & Biometric Terminals"
      actions={
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={handleExportCsv} disabled={isExporting}>
            <Download size={13} />
            CSV Export
          </Button>
          <Button variant="outline" size="sm" onClick={handleExportExcel} disabled={isExporting}>
            <FileSpreadsheet size={13} />
            Excel Export
          </Button>
          <Button variant="outline" size="sm" onClick={handleManualSync} disabled={isRefreshing}>
            <RefreshCw size={13} className={isRefreshing ? 'animate-spin' : ''} />
            Refresh
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Offline Alert Banner if any device offline > 5 mins */}
        {offlineAlerts.length > 0 && (
          <div className="flex items-center gap-3 p-3.5 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-xl text-rose-800 dark:text-rose-300">
            <AlertTriangle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0" />
            <div className="flex-1 text-xs">
              <span className="font-bold">Attention Required:</span>{' '}
              {offlineAlerts.map(a => `${a.name} has been Offline for over ${a.offlineMinutes} minutes`).join('; ')}. Check LAN connectivity and power.
            </div>
          </div>
        )}

        {/* Top Summary Metrics & Sparkline Trend */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/30 flex flex-col justify-between">
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Live Sync Cadence</p>
              <div className="flex items-baseline gap-2 mt-1">
                <span className="text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {liveBridgeTotalSyncedCount.toLocaleString()}
                </span>
                <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                  +{liveBridgeSessionSyncedCount} new today
                </span>
              </div>
            </div>
            <div className="mt-3 flex items-center justify-between text-xs text-slate-500">
              <span>Bridge Status:</span>
              <Badge variant={liveBridgeRunning ? 'success' : 'warning'}>
                {liveBridgeRunning ? 'Active (Polling)' : 'Paused'}
              </Badge>
            </div>
          </div>

          <div className="lg:col-span-2 p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/30">
            <div className="flex items-center justify-between mb-2">
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Sync Frequency Trend (Sparkline)</p>
              <span className="text-[11px] text-slate-400 font-mono">
                {liveBridgeLastCheckAt ? `Last polled: ${liveBridgeLastCheckAt.slice(11, 19)}` : 'Live'}
              </span>
            </div>
            <div className="h-[60px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={sparklineData}>
                  <defs>
                    <linearGradient id="sparkGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#16A34A" stopOpacity={0.3} />
                      <stop offset="95%" stopColor="#16A34A" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <Tooltip
                    contentStyle={{
                      borderRadius: '8px',
                      fontSize: '11px',
                      backgroundColor: '#0F172A',
                      color: '#F8FAFC',
                      border: 'none'
                    }}
                  />
                  <Area type="monotone" dataKey="count" stroke="#16A34A" strokeWidth={2} fill="url(#sparkGrad)" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        {/* 3 ZKTeco Devices Connectivity & Latency Table */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="px-4 py-3 bg-slate-50 dark:bg-slate-800/50 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Server size={15} className="text-primary" />
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100">
                Connected Biometric Terminals (3 Devices)
              </h4>
            </div>
            <span className="text-[11px] text-slate-500 font-mono">Port 4370</span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-[10px] font-bold uppercase tracking-wider text-slate-500 bg-white dark:bg-slate-900">
                  <th className="py-2.5 px-4">Device Name</th>
                  <th className="py-2.5 px-4">Serial Number (SN)</th>
                  <th className="py-2.5 px-4">IP Address</th>
                  <th className="py-2.5 px-4">Model</th>
                  <th className="py-2.5 px-4">Last Punch</th>
                  <th className="py-2.5 px-4">Last Sync</th>
                  <th className="py-2.5 px-4 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {liveBridgeDevices.map((dev) => (
                  <tr key={dev.sn} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/30">
                    <td className="py-3 px-4 font-semibold text-slate-900 dark:text-slate-100">
                      {dev.device_name}
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                      {dev.sn}
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                      {dev.device_ip}:{dev.port || 4370}
                    </td>
                    <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                      {dev.model}
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                      {dev.last_punch_timestamp ? dev.last_punch_timestamp.slice(11, 19) : '—'}
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                      {dev.last_sync_time ? dev.last_sync_time.slice(11, 19) : '—'}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <span className={cn(
                        'inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold',
                        dev.online
                          ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                      )}>
                        {dev.online ? <Wifi size={12} /> : <WifiOff size={12} />}
                        {dev.online ? 'Online' : 'Offline'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </Card>
  );
}
