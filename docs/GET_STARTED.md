# From first sign-in to your first answer

You need two things: **an AI key** to understand the question and **a spreadsheet or a read-only database login** to answer it. You can start without either. Use **Skip for now** and return from **Finish setup** on the home page.

## 1. Sign in

- **Desktop:** enter your name. No account, email or app password is needed. If macOS asks for your Mac login password to use Keychain, enter it only in the macOS dialog. The desktop app is for one person: to work with teammates, your team self-hosts with Docker and everyone uses a browser.
- **Docker:** the first owner opens the [one-time setup link](SELF_HOST.md#first-owner). Keep it private. Under **Company & sign-in**, enter your company name and the part after the @ in your work email as the allowed domain. Set up your sign-in method and save.

## 2. Connect one AI provider

Choose a provider your team allows to process your data. An API key is a password for an app, not your chat login. A chat subscription does not necessarily include API usage. Check billing first: even **Test** makes a live call.

| If you use | Where to look | What to enter |
| --- | --- | --- |
| Anthropic | [Console → Settings → API keys](https://console.anthropic.com/settings/keys) | Create a key. Start with the suggested model. |
| Amazon Bedrock | [AWS → Amazon Bedrock → API keys](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html) | Enter the Bedrock key and select the same AWS region. Check that your account has access to the model. |
| OpenAI | [API keys](https://platform.openai.com/api-keys) and [models](https://developers.openai.com/api/docs/models) | Enter a project key. Copy an available model ID into **Default model**. Leave **Base URL** blank for OpenAI itself. |
| OpenRouter | [Settings → Keys](https://openrouter.ai/settings/keys) and [models](https://openrouter.ai/models) | Enter the key and copy the full model ID, including the provider and slash. |

For a custom OpenAI-compatible host, ask your administrator to set up the URL and its key together through the organization configuration import. The form blocks new custom hosts to prevent sending a key to the wrong service. Use the model ID supplied by that service.

1. Paste the key under **Enter the key** and choose **Save**. This saves the key, not the model settings. If the key is already set, don't replace it just to test.
2. Check the provider and model. Choose **Test**. After **Connected**, choose **Save** in the model form, then **Continue**.
3. **Authentication failed?** Check the key belongs to this provider and hasn't expired. **Model not found?** Copy the exact model ID, not its friendly name, and confirm access with the provider.

## 3. Connect one data source

### CSV or Excel (no database needed)

1. Choose **Upload spreadsheet** in **Connect your data**, or in **Settings → Admin → Databases → Add database**. For Google Sheets, use **File → Download** and select CSV or Excel. For a database on this computer, export just the rows you need as CSV. Live connections to localhost are blocked to protect local services. Don't expose the database to the internet.
2. Choose a UTF-8 comma-separated `.csv` or `.xlsx`. Use unique column names in the first row and one record per row. Pick a tab if asked. Include only data you want to share: **hidden rows and columns are included**. Use a CSV export for formatted codes, percentages or dates that don't look right. Excel imports saved values, not formulas or formatting.
3. Check the preview, name the source (for example, **Orders**) and choose **Import spreadsheet**. Limit: 2 MB each for the file and the imported values including JSON overhead, 20,000 rows, 100 columns and 100,000 cells. Use a smaller export if needed. Blank cells become empty values (SQL `NULL`); only consistently numeric columns are treated as numbers.
4. Skip straight to business facts and your first question, for example **What were my total sales by product?** No schema or dbt setup is needed.

This saves a read-only **snapshot**, not a live link. Anyone who can use that source can query it; results can reach your AI provider and be saved in answers. The app encrypts the snapshot under **Secrets**. Use **Databases → Actions → Edit** to replace it (keep column names stable for saved reports). To remove it, choose **Delete** and also select the encrypted copy if offered. This does not remove earlier answers or backups.

### Live database

Pick your provider, enter a **Name for this data** like Sales and keep the suggested ID. A **schema** is a group of tables. Start with one that contains reports you recognize. Open **Setup guide** if you need to create a read-only login. If someone manages your reports for you, ask for access only to the reporting tables and share credentials through a password manager.

### Supabase

1. Search for **Supabase** and choose **PostgreSQL**. That's the database behind Supabase.
2. In your [project → Connect](https://supabase.com/docs/guides/database/connecting-to-postgres), choose **Session pooler**. Copy **Host**, **Port** and **Database** from that same connection. Don't mix direct and pooler details.
3. Enter the full pooler username for your read-only role (including the project suffix), its database password and the approved schemas. Don't use the default administrator, your dashboard password or a project API key. Keep certificate checking enabled.

### Snowflake

1. Open the account menu in Snowsight → **View account details**. For **Account**, copy the [account identifier](https://docs.snowflake.com/en/user-guide/admin-account-identifier), such as `org-account`, not the browser address.
2. Use the service **User**, read-only **Role**, **Warehouse** (runs the query), **Database** and **Schema**. Copy the names exactly.
3. Choose the sign-in method for that user. Put the matching credential only in the secret field, never in the description.

### Other sources

- **[PostgreSQL](https://www.postgresql.org/docs/current/libpq-connect.html):** Copy the host, port and database from the provider's connection settings. Use the reporting schemas and a read-only login. If you have a connection string, paste it below and choose Fill in. Check the user before testing.
- **[BigQuery datasets](https://cloud.google.com/bigquery/docs/datasets-intro):** In BigQuery Explorer, open the dataset → Details. Copy the dataset ID and location. Use the billing project ID and a service account key from IAM & Admin → Service Accounts. The project name is not its ID.
- **[Databricks connection details](https://docs.databricks.com/aws/en/integrations/compute-details):** Open SQL Warehouses → your warehouse → Connection details. Copy Server hostname into Workspace host and copy HTTP path. Find the catalog and schemas in Catalog Explorer. Use a token or service principal with read-only access.
- **[ClickHouse Cloud](https://clickhouse.com/docs/products/cloud/getting-started/cloud-get-started):** Open your service → Connect. Choose HTTPS and copy the URL including its port, not the native connection address. Use a read-only login and the database names shown in the connection details.
- **[MotherDuck tokens](https://motherduck.com/docs/key-tasks/authenticating-and-connecting-to-motherduck/authenticating-to-motherduck/):** Use a read-scaling token and your regional Postgres endpoint. Copy database and schema names from the sidebar.
- **[Redshift connection details](https://docs.aws.amazon.com/redshift/latest/mgmt/connecting-to-cluster.html):** In the Redshift console, open your cluster or workgroup. Copy the endpoint host and port into separate fields. Use a read-only login and the database names shown in the connection details.
- **[MySQL connections](https://dev.mysql.com/doc/refman/8.4/en/connecting.html):** In your hosting dashboard, open the database → connection details. Copy the host, port and database name. Use a read-only database login, not your hosting account password.

Choose **Test connection**. If it passes, finish the description and choose **Add database**. If it fails, check the host and port together, whether you need a VPN, and the login's permissions. Don't disable certificate checks or switch to an administrator account to get past an error.

## 4. Check the answer

For a live database, select your reporting schemas and choose **Save schemas**. Unless you have a dbt project, leave **No** selected. Choose **Draft table descriptions** to review and apply a draft, or skip this step for now.

If your team uses dbt, open the project in GitHub. Enter the owner and repository name as `owner/project` in **repo**. Enter the folder containing [dbt_project.yml](https://docs.getdbt.com/reference/dbt_project.yml) in **root** (blank at the top level). Use a GitHub App ID and private key, or a read-only token limited to this repository. Use **New secret** beside **privateKeyRef** for the app key or **tokenRef** for the token. See the [dbt field reference](ORG_CONFIG.md#integrations) for optional paths and artifact settings.

Add a short business description and a metric you recognize. You can skip invitations and integrations. Ask a suggested question and compare the answer with a report you trust.

**Trying this out?** Use sample data, a temporary read-only login and a separate AI key with a spending limit. Revoke them afterward. Keep secrets, connection strings, screenshots of credentials and setup links out of chats, issue reports and logs. To report trouble, share the step, provider and error category.
