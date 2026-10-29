---
name: spike
description: Checks that Claude Code here can reach the Indeed, Google Sheets and Gmail connectors the agent needs. Use for "spike", "check connectors", or when a nightly run fails on a connector.
---

Make one cheap read-only call per connector and report pass or fail.

1. Indeed: `search_jobs` with search "Software Engineer II", location "Bengaluru", country_code "IN". Pass if at least one result has a View Job URL. Then `get_company_data` for the first result's company with country "IN": pass if ratings come back.
2. Google Sheets: `get_values` on `'<sheet.tab>'!A4:K5` of `sheet.spreadsheet_id` from `config/config.json`. Pass if the header row has Company, Tier, Role.
3. Gmail (v2 inbox watcher): `search_threads` with query `newer_than:7d` and `pageSize: 1`, metadata only. Pass if the call succeeds; do not print sender or subject.
4. Print a table: connector, tool name exactly as you called it, pass/fail, error text if any.
5. If a connector is missing, say which fallback the README lists for it.
