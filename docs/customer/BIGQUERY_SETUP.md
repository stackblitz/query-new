# BigQuery setup: public datasets

This page connects Query to BigQuery and points it at one of Google's
public datasets, such as `bigquery-public-data.samples`. The same steps work
for your own datasets: list them instead.

Query signs in to BigQuery as one service account, for every user and
every run. It runs each query as a job in your **billing project**, which pays
for the bytes the query scans. The public data lives in another project,
`bigquery-public-data`, which Google lets any signed-in account read.

The app refuses any SQL that isn't a single read-only `SELECT`, and it asks
BigQuery for a free dry run of each query first. It refuses a query whose
estimate is above `maximumBytesBilled`. These checks are defence in depth:
**the service account's roles are the access control.**

The names below (`acme-analytics`, `qn-reader`, `BIGQUERY_KEY`) are examples:
use your own.

## 1. Billing project

Pick or create the Google Cloud project that runs and pays for the queries.
Turn on the BigQuery API in it. The project needs a billing account, or it
can use the BigQuery sandbox, which has a free monthly allowance and no card.

## 2. Service account and roles

As a project owner, with gcloud:

```sh
gcloud iam service-accounts create qn-reader --project=acme-analytics --display-name="Query (read-only)"

# BigQuery Job User: run queries as jobs in the billing project.
gcloud projects add-iam-policy-binding acme-analytics \
  --member=serviceAccount:qn-reader@acme-analytics.iam.gserviceaccount.com \
  --role=roles/bigquery.jobUser

# BigQuery Data Viewer: read tables and their metadata.
gcloud projects add-iam-policy-binding acme-analytics \
  --member=serviceAccount:qn-reader@acme-analytics.iam.gserviceaccount.com \
  --role=roles/bigquery.dataViewer
```

The public datasets need no grant: Google already lets any account read them.
**BigQuery Data Viewer** is for the datasets in your own projects. To grant it
on single datasets only, run this instead of the project-wide binding above:

```sql
GRANT `roles/bigquery.dataViewer` ON SCHEMA `acme-analytics.marts`
TO "serviceAccount:qn-reader@acme-analytics.iam.gserviceaccount.com";
```

Grant nothing else. BigQuery Data Editor, Data Owner and Admin, and the basic
Editor and Owner roles, can all write.

### Query time limits

Each query job carries its own time limit (`jobTimeoutMs`), so BigQuery stops
it even if Query's server goes away first. A job's own limit overrides the
project's or organization's `default_query_job_timeout_ms`. So Query reads
that default first, once per connection, from
``region-<location>.INFORMATION_SCHEMA.EFFECTIVE_PROJECT_OPTIONS``, and never
sends a longer limit than yours.

Reading it needs the `bigquery.config.get` permission on the billing project.
**BigQuery Job User** includes it. If you use a custom role instead, add
`bigquery.config.get`. Without it, queries still run and still never get a
longer limit than yours: a job with a deadline of 5 minutes or less (the
lowest default BigQuery allows) carries it, and a longer one carries none, so
your default applies to it. Query still cancels that job at its deadline,
but if Query's server goes away first, only your default (or BigQuery's
own maximum, when you have none) stops it. The server logs this once per
connection.

**Settings → Admin → Databases → Test connection** shows it too, in the
**Default job timeout** check: the default it read (or that none is set), or a
warning when it couldn't read one. The warning doesn't fail the test. When
access is denied, the warning's **How to fix** has the
`roles/bigquery.jobUser` grant, and the command that adds
`bigquery.config.get` to a custom role: with `--project` for a role defined on
the project, or `--organization` for one defined on the organization. If the
service account already has the permission, an IAM deny policy on
`bigquery.googleapis.com/config.get` gives the same warning, and no grant
overrides it: check deny policies on the project, its folders and the
organization.

## 3. Key

Create a JSON key for the service account:

```sh
gcloud iam service-accounts keys create qn-reader-key.json \
  --iam-account=qn-reader@acme-analytics.iam.gserviceaccount.com
```

In Query, open **Settings → Admin → Secrets** and save the whole JSON
file as a secret, for example `BIGQUERY_KEY`. Then delete the local file.

Some organizations block key creation (`iam.disableServiceAccountKeyCreation`).
They need Workload Identity Federation, which Query doesn't support yet.

## 4. The connection

Open **Settings → Admin → Config files** and add the connection to
`org.yaml`:

```yaml
connections:
  public:
    type: bigquery
    label: Public data
    description: Google's public sample datasets, e.g. Shakespeare word counts and US natality.
    default: true
    projectId: acme-analytics
    location: US
    datasets: [bigquery-public-data.samples]
    maximumBytesBilled: 10737418240
    auth: { mode: service-account-json, secretRef: secret:BIGQUERY_KEY }
```

- `projectId` is the billing project's id (not its display name).
- `location` is where the datasets are. Google's public datasets are in the
  `US` multi-region. A query can only read datasets in one location.
- `datasets` lists what the agent may answer from. A `project.dataset` entry
  names a dataset in another project, as here. A plain `dataset` is in the
  billing project. Listing and describing tables stay inside these datasets.
- `maximumBytesBilled` is the most one query may scan, in bytes (default
  10 GB). The dry run refuses a query above it before it runs.

Every field is described in [ORG_CONFIG.md](ORG_CONFIG.md).

If the org already has a Snowflake connection, keep its `default: true` and
leave it out here. With two or more connections, each one needs a
`description`. The agent reads the descriptions to pick the database for each
question, and it names in its answer which numbers came from which database.

## 5. Try it

Ask in chat, for example: *"Which Shakespeare works use the word 'love' the
most?"* The agent lists the tables in `bigquery-public-data.samples`,
describes `shakespeare`, and writes BigQuery SQL that names every table in
full: `` `bigquery-public-data.samples.shakespeare` ``. Each query and its
outcome appear in **Settings → Admin → Query history**.

## What runs on BigQuery today

The agent's tools run on BigQuery: listing tables, describing them and
running SQL, in chat and its sub-agents. Saved SQL runs on the connection
it was written for, BigQuery included: dashboards, workflow apps, scheduled
queries, CSV downloads and re-running a chart's SQL.
