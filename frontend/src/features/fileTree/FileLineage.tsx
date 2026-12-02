/** File lineage and diagram views of a table (formerly the File Tree page); rendered as modes of the Metadata Explorer. */
import * as React from 'react'
import { useQuery } from '@tanstack/react-query'
import { Boxes, File, FileJson, FileMinus, Layers, ListTree } from 'lucide-react'
import { fileTreeApi, rawNodeFor, tablesApi } from '@/api'
import type { MetadataNode } from '@/api'
import type { LayoutGraph } from '@/api/assistant'
import { FileLayoutDiagram } from '@/features/fileDiagram/FileLayoutDiagram'
import { KeyValue } from '@/components/common/blocks'
import { EntryStatusBadge } from '@/components/common/badges'
import { ErrorPanel, LoadingBlock } from '@/components/common/feedback'
import { JsonViewer } from '@/components/json/JsonViewer'
import { useLazyTree } from '@/components/tree/useLazyTree'
import { VirtualTree } from '@/components/tree/VirtualTree'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { FileActionButtons, useFileActions } from '@/features/metadata/NodeDetails'
import { useTableOverview } from '@/hooks/useTable'
import { formatBytes, formatNumber, formatTs, partitionLabel } from '@/lib/utils'
import { useSelectedSnapshot } from '@/stores'

const ICONS: Record<string, React.ReactNode> = {
  'metadata-file': <FileJson className="h-4 w-4 shrink-0 text-primary" aria-hidden />,
  'manifest-list': <ListTree className="h-4 w-4 shrink-0 text-info" aria-hidden />,
  manifest: <Layers className="h-4 w-4 shrink-0 text-success" aria-hidden />,
  'delete-manifest': <Layers className="h-4 w-4 shrink-0 text-warning" aria-hidden />,
  'data-file': <File className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />,
  'delete-file': <FileMinus className="h-4 w-4 shrink-0 text-warning" aria-hidden />,
}

const LEVELS = [
  { kind: 'metadata-file', title: 'Metadata file', text: 'metadata.json — the table root: schemas, specs, snapshot list.' },
  { kind: 'manifest-list', title: 'Manifest list', text: 'One Avro file per snapshot listing its manifests.' },
  { kind: 'manifest', title: 'Manifests', text: 'Avro files with one entry per data / delete file.' },
  { kind: 'data-file', title: 'Data & delete files', text: 'Parquet (or Puffin) files the entries point to.' },
]

function NodeLabel({ n }: { n: MetadataNode }) {
  const a = n.attrs as Record<string, unknown>
  const isFile = n.kind === 'data-file' || n.kind === 'delete-file'
  return (
    <span className="flex min-w-0 items-center gap-1.5" title={n.path ?? n.label}>
      {ICONS[n.kind] ?? <Boxes className="h-4 w-4" aria-hidden />}
      <span className="truncate font-mono text-xs">{n.label}</span>
      {n.count != null && !isFile && <span className="text-[11px] text-muted-foreground">({formatNumber(n.count)})</span>}
      {isFile && <span className="text-[11px] text-muted-foreground">{formatBytes(a.size as number | null)}{a.records != null ? ` · ${formatNumber(a.records as number)} rows` : ''}</span>}
      {n.badges.filter(Boolean).slice(0, 3).map((b) => <Badge key={b} variant="muted" className="px-1 py-0 text-[10px]">{b}</Badge>)}
    </span>
  )
}

function RawContent({ tableRef, nodeId, rawId }: { tableRef: string; nodeId: string; rawId?: string | null }) {
  const raw = rawId === undefined ? rawNodeFor(nodeId) : rawId
  const [open, setOpen] = React.useState(false)
  React.useEffect(() => setOpen(false), [nodeId])
  const q = useQuery({ queryKey: ['table', tableRef, 'raw', raw], queryFn: () => tablesApi.raw(tableRef, raw!), enabled: open && !!raw })
  if (!raw) return null
  if (!open) return <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Show decoded content</Button>
  if (q.isPending) return <LoadingBlock rows={3} label="Decoding" />
  if (q.isError) return <ErrorPanel error={q.error} onRetry={() => void q.refetch()} />
  return <JsonViewer value={q.data.content} title={q.data.kind} source={q.data.source} filename={`${nodeId.replace(/[^\w.-]+/g, '_')}.json`} height={320} />
}

