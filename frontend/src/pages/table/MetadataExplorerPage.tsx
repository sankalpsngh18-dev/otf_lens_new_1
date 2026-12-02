import * as React from 'react'
import { Navigate, useSearchParams } from 'react-router-dom'
import { Panel, PanelGroup, PanelResizeHandle, type ImperativePanelHandle } from 'react-resizable-panels'
import {
  ArrowRight, BarChart3, Boxes, ClipboardList, Database, File, FileText, GitCommit, Layers, ListTree, PanelLeft, PanelRight, ScrollText, Settings, Sigma, SlidersHorizontal, Tag, Trash2,
} from 'lucide-react'
import { tablesApi } from '@/api'
import type { MetadataNode } from '@/api/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CopyLinkButton } from '@/components/common/blocks'
import { VirtualTree } from '@/components/tree/VirtualTree'
import { useLazyTree } from '@/components/tree/useLazyTree'
import { FileDiagramMode, FileLineageView } from '@/features/fileTree/FileLineage'
import { NodeDetails } from '@/features/metadata/NodeDetails'
import { RawInspector } from '@/features/metadata/RawInspector'
import { useTableOverview, useTableRef } from '@/hooks/useTable'
import { clamp, parseIntOr } from '@/lib/utils'
import { normalizeTreeMode, useSelectionStore, useUiStore, type TreeMode } from '@/stores'

const KIND_ICON: Record<string, React.ReactNode> = {
  table: <Database className="h-4 w-4 text-primary" />, metadata: <ListTree className="h-4 w-4 text-primary" />, 'metadata-json': <FileText className="h-4 w-4" />,
  schemas: <Layers className="h-4 w-4 text-info" />, schema: <Layers className="h-4 w-4 text-info" />, 'partition-specs': <SlidersHorizontal className="h-4 w-4 text-info" />,
  'partition-spec': <SlidersHorizontal className="h-4 w-4 text-info" />, 'sort-orders': <BarChart3 className="h-4 w-4 text-info" />, 'sort-order': <BarChart3 className="h-4 w-4 text-info" />,
  snapshots: <GitCommit className="h-4 w-4 text-success" />, snapshot: <GitCommit className="h-4 w-4 text-success" />, 'manifest-list': <ScrollText className="h-4 w-4 text-warning" />,
  manifest: <ClipboardList className="h-4 w-4 text-warning" />, 'manifest-entries': <ListTree className="h-4 w-4 text-warning" />, 'data-file': <File className="h-4 w-4 text-primary" />,
  'delete-file': <Trash2 className="h-4 w-4 text-destructive" />, refs: <Tag className="h-4 w-4" />, 'ref-branch': <Tag className="h-4 w-4 text-primary" />, 'ref-tag': <Tag className="h-4 w-4 text-info" />,
  statistics: <Sigma className="h-4 w-4" />, 'statistics-file': <Sigma className="h-4 w-4" />, properties: <Settings className="h-4 w-4" />, property: <Settings className="h-4 w-4" />,
  'snapshot-log': <ScrollText className="h-4 w-4" />, 'metadata-log': <ScrollText className="h-4 w-4" />,
}

const getId = (n: MetadataNode) => n.id
const hasChildren = (n: MetadataNode) => n.has_children

function LogicalTree({ tableRef, loadedAt, selectedId, onSelect }: { tableRef: string; loadedAt?: number; selectedId: string | null; onSelect: (n: MetadataNode) => void }) {
  const tree = useLazyTree<MetadataNode>({
    getId, hasChildren, initialExpanded: ['table', 'metadata'], resetKey: `${tableRef}|${loadedAt}`,
    fetchChildren: async (parentId, offset) => {
      const r = await tablesApi.tree(tableRef, parentId ?? undefined, offset, 200)
      return { nodes: r.nodes, hasMore: r.has_more }
    },
  })
  return (
    <VirtualTree<MetadataNode>
      rows={tree.rows} ariaLabel="Logical metadata tree" selectedId={selectedId} onSelect={(n) => onSelect(n)}
      onToggle={tree.toggle} onExpand={tree.expand} onCollapse={tree.collapse} onLoadMore={tree.loadMore} onRetry={tree.retry}
      renderNode={(n) => (
        <span className="flex min-w-0 items-center gap-1.5">
          {KIND_ICON[n.kind] ?? <Boxes className="h-4 w-4" />}
          <span className="truncate" title={n.label}>{n.label}</span>
          {n.count != null && <span className="text-[11px] text-muted-foreground">({n.count})</span>}
          {n.badges.slice(0, 3).map((b) => <Badge key={b} variant={b === 'current' ? 'success' : 'outline'}>{b}</Badge>)}
        </span>
      )}
    />
  )
}

