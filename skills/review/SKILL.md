---
name: review
description: Morning review of job matches. Shows each match, records my approve or reject with a reason, then writes approved jobs to the MNC Pipeline tab of my Google Sheet. Use for "review matches", "morning report", "job matches".
---

In Cowork, find the repo once with `find $HOME/mnt -maxdepth 5 -path '*/job-hunt-agent/bin/jha' -print -quit` (two folders up from that file) and run every command with `device_bash` as `cd <repo> && ...`. In Claude Code, run from the repo root.

## Steps
1. Run `bin/jha pending --json`. If it is empty, say "No matches waiting" and go to step 4 (there may still be approved jobs to sync).
2. Show the newest report from `data/reports/` as a short table: id, linked title, company, location, fit, flags, top gap.
3. Ask with AskUserQuestion, up to 4 jobs per question set: "Approve <title> at <company> (fit N)?" with options "Approve" and "Reject". The person can type a reason through "Other"; a typed answer that starts with "approve" or "reject" counts as that verdict with the rest as the reason. Record each with `bin/jha decide <id> approve|reject "<reason>"`. Repeat for the rest.
4. Sheet sync. Read `sheet.spreadsheet_id`, `sheet.tab` and `sheet.first_data_row` from `config/config.json`. With the Google Sheets connector, `get_values` on `'<tab>'!A<first_data_row>:K400`. Write the `values` array (rows of strings, as returned) to `data/run/sheet-rows.json` and run `bin/jha sheet-plan data/run/sheet-rows.json`.
5. Source dropdown first. The plan's `sources` lists the Source values it will write, each the job site's own name (Indeed, Wellfound, Greenhouse, ...). Read the dropdown on the Source column (E) with Sheets `get_spreadsheet`, range `'<tab>'!E<first_data_row>`, fields `sheets.properties.sheetId` and `sheets.data.rowData.values.dataValidation`. If any value in `sources` is missing from its list, add it with Sheets `update_spreadsheet` `setDataValidation` on column E from `first_data_row` to the tab's last row: the existing values in their order, then the new ones, same `showCustomUi`. Never remove or rename a value, and never replace a specific name with "Career page".
   Then apply each op in `ops` with Sheets `update_values`: the op's `range` and `values`, `valueInputOption: "USER_ENTERED"` (so the Role cell becomes a link). Do not write any other cell: this keeps the tab's columns, formulas and dropdowns intact.
6. When every op succeeded, run `bin/jha sheet-ack data/run/sheet-plan.json`. If an op failed, stop and report which, without acking.
   Jobs listed under `noLink` have no usable posting URL and were not written: say so, with their ids, and leave them approved.
7. Links are compulsory. Read `'<tab>'!A<first_data_row>:C400` with Sheets `get_spreadsheet`, fields `sheets.data.rowData.values.formattedValue` and `sheets.data.rowData.values.hyperlink`. Write `[{ "row": <sheet row number>, "company": "<A>", "role": "<C text>", "link": "<C hyperlink or null>" }]` to `data/run/role-cells.json` and run `bin/jha sheet-links data/run/role-cells.json`. Apply its `ops` the same way as step 5 (they only touch Role cells without a link, keeping their text as the label).
8. Reply with: decisions recorded, rows added or filled, rows given a link, and a link to the sheet.
9. Tailoring (optional). If the `resume-tailor` skill is available, ask once with AskUserQuestion which of the jobs approved in this review should get a tailored resume (multi-select, plus "None"). For each one picked:
   - Run `bin/jha jd <id>`. It writes `job.md` (posting link, fit gaps, full JD) into `data/applications/<id>-<company>/` and prints that folder.
   - Use the resume-tailor skill with: the resume in `config/` (`resume.tex`, `resume.docx` or `resume.pdf`, in that order), that `job.md` as the job description, and `config/profile.md` as the record of what I have actually done. Region comes from `search.country`. Ask its batched questions once for all picked jobs, not per job.
   - Save its `.tex`, `.pdf` and change log in the same folder. Never overwrite the resume in `config/`.
   Reply with each folder and the gaps it could not close. If the skill is not available, say so in one line and skip this step.

## Stop points
- Never change Stage, Applied on or Referrer on existing rows. Those are mine.
- Never submit an application, open an apply form or contact anyone.
- A tailored resume holds only facts from my resume, my profile or my answers in this review.
