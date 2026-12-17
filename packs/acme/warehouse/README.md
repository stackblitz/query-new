# Acme Freight warehouse

The Snowflake database `ACME_FREIGHT` that [packs/acme](../README.md) answers from: fictional data, generated with a fixed seed by [scripts/acme/generate.mjs](../../../scripts/acme/generate.mjs). Facts run from 2025-01-01 to 2026-09-30, so eval answers don't move with the calendar.

No Snowflake? The `MARTS` tables load into PostgreSQL with `node scripts/sample-data/postgres.mjs --load <postgres-url>`: [Try it on sample data](../../../README.md#try-it-on-sample-data).

| File | |
|---|---|
| `setup.sql` | Creates the database, the RAW, STAGING and MARTS schemas, the tables (with table and column comments), the staging views, the `CUBE_REVENUE_DAILY` semantic view and the read-only role `ACME_QUERY_RO`, and loads `data/`. Generated. |
| `verify.sql` | Read-only checks run as `ACME_QUERY_RO`: row counts and two cube totals against the generator's numbers. Generated. |
| `data.sha256` | Checksums of the generated CSVs (`data/` is not committed). Generated. |

## What's in it

Row counts are in `verify.sql`.

| Table | |
|---|---|
| `MARTS.DIM_ACCOUNTS` | Shipper accounts, including 8 internal QA accounts (`IS_TEST_ACCOUNT`) |
| `MARTS.DIM_CARRIERS` | Carriers by service mode |
| `MARTS.DIM_CALENDAR` | 2025 and 2026; fiscal years start February 1 |
| `MARTS.FCT_SHIPMENTS` | One row per shipment, with revenue, cost, on-time and lane |
| `MARTS.FCT_INVOICES` | Subscription and freight invoices, paid, open, overdue or void |
| `MARTS.FCT_SUBSCRIPTIONS` | Acme Connect subscription periods (plan and MRR) |
| `MARTS.FCT_REVENUE_DAILY` | Day × revenue basis × region × segment; read through `CUBE_REVENUE_DAILY` |
| `MARTS.FCT_SHIPMENTS_LEGACY` | Deprecated: the old TMS export, frozen at 2025-07-01 |
| `MARTS.FCT_REVENUE_FORECAST` | The 2026 plan: a forecast, not actuals |
| `RAW.CRM_ACCOUNTS`, `RAW.TMS_SHIPMENTS` | Source extracts, loaded unchanged |
| `STAGING.STG_CRM__ACCOUNTS`, `STAGING.STG_TMS__SHIPMENTS` | Typed views over RAW |

The semantic view `MARTS.CUBE_REVENUE_DAILY` has a required filter: every row exists once per `DIM_REVENUE_BASIS` (`recognized`, `booked`). It has a latest-day-of-month flag and a month-end flag for level metrics (MRR, ARR, subscribers). Some objects are deliberate traps for the scoping evals: the deprecated and forecast tables, the RAW and STAGING layers, the test accounts, and the doubled basis rows.

## Set it up (Snowflake admin)

You can also load the generator's CSVs another way (dbt seeds, for instance) as long as it builds the same database, schemas, tables, views and semantic view, and the same role and user.

Query's service user can't do this: a read-only role has no `CREATE DATABASE`, `CREATE ROLE` or `MANAGE GRANTS`. Run it as a user with **SYSADMIN** and **SECURITYADMIN** (or ACCOUNTADMIN). You need Node 20+ and the [Snowflake CLI](https://docs.snowflake.com/developer-guide/snowflake-cli/index) (`snow`) or SnowSQL: Snowsight worksheets can't `PUT` local files.

1. Generate the data and check it matches what the repo pins:

   ```sh
   node scripts/acme/generate.mjs
   cd packs/acme/warehouse
   shasum -a 256 -c data.sha256        # every line: OK
   ```

2. Create and load everything (from `packs/acme/warehouse`, because `PUT` reads `data/` relative to it):

   ```sh
   snow sql -c <admin-connection> -f setup.sql      # or: snowsql -c <admin-connection> -f setup.sql
   ```

   It is safe to rerun. The database, the schemas and the role are created only if they are missing. The tables, views, stage and semantic view are replaced, and the data is reloaded.

3. Create the Acme warehouse and Query's Acme user, give it the role, and make a token limited to it. `ACME_QUERY_WH`, `ACME_QUERY_SVC` and `ACME_QUERY_PAT` are placeholders: pick your own names (and put the user and warehouse in `org.yaml` and `demo/org.yaml`) and use your own network policy:

   ```sql
   USE ROLE SYSADMIN;
   CREATE WAREHOUSE IF NOT EXISTS ACME_QUERY_WH
     WAREHOUSE_SIZE = XSMALL AUTO_SUSPEND = 60 AUTO_RESUME = TRUE INITIALLY_SUSPENDED = TRUE
     COMMENT = 'Query Acme Freight demo only (ACME_QUERY_RO)';
   USE ROLE SECURITYADMIN;
   GRANT USAGE ON WAREHOUSE ACME_QUERY_WH TO ROLE ACME_QUERY_RO;
   CREATE USER IF NOT EXISTS ACME_QUERY_SVC
     TYPE = SERVICE
     DEFAULT_ROLE = ACME_QUERY_RO
     DEFAULT_WAREHOUSE = ACME_QUERY_WH
     DEFAULT_SECONDARY_ROLES = ()
     COMMENT = 'Query Acme Freight demo org and evals (packs/acme). Holds ACME_QUERY_RO only.';
   GRANT ROLE ACME_QUERY_RO TO USER ACME_QUERY_SVC;
   -- A token needs a network policy on the user first, e.g. the one your other Query service users have.
   ALTER USER ACME_QUERY_SVC SET NETWORK_POLICY = <that policy>;
   -- The token_secret in the result is shown once.
   ALTER USER ACME_QUERY_SVC ADD PROGRAMMATIC ACCESS TOKEN ACME_QUERY_PAT
     ROLE_RESTRICTION = 'ACME_QUERY_RO'
     DAYS_TO_EXPIRY = 365
     COMMENT = 'Query Acme Freight demo org and evals (packs/acme)';
   ```

   **A user of its own: never reuse another org's service user.** If that user's default secondary roles are `ALL`, any role granted to it is active in every one of that org's sessions. Granted `ACME_QUERY_RO`, that org's agent would read this fictional data too, including a `CUBE_REVENUE_DAILY` that may be named like its real one. `ACME_QUERY_SVC` holds `ACME_QUERY_RO` and nothing else, with no secondary roles, so the two orgs never share a session. The role restriction keeps the token to `ACME_FREIGHT` even if the user ever gains another role.

   **A warehouse of its own: never one another org's queries run on.** A role with MONITOR or OPERATE on a warehouse can see every query run on it, query text included, and OPERATE can also suspend it or abort its queries. Grant `ACME_QUERY_RO` only USAGE where you can. If your grant tooling always grants all three, the role needs a warehouse nobody else uses.

4. Store the `token_secret` as `SNOWFLAKE_ACME_TOKEN` (the pack's `warehouse.auth.secretRef`): in the env for local runs, and in the deployment's secret store for in-cluster evals.

5. Verify read-only, as the reader role:

   ```sh
   snow sql -c <admin-connection> -f verify.sql     # every row: OK = TRUE
   ```

   `verify.sql` runs `USE SECONDARY ROLES NONE` and then `USE ROLE ACME_QUERY_RO` (SYSADMIN inherits it). Without the first, an admin whose default secondary roles are `ALL` would keep SYSADMIN's privileges, and the checks would pass even with a grant missing. In Query with `ORG_CONFIG_PACK=acme`, **Settings → Admin → Databases → Edit → Test connection** should report the role as read-only.

To remove it all:

```sql
USE ROLE SYSADMIN;
DROP DATABASE IF EXISTS ACME_FREIGHT;
DROP WAREHOUSE IF EXISTS ACME_QUERY_WH;
USE ROLE SECURITYADMIN;
DROP USER IF EXISTS ACME_QUERY_SVC;
DROP ROLE IF EXISTS ACME_QUERY_RO;
```

## Changing the data

Edit the generator, run `node scripts/acme/generate.mjs`, commit the regenerated `setup.sql`, `verify.sql` and `data.sha256`, and rerun steps 1, 2 and 5. Don't start an `EVAL_PACK=acme` run until step 5 is all `OK = TRUE`: nothing at eval time notices a warehouse loaded from older data, and the cases would grade the agent against answers that data doesn't have. Step 5 checks row counts and totals only, so it can pass on older data after a change that keeps them (moving lanes, for one); rerun step 2 after every data change regardless. `npm test` fails while any of the three is stale (`packs/acme/acme-pack.test.ts`), and `node scripts/acme/generate.mjs --check` reports which. Changed data changes eval answers: rerun `node scripts/acme/expected-kpis.mjs` and commit `packs/acme/evals/fixtures/expected-kpis.json` with it (`npm test` fails while it is stale).
