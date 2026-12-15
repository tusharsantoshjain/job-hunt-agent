---
name: review
description: Tailors my resume for jobs the nightly run added to the MNC Pipeline tab. Lists recent jobs, I pick some, and the resume-tailor skill writes a tailored resume for each. Use for "tailor my resume", "resume for job <id>", "review job matches".
---

The nightly run writes its matches straight to the MNC Pipeline tab with Stage "To review", and I review them in the Sheet (move a row to "To apply" or delete it). This skill only does resume tailoring.

In Cowork, find the repo once with `find $HOME/mnt -maxdepth 5 -path '*/job-hunt-agent/bin/jha' -print -quit` (two folders up from that file) and run every command with `device_bash` as `cd <repo> && ...`.

The daily run keeps the newest jobs database in my Google Drive folder "job-hunt-agent data", not on the Mac. First refresh the Mac copy: list that folder newest first, `download_file_content` the newest `jha-state-` file (the result names the local file it was saved to), copy it to `/mnt/user-data/outputs/jha-state.tar.gz`, write that to `<repo>/data/old/jha-state.tar.gz` on the Mac with `device_commit_files` (`stagedPath`), then `cd <repo> && bin/state unpack data/old/jha-state.tar.gz`. In Claude Code, run from the repo root.

## Steps
1. If I named job ids (the Notes cell of each row starts with "Job id N."), use those. Otherwise run `bin/jha recent` (jobs written to the Sheet in the last 14 days, best fit first: id, fit, company, title, link), show them as a short table, and ask once with AskUserQuestion which ones get a tailored resume (multi-select, plus "None").
2. If the `resume-tailor` skill is not available, say so in one line and stop.
3. For each one picked:
   - Run `bin/jha jd <id>`. It writes `job.md` (posting link, fit gaps, full JD) into `data/applications/<id>-<company>/` and prints that folder.
   - Use the resume-tailor skill with: the resume in `config/` (`resume.tex`, `resume.docx` or `resume.pdf`, in that order), that `job.md` as the job description, and `config/profile.md` as the record of what I have actually done. Region comes from `search.country`. Ask its batched questions once for all picked jobs, not per job.
   - Save its `.tex`, `.pdf` and change log in the same folder. Never overwrite the resume in `config/`.
4. Reply with each folder and the gaps it could not close.

## Stop points
- Never change the Sheet here, submit an application, open an apply form or contact anyone. Applying is the `apply` skill.
- A tailored resume holds only facts from my resume, my profile or my answers here.
