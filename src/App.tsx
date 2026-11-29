/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Suspense, lazy } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Layout } from './components/Layout';
import { Login } from './pages/Login';
import { StoreProvider, useAppStore } from './store';
import { ActionStatusProvider } from './context/ActionStatusContext';
import { GlobalActionModal } from './components/GlobalActionModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import { getInMemorySessionToken } from './lib/authSession';
import { Toaster } from 'sonner';

const Dashboard = lazy(() => import('./pages/Dashboard').then(m => ({ default: m.Dashboard })));
const Employees = lazy(() => import('./pages/Employees').then(m => ({ default: m.Employees })));
const Import = lazy(() => import('./pages/Import').then(m => ({ default: m.Import })));
const Attendance = lazy(() => import('./pages/Attendance').then(m => ({ default: m.Attendance })));
const AttendanceAuditor = lazy(() => import('./pages/AttendanceAuditor'));
const Overtime = lazy(() => import('./pages/Overtime'));
const SBL = lazy(() => import('./pages/SBL'));
const AuditLogs = lazy(() => import('./pages/AuditLogs'));
const ForceAttendance = lazy(() => import('./pages/ForceAttendance'));
const Reports = lazy(() => import('./pages/Reports').then(m => ({ default: m.Reports })));
const Payroll = lazy(() => import('./pages/Payroll').then(m => ({ default: m.Payroll })));
const DeviceSetup = lazy(() => import('./pages/DeviceSetup').then(m => ({ default: m.DeviceSetup })));
const SettingsPage = lazy(() => import('./pages/Settings').then(m => ({ default: m.SettingsPage })));
const SalaryAnalysisPage = lazy(() => import('./pages/SalaryAnalysisPage').then(m => ({ default: m.SalaryAnalysisPage })));
const MovementAttritionPage = lazy(() => import('./pages/MovementAttritionPage').then(m => ({ default: m.MovementAttritionPage })));
const UserAccess = lazy(() => import('./pages/UserAccess').then(m => ({ default: m.UserAccess })));
const Recruitment = lazy(() => import('./pages/Recruitment'));
const Onboarding = lazy(() => import('./pages/Onboarding'));
const Performance = lazy(() => import('./pages/Performance'));
const Assets = lazy(() => import('./pages/Assets'));
const Helpdesk = lazy(() => import('./pages/Helpdesk'));
const Projects = lazy(() => import('./pages/Projects'));
const DocumentRequests = lazy(() => import('./pages/DocumentRequests'));
const Automations = lazy(() => import('./pages/Automations'));
const Integrations = lazy(() => import('./pages/Integrations'));

function RouteLoader() {
  return (
    <div className="flex items-center justify-center min-h-[240px] text-sm text-slate-500">
      Loading module...
    </div>
  );
}

