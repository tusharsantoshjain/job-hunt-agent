---
name: profile
description: Builds or refreshes my career profile (config/profile.md) from my resume and the work notes in my Obsidian vault. Use for "rebuild my profile", "update career profile", or when the nightly report says the profile is stale.
---

The profile is what the fit judge and resume-tailor (in the review skill) treat as true. It must hold only facts I wrote myself.

## Inputs
- `config/config.json`: `vault.root` and `vault.folders` (only these folders are read).
- My resume: `config/resume.pdf` or `config/resume.md` if present, otherwise ask me for it.
- The current `config/profile.md`, if any. Keep its structure.

## Steps
1. Read the resume, then the notes under each configured vault folder. Prefer notes about roles, projects, launches, metrics, feedback and interviews. Skip daily logs unless they hold a result.
2. Write `config/profile.md` with these sections:
   - **Summary**: 3 lines, total experience, main stack.
   - **Roles**: company, title, dates, 3 to 6 bullets of what I built and its result.
   - **Projects**: name, stack, what it does, result.
   - **Skills by evidence**: one line per skill: `skill: where I used it in real work` (resume only, no evidence: mark "listed only").
   - **Metrics**: each number with where I wrote it (`resume` or the note's file name). Only numbers I wrote. Never estimate, round up or combine.
   - **STAR stories**: Situation, Task, Action, Result, 4 lines each, from notes only.
   - **Constraints**: notice period, start date, locations.
3. Employer-internal details never go in: ticket ids, internal repo or project names, customer or partner names that are not public, unreleased work. Describe that work in general terms ("a real-time speech-assessment pipeline for an edtech product").
4. Show me a diff summary: sections added or changed, any metric you dropped and why. Ask before overwriting if more than a third of the old profile would change.

## Never
- Commit the profile, or copy vault text anywhere except `config/profile.md`.
- Add a skill, number or experience that is not in the resume or my notes.
