# Aico

Aico coordinates projects, agent sessions, remote machines, approvals, collaboration and recovery. Start with `st -P aico pulse --brief`, the current roadmap and the project’s operating instructions. Use `st tools manifest --discover WORD` to find a supported action. Treat work claims, approvals and delivery receipts as separate evidence.

Check `git status -sb` before editing. Preserve other sessions’ work. Check `st service status aico` for the installed release before drawing conclusions from local code. A local commit, an offered guest update and a running version can differ.

<!-- overview-end -->

## Work on Aico

Use focused `st check` runs, review the diff and use `st commit` with the intended paths. Keep privileged operations, publishing and deployment distinct. Verify the actual target after an authorized deployment. Do not assume a guest has received new commands, that sign-in works, or that a live session can safely be interrupted.

## Operate and recover

- Use `st aico --help` for remote operations, `st routines list` for recurring work and `st backup list --fleet` for the registered backup inventory.
- Read [travel recovery](travel-recovery.md) for office loss, [recovery](recovery.md) for machine and project recovery, and [project protection](project-protection.md) for scoped copies, guest reporting and isolated rehearsals.
- Check the relevant project primer before working on an external site. Keep personal accounts and recovery material out of primers and agent context. Use the active project’s records and decision history for changing requirements.