function Details({ tableRef, node, actions }: { tableRef: string; node: MetadataNode; actions: ReturnType<typeof useFileActions> }) {
  const a = node.attrs as Record<string, unknown>
  const n = (k: string) => formatNumber(a[k] as number | null)
  let items: { label: string; value: React.ReactNode; copy?: string }[] = []
  if (node.kind === 'metadata-file') {
    items = [
      { label: 'Format version', value: `v${String(a.format_version)}` }, { label: 'Snapshots', value: n('snapshots') }, { label: 'Current snapshot', value: String(a.current_snapshot_id ?? '—'), copy: String(a.current_snapshot_id ?? '') },
      { label: 'Viewing snapshot', value: String(a.viewing_snapshot ?? '—') }, { label: 'Last updated', value: String(a.last_updated ?? '—') }, { label: 'Table location', value: String(a.location), copy: String(a.location) },
    ]
  } else if (node.kind === 'manifest-list') {
    items = [
      { label: 'Snapshot', value: String(a.snapshot_id) }, { label: 'Operation', value: String(a.operation ?? '—') }, { label: 'Committed', value: String(a.timestamp ?? '—') },
      { label: 'Manifests', value: `${n('manifests')} (${n('data_manifests')} data, ${n('delete_manifests')} delete)` }, { label: 'Total rows (summary)', value: n('total_records') }, { label: 'Total bytes (summary)', value: formatBytes(a.total_bytes as number | null) },
    ]
  } else if (node.kind === 'manifest' || node.kind === 'delete-manifest') {
    items = [
      { label: 'Content', value: String(a.content) }, { label: 'Size', value: formatBytes(a.size as number | null) }, { label: 'Partition spec id', value: String(a.partition_spec_id ?? '—') },
      { label: 'Entries added / existing / deleted', value: `${n('added_files')} / ${n('existing_files')} / ${n('deleted_files')}` }, { label: 'Rows added / existing / deleted', value: `${n('added_rows')} / ${n('existing_rows')} / ${n('deleted_rows')}` },
      { label: 'Sequence number', value: String(a.sequence_number ?? '—') }, { label: 'Added in snapshot', value: String(a.added_in_snapshot ?? '—') },
    ]
  } else {
    items = [
      { label: 'Entry status', value: <EntryStatusBadge status={a.status as string | null} /> }, { label: 'Type', value: String(a.file_type) }, { label: 'Format', value: String(a.format ?? '—') },
      { label: 'Size', value: formatBytes(a.size as number | null) }, { label: 'Rows', value: n('records') }, { label: 'Partition', value: partitionLabel(a.partition as Record<string, unknown>) },
      { label: 'Sequence number', value: String(a.sequence_number ?? '—') }, { label: 'Added in snapshot', value: String(a.added_in_snapshot ?? '—') },
      ...(a.referenced_data_file ? [{ label: 'Deletes rows of', value: String(a.referenced_data_file), copy: String(a.referenced_data_file) }] : []),
      { label: 'Listed by manifest', value: String(a.manifest ?? '—'), copy: String(a.manifest ?? '') },
    ]
  }
  return (
    <div className="space-y-3">
      <div>
        <h2 className="break-all font-mono text-sm font-semibold">{node.label}</h2>
        {node.path && <p className="break-all text-xs text-muted-foreground">{node.path}</p>}
      </div>
      <KeyValue items={items} />
      {(node.kind === 'data-file' || node.kind === 'delete-file') && node.path && <FileActionButtons path={node.path} fileType={String(a.file_type)} actions={actions} />}
      <RawContent tableRef={tableRef} nodeId={node.id} />
    </div>
  )
}

