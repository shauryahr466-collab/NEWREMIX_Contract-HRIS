import { QueryClient } from '@tanstack/react-query';
import { fetchLocalTable, fetchLocalBootstrap, fetchLocalPollDigest, fetchSystemHealth } from './localClient';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60 * 1000, // 5 minutes memory cache freshness
      gcTime: 30 * 60 * 1000,   // 30 minutes garbage collection
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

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
    staleTime: 15 * 1000, // 15s for live digest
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