const MODES: { id: TreeMode; label: string; hint: string }[] = [
  { id: 'structure', label: 'Table structure', hint: 'Schemas, specs, snapshots and refs. Stops at the manifest list.' },
  { id: 'lineage', label: 'File lineage', hint: 'metadata.json → manifest list → manifests → files, for the selected snapshot.' },
  { id: 'diagram', label: 'Diagram', hint: 'The same chain drawn as boxes.' },
]

/** Snapshot id of a structure-tree node that leads into file lineage (a snapshot or its manifest list). */
function lineageSnapshotOf(nodeId: string): string | null {
  const m = /^(?:snapshot|mlist):(-?\d+)$/.exec(nodeId)
  return m ? m[1] : null
}

export default function MetadataExplorerPage() {
  const ref = useTableRef()
  const overview = useTableOverview(ref)
  const [sp, setSp] = useSearchParams()
  const { leftSize, rightSize, leftCollapsed, rightCollapsed, treeMode, setSizes, setTreeMode } = useUiStore()
  const storedNode = useSelectionStore((s) => s.nodeByTable[ref] ?? null)
  const setStoredNode = useSelectionStore((s) => s.setNode)
  const setSnapshot = useSelectionStore((s) => s.setSnapshot)
  const nodeId = sp.get('node') ?? storedNode ?? 'table'
  const urlMode = sp.get('mode')
  const mode = normalizeTreeMode(urlMode ?? treeMode)
  const leftRef = React.useRef<ImperativePanelHandle>(null)
  const rightRef = React.useRef<ImperativePanelHandle>(null)

  // URL values win over persisted ones on first load (shared links reproduce the layout)
  const initial = React.useRef({ l: clamp(parseIntOr(sp.get('l'), leftSize), 8, 60), r: clamp(parseIntOr(sp.get('r'), rightSize), 8, 70) })
  React.useEffect(() => {
    if (sp.get('l') || sp.get('r')) setSizes({ leftSize: initial.current.l, rightSize: initial.current.r })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // keep the URL in sync (debounced for pane drags) so the view is a stable permalink
  React.useEffect(() => {
    if (urlMode === 'storage') return
    const h = setTimeout(() => {
      const next = new URLSearchParams(sp)
      next.set('mode', mode)
      if (mode === 'structure') {
        next.set('node', nodeId)
        next.set('l', String(Math.round(leftSize)))
        next.set('r', String(Math.round(rightSize)))
      } else {
        next.delete('l'); next.delete('r')
      }
      if (next.toString() !== sp.toString()) setSp(next, { replace: true })
    }, 250)
    return () => clearTimeout(h)
  }, [urlMode, nodeId, mode, leftSize, rightSize, sp, setSp])

  // the storage tree now lives only on the Storage page; keep old links working
  if (urlMode === 'storage') {
    const path = sp.get('path')
    return <Navigate replace to={`/t/${encodeURIComponent(ref)}/storage${path ? `?path=${encodeURIComponent(path)}` : ''}`} />
  }

  const select = (id: string) => {
    setStoredNode(ref, id)
    const next = new URLSearchParams(sp)
    next.set('node', id)
    setSp(next)
  }
  const setMode = (m: TreeMode) => {
    setTreeMode(m)
    const next = new URLSearchParams(sp)
    next.set('mode', m)
    setSp(next)
  }
  const openLineage = (snapshotId: string) => {
    setSnapshot(ref, snapshotId)
    setMode('lineage')
  }
  const loadedAt = overview.data?.table.loaded_at_ms
  const lineageSnap = mode === 'structure' ? lineageSnapshotOf(nodeId) : null
  const active = MODES.find((m) => m.id === mode)!

  return (
    <div className="flex h-full min-h-[560px] flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-1.5">
        {mode === 'structure' && <Button size="sm" variant="ghost" aria-pressed={!leftCollapsed} aria-label={leftCollapsed ? 'Show tree pane' : 'Hide tree pane'} onClick={() => (leftCollapsed ? leftRef.current?.expand() : leftRef.current?.collapse())}><PanelLeft className="h-4 w-4" /> Tree</Button>}
        <div role="radiogroup" aria-label="Explorer mode" className="inline-flex rounded-md bg-muted p-0.5 text-xs">
          {MODES.map((m) => (
            <button key={m.id} type="button" role="radio" aria-checked={mode === m.id} onClick={() => setMode(m.id)}
              className={`rounded px-3 py-1 ${mode === m.id ? 'bg-background font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>{m.label}</button>
          ))}
        </div>
        <span className="hidden text-xs text-muted-foreground md:inline">{active.hint}</span>
        <div className="ml-auto flex items-center gap-2">
          {lineageSnap && <Button size="sm" variant="outline" onClick={() => openLineage(lineageSnap)}>Open file lineage <ArrowRight className="h-3.5 w-3.5" /></Button>}
          <CopyLinkButton label="Copy view link" />
          {mode === 'structure' && <Button size="sm" variant="ghost" aria-pressed={!rightCollapsed} aria-label={rightCollapsed ? 'Show JSON pane' : 'Hide JSON pane'} onClick={() => (rightCollapsed ? rightRef.current?.expand() : rightRef.current?.collapse())}>JSON <PanelRight className="h-4 w-4" /></Button>}
        </div>
      </div>
      {mode === 'lineage' && <div className="min-h-0 flex-1 overflow-auto p-4"><FileLineageView tableRef={ref} /></div>}
      {mode === 'diagram' && <div className="min-h-0 flex-1 overflow-auto p-4"><FileDiagramMode tableRef={ref} /></div>}
      {mode === 'structure' && (
        <PanelGroup direction="horizontal" className="min-h-0 flex-1">
          <Panel ref={leftRef} id="left" order={1} defaultSize={initial.current.l} minSize={12} collapsible collapsedSize={0} onResize={(s) => s > 0 && setSizes({ leftSize: s })} onCollapse={() => setSizes({ leftCollapsed: true })} onExpand={() => setSizes({ leftCollapsed: false })} className="min-w-0">
            <div className="h-full overflow-hidden bg-card" aria-label="Metadata tree pane">
              <LogicalTree tableRef={ref} loadedAt={loadedAt} selectedId={nodeId} onSelect={(n) => select(n.id)} />
            </div>
          </Panel>
          <PanelResizeHandle className="resize-handle" aria-label="Resize tree pane" />
          <Panel id="center" order={2} minSize={20} className="min-w-0">
            <div className="h-full overflow-auto p-4" aria-label="Selected object details">
              <NodeDetails tableRef={ref} nodeId={nodeId} onSelectNode={select} />
            </div>
          </Panel>
          <PanelResizeHandle className="resize-handle" aria-label="Resize JSON pane" />
          <Panel ref={rightRef} id="right" order={3} defaultSize={initial.current.r} minSize={12} collapsible collapsedSize={0} onResize={(s) => s > 0 && setSizes({ rightSize: s })} onCollapse={() => setSizes({ rightCollapsed: true })} onExpand={() => setSizes({ rightCollapsed: false })} className="min-w-0">
            <div className="h-full bg-card" aria-label="Raw JSON inspector pane">
              <RawInspector tableRef={ref} nodeId={nodeId} loadedAt={loadedAt} />
            </div>
          </Panel>
        </PanelGroup>
      )}
    </div>
  )
}
