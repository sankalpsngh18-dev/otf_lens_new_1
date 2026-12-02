import * as React from 'react'
import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom'
import { authApi, ApiError, onUnauthorized } from '@/api'
import { LoadingBlock } from '@/components/common/feedback'
import { AppShell } from '@/components/layout/AppShell'
import { useAuthStore, useUiStore, notify, can } from '@/stores'
import { queryClient } from '@/lib/queryClient'

const LoginPage = React.lazy(() => import('@/pages/LoginPage'))
const OverviewPage = React.lazy(() => import('@/pages/OverviewPage'))
const CatalogPage = React.lazy(() => import('@/pages/CatalogPage'))
const ConnectionsPage = React.lazy(() => import('@/pages/ConnectionsPage'))
const InvestigationsPage = React.lazy(() => import('@/pages/InvestigationsPage'))
const AdminPage = React.lazy(() => import('@/pages/AdminPage'))
const NotFoundPage = React.lazy(() => import('@/pages/NotFoundPage'))
const TableLayout = React.lazy(() => import('@/pages/table/TableLayout'))
const TableOverviewPage = React.lazy(() => import('@/pages/table/TableOverviewPage'))
const MetadataExplorerPage = React.lazy(() => import('@/pages/table/MetadataExplorerPage'))
const StoragePage = React.lazy(() => import('@/pages/table/StoragePage'))
const SnapshotsPage = React.lazy(() => import('@/pages/table/SnapshotsPage'))
const SchemasPage = React.lazy(() => import('@/pages/table/SchemasPage'))
const FilesPage = React.lazy(() => import('@/pages/table/FilesPage'))
const AnalyticsPage = React.lazy(() => import('@/pages/table/AnalyticsPage'))
const DiagnosticsPage = React.lazy(() => import('@/pages/table/DiagnosticsPage'))
const PlannerPage = React.lazy(() => import('@/pages/table/PlannerPage'))
const ComparePage = React.lazy(() => import('@/pages/table/ComparePage'))
const TeradataPage = React.lazy(() => import('@/pages/table/TeradataPage'))
const SqlPage = React.lazy(() => import('@/pages/table/SqlPage'))
const ReportsPage = React.lazy(() => import('@/pages/table/ReportsPage'))

/** Probes the cookie session once on load and reacts to expiry (401) anywhere in the app. */
export function useSessionBootstrap(): void {
  const setUser = useAuthStore((s) => s.setUser)
  React.useEffect(() => {
    let cancelled = false
    authApi.me().then(
      (u) => { if (!cancelled) setUser(u) },
      (e: unknown) => {
        if (cancelled) return
        if (!(e instanceof ApiError) || e.status !== 401) notify.error('Could not verify your session', e instanceof Error ? e.message : undefined)
        setUser(null)
      },
    )
    const off = onUnauthorized(() => {
      if (useAuthStore.getState().user) notify.warning('Your session has expired', 'Please sign in again.')
      queryClient.clear()
      setUser(null)
    })
    return () => { cancelled = true; off() }
  }, [setUser])
}

export function RequireAuth({ permission }: { permission?: string }) {
  const status = useAuthStore((s) => s.status)
  const user = useAuthStore((s) => s.user)
  const location = useLocation()
  if (status === 'unknown') return <div className="p-8"><LoadingBlock label="Checking session" /></div>
  if (status === 'anonymous') return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />
  if (permission && !can(user, permission)) {
    return <div role="alert" className="m-8 rounded-lg border border-warning/50 bg-warning/10 p-6 text-sm"><h1 className="mb-1 text-base font-semibold">Access denied</h1>Your role ({user?.role}) does not include <code className="font-mono">{permission}</code>. Ask an administrator for access.</div>
  }
  return <Outlet />
}

function useThemeEffect() {
  const theme = useUiStore((s) => s.theme)
  React.useEffect(() => {
    document.documentElement.dataset.theme = theme
    document.documentElement.classList.toggle('dark', theme !== 'light')
  }, [theme])
}

export function AppRoutes() {
  useSessionBootstrap()
  useThemeEffect()
  return (
    <React.Suspense fallback={<div className="p-8"><LoadingBlock label="Loading page" /></div>}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route element={<RequireAuth />}>
          <Route element={<AppShell />}>
            <Route index element={<OverviewPage />} />
            <Route path="catalog" element={<CatalogPage />} />
            <Route path="connections" element={<ConnectionsPage />} />
            <Route path="investigations" element={<InvestigationsPage />} />
            <Route path="investigations/:id" element={<InvestigationsPage />} />
            <Route element={<RequireAuth permission="admin:settings" />}>
              <Route path="admin" element={<AdminPage />} />
            </Route>
            <Route path="t/:tableRef" element={<TableLayout />}>
              <Route index element={<TableOverviewPage />} />
              <Route path="metadata" element={<MetadataExplorerPage />} />
              <Route path="storage" element={<StoragePage />} />
              <Route path="snapshots" element={<SnapshotsPage />} />
              <Route path="snapshots/:snapshotId" element={<SnapshotsPage />} />
              <Route path="schemas" element={<SchemasPage />} />
              <Route path="files" element={<FilesPage />} />
              <Route path="file-tree" element={<Navigate replace to="../metadata?mode=lineage" />} />
              <Route path="analytics" element={<AnalyticsPage />} />
              <Route path="diagnostics" element={<DiagnosticsPage />} />
              <Route path="planner" element={<PlannerPage />} />
              <Route path="compare" element={<ComparePage />} />
              <Route path="teradata" element={<TeradataPage />} />
              <Route path="sql" element={<SqlPage />} />
              <Route path="reports" element={<ReportsPage />} />
              <Route path="*" element={<NotFoundPage />} />
            </Route>
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Route>
      </Routes>
    </React.Suspense>
  )
}
