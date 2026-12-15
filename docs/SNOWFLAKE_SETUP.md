# Snowflake setup

Query connects to Snowflake as one service user, for every user and every
run. Give that user a role that can only read the data the agent should answer
from. The app refuses SQL that isn't a single read-only statement
(`validateReadOnlyQuery`, `src/lib/warehouse/adapters/snowflake/queries.ts`), but that check is
defence in depth: **the read-only role is the access control.** See
[SECURITY.md](SECURITY.md).

The names below (`QUERY_NEW_READER`, `QUERY_NEW_WH`, `QUERY_NEW_USER`,
`ANALYTICS.MARTS`) are examples; use your own. Run the SQL as a role that can
create roles, users and warehouses and manage grants (`SECURITYADMIN` and
`SYSADMIN`, or `ACCOUNTADMIN`).

## 1. Role and warehouse

```sql
USE ROLE SECURITYADMIN;
CREATE ROLE IF NOT EXISTS QUERY_NEW_READER;

USE ROLE SYSADMIN;
CREATE WAREHOUSE IF NOT EXISTS QUERY_NEW_WH
  WAREHOUSE_SIZE = XSMALL
  AUTO_SUSPEND = 60
  AUTO_RESUME = TRUE
  INITIALLY_SUSPENDED = TRUE
  STATEMENT_TIMEOUT_IN_SECONDS = 600;
GRANT USAGE ON WAREHOUSE QUERY_NEW_WH TO ROLE QUERY_NEW_READER;
```

A warehouse of its own keeps the agent's cost visible and lets a resource
monitor cap it. `USAGE` is enough: it lets the warehouse auto-resume.

## 2. Grants on the answer surface

The answer surface is what `catalog.answerSurface` in the org config names: a
database and its schemas (field reference: [ORG_CONFIG.md](ORG_CONFIG.md)).
Grant `USAGE` on the database and each schema, and `SELECT` on what is in
them now and what is created later:

```sql
USE ROLE SECURITYADMIN;
GRANT USAGE ON DATABASE ANALYTICS TO ROLE QUERY_NEW_READER;

-- Repeat for every schema in catalog.answerSurface.schemas.
GRANT USAGE ON SCHEMA ANALYTICS.MARTS TO ROLE QUERY_NEW_READER;
GRANT SELECT ON ALL TABLES IN SCHEMA ANALYTICS.MARTS TO ROLE QUERY_NEW_READER;
GRANT SELECT ON ALL VIEWS IN SCHEMA ANALYTICS.MARTS TO ROLE QUERY_NEW_READER;
GRANT SELECT ON FUTURE TABLES IN SCHEMA ANALYTICS.MARTS TO ROLE QUERY_NEW_READER;
GRANT SELECT ON FUTURE VIEWS IN SCHEMA ANALYTICS.MARTS TO ROLE QUERY_NEW_READER;

-- Semantic views, if the schema has them: querying one needs SELECT on it.
GRANT SELECT ON ALL SEMANTIC VIEWS IN SCHEMA ANALYTICS.MARTS TO ROLE QUERY_NEW_READER;
GRANT SELECT ON FUTURE SEMANTIC VIEWS IN SCHEMA ANALYTICS.MARTS TO ROLE QUERY_NEW_READER;
```

- Materialized views and dynamic tables take the same `SELECT` grants with
  `MATERIALIZED VIEWS` / `DYNAMIC TABLES` in place of `VIEWS`.
- Grant future privileges per schema, as above. Snowflake ignores
  database-level future grants on a schema that has schema-level future
  grants of its own.
- The connection's default database and schema (`warehouse.database`,
  `warehouse.schema`) need the same `USAGE`; normally they are the answer
  surface.
- Grant nothing else: no `OWNERSHIP`, `INSERT`, `CREATE ...` or
  `MODIFY`, and don't grant other roles to `QUERY_NEW_READER` unless they are
  read-only too.

## 3. Service user

`TYPE = SERVICE` users can't sign in with a password or through a browser.
`DEFAULT_SECONDARY_ROLES = ()` keeps the session to `QUERY_NEW_READER`
alone: Snowflake otherwise activates every role granted to the user.

### Key pair (recommended)

```sh
# Encrypted PKCS#8 private key; openssl asks for its passphrase.
openssl genrsa 2048 | openssl pkcs8 -topk8 -v2 aes-256-cbc -inform PEM -out query_new_key.p8
openssl rsa -in query_new_key.p8 -pubout -out query_new_key.pub
```

```sql
USE ROLE SECURITYADMIN;
CREATE USER IF NOT EXISTS QUERY_NEW_USER
  TYPE = SERVICE
  DEFAULT_ROLE = QUERY_NEW_READER
  DEFAULT_WAREHOUSE = QUERY_NEW_WH
  DEFAULT_SECONDARY_ROLES = ()
  -- query_new_key.pub without the BEGIN/END lines and line breaks
  RSA_PUBLIC_KEY = 'MIIBIjANBgkqh...';
GRANT ROLE QUERY_NEW_READER TO USER QUERY_NEW_USER;
```

