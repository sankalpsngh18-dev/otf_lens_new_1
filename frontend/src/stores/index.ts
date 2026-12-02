import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { User } from '@/api/types'

export type Theme = 'light' | 'dark' | 'contrast'
export type TreeMode = 'structure' | 'lineage' | 'diagram'
/** Metadata Explorer mode from a URL or persisted value; older values ('logical', 'storage', unknown) fall back to the structure tree. */
export function normalizeTreeMode(v: string | null | undefined): TreeMode {
  return v === 'lineage' || v === 'diagram' ? v : 'structure'
}

/** Session state. The access token is never held in JS: the browser keeps it in an HttpOnly cookie. */
interface AuthState {
  user: User | null
  status: 'unknown' | 'authenticated' | 'anonymous'
  setUser: (u: User | null) => void
}
export const useAuthStore = create<AuthState>()((set) => ({
  user: null,
  status: 'unknown',
  setUser: (user) => set({ user, status: user ? 'authenticated' : 'anonymous' }),
}))

export function can(user: User | null | undefined, permission?: string): boolean {
  if (!permission) return true
  if (!user) return false
  return user.permissions.includes('*') || user.permissions.includes(permission)
}
export const usePermission = (permission?: string) => useAuthStore((s) => can(s.user, permission))

/** UI preferences only (never secrets). */
interface UiState {
  theme: Theme
  sidebarCollapsed: boolean
  leftSize: number
  rightSize: number
  leftCollapsed: boolean
  rightCollapsed: boolean
  treeMode: TreeMode
  activeConnectionId: number | null
  activeTableRef: string | null
  filesColumnVisibility: Record<string, boolean>
  filesColumnOrder: string[]
  setTheme: (t: Theme) => void
  toggleSidebar: () => void
  setSizes: (p: Partial<Pick<UiState, 'leftSize' | 'rightSize' | 'leftCollapsed' | 'rightCollapsed'>>) => void
  setTreeMode: (m: TreeMode) => void
  setActiveConnection: (id: number | null) => void
  setActiveTable: (ref: string | null) => void
  setFilesColumns: (p: { visibility?: Record<string, boolean>; order?: string[] }) => void
}
export const useUiStore = create<UiState>()(
  persist(
    (set) => ({
      theme: 'light',
      sidebarCollapsed: false,
      leftSize: 24,
      rightSize: 30,
      leftCollapsed: false,
      rightCollapsed: false,
      treeMode: 'structure',
      activeConnectionId: null,
      activeTableRef: null,
      filesColumnVisibility: {},
      filesColumnOrder: [],
      setTheme: (theme) => set({ theme }),
      toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
      setSizes: (p) => set(p),
      setTreeMode: (treeMode) => set({ treeMode }),
      setActiveConnection: (activeConnectionId) => set({ activeConnectionId }),
      setActiveTable: (activeTableRef) => set({ activeTableRef }),
      setFilesColumns: (p) => set((s) => ({ filesColumnVisibility: p.visibility ?? s.filesColumnVisibility, filesColumnOrder: p.order ?? s.filesColumnOrder })),
    }),
    { name: 'otflens-ui', version: 1 },
  ),
)

/** Global per-table selection: the selected snapshot drives every dependent panel. */
interface SelectionState {
  snapshotByTable: Record<string, string | null>
  nodeByTable: Record<string, string | null>
  setSnapshot: (tableRef: string, id: string | null) => void
  setNode: (tableRef: string, id: string | null) => void
}
export const useSelectionStore = create<SelectionState>()(
  persist(
    (set) => ({
      snapshotByTable: {},
      nodeByTable: {},
      setSnapshot: (ref, id) => set((s) => ({ snapshotByTable: { ...s.snapshotByTable, [ref]: id } })),
      setNode: (ref, id) => set((s) => ({ nodeByTable: { ...s.nodeByTable, [ref]: id } })),
    }),
    { name: 'otflens-selection', version: 1 },
  ),
)

export const useSelectedSnapshot = (tableRef: string | undefined): [string | null, (id: string | null) => void] => {
  const id = useSelectionStore((s) => (tableRef ? (s.snapshotByTable[tableRef] ?? null) : null))
  const set = useSelectionStore((s) => s.setSnapshot)
  return [id, (v) => tableRef && set(tableRef, v)]
}

export type ToastLevel = 'success' | 'error' | 'info' | 'warning'
export interface Toast { id: number; level: ToastLevel; title: string; description?: string | null; at: number; read: boolean; toast: boolean }
interface NotificationState {
  items: Toast[]
  push: (level: ToastLevel, title: string, description?: string | null, opts?: { silent?: boolean }) => number
  dismiss: (id: number) => void
  markAllRead: () => void
  clear: () => void
}
let toastSeq = 1
export const useNotifications = create<NotificationState>()((set) => ({
  items: [],
  push: (level, title, description, opts) => {
    const id = toastSeq++
    set((s) => ({ items: [{ id, level, title, description, at: Date.now(), read: false, toast: !opts?.silent }, ...s.items].slice(0, 100) }))
    return id
  },
  dismiss: (id) => set((s) => ({ items: s.items.map((t) => (t.id === id ? { ...t, toast: false } : t)) })),
  markAllRead: () => set((s) => ({ items: s.items.map((t) => ({ ...t, read: true })) })),
  clear: () => set({ items: [] }),
}))

export const notify = {
  success: (title: string, description?: string | null) => useNotifications.getState().push('success', title, description),
  error: (title: string, description?: string | null) => useNotifications.getState().push('error', title, description),
  info: (title: string, description?: string | null) => useNotifications.getState().push('info', title, description),
  warning: (title: string, description?: string | null) => useNotifications.getState().push('warning', title, description),
}

export interface TrackedJob {
  id: string
  kind: string
  label: string
  tableRef?: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  progress: number
  message: string | null
  error: string | null
  result: Record<string, unknown> | null
  createdAt: number
  dismissed: boolean
}
interface JobState {
  jobs: Record<string, TrackedJob>
  upsert: (j: Partial<TrackedJob> & { id: string }) => void
  dismiss: (id: string) => void
  clearFinished: () => void
}
export const useJobStore = create<JobState>()((set) => ({
  jobs: {},
  upsert: (j) =>
    set((s) => {
      const prev = s.jobs[j.id]
      const base: TrackedJob = prev ?? {
        id: j.id, kind: 'job', label: 'Background job', status: 'queued', progress: 0, message: null, error: null, result: null, createdAt: Date.now(), dismissed: false,
      }
      return { jobs: { ...s.jobs, [j.id]: { ...base, ...j } } }
    }),
  dismiss: (id) => set((s) => ({ jobs: { ...s.jobs, [id]: { ...s.jobs[id], dismissed: true } } })),
  clearFinished: () =>
    set((s) => ({ jobs: Object.fromEntries(Object.entries(s.jobs).map(([k, v]) => [k, ['completed', 'failed', 'cancelled'].includes(v.status) ? { ...v, dismissed: true } : v])) })),
}))
