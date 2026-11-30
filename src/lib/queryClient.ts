import { fetchLocalTable, fetchLocalBootstrap, fetchLocalPollDigest, fetchSystemHealth } from './localClient';
import React from 'react';

interface CacheEntry<T = any> {
  data: T;
  timestamp: number;
  staleTime: number;
}

class SimpleQueryClient {
  private cache = new Map<string, CacheEntry>();

  async ensureQueryData<T>(options: { queryKey: any[]; queryFn: () => Promise<T>; staleTime?: number }): Promise<T> {
    const key = JSON.stringify(options.queryKey);
    const now = Date.now();
    const entry = this.cache.get(key);
    const staleTime = options.staleTime ?? 5 * 60 * 1000;

    if (entry && (now - entry.timestamp) < staleTime) {
      return entry.data;
    }

    try {
      const data = await options.queryFn();
      this.cache.set(key, { data, timestamp: now, staleTime });
      return data;
    } catch (err) {
      if (entry) return entry.data;
      throw err;
    }
  }

  invalidateQueries(filters: { queryKey: any[] }) {
    const prefix = JSON.stringify(filters.queryKey).slice(0, -1);
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  clear() {
    this.cache.clear();
  }
}

export const queryClient = new SimpleQueryClient();

export function QueryClientProvider({ children }: { children: React.ReactNode; client?: any }) {
  return React.createElement(React.Fragment, null, children);
}

export async function getCachedTable<T>(table: string, params?: any): Promise<T[]> {
  const queryKey = ['local_table', table, params || {}];
  return queryClient.ensureQueryData({
    queryKey,
    queryFn: () => fetchLocalTable<T>(table, params),
    staleTime: 5 * 60 * 1000,
  });
}

export async function getCachedBootstrap() {
  return queryClient.ensureQueryData({
    queryKey: ['local_bootstrap'],
    queryFn: () => fetchLocalBootstrap(),
    staleTime: 10 * 60 * 1000,
  });
}

export async function getCachedPollDigest() {
  return queryClient.ensureQueryData({
    queryKey: ['local_poll_digest'],
    queryFn: () => fetchLocalPollDigest(),
    staleTime: 15 * 1000,
  });
}

export async function getCachedSystemHealth() {
  return queryClient.ensureQueryData({
    queryKey: ['local_system_health'],
    queryFn: () => fetchSystemHealth(),
    staleTime: 30 * 1000,
  });
}

export function invalidateTableCache(table?: string) {
  if (table) {
    queryClient.invalidateQueries({ queryKey: ['local_table', table] });
  } else {
    queryClient.invalidateQueries({ queryKey: ['local_table'] });
    queryClient.invalidateQueries({ queryKey: ['local_bootstrap'] });
  }
}
