import { useEffect, useRef, useState, useCallback } from 'react';
import { useAppStore } from '../store';
import { getInMemorySessionToken } from '../lib/authSession';
import { toast } from 'sonner';

export type ConnectionStatus = 'Connected' | 'Reconnecting' | 'Disconnected';

export function useRealtimeSync() {
  const { 
    refreshPunchesFromSqlite, 
    refreshWorkflowTables,
    refreshApprovalAudits,
    user, 
    recalculate, 
    refreshCurrentUserProfile 
  } = useAppStore();

  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('Disconnected');
  const [connectedUsersCount, setConnectedUsersCount] = useState<number>(1);
  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectAttemptsRef = useRef<number>(0);
  const reconnectTimerRef = useRef<NodeJS.Timeout | null>(null);
  const fallbackPollTimerRef = useRef<NodeJS.Timeout | null>(null);

  const hasConnectedOnceRef = useRef<boolean>(false);
  const connectionStatusRef = useRef<ConnectionStatus>('Disconnected');
  connectionStatusRef.current = connectionStatus;

  const reconcileFromServer = useCallback(async () => {
    try {
      await Promise.all([
        refreshPunchesFromSqlite(false),
        refreshWorkflowTables()
      ]);
    } catch {
      // ignore
    }
  }, [refreshPunchesFromSqlite, refreshWorkflowTables]);

  useEffect(() => {
    const token = getInMemorySessionToken();
    const userEmail = String(user?.email || '').trim();
    if (!userEmail || !token) {
      hasConnectedOnceRef.current = false;
      setConnectionStatus('Disconnected');
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      return;
    }

    let isMounted = true;

    const connectSse = () => {
      if (!isMounted) return;
      const currentAuthToken = getInMemorySessionToken();
      if (!currentAuthToken) return;

      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }

      setConnectionStatus(reconnectAttemptsRef.current === 0 ? 'Connected' : 'Reconnecting');

      const url = `/api/events?token=${encodeURIComponent(currentAuthToken)}`;
      const es = new EventSource(url);
      eventSourceRef.current = es;

      es.onopen = () => {
        if (!isMounted) return;
        const wasReconnect = hasConnectedOnceRef.current || reconnectAttemptsRef.current > 0;
        hasConnectedOnceRef.current = true;
        setConnectionStatus('Connected');
        reconnectAttemptsRef.current = 0;
        // Bootstrap already hydrated SQLite state on initial open; only reconcile on actual reconnects
        if (wasReconnect) {
          reconcileFromServer();
        }
      };

      const handleGlobalEvent = async (e: MessageEvent) => {
        if (!isMounted) return;
        try {
          const data = JSON.parse(e.data || '{}');
          if (data.connectedUsersCount !== undefined) {
            setConnectedUsersCount(Number(data.connectedUsersCount) || 1);
          }

          if (e.type === 'EmployeeUpdated' || e.type === 'EmployeeCreated' || e.type === 'EmployeeDeactivated') {
            await recalculate();
          } else if (e.type === 'PunchSnapshotUpdated') {
            await refreshPunchesFromSqlite(false);
          } else if (e.type === 'AttendanceUpdated') {
            await Promise.all([
              refreshPunchesFromSqlite(false),
              refreshWorkflowTables(['force_attendance', 'approval_audits'])
            ]);
          } else if (e.type === 'OvertimeUpdated' || e.type === 'SupervisorOTUpdated') {
            await refreshWorkflowTables(['overtime', 'approval_audits']);
          } else if (e.type === 'SblUpdated' || e.type === 'LeaveUpdated') {
            await refreshWorkflowTables(['sbl', 'approval_audits']);
          } else if (e.type === 'ApprovalAuditUpdated') {
            await refreshApprovalAudits();
          } else if (e.type === 'PayrollUpdated' || e.type === 'SettingsUpdated' || e.type === 'HolidaysUpdated') {
            await recalculate();
          } else if (e.type === 'UserPermissionsUpdated') {
            if (!data.email || data.email.toLowerCase() === userEmail.toLowerCase()) {
              await refreshCurrentUserProfile();
            }
          }
        } catch {
          // ignore parse error
        }
      };

      es.addEventListener('Connected', (e: any) => handleGlobalEvent(e));
      es.addEventListener('SystemHealthUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('EmployeeUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('EmployeeCreated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('EmployeeDeactivated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('MovementUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('SeparationRecorded', (e: any) => handleGlobalEvent(e));
      es.addEventListener('OvertimeUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('SupervisorOTUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('PayrollUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('LeaveUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('SblUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('RosterUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('SettingsUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('HolidaysUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('AttendanceUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('PunchSnapshotUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('ApprovalAuditUpdated', (e: any) => handleGlobalEvent(e));
      es.addEventListener('UserPermissionsUpdated', (e: any) => handleGlobalEvent(e));

      es.onerror = () => {
        if (!isMounted) return;
        es.close();
        eventSourceRef.current = null;
        setConnectionStatus('Reconnecting');

        reconnectAttemptsRef.current += 1;
        const delay = Math.min(15000, 1000 * Math.pow(1.5, reconnectAttemptsRef.current));

        if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = setTimeout(() => {
          connectSse();
        }, delay);
      };
    };

    connectSse();

    // Fallback 30s health check in case proxy/Caddy buffers SSE
    fallbackPollTimerRef.current = setInterval(async () => {
      if (!isMounted) return;
      try {
        const res = await fetch('/api/health');
        if (res.ok) {
          if (connectionStatusRef.current === 'Disconnected') {
            setConnectionStatus('Connected');
          }
        } else {
          setConnectionStatus('Reconnecting');
        }
      } catch {
        setConnectionStatus('Reconnecting');
      }
    }, 30000);

    return () => {
      isMounted = false;
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (fallbackPollTimerRef.current) clearInterval(fallbackPollTimerRef.current);
    };
  }, [user?.email, refreshPunchesFromSqlite, refreshWorkflowTables, refreshApprovalAudits, recalculate, refreshCurrentUserProfile, reconcileFromServer]);

  return {
    connectionStatus,
    connectedUsersCount,
    reconcileFromServer
  };
}
