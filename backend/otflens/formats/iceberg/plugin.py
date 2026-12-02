"""Apache Iceberg format plugin (V1, V2, V3)."""

from __future__ import annotations

import base64
import itertools
import json
import threading
from collections.abc import Callable, Iterator
from typing import Any

import fastavro

from otflens.config import get_settings
from otflens.domain.models import (
    FieldChange,
    FileRef,
    FileType,
    MetadataNode,
    Table,
    TableCapabilities,
    TableFormat,
    Version,
)
from otflens.errors import MetadataError, NotFound, ObjectMissing, StorageError
from otflens.formats.iceberg.index import (
    FileFilter,
    FileIndex,
    field_type_map,
    index_path_for,
    row_to_fileref,
)
from otflens.formats.iceberg.manifests import (
    ManifestInfo,
    ManifestReader,
    _jsonable,
    entry_to_fileref,
    read_manifest_list,
)
from otflens.formats.iceberg.metadata import (
    IcebergMetadata,
    SnapshotMeta,
    metadata_file_version,
    parse_metadata_bytes,
)
from otflens.formats.iceberg.types import is_nested
from otflens.plugins.base import DetectionResult, FormatPlugin, TableHandle
from otflens.storage.base import AuthorizedStorage
from otflens.storage.paths import basename, join_uri

GEO_TYPES = ("geometry", "geography")
SUPPORTS_BASE = [
    "metadata_tree", "snapshots", "manifests", "files", "storage_tree", "schema_history", "partition_history",
    "scan_planning", "retention_planner", "compaction_planner", "analytics", "diagnostics", "parquet_reader",
    "puffin_reader", "diff", "teradata", "sql_generator", "raw_metadata",
]


def find_latest_metadata(storage: AuthorizedStorage, table_location: str) -> str | None:
    """Locate the latest metadata.json for a table directory (version-hint.text first, then highest version)."""
    meta_dir = join_uri(table_location, "metadata")
    hint = join_uri(meta_dir, "version-hint.text")
    try:
        if storage.exists(hint):
            ver = storage.read_all(hint, max_bytes=1024).decode().strip()
            for cand in (f"v{ver}.metadata.json", f"{ver}.metadata.json", f"v{ver}.gz.metadata.json", f"v{ver}.metadata.json.gz"):
                p = join_uri(meta_dir, cand)
                if storage.exists(p):
                    return p
    except StorageError:
        pass
    best: tuple[int, int, str] | None = None
    for obj in storage.list(meta_dir, recursive=False):
        v = metadata_file_version(obj.path)
        if v is None:
            continue
        key = (v, obj.mtime_ms or 0, obj.path)
        if best is None or key > best:
            best = key
    return best[2] if best else None


class IcebergPlugin(FormatPlugin):
    format = TableFormat.ICEBERG
    display_name = "Apache Iceberg"

    def detect(self, storage: AuthorizedStorage, location: str) -> DetectionResult | None:
        loc = location.rstrip("/")
        if metadata_file_version(loc) is not None or loc.endswith(".metadata.json") or loc.endswith(".metadata.json.gz"):
            return DetectionResult(TableFormat.ICEBERG, location=loc.rsplit("/metadata/", 1)[0], metadata_location=loc)
        try:
            latest = find_latest_metadata(storage, loc)
        except StorageError:
            return None
        if latest:
            return DetectionResult(TableFormat.ICEBERG, location=loc, metadata_location=latest)
        return None

    def load_table(self, storage, location, *, metadata_location=None, ident=None) -> IcebergTableHandle:
        if metadata_location is None:
            metadata_location = find_latest_metadata(storage, location)
            if metadata_location is None:
                raise NotFound(
                    f"No Iceberg metadata found under {location}",
                    hint="Expected <location>/metadata/*.metadata.json (or point directly at a metadata.json file).",
                )
        storage.allow(metadata_location.rsplit("/", 1)[0])
        try:
            data = storage.read_all(metadata_location, max_bytes=256 * 1024 * 1024)
        except ObjectMissing as exc:
            raise MetadataError(f"Metadata file is missing: {metadata_location}", hint="The catalog points at a metadata file that no longer exists.") from exc
        md = parse_metadata_bytes(data, metadata_location)
        # the table's declared location is authorised for reads (data/metadata files live beneath it)
        storage.allow(md.location)
        return IcebergTableHandle(storage, md, ident=ident or md.location)