function DiagramDetails({ tableRef, graph, focus }: { tableRef: string; graph: LayoutGraph; focus: string | null }) {
  if (!focus) return <p className="text-sm text-muted-foreground">Click a box or snapshot circle in the diagram to see its details and highlight everything it is connected to.</p>
  let title = focus
  let path: string | null = null
  let rawId: string | null = null
  let items: { label: string; value: React.ReactNode; copy?: string }[] = []
  const list = graph.manifest_lists.find((l) => l.id === focus)
  const mf = graph.manifests.find((m) => m.id === focus)
  const stack = graph.data_stacks.find((s) => s.id === focus)
  const md = graph.metadata_files.find((f) => f.id === focus)
  if (list) {
    title = list.name; path = list.path; rawId = rawNodeFor(list.id)
    items = [{ label: 'Snapshot', value: list.snapshot_id, copy: list.snapshot_id }, { label: 'Operation', value: list.operation ?? '—' }, { label: 'Committed', value: formatTs(list.timestamp_ms) }, { label: 'Manifests', value: formatNumber(list.manifests) }]
  } else if (mf) {
    title = mf.name; path = mf.path; rawId = mf.raw
    items = [
      { label: 'Content', value: mf.content }, { label: 'Size', value: formatBytes(mf.size) }, { label: 'Live files / rows', value: `${formatNumber(mf.live_files)} / ${formatNumber(mf.live_rows)}` },
      { label: 'Entries added / existing / deleted', value: `${formatNumber(mf.added_files)} / ${formatNumber(mf.existing_files)} / ${formatNumber(mf.deleted_files)}` },
      { label: 'Used by snapshots', value: mf.used_by.join(', ') }, { label: 'Data format', value: mf.formats.join(', ') || '—' },
    ]
  } else if (stack) {
    const parent = graph.manifests.find((m) => m.id === stack.manifest_id)
    title = `${stack.kind === 'delete' ? 'Delete' : 'Data'} files of ${parent?.name ?? stack.manifest_id}`
    items = [{ label: 'Files', value: formatNumber(stack.files) }, { label: 'Rows', value: formatNumber(stack.rows) }, { label: 'Format', value: stack.formats.join(', ') || '—' }]
  } else if (md) {
    title = md.name; path = md.path
    items = [{ label: 'Version', value: md.version != null ? `v${md.version}` : '—' }, { label: 'Role', value: md.current ? 'Current (the catalog points here)' : 'Previous version' }, { label: 'Snapshots known', value: formatNumber(md.snapshot_count) }, { label: 'Written', value: md.timestamp_ms ? formatTs(md.timestamp_ms) : '—' },
      ...(md.missing ? [{ label: 'Status', value: 'File missing in storage' }] : [])]
    if (md.current) rawId = 'metadata-json'
  } else if (focus === 'catalog') {
    title = 'Catalog pointer'; path = graph.catalog.metadata_location
    items = [{ label: 'Points to', value: graph.catalog.metadata_location, copy: graph.catalog.metadata_location }]
  }
  return (
    <div className="space-y-3">
      <div>
        <h2 className="break-all font-mono text-sm font-semibold">{title}</h2>
        {path && <p className="break-all text-xs text-muted-foreground">{path}</p>}
      </div>
      <KeyValue items={items} />
      {stack && <p className="text-xs text-muted-foreground">Switch to <b>File lineage</b> and expand the manifest to list the individual files.</p>}
      <RawContent tableRef={tableRef} nodeId={focus} rawId={rawId} />
    </div>
  )
}

export function FileDiagramView({ tableRef, snapshot, resetKey }: { tableRef: string; snapshot: string | null; resetKey: string }) {
  const q = useQuery({ queryKey: ['table', tableRef, 'file-diagram', resetKey], queryFn: () => fileTreeApi.diagram(tableRef) })
  const [focus, setFocus] = React.useState<string | null>(null)
  React.useEffect(() => setFocus(null), [resetKey])
  if (q.isPending) return <LoadingBlock rows={6} label="Building the diagram" />
  if (q.isError) return <ErrorPanel error={q.error} onRetry={() => void q.refetch()} />
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,1fr)]">
      <div className="min-w-0 space-y-2">
        <FileLayoutDiagram graph={q.data} pickedSnapshot={snapshot} focus={focus} onFocus={setFocus} />
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">Text alternative ({q.data.metadata_files.length} metadata files, {q.data.manifest_lists.length} manifest lists, {q.data.manifests.length} manifests)</summary>
          <ul className="mt-1 list-disc pl-5">
            {q.data.manifest_lists.map((l) => (
              <li key={l.id}>Snapshot {l.snapshot_id} → manifest list {l.name} → {q.data.manifests.filter((m) => m.used_by.includes(l.snapshot_id)).map((m) => m.name).join(', ') || 'no manifests'}</li>
            ))}
          </ul>
        </details>
      </div>
      <div className="min-w-0 rounded-lg border bg-card p-3" aria-live="polite"><DiagramDetails tableRef={tableRef} graph={q.data} focus={focus} /></div>
    </div>
  )
}

