# OTF Lens

**Open Table Format metadata explorer, analyzer, troubleshooting and observability platform.**
Apache Iceberg (V1, V2, V3) is fully supported; Delta Lake and Apache Hudi are implemented as extension *contracts* (see [FEATURE_MATRIX.md](FEATURE_MATRIX.md)).

OTF Lens answers questions such as *what is physically inside this table, which manifests/files does a snapshot use, what changed between two snapshots, why is storage growing, are there orphan or missing files, how many files could a predicate skip, what would snapshot expiration free* - always from the table's **actual metadata**, never from placeholders. It is **read-only**: it never rewrites, expires or deletes anything.

## Quick start (local demo, no cloud credentials)

```bash
cp .env.example .env                 # dev-only credentials
docker compose up --build            # postgres, redis, minio, backend, worker, frontend, nginx
docker compose --profile demo run --rm seed   # generate demo Iceberg tables in MinIO + demo connection
# open http://localhost:8080   (user: admin, password from .env: OTFLENS_BOOTSTRAP_ADMIN_PASSWORD)
```

No Docker? Run everything natively (this is how the project was developed and tested):

```powershell
python -m venv .venv ; .\.venv\Scripts\pip install -e backend[dev]
$env:OTFLENS_DEMO_MODE="true"; $env:OTFLENS_DEMO_WAREHOUSE="$PWD\demo-warehouse"
$env:OTFLENS_BOOTSTRAP_ADMIN_PASSWORD="admin-dev-pass-1"; $env:OTFLENS_SECRET_KEY="<random 40+ chars>"
.\.venv\Scripts\python -m otflens.demo.seed          # real V1/V2/V3 Iceberg tables + failure scenarios
.\.venv\Scripts\uvicorn otflens.api.app:app --port 8000 --app-dir backend
cd frontend ; npm install ; npm run dev                # http://localhost:5173 (proxies /api)
```

CLI (same services as the UI): `otflens connection test -c "OTF Lens Demo (sample data)"`, `otflens table inspect sales.orders -c ...`, `otflens diagnostics run ... --fail-on high`, `otflens report export ... -o report.html`. See [API.md](API.md).

## What is inside

| Area | Highlights |
|------|------------|
| Metadata explorer | one Explorer page with three modes: **Table structure** (metadata.json -> schemas, specs, snapshots, refs; stops at the manifest list), **File lineage** (metadata file -> manifest list -> manifests -> data/delete files, lazy and paginated) and **Diagram**; decoded Avro, raw JSON viewer, commit graph |
| Assistant | chat panel on every table: *what changed between these two snapshots?*, health, orphans, schema, writers, retention, SQL - answers computed from real metadata (optional LLM phrasing, off by default) |
| Storage explorer | metadata-driven / storage-driven / comparison trees, orphan + missing + outside-location detection, treemap/sunburst |
| File explorer | millions of entries via an on-disk SQLite index, server-side filters/sort/group, lineage, Parquet/Puffin/delete-file/deletion-vector readers |
| Analysis | snapshot & metadata diffs, schema evolution by field id, table comparison, 24 diagnostics, transparent health score, analytics |
| What-if | scan planning, snapshot retention, compaction, delete impact (all simulations) |
| Teradata | versioned compatibility rules (no invented claims), SQL generator (Spark/Trino/Teradata), DDL preview generator |
| Enterprise | RBAC, local/LDAP/OIDC auth, audit log, secret references, SSRF + path-traversal protection, alerts (Slack/Teams/webhook), reports (HTML/PDF), exports, golden fixtures |
| Ops | Docker/Compose, Kubernetes, Helm, Terraform, GitHub Actions, Prometheus/Grafana/OpenTelemetry |

## Documentation
[ARCHITECTURE.md](ARCHITECTURE.md) · [DEVELOPMENT_PLAN.md](DEVELOPMENT_PLAN.md) · [FEATURE_MATRIX.md](FEATURE_MATRIX.md) · [API.md](API.md) · [SECURITY.md](SECURITY.md) · [TESTING.md](TESTING.md) · [DEPLOYMENT.md](DEPLOYMENT.md) · [DOCKER.md](DOCKER.md) · [KUBERNETES.md](KUBERNETES.md) · [HELM.md](HELM.md) · [TERRAFORM.md](TERRAFORM.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [TROUBLESHOOTING.md](TROUBLESHOOTING.md) · [CHANGELOG.md](CHANGELOG.md) · [HANDOFF.md](HANDOFF.md) · [docs/PLUGINS.md](docs/PLUGINS.md) · [docs/MONITORING.md](docs/MONITORING.md)

## Honest status
Read [HANDOFF.md](HANDOFF.md) for exactly what was verified (backend: 94 automated tests, ruff + mypy clean) and what was **not** (Docker/Helm/Terraform could not be executed on the authoring machine; Delta/Hudi are contract-only; Teradata release compatibility is intentionally `unknown` until an administrator records verified rules).