Query takes the private key as PEM (PKCS#8 or PKCS#1, line breaks kept),
and its passphrase as a second secret when the key is encrypted. Rotate with
`RSA_PUBLIC_KEY_2`: set the new key there, switch the app's secret, then
unset the old one.

### Programmatic access token

Create the user as above without `RSA_PUBLIC_KEY`, and apply the network
policy (step 4) before the token: by default Snowflake lets a service user
generate a token, as well as use one, only while a network policy applies to
it. Then:

```sql
ALTER USER QUERY_NEW_USER ADD PROGRAMMATIC ACCESS TOKEN QUERY_NEW
  ROLE_RESTRICTION = 'QUERY_NEW_READER'
  DAYS_TO_EXPIRY = 365;
```

The result's `token_secret` is shown once. The token expires: add a new one
and update the app's secret before it does.

### Password

Supported, not recommended. A service user can't have a password, so this
needs `TYPE = LEGACY_SERVICE`, which Snowflake is phasing out.

## 4. Network policy

Allow only the addresses Query connects from (your server's egress IPs):

```sql
USE ROLE SECURITYADMIN;
CREATE NETWORK POLICY IF NOT EXISTS QUERY_NEW_POLICY
  ALLOWED_IP_LIST = ('203.0.113.10/32');
ALTER USER QUERY_NEW_USER SET NETWORK_POLICY = QUERY_NEW_POLICY;
```

Required for a token, recommended for every method: a leaked key or token is
then useless from anywhere else. Sign-in from another address fails with
Snowflake error 390422, which the connection test reports in plain words.

## 5. Connect Query

As an admin, open **Settings → Admin → Databases**, **Add database**, and pick
Snowflake: fill in the account (`orgname-accountname`), user, role, warehouse,
database and schema, and paste the token or password, or load the private key
(and its passphrase) from a file. It is stored as an org secret named after the
connection (`DB_<ID>_TOKEN`, ...); **Use a stored secret** picks one stored
before. Run **Test connection**, then save. Or put the same settings in `org.yaml`:

```yaml
warehouse:
  type: snowflake
  account: myorg-myaccount
  username: QUERY_NEW_USER
  role: QUERY_NEW_READER
  warehouse: QUERY_NEW_WH
  database: ANALYTICS
  schema: MARTS
  auth:
    mode: keypair                     # or pat, password
    secretRef: secret:snowflake-private-key
    privateKeyPassphraseRef: secret:snowflake-key-passphrase   # keypair only

catalog:
  answerSurface:
    database: ANALYTICS
    schemas: [MARTS]
```

Set `role` even though it is the user's default, so a later change to the
user's default role can't widen what the app runs as. The `SNOWFLAKE_*` env
fallback (used while the org config has no `warehouse` section) has no role
setting and always runs as the user's `DEFAULT_ROLE`.

## What the connection test checks

**Test connection** signs in with the unsaved settings on a throwaway
connection and reports each step: the secret resolves, sign-in, `SELECT 1`,
the warehouse, the database and schema, the schemas `SHOW SCHEMAS` lists,
and whether the role is read-only.

The read-only check reads grants rather than trying a write. It walks
`SHOW GRANTS TO ROLE` for the session's role, its secondary roles and
`PUBLIC` (every user has it), and every role they inherit:

- **Pass:** reads only: `USAGE`, `SELECT`, `REFERENCES`, `READ` and
  `MONITOR` on data, `IMPORTED PRIVILEGES`, `USAGE` and `OPERATE` on a
  warehouse, feature access that holds no data (`USAGE` on a function, model
  or Cortex agent, for example) and the account privileges Snowflake grants
  `PUBLIC` by default.
- **Fail:** the role is or inherits `ACCOUNTADMIN`, `ORGADMIN`,
  `SECURITYADMIN`, `SYSADMIN` or `USERADMIN`, or it can change data: any
  privilege beyond those reads on a table, view, stage, stream, pipe, task,
  alert or semantic view; `CREATE ...`, `MODIFY` or `OWNERSHIP` on a database
  or schema; `CREATE ...`, `MANAGE GRANTS`, `IMPORT SHARE`, `OVERRIDE SHARE
  RESTRICTIONS` or `EXECUTE` on tasks, managed tasks or alerts on the account;
  or ownership of a role, database role, application role or user. A data-changing grant to `PUBLIC` fails it too.
- **Noted, not failed:** `OWNERSHIP`, `MODIFY` or `APPLYBUDGET` on a
  warehouse, `APPLY` on tags and policies, and `USAGE` on procedures.
- **Not known:** a privilege the check doesn't recognise, `USAGE` on a stage
  (an external stage would let the role unload data with `COPY INTO`),
  database or application roles or grants it can't read, a hierarchy that
  needs more than 100 role lookups, or a check that runs out of time. This
  doesn't fail the test.

The test advises; saving doesn't require it to pass.