/** Shared reset key: the lineage and diagram views reload when the table, its metadata file or the picked snapshot changes. */
function useLineageKey(tableRef: string) {
  const overview = useTableOverview(tableRef)
  const [snapshot] = useSelectedSnapshot(tableRef)
  return { snapshot, overview, resetKey: `${tableRef}|${snapshot ?? ''}|${overview.data?.table.metadata_location ?? ''}` }
}

/** Physical lineage tree: metadata.json -> manifest list -> manifests -> data / delete files. The only tree that lists files. */
export function FileLineageView({ tableRef }: { tableRef: string }) {
  const { snapshot, overview, resetKey } = useLineageKey(tableRef)
  const actions = useFileActions(tableRef)
  const [selected, setSelected] = React.useState<MetadataNode | null>(null)

  const tree = useLazyTree<MetadataNode>({
    getId: (n) => n.id,
    hasChildren: (n) => n.has_children,
    fetchChildren: async (parentId, offset) => {
      const r = await fileTreeApi.children(tableRef, { node: parentId, snapshotId: snapshot, offset, limit: 100 })
      return { nodes: r.nodes, hasMore: r.has_more }
    },
    resetKey,
  })

  // open the metadata file and its manifest list so the manifests are visible straight away
  const autoOpened = React.useRef('')
  const metaChildren = tree.children['meta']
  React.useEffect(() => {
    if (autoOpened.current === resetKey) return
    const root = tree.children['__root__']?.nodes[0]
    if (root) tree.expand(root.id)
    const ml = metaChildren?.nodes[0]
    if (ml) {
      tree.expand(ml.id)
      autoOpened.current = resetKey
    }
  }, [tree, metaChildren, resetKey])
  React.useEffect(() => setSelected(null), [resetKey])

  const rootStatus = tree.children['__root__']?.status

  return (
    <div className="space-y-3">
      <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground" aria-label="Structure levels">
        {LEVELS.map((l, i) => (
          <li key={l.kind} className="flex items-center gap-1.5" title={l.text}>
            {i > 0 && <span aria-hidden>→</span>}
            {ICONS[l.kind]}<span>{l.title}</span>
          </li>
        ))}
        <li className="ml-2">· {snapshot ? <>snapshot <code className="font-mono">{snapshot}</code></> : 'current snapshot'} · loads 100 entries at a time</li>
      </ol>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="min-w-0 rounded-lg border bg-card">
          {rootStatus === 'error' ? (
            <div className="p-3"><ErrorPanel error={new Error(tree.children['__root__']?.error ?? 'Failed to load')} onRetry={() => tree.retry(null)} /></div>
          ) : (
            <VirtualTree
              rows={tree.rows}
              ariaLabel="Table files"
              selectedId={selected?.id}
              height="68vh"
              onSelect={(n) => setSelected(n)}
              onToggle={tree.toggle}
              onExpand={tree.expand}
              onCollapse={tree.collapse}
              onLoadMore={tree.loadMore}
              onRetry={tree.retry}
              renderNode={(n) => <NodeLabel n={n} />}
            />
          )}
        </div>
        <div className="min-w-0 rounded-lg border bg-card p-3" aria-live="polite">
          {selected ? <Details tableRef={tableRef} node={selected} actions={actions} /> : <p className="text-sm text-muted-foreground">Select a manifest or file to see its details. Use the arrow keys to move, → to expand and ← to collapse.</p>}
        </div>
      </div>
      {actions.overlays}
      <p className="text-xs text-muted-foreground">Last loaded {formatTs(overview.data?.table.loaded_at_ms)}.</p>
    </div>
  )
}

/** Diagram mode of the explorer: the same chain drawn as boxes. */
export function FileDiagramMode({ tableRef }: { tableRef: string }) {
  const { snapshot, resetKey } = useLineageKey(tableRef)
  return <FileDiagramView tableRef={tableRef} snapshot={snapshot} resetKey={resetKey} />
}