class IcebergTableHandle(TableHandle):
    format = TableFormat.ICEBERG

    def __init__(self, storage: AuthorizedStorage, md: IcebergMetadata, ident: str):
        self.storage = storage
        self.md = md
        self.ident = ident
        self._manifest_cache: dict[int, list[ManifestInfo]] = {}
        self._lock = threading.RLock()
        self._index: FileIndex | None = None
        self._delete_usage: dict[str, bool] | None = None
        self.loaded_at_ms = int(__import__("time").time() * 1000)

    # --------------------------------------------------------------- identity
    @property
    def metadata_location(self) -> str | None:
        return self.md.metadata_location

    # --------------------------------------------------------------- TableHandle API
    def table(self) -> Table:
        md = self.md
        name = md.properties.get("name") or self.ident.rsplit(".", 1)[-1].rsplit("/", 1)[-1]
        ns = self.ident.split(".")[:-1] if "/" not in self.ident else []
        return Table(
            ident=self.ident, name=name, namespace=ns, format=TableFormat.ICEBERG, format_version=md.format_version,
            table_uuid=md.table_uuid, location=md.location, metadata_location=md.metadata_location,
            current_version_id=str(md.current_snapshot_id) if md.current_snapshot_id is not None else None,
            current_schema_id=md.current_schema_id, current_spec_id=md.default_spec_id,
            default_sort_order_id=md.default_sort_order_id, last_updated_ms=md.last_updated_ms, properties=md.properties,
            schemas=md.schemas, partition_specs=md.specs, sort_orders=md.sort_orders, refs=md.ref_list(),
            version_count=len(md.snapshots), capabilities=self.capabilities(), loaded_at_ms=self.loaded_at_ms,
        )

    def capabilities(self) -> TableCapabilities:
        md = self.md
        types: list[str] = []
        for s in md.schemas:
            for _, (_, f) in s.flat().items():
                types.append(f.type)
        transforms = sorted({f.transform for sp in md.specs for f in sp.fields})
        usage = self.delete_usage()
        cur = md.current_schema
        has_defaults = any(
            f.initial_default is not None or f.write_default is not None for s in md.schemas for _, (_, f) in s.flat().items()
        )
        supports = list(SUPPORTS_BASE)
        if md.format_version >= 2:
            supports += ["delete_impact", "delete_readers"]
        if md.format_version >= 3:
            supports += ["deletion_vectors", "row_lineage"]
        return TableCapabilities(
            format=TableFormat.ICEBERG, format_version=md.format_version,
            uses_position_deletes=usage["position"], uses_equality_deletes=usage["equality"], uses_deletion_vectors=usage["dv"],
            uses_row_lineage=md.format_version >= 3 and (md.next_row_id is not None or any(s.first_row_id is not None for s in md.snapshots)),
            uses_nested_types=any(t.startswith(("struct<", "list<", "map<")) for t in types) or bool(
                cur and any(f.children for f in cur.fields)),
            uses_variant_type=any(t == "variant" for t in types), uses_geo_types=any(t.startswith(GEO_TYPES) for t in types),
            uses_default_values=has_defaults, uses_unknown_type=any(t == "unknown" for t in types),
            uses_timestamp_nanos=any(t in ("timestamp_ns", "timestamptz_ns") for t in types),
            partition_transforms=sorted({t.split("[")[0] for t in transforms}),
            has_partition_evolution=len(md.specs) > 1, has_schema_evolution=len(md.schemas) > 1,
            has_branches_or_tags=any(k != "main" for k in md.refs), has_statistics_files=bool(md.statistics or md.partition_statistics),
            has_encryption=bool(md.encryption_keys), supports=supports,
        )

    def delete_usage(self) -> dict[str, bool]:
        """Cheap probe of delete-file use in the current snapshot from manifest-list/snapshot summary counters."""
        if self._delete_usage is not None:
            return self._delete_usage
        usage = {"position": False, "equality": False, "dv": False}
        cur = self.md.current_snapshot
        if cur is not None and self.md.format_version >= 2:
            sm = cur.summary
            pos = int(sm.get("total-position-deletes", 0) or 0)
            eq = int(sm.get("total-equality-deletes", 0) or 0)
            usage["position"] = pos > 0
            usage["equality"] = eq > 0
            try:
                for m in self.manifests(cur.snapshot_id):
                    if m.content == 1 and ((m.added_files_count or 0) + (m.existing_files_count or 0)) > 0:
                        for e in itertools.islice(ManifestReader(self.storage, m).iter_entries(), 500):
                            df = e.data_file
                            if e.status == 2:
                                continue
                            fmt = (df.get("file_format") or "").upper()
                            if df.get("content") == 2:
                                usage["equality"] = True
                            elif fmt == "PUFFIN":
                                usage["dv"] = True
                            else:
                                usage["position"] = True
            except Exception:  # noqa: BLE001 - probe only; the diagnostics report unreadable manifests explicitly
                pass
        self._delete_usage = usage
        return usage

    def list_versions(self) -> list[Version]:
        return self.md.to_versions()

    def schema_history(self) -> list[FieldChange]:
        md = self.md
        first_use: dict[int, SnapshotMeta] = {}
        for s in sorted(md.snapshots, key=lambda x: (x.timestamp_ms, x.snapshot_id)):
            if s.schema_id is not None and s.schema_id not in first_use:
                first_use[s.schema_id] = s
        changes: list[FieldChange] = []
        ordered = sorted(md.schemas, key=lambda s: s.schema_id)
        for prev, cur in itertools.pairwise(ordered):
            pf, cf = prev.flat(), cur.flat()
            snap = first_use.get(cur.schema_id)
            common: dict[str, Any] = {"version_id": str(snap.snapshot_id) if snap else None, "timestamp_ms": snap.timestamp_ms if snap else None,
                      "schema_id": cur.schema_id}
            for fid, (cpath, cfield) in cf.items():
                if fid not in pf:
                    changes.append(FieldChange(field_id=fid, change="added", new_name=cpath, new_type=cfield.type, **common))
                    continue
                ppath, pfield = pf[fid]
                if ppath != cpath:
                    changes.append(FieldChange(field_id=fid, change="renamed", old_name=ppath, new_name=cpath, old_type=pfield.type,
                                               new_type=cfield.type, **common))
                if pfield.type != cfield.type and not (is_nested_str(pfield.type) and is_nested_str(cfield.type)):
                    changes.append(FieldChange(field_id=fid, change="retyped", old_name=ppath, new_name=cpath, old_type=pfield.type,
                                               new_type=cfield.type, **common))
                if pfield.required != cfield.required:
                    changes.append(FieldChange(field_id=fid, change="required_changed", old_name=ppath, new_name=cpath,
                                               old_type="required" if pfield.required else "optional",
                                               new_type="required" if cfield.required else "optional", **common))
            for fid, (ppath, pfield) in pf.items():
                if fid not in cf:
                    changes.append(FieldChange(field_id=fid, change="dropped", old_name=ppath, old_type=pfield.type, **common))
        return changes

    def classify_path(self, path: str) -> FileType:
        n = basename(path).lower()
        if n.endswith((".metadata.json", ".metadata.json.gz")) or n == "version-hint.text":
            return FileType.METADATA
        if n.startswith("snap-") and n.endswith(".avro"):
            return FileType.MANIFEST_LIST
        if n.endswith(".stats") or n.endswith(".puffin"):
            return FileType.STATISTICS
        if n.endswith(".avro"):
            return FileType.MANIFEST
        if "delete" in n and n.endswith((".parquet", ".orc", ".avro")):
            return FileType.POSITION_DELETE
        if n.endswith((".parquet", ".orc")):
            return FileType.DATA
        return FileType.OTHER

    def raw_metadata(self) -> dict[str, Any]:
        return self.md.raw

    # --------------------------------------------------------------- manifests
    def resolve_snapshot(self, snapshot_id: str | int | None) -> SnapshotMeta | None:
        if snapshot_id is None:
            return self.md.current_snapshot
        s = self.md.snapshot(snapshot_id)
        if s is None:
            raise NotFound(f"Snapshot {snapshot_id} does not exist in this table")
        return s

    def manifests(self, snapshot_id: int | str | None = None) -> list[ManifestInfo]:
        snap = self.resolve_snapshot(snapshot_id)
        if snap is None:
            return []
        with self._lock:
            cached = self._manifest_cache.get(snap.snapshot_id)
        if cached is not None:
            return cached
        if snap.manifest_list:
            infos = read_manifest_list(self.storage, snap.manifest_list, snap.snapshot_id)
        else:  # V1 snapshots may carry an inline list of manifest paths
            infos = []
            for p in snap.manifests:
                mi = ManifestInfo(path=p, length=None, partition_spec_id=None, content=0, sequence_number=None,
                                  min_sequence_number=None, added_snapshot_id=snap.snapshot_id, added_files_count=None,
                                  existing_files_count=None, deleted_files_count=None, added_rows_count=None,
                                  existing_rows_count=None, deleted_rows_count=None, source_snapshot_id=snap.snapshot_id)
                try:
                    h = ManifestReader(self.storage, mi).read_header()
                    mi.partition_spec_id = h.spec_id
                except StorageError:
                    pass
                infos.append(mi)
        with self._lock:
            self._manifest_cache[snap.snapshot_id] = infos
        return infos

    def all_manifest_lists(self, *, tolerate_errors: bool = True) -> tuple[dict[int, list[ManifestInfo]], dict[int, str]]:
        out: dict[int, list[ManifestInfo]] = {}
        errors: dict[int, str] = {}
        for s in self.md.snapshots:
            try:
                out[s.snapshot_id] = self.manifests(s.snapshot_id)
            except Exception as exc:  # noqa: BLE001 - recorded; surfaced by the structural diagnostics
                if not tolerate_errors:
                    raise
                errors[s.snapshot_id] = getattr(exc, "message", str(exc))
        return out, errors

    # --------------------------------------------------------------- index
    def index(self) -> FileIndex:
        if self._index is None:
            self._index = FileIndex(index_path_for(self.md.metadata_location or self.md.location))
        return self._index

    def ensure_index(self, progress=None, cancel: Callable[[], None] | None = None) -> FileIndex:
        idx = self.index()
        if idx.is_built():
            return idx
        by_snapshot, self.manifest_list_errors = self.all_manifest_lists()
        idx.build(self.storage, self.md, by_snapshot, concurrency=get_settings().manifest_read_concurrency,
                  progress=progress, cancel=cancel)
        return idx

    manifest_list_errors: dict[int, str] = {}

    def list_files(self, version_id: str | None = None) -> Iterator[FileRef]:
        snap = self.resolve_snapshot(version_id)
        if snap is None:
            return
        idx = self.ensure_index()
        for row in idx.iter_live(snap.snapshot_id):
            yield row_to_fileref(row, with_stats=True)

    def field_types(self) -> dict[int, tuple[str, str]]:
        return field_type_map(self.md)

    # --------------------------------------------------------------- logical tree
    def logical_tree(self, node_id: str | None = None, *, offset: int = 0, limit: int = 200) -> list[MetadataNode]:
        md = self.md
        if node_id in (None, "root"):
            return [MetadataNode(id="table", label=self.table().name, kind="table", has_children=True,
                                 attrs={"format_version": md.format_version, "location": md.location})]
        if node_id == "table":
            return [MetadataNode(id="metadata", label="Metadata", kind="metadata", has_children=True)]
        if node_id == "metadata":
            cur = md.current_snapshot
            return [
                MetadataNode(id="metadata-json", label=basename(md.metadata_location or "metadata.json"), kind="metadata-json",
                             path=md.metadata_location),
                MetadataNode(id="schemas", label="Schemas", kind="schemas", has_children=bool(md.schemas), count=len(md.schemas)),
                MetadataNode(id="partition-specs", label="Partition Specs", kind="partition-specs", has_children=bool(md.specs), count=len(md.specs)),
                MetadataNode(id="sort-orders", label="Sort Orders", kind="sort-orders", has_children=bool(md.sort_orders), count=len(md.sort_orders)),
                MetadataNode(id="snapshots", label="Snapshots", kind="snapshots", has_children=bool(md.snapshots), count=len(md.snapshots),
                             attrs={"current": str(cur.snapshot_id) if cur else None}),
                MetadataNode(id="snapshot-log", label="Snapshot Log", kind="snapshot-log", has_children=bool(md.snapshot_log), count=len(md.snapshot_log)),
                MetadataNode(id="metadata-log", label="Metadata Log", kind="metadata-log", has_children=bool(md.metadata_log), count=len(md.metadata_log)),
                MetadataNode(id="refs", label="Refs", kind="refs", has_children=bool(md.refs), count=len(md.refs)),
                MetadataNode(id="statistics", label="Statistics", kind="statistics",
                             has_children=bool(md.statistics or md.partition_statistics), count=len(md.statistics) + len(md.partition_statistics)),
                MetadataNode(id="properties", label="Properties", kind="properties", has_children=bool(md.properties), count=len(md.properties)),
            ]
        page = lambda seq: seq[offset: offset + limit]  # noqa: E731
        if node_id == "schemas":
            return [MetadataNode(id=f"schema:{s.schema_id}", label=f"Schema {s.schema_id}" + (" (current)" if s.schema_id == md.current_schema_id else ""),
                                 kind="schema", count=len(s.flat())) for s in page(md.schemas)]
        if node_id == "partition-specs":
            return [MetadataNode(id=f"spec:{s.spec_id}", label=f"Spec {s.spec_id}" + (" (default)" if s.spec_id == md.default_spec_id else ""),
                                 kind="partition-spec", count=len(s.fields)) for s in page(md.specs)]
        if node_id == "sort-orders":
            return [MetadataNode(id=f"sortorder:{s.order_id}", label=f"Sort order {s.order_id}", kind="sort-order", count=len(s.fields))
                    for s in page(md.sort_orders)]
        if node_id == "snapshots":
            ordered = sorted(md.snapshots, key=lambda s: s.timestamp_ms, reverse=True)
            return [self._snapshot_node(s) for s in page(ordered)]
        if node_id == "snapshot-log":
            return [MetadataNode(id=f"snaplog:{offset + i}", label=f"{e.get('snapshot-id')} @ {e.get('timestamp-ms')}", kind="snapshot-log-entry",
                                 attrs=e) for i, e in enumerate(page(md.snapshot_log))]
        if node_id == "metadata-log":
            return [MetadataNode(id=f"metalog:{offset + i}", label=basename(e.get("metadata-file", "")), kind="metadata-log-entry",
                                 path=e.get("metadata-file"), attrs=e) for i, e in enumerate(page(md.metadata_log))]
        if node_id == "refs":
            return [MetadataNode(id=f"ref:{r.name}", label=f"{r.name} ({r.kind}) -> {r.version_id}", kind=f"ref-{r.kind}",
                                 attrs=r.model_dump()) for r in page(md.ref_list())]
        if node_id == "statistics":
            nodes = [MetadataNode(id=f"stats:{e.get('snapshot-id')}", label=basename(e.get("statistics-path", "")), kind="statistics-file",
                                  path=e.get("statistics-path"), attrs={"snapshot_id": e.get("snapshot-id"), "size": e.get("file-size-in-bytes"),
                                                                       "blobs": len(e.get("blob-metadata", []))}) for e in md.statistics]
            nodes += [MetadataNode(id=f"pstats:{e.get('snapshot-id')}", label=basename(e.get("statistics-path", "")), kind="partition-statistics-file",
                                   path=e.get("statistics-path"), attrs={"snapshot_id": e.get("snapshot-id")}) for e in md.partition_statistics]
            return page(nodes)
        if node_id == "properties":
            return [MetadataNode(id=f"prop:{k}", label=f"{k} = {v}", kind="property") for k, v in page(sorted(md.properties.items()))]
        if node_id.startswith("snapshot:"):
            sid = int(node_id.split(":")[1])
            snap = self.resolve_snapshot(sid)
            assert snap is not None
            if not snap.manifest_list and not snap.manifests:
                return []
            label = basename(snap.manifest_list) if snap.manifest_list else "inline manifests (V1)"
            # The structure tree stops here: manifests and files are browsed in the file-lineage view (``file_tree``).
            # ``mlist:``/``manifest:``/``entries:`` ids still resolve below for deep links and the raw viewer.
            return [MetadataNode(id=f"mlist:{sid}", label=label, kind="manifest-list", path=snap.manifest_list, has_children=False,
                                 count=len(self.manifests(sid)), attrs={"lineage": True})]
        if node_id.startswith("mlist:"):
            sid = int(node_id.split(":")[1])
            infos = self.manifests(sid)
            out = []
            for i, m in list(enumerate(infos))[offset: offset + limit]:
                badges = [m.content_name]
                if m.deleted_files_count:
                    badges.append(f"{m.deleted_files_count} deleted")
                out.append(MetadataNode(id=f"manifest:{sid}:{i}", label=basename(m.path), kind="manifest", path=m.path, has_children=True,
                                        count=m.entry_count, badges=badges, attrs={"content": m.content_name, "spec_id": m.partition_spec_id}))
            return out
        if node_id.startswith("manifest:"):
            _, sid_s, i_s = node_id.split(":")
            m = self.manifests(int(sid_s))[int(i_s)]
            return [MetadataNode(id=f"entries:{sid_s}:{i_s}", label="Manifest Entries", kind="manifest-entries", has_children=bool(m.entry_count),
                                 count=m.entry_count, path=m.path)]
        if node_id.startswith("entries:"):
            _, sid_s, i_s = node_id.split(":")
            m = self.manifests(int(sid_s))[int(i_s)]
            ft = self.field_types()
            out = []
            rd = ManifestReader(self.storage, m)
            for e in itertools.islice(rd.iter_entries(), offset, offset + limit):
                ref = entry_to_fileref(e, m, field_types=ft, include_stats=False)
                is_delete = ref.file_type != FileType.DATA
                out.append(MetadataNode(
                    id=f"file:{ref.path}", label=basename(ref.path), kind="delete-file" if is_delete else "data-file", path=ref.path,
                    badges=[ref.status.value if ref.status else "", ref.content_type or ""],
                    attrs={"records": ref.record_count, "size": ref.size_bytes, "partition": ref.partition, "manifest": m.path},
                ))
            return out
        raise NotFound(f"Unknown tree node '{node_id}'")

    def _snapshot_node(self, s: SnapshotMeta) -> MetadataNode:
        refs = [n for n, r in self.md.refs.items() if r.get("snapshot-id") == s.snapshot_id]
        badges = [s.summary.get("operation", "")] + refs
        if s.snapshot_id == self.md.current_snapshot_id:
            badges.append("current")
        return MetadataNode(id=f"snapshot:{s.snapshot_id}", label=str(s.snapshot_id), kind="snapshot", has_children=bool(s.manifest_list or s.manifests),
                            badges=[b for b in badges if b], attrs={"timestamp_ms": s.timestamp_ms, "parent": s.parent_snapshot_id})

    # --------------------------------------------------------------- raw viewers
    def node_raw(self, node_id: str, *, limit: int = 200) -> dict[str, Any]:
        """The raw/decoded representation backing a tree node; never synthesised."""
        md = self.md
        if node_id in ("table", "metadata", "metadata-json"):
            return {"source": md.metadata_location, "kind": "metadata.json", "content": md.raw}
        mapping = {
            "schemas": md.raw.get("schemas", [md.raw.get("schema")] if "schema" in md.raw else []),
            "partition-specs": md.raw.get("partition-specs", [md.raw.get("partition-spec")] if "partition-spec" in md.raw else []),
            "sort-orders": md.raw.get("sort-orders", []), "snapshots": md.raw.get("snapshots", []),
            "snapshot-log": md.raw.get("snapshot-log", []), "metadata-log": md.raw.get("metadata-log", []),
            "refs": md.raw.get("refs", {}), "statistics": md.raw.get("statistics", []),
            "properties": md.raw.get("properties", {}),
        }
        if node_id in mapping:
            return {"source": md.metadata_location, "kind": node_id, "content": mapping[node_id]}
        kind, _, rest = node_id.partition(":")
        if kind == "schema":
            s = next((x for x in md.raw.get("schemas", []) if x.get("schema-id") == int(rest)), None)
            if s is None and "schema" in md.raw and int(rest) == md.raw["schema"].get("schema-id", 0):
                s = md.raw["schema"]
            return {"source": md.metadata_location, "kind": "schema", "content": s}
        if kind == "spec":
            s = next((x for x in md.raw.get("partition-specs", []) if x.get("spec-id") == int(rest)), None)
            return {"source": md.metadata_location, "kind": "partition-spec", "content": s}
        if kind == "sortorder":
            s = next((x for x in md.raw.get("sort-orders", []) if x.get("order-id") == int(rest)), None)
            return {"source": md.metadata_location, "kind": "sort-order", "content": s}
        if kind == "snapshot":
            s = self.resolve_snapshot(int(rest))
            return {"source": md.metadata_location, "kind": "snapshot", "content": s.raw if s else None}
        if kind == "ref":
            return {"source": md.metadata_location, "kind": "ref", "content": {rest: md.refs.get(rest)}}
        if kind in ("metalog", "snaplog"):
            log = md.metadata_log if kind == "metalog" else md.snapshot_log
            idx = int(rest)
            if not 0 <= idx < len(log):
                raise NotFound(f"There is no {kind} entry {idx} (the log has {len(log)} entries)")
            entry = log[idx]
            if kind == "snaplog":
                snap = self.resolve_snapshot(int(entry["snapshot-id"])) if entry.get("snapshot-id") is not None else None
                return {"source": md.metadata_location, "kind": "snapshot-log entry",
                        "content": {"log_entry": entry, "snapshot_in_current_metadata": snap.raw if snap else None}}
            path = str(entry.get("metadata-file") or "")
            try:
                previous = parse_metadata_bytes(self.storage.read_all(path, max_bytes=64 * 1024 * 1024), path).raw
            except Exception as exc:  # noqa: BLE001 - a log entry whose file is gone or unreadable is itself a finding
                return {"source": path, "kind": "metadata-log entry (file not readable)",
                        "content": {"log_entry": entry, "read_error": getattr(exc, "message", None) or type(exc).__name__,
                                    "hint": "Metadata files that are no longer in storage were probably removed by cleanup (write.metadata.delete-after-commit)."}}
            return {"source": path, "kind": "previous metadata.json", "content": previous}
        if kind in ("stats", "pstats"):
            items = md.statistics if kind == "stats" else md.partition_statistics
            found = next((e for e in items if str(e.get("snapshot-id")) == rest), None)
            if found is None:
                raise NotFound(f"No {'partition ' if kind == 'pstats' else ''}statistics entry for snapshot {rest}")
            return {"source": md.metadata_location, "kind": "statistics file entry" if kind == "stats" else "partition statistics file entry", "content": found}
        if kind == "prop":
            if rest not in md.properties:
                raise NotFound(f"Property '{rest}' is not set")
            return {"source": md.metadata_location, "kind": "property", "content": {rest: md.properties[rest]}}
        if kind in ("mlist",):
            snap = self.resolve_snapshot(int(rest))
            if not snap or not snap.manifest_list:
                return {"source": None, "kind": "manifest-list", "content": [m.to_dict() for m in self.manifests(int(rest))]}
            return {"source": snap.manifest_list, "kind": "manifest-list (decoded Avro)",
                    "content": decode_avro(self.storage, snap.manifest_list, limit=limit)}
        if kind in ("manifest", "entries"):
            sid, i = rest.split(":")
            m = self.manifests(int(sid))[int(i)]
            return {"source": m.path, "kind": "manifest (decoded Avro)", "content": decode_avro(self.storage, m.path, limit=limit)}
        if kind == "file":
            return self.entry_raw(rest)
        raise NotFound(f"No raw representation for node '{node_id}'")

    def entry_raw(self, path: str) -> dict[str, Any]:
        idx = self.ensure_index()
        hist = idx.file_history(path)
        if not hist:
            raise NotFound(f"File {path} is not referenced by any manifest entry")
        m = ManifestInfo(path=hist[-1]["manifest"], length=None, partition_spec_id=None, content=0, sequence_number=None, min_sequence_number=None,
                         added_snapshot_id=None, added_files_count=None, existing_files_count=None, deleted_files_count=None,
                         added_rows_count=None, existing_rows_count=None, deleted_rows_count=None)
        for e in ManifestReader(self.storage, m).iter_entries():
            if e.data_file.get("file_path") == path:
                return {"source": m.path, "kind": "manifest entry (decoded Avro)",
                        "content": {"status": e.status, "snapshot_id": e.snapshot_id, "sequence_number": e.sequence_number,
                                    "file_sequence_number": e.file_sequence_number, "data_file": _decode_record(e.data_file)}}
        raise NotFound(f"Entry for {path} not found in {m.path}")


