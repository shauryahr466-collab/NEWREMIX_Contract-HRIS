import React, { useEffect, useState } from 'react';
import { Zap } from 'lucide-react';
import { authFetch } from '../lib/authSession';
import { cn } from '../lib/utils';

export function SqliteLatencyIndicator() {
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [status, setStatus] = useState<'optimal' | 'good' | 'elevated' | 'offline'>('optimal');

  useEffect(() => {
    let isMounted = true;
    const measureLatency = async () => {
      const start = performance.now();
      try {
        const res = await authFetch('/api/local/poll-digest');
        const end = performance.now();
        const duration = Math.round((end - start) * 10) / 10;
        if (!isMounted) return;
        if (res.ok) {
          setLatencyMs(duration);
          setStatus(duration <= 5 ? 'optimal' : duration <= 20 ? 'good' : 'elevated');
        } else {
          setStatus('offline');
        }
      } catch {
        if (!isMounted) return;
        setStatus('offline');
      }
    };

    measureLatency();
    const timer = setInterval(measureLatency, 15000);
    return () => {
      isMounted = false;
      clearInterval(timer);
    };
  }, []);

  return (
    <div
      className={cn(
        'hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-mono tabular-nums transition-colors',
        status === 'optimal'
          ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900'
          : status === 'good'
            ? 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-900'
            : status === 'elevated'
              ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900'
              : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400'
      )}
      title="SQLite Disk-Read Snapshot Latency"
    >
      <Zap className="w-3.5 h-3.5 shrink-0 text-current" />
      <span>{latencyMs !== null ? `${latencyMs}ms` : '—'}</span>
    </div>
  );
}