function AppContent() {
  const { user, isSuperAdmin, canAccessModule } = useAppStore();

  const isAuthenticated = Boolean(user && getInMemorySessionToken());
  const guard = (moduleKey: Parameters<typeof canAccessModule>[0], element: React.ReactElement) =>
    canAccessModule(moduleKey) ? (
      <Suspense fallback={<RouteLoader />}>{element}</Suspense>
    ) : (
      <Navigate to="/" replace />
    );

  return (
    <BrowserRouter>
      <Toaster position="top-right" richColors />
      {isAuthenticated && <GlobalActionModal />}
      <Routes>
        <Route path="/login" element={isAuthenticated ? <Navigate to="/" replace /> : <Login />} />
        <Route path="/signup" element={<Navigate to="/login" replace />} />
        {!isAuthenticated ? (
          <Route path="*" element={<Navigate to="/login" replace />} />
        ) : (
          <Route path="/" element={<Layout />}>
            <Route
              index
              element={
                canAccessModule('dashboard') ? (
                  <ErrorBoundary moduleName="Dashboard">
                    <Suspense fallback={<RouteLoader />}>
                      <Dashboard />
                    </Suspense>
                  </ErrorBoundary>
                ) : (
                  <Navigate to="/attendance" replace />
                )
              }
            />
            <Route path="employees" element={guard('employees', <ErrorBoundary moduleName="Employee Directory"><Employees /></ErrorBoundary>)} />
            <Route path="recruitment" element={guard('recruitment', <ErrorBoundary moduleName="Recruitment"><Recruitment /></ErrorBoundary>)} />
            <Route path="onboarding" element={guard('onboarding', <ErrorBoundary moduleName="Onboarding & Offboarding"><Onboarding /></ErrorBoundary>)} />
            <Route path="salary-analysis" element={guard('salaryAnalysis', <ErrorBoundary moduleName="Salary Analysis"><SalaryAnalysisPage /></ErrorBoundary>)} />
            <Route path="movement-attrition" element={guard('movementAttrition', <ErrorBoundary moduleName="Movement & Attrition"><MovementAttritionPage /></ErrorBoundary>)} />
            <Route path="devices" element={guard('devices', <ErrorBoundary moduleName="Device Setup"><DeviceSetup /></ErrorBoundary>)} />
            <Route path="import" element={guard('import', <ErrorBoundary moduleName="Master Data Import"><Import /></ErrorBoundary>)} />
            <Route path="attendance" element={guard('attendance', <ErrorBoundary moduleName="Attendance Logs"><Attendance /></ErrorBoundary>)} />
            <Route path="auditor" element={guard('auditor', <ErrorBoundary moduleName="Attendance Auditor"><AttendanceAuditor /></ErrorBoundary>)} />
            <Route path="overtime" element={guard('overtime', <ErrorBoundary moduleName="Overtime"><Overtime /></ErrorBoundary>)} />
            <Route path="audit-logs" element={guard('auditLogs', <ErrorBoundary moduleName="Audit Logs"><AuditLogs /></ErrorBoundary>)} />
            <Route path="sbl" element={guard('sbl', <ErrorBoundary moduleName="SBL Management"><SBL /></ErrorBoundary>)} />
            <Route path="force-attendance" element={guard('forceAttendance', <ErrorBoundary moduleName="Manual Corrections"><ForceAttendance /></ErrorBoundary>)} />
            <Route path="performance" element={guard('performance', <ErrorBoundary moduleName="Performance Management"><Performance /></ErrorBoundary>)} />
            <Route path="assets" element={guard('assets', <ErrorBoundary moduleName="Asset Management"><Assets /></ErrorBoundary>)} />
            <Route path="projects" element={guard('projects', <ErrorBoundary moduleName="Projects & Timesheets"><Projects /></ErrorBoundary>)} />
            <Route path="helpdesk" element={guard('helpdesk', <ErrorBoundary moduleName="HR Helpdesk"><Helpdesk /></ErrorBoundary>)} />
            <Route path="document-requests" element={guard('documentRequests', <ErrorBoundary moduleName="Document Requests"><DocumentRequests /></ErrorBoundary>)} />
            <Route path="payroll" element={guard('payroll', <ErrorBoundary moduleName="Payroll & Disburse"><Payroll /></ErrorBoundary>)} />
            <Route path="reports" element={guard('reports', <ErrorBoundary moduleName="Analytic Reports"><Reports /></ErrorBoundary>)} />
            <Route path="automations" element={guard('automations', <ErrorBoundary moduleName="Automations & Alerts"><Automations /></ErrorBoundary>)} />
            <Route path="integrations" element={guard('integrations', <ErrorBoundary moduleName="Integrations & API"><Integrations /></ErrorBoundary>)} />
            <Route path="settings" element={guard('settings', <ErrorBoundary moduleName="Configuration"><SettingsPage /></ErrorBoundary>)} />
            {isSuperAdmin && (
              <Route
                path="user-access"
                element={
                  <ErrorBoundary moduleName="User & Role Config">
                    <Suspense fallback={<RouteLoader />}>
                      <UserAccess />
                    </Suspense>
                  </ErrorBoundary>
                }
              />
            )}
            {isSuperAdmin && <Route path="admin" element={<Navigate to="/user-access" replace />} />}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        )}
      </Routes>
    </BrowserRouter>
  );
}

export default function App() {
  return (
    <StoreProvider>
      <ActionStatusProvider>
        <AppContent />
      </ActionStatusProvider>
    </StoreProvider>
  );
}