def is_nested_str(t: str) -> bool:
    return t.startswith(("struct<", "list<", "map<"))


def _decode_record(v: Any) -> Any:
    if isinstance(v, list) and v and all(isinstance(x, dict) and set(x) == {"key", "value"} for x in v):
        return {str(x["key"]): _decode_record(x["value"]) for x in v}
    if isinstance(v, dict):
        return {k: _decode_record(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_decode_record(x) for x in v]
    return _jsonable(v)


def decode_avro(storage: AuthorizedStorage, path: str, *, limit: int = 200) -> dict[str, Any]:
    """Generic Avro decode used by the raw viewer: header metadata, writer schema and the first ``limit`` records."""
    with storage.open(path) as fh:
        reader: Any = fastavro.reader(fh)
        header: dict[str, Any] = {}
        for k, v in reader.metadata.items():
            if isinstance(v, bytes):
                v = v.decode("utf-8", "replace")
            try:
                header[k] = json.loads(v) if k in ("schema", "partition-spec") else v
            except (TypeError, json.JSONDecodeError):
                header[k] = v
        records: list[Any] = []
        total = 0
        for rec in reader:
            total += 1
            if len(records) < limit:
                records.append(_decode_record(rec))
    return {"header": header, "writer_schema": _jsonable(reader.writer_schema), "record_count": total,
            "records_shown": len(records), "records": records}


def encode_node_id(prefix: str, value: str) -> str:
    return f"{prefix}:{base64.urlsafe_b64encode(value.encode()).decode()}"


__all__ = ["IcebergPlugin", "IcebergTableHandle", "FileFilter", "decode_avro", "find_latest_metadata", "is_nested"]
