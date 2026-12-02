from __future__ import annotations

from datetime import date

import pyarrow as pa
import pytest
from conftest import SCHEMA, build_v2_table, load_handle, loc, make_rows, storage_for

from otflens.demo.fixtures import DataFileSpec, IcebergFixtureTable, LocalWriter
from otflens.domain.models import FileType
from otflens.formats.iceberg.index import FileFilter


def test_load_v2_table_and_files(wh):
    t = build_v2_table(wh)
    h, storage = load_handle(wh, t)
    tbl = h.table()
    assert tbl.format_version == 2
    assert tbl.version_count == 2
    assert tbl.current_schema_id == 0
    versions = h.list_versions()
    assert [v.operation for v in versions] == ["append", "append"]
    assert versions[-1].total_records == 250
    files = list(h.list_files())
    assert len(files) == 3
    assert sum(f.record_count for f in files) == 250
    assert all(f.file_type == FileType.DATA for f in files)
    assert {f.partition["region"] for f in files} == {"EU", "US"}
    stats = files[0].statistics
    assert stats and any(c.lower_bound is not None for c in stats.columns)


def test_manifest_listing_and_tree(wh):
    t = build_v2_table(wh)
    h, _ = load_handle(wh, t)
    ms = h.manifests()
    assert len(ms) >= 2
    assert all(m.content == 0 for m in ms)
    root = h.logical_tree("metadata")
    assert [n.id for n in root][:3] == ["metadata-json", "schemas", "partition-specs"]
    snaps = h.logical_tree("snapshots")
    assert len(snaps) == 2
    ml = h.logical_tree(snaps[0].id)
    assert ml[0].kind == "manifest-list"
    assert ml[0].has_children is False  # structure tree stops at the manifest list; files live in the lineage view
    mans = h.logical_tree(ml[0].id)
    assert mans and mans[0].kind == "manifest"
    entries = h.logical_tree(h.logical_tree(mans[0].id)[0].id)
    assert entries and entries[0].kind == "data-file"


def test_index_query_and_pagination(wh):
    t = build_v2_table(wh)
    h, _ = load_handle(wh, t)
    idx = h.ensure_index()
    rows, total = idx.query_files(int(h.table().current_version_id), FileFilter(), limit=2)
    assert total == 3 and len(rows) == 2
    rows, total = idx.query_files(None, FileFilter(partition_contains="EU"))
    assert total == 2
    groups, _ = idx.group_stats(int(h.table().current_version_id), "partition", FileFilter())
    assert {g["grp"] for g in groups} == {"region=EU", "region=US"}


def test_snapshot_selection_changes_files(wh):
    t = build_v2_table(wh)
    h, _ = load_handle(wh, t)
    first = h.list_versions()[0].version_id
    assert len(list(h.list_files(first))) == 2
    assert len(list(h.list_files())) == 3


@pytest.mark.parametrize("version", [1, 2, 3])
def test_all_format_versions_parse(wh, version):
    t = build_v2_table(wh, name=f"t{version}", version=version)
    h, _ = load_handle(wh, t)
    assert h.table().format_version == version
    assert len(list(h.list_files())) == 3
    assert h.capabilities().format_version == version


def test_schema_evolution_history(wh):
    t = build_v2_table(wh)
    fields = [dict(f) for f in SCHEMA]
    fields[2] = {**fields[2], "name": "total", "type": "double"}  # rename
    fields[0] = {**fields[0], "type": "long"}
    fields.append({"id": 6, "name": "channel", "required": False, "type": "string"})
    fields = [f for f in fields if f["id"] != 5]  # drop status
    t.set_schema(fields)
    t.commit("append", add=[DataFileSpec(make_rows(1000, 5, "EU", date(2026, 11, 3)).drop(["amount", "status"]).append_column(
        "total", pa.array([1.0] * 5)).append_column("channel", pa.array(["web"] * 5)), {"region": "EU"})])
    h, _ = load_handle(wh, t)
    changes = {(c.change, c.field_id) for c in h.schema_history()}
    assert ("renamed", 3) in changes and ("added", 6) in changes and ("dropped", 5) in changes
    assert h.capabilities().has_schema_evolution


