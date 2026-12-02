# Changelog

## Unreleased
### Changed
* Metadata Explorer and File Tree merged into one **Explorer** page with a mode switch: *Table structure*, *File lineage*, *Diagram*. The structure tree now stops at the manifest list (manifests/files are browsed only in File lineage); its details pane still drills into manifests and entries. An "Open file lineage" button jumps from a selected snapshot or manifest list.
* The storage tree mode was removed from the Explorer (it duplicated the Storage page). Old links (`/file-tree`, `/metadata?mode=storage`, `mode=logical`) redirect to the matching view.

## 0.1.0 - initial release
### Added
* Iceberg V1/V2/V3 metadata engine: metadata.json, manifest lists, manifests, entries, bounds decoding, deletion vectors, Puffin, Parquet reader, delete-file readers.
* On-disk file index for large tables; file explorer, grouping, lineage, history.
* Metadata/storage/comparison trees with orphan, missing, historical, outside-location classification.
* 24 diagnostics with transparent, configurable health scoring; analytics; snapshot/metadata/table diffs; schema evolution timeline.
* Scan, retention, compaction and delete-impact planners (simulations).
* Teradata compatibility rules (versioned, administrator-editable, no invented claims), SQL generator (Spark/Trino/Teradata), DDL preview generator.
* Connections (REST, Glue, filesystem, path-only; S3/MinIO/local), secret references, SSRF and path-traversal protection, five-stage connection diagnostics.
* RBAC, local/LDAP/OIDC authentication, audit log, alerts (Slack/Teams/webhook), reports (HTML/PDF), exports, golden fixtures, CLI, REST API.
* Demo Mode: generated V1/V2/V3 tables plus failure scenarios.
* React frontend, Docker/Compose, Kubernetes, Helm, Terraform, GitHub Actions, monitoring assets.
* Delta Lake and Hudi extension contracts with fixtures (contract-only).
### Known gaps
See [HANDOFF.md](HANDOFF.md).
