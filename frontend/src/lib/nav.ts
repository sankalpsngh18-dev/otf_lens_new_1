import {
  Activity, Boxes, Database, FileText, FlaskConical, FolderTree, GitBranch, GitCompare, HardDrive, Home, Layers, Microscope, Plug, Search,
  ScrollText, Settings2, TerminalSquare,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { Capabilities, TableInfo, User } from '@/api/types'
import { can } from '@/stores'
import { isFormatAvailable, tableSupports } from '@/hooks/useTable'

export interface NavItem {
  id: string
  label: string
  icon: LucideIcon
  /** Path for the item; table-scoped items receive the active table ref. */
  to: (tableRef: string | null) => string
  needsTable?: boolean
  /** Visible only when the user holds the permission. */
  perm?: string
  /** Enabled only when the table supports at least one of these plugin features. */
  supports?: string[]
  group: 'workspace' | 'analyze' | 'plan' | 'system'
}

const t = (suffix: string) => (ref: string | null) => (ref ? `/t/${encodeURIComponent(ref)}${suffix}` : '/catalog')

export const NAV_ITEMS: NavItem[] = [
  { id: 'overview', label: 'Overview', icon: Home, to: () => '/', group: 'workspace' },
  { id: 'catalog', label: 'Catalog Explorer', icon: Database, to: () => '/catalog', perm: 'tables:read', group: 'workspace' },
  { id: 'metadata', label: 'Explorer', icon: FolderTree, to: t('/metadata'), needsTable: true, supports: ['metadata_tree'], group: 'workspace' },
  { id: 'storage', label: 'Storage Explorer', icon: HardDrive, to: t('/storage'), needsTable: true, supports: ['storage_tree'], group: 'workspace' },
  { id: 'snapshots', label: 'Snapshots', icon: GitBranch, to: t('/snapshots'), needsTable: true, supports: ['snapshots'], group: 'workspace' },
  { id: 'schemas', label: 'Schemas', icon: Layers, to: t('/schemas'), needsTable: true, supports: ['schema_history'], group: 'workspace' },
  { id: 'files', label: 'Files', icon: FileText, to: t('/files'), needsTable: true, supports: ['files'], group: 'workspace' },
  { id: 'analytics', label: 'Analytics', icon: Activity, to: t('/analytics'), needsTable: true, supports: ['analytics'], group: 'analyze' },
  { id: 'diagnostics', label: 'Diagnostics', icon: Microscope, to: t('/diagnostics'), needsTable: true, supports: ['diagnostics'], group: 'analyze' },
  { id: 'planner', label: 'What-if Planner', icon: FlaskConical, to: t('/planner'), needsTable: true, supports: ['scan_planning', 'retention_planner', 'compaction_planner'], perm: 'planners:run', group: 'plan' },
  { id: 'compare', label: 'Comparisons', icon: GitCompare, to: t('/compare'), needsTable: true, supports: ['diff'], group: 'plan' },
  { id: 'teradata', label: 'Teradata Compatibility', icon: Boxes, to: t('/teradata'), needsTable: true, supports: ['teradata'], group: 'plan' },
  { id: 'sql', label: 'SQL Generator', icon: TerminalSquare, to: t('/sql'), needsTable: true, supports: ['sql_generator'], group: 'plan' },
  { id: 'investigations', label: 'Investigations', icon: Search, to: () => '/investigations', perm: 'investigations:read', group: 'system' },
  { id: 'reports', label: 'Reports', icon: ScrollText, to: t('/reports'), needsTable: true, perm: 'reports:generate', group: 'system' },
  { id: 'connections', label: 'Connections', icon: Plug, to: () => '/connections', perm: 'connections:read', group: 'system' },
  { id: 'admin', label: 'Administration', icon: Settings2, to: () => '/admin', perm: 'admin:settings', group: 'system' },
]

export const NAV_GROUPS: { id: NavItem['group']; label: string }[] = [
  { id: 'workspace', label: 'Explore' },
  { id: 'analyze', label: 'Analyze' },
  { id: 'plan', label: 'Plan & compare' },
  { id: 'system', label: 'Workspace' },
]

export interface NavState { visible: boolean; disabled: boolean; reason?: string; href: string }

/** Decides whether a nav entry is hidden (RBAC), disabled (no table / unsupported capability) or enabled. */
export function navState(item: NavItem, ctx: { user: User | null; tableRef: string | null; table?: TableInfo; capabilities?: Capabilities }): NavState {
  const href = item.to(ctx.tableRef)
  if (!can(ctx.user, item.perm)) return { visible: false, disabled: true, href }
  if (item.needsTable && !ctx.tableRef) return { visible: true, disabled: true, reason: 'Open a table first', href: '/catalog' }
  if (item.needsTable && ctx.table) {
    if (!isFormatAvailable(ctx.capabilities, ctx.table.format)) return { visible: true, disabled: true, reason: `${ctx.table.format} support is contract-only and not yet available`, href }
    if (!tableSupports(ctx.table, item.supports)) return { visible: true, disabled: true, reason: `Not supported for this ${ctx.table.format} table`, href }
  }
  return { visible: true, disabled: false, href }
}

export const SHORTCUTS: { keys: string; description: string }[] = [
  { keys: 'Ctrl/⌘ + K', description: 'Open command palette (search tables, jump to pages)' },
  { keys: '?', description: 'Show keyboard shortcuts' },
  { keys: 'Ctrl/⌘ + B', description: 'Collapse / expand the sidebar' },
  { keys: 'g then c', description: 'Go to Catalog Explorer' },
  { keys: 'g then o', description: 'Go to Overview' },
  { keys: 'Tree: ↑ ↓ Home End', description: 'Move between nodes in a tree' },
  { keys: 'Tree: → / ←', description: 'Expand / collapse (or enter / leave) a node' },
  { keys: 'Tree: Enter or Space', description: 'Select the focused node' },
  { keys: 'Esc', description: 'Close dialogs, drawers and menus' },
]