def test_partition_evolution_and_refs(wh):
    t = build_v2_table(wh)
    first = t.snapshots[0]["snapshot-id"]
    t.set_spec([{"name": "order_date_day", "transform": "day", "source-id": 4, "field-id": 1001}])
    t.commit("append", add=[DataFileSpec(make_rows(900, 10, "EU", date(2026, 11, 4)), {"order_date_day": 20400})])
    t.add_ref("v1", "tag", first)
    t.add_ref("dev", "branch", first, max_ref_age_ms=86400000)
    t._write_metadata(t.ts)
    h, _ = load_handle(wh, t)
    cap = h.capabilities()
    assert cap.has_partition_evolution and cap.has_branches_or_tags
    assert {r.name for r in h.table().refs} == {"main", "v1", "dev"}
    assert {f.partition_spec_id for f in h.list_files()} == {0, 1}


def test_delete_files_v2_and_v3(wh):
    t = build_v2_table(wh, name="dels", version=2)
    target = t.live_data_files()[0]["file_path"]
    t.commit("delete", add_deletes=[t.write_position_deletes({target: [1, 5, 9]}, partition={"region": "EU"}),
                                     t.write_equality_deletes({"id": [3, 4]}, partition={"region": "EU"})])
    h, _ = load_handle(wh, t)
    types = {f.file_type for f in h.list_files()}
    assert {FileType.POSITION_DELETE, FileType.EQUALITY_DELETE} <= types
    cap = h.capabilities()
    assert cap.uses_position_deletes and cap.uses_equality_deletes and not cap.uses_deletion_vectors

    t3 = build_v2_table(wh, name="dv", version=3)
    target = t3.live_data_files()[0]["file_path"]
    dvs = t3.write_deletion_vectors({target: [0, 1, 2, 70000]}, partition={"region": "EU"})
    t3.commit("delete", add_deletes=dvs)
    h3, _ = load_handle(wh, t3)
    dv_files = [f for f in h3.list_files() if f.file_type == FileType.DELETION_VECTOR]
    assert len(dv_files) == 1 and dv_files[0].referenced_data_file == target
    assert h3.capabilities().uses_deletion_vectors and h3.capabilities().uses_row_lineage


def test_missing_manifest_is_recorded_not_raised(wh):
    t = build_v2_table(wh, name="broken")
    victim = t.manifests[0].path
    t.remove_physical(victim)
    h, _ = load_handle(wh, t)
    idx = h.ensure_index()
    bad = idx.rows("SELECT path,status FROM manifests WHERE status != 'ok'")
    assert len(bad) == 1 and bad[0]["path"] == victim and bad[0]["status"] == "missing"


def test_remove_files_marks_deleted(wh):
    t = build_v2_table(wh, name="rm")
    victim = t.live_data_files()[0]["file_path"]
    t.commit("delete", remove=[victim])
    h, _ = load_handle(wh, t)
    live = {f.path for f in h.list_files()}
    assert victim not in live and len(live) == 2
    old = {f.path for f in h.list_files(str(t.snapshots[0]["snapshot-id"]))}
    assert victim in old


def test_detect_from_table_path_and_metadata_file(wh):
    t = build_v2_table(wh, name="det")
    from otflens.plugins.base import get_registry

    storage = storage_for(wh, t.location)
    res = get_registry().detect(storage, t.location)
    assert res and res.format.value == "iceberg" and res.metadata_location == t.last_metadata_path
    res2 = get_registry().detect(storage, t.last_metadata_path)
    assert res2 and res2.location == t.location


def test_hadoop_style_version_hint(wh):
    location = loc(wh, "ns", "hadoop")
    t = IcebergFixtureTable(LocalWriter(), location, SCHEMA, format_version=2, metadata_style="hadoop", name="hadoop")
    t.commit("append", add=[DataFileSpec(make_rows(1, 3, "EU", date(2026, 11, 1)))])
    t.commit("append", add=[DataFileSpec(make_rows(4, 3, "EU", date(2026, 11, 1)))])
    h, _ = load_handle(wh, t)
    assert h.table().version_count == 2
