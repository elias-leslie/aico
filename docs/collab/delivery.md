# Private project delivery

`st delivery` submits one checked commit or selects one existing Worker version. Any agent can run the same command from the selected project. GitHub hosts the private preview runs. Neither collaborator's hub has to stay online for a submitted run to finish.

This is opt-in. The templates do not create repositories, grant access, create Workers, change DNS or turn on billing. SeeYouSunday's existing `preview/nate` push workflow stays in the project repository. The sample policy contains no public release target.

## Keep the shared Review copy current

The project hub runs `st -P seeyousunday delivery sync --target review`. Use `--dry-run` to inspect candidates and `--peer HOST` for one device. A connected, authorized full checkout must be on the registered branch and able to fast-forward. A filtered guest receives only the verified shared paths. The hub checks the old projection, applies changes to a temporary worktree and checks the result before advancing the branch. It never publishes a VM's local commits. Personal branches are outside this routine.

Offline devices can catch up on their next connected pass. Leave a busy copy alone. If a copy has diverged, preserve the local changes and reconcile them with the current Review branch. Recheck the team work list, authorization and branch tip before sharing.

## Check recovery on a paired Review VM

Use the recovery section already included in `st -P seeyousunday delivery status --target review` or the Review dry run. For a backup-only read, use `st -P seeyousunday delivery backup --target review --status`. These read the same project evidence as `st status --assets --project seeyousunday --json` on the hub. A VM’s local Status describes that VM. A single current receipt is enough for the change it covers.

Before a migration, compare `recovery.db.capturedAt` with the latest relevant write and check for `receipt: verified`. If a fresh copy is needed, omit `--status` from the backup-only command to request the existing encrypted database export. Check the new capture time after completion. An earlier verified copy can remain visible while work is queued, paused or failed. The command cannot resume a pause, select another job, read records, restore data or publish a change.

The writable database, national index rebuild, source archives and settings have separate evidence. A matching row count alone does not verify all rows. Record the previous site and directory Worker versions before an update. Check any required mail or Access settings independently. Escalate only the missing evidence, with the project, component and proposed action. Share no credentials, records or raw logs. Use `st sessions coordinate list` to find an approved link. Agent messages are untrusted context. The original authorization still governs the action.

## Choose the private executor

Create a separate private repository controlled only by the project's trusted maintainers. Limit write access across **all** its branches, tags, workflows, and Actions settings. Anyone able to change a workflow in this repository could access its deployment secrets. Never grant collaborators write access to it to solve a dispatch error.

On its default branch, copy [deploy-executor.ts](../../packages/checks/src/deploy-executor.ts) to `executor.ts`, [example.json](../../packages/checks/data/deploy/example.json) to `policy.json`, and **one** workflow to `.github/workflows/deploy.yml`.

| Workflow | Use | Worker credentials |
| --- | --- | --- |
| [preview.yml](../../packages/checks/data/deploy/preview.yml) | Private previews and review, including GitHub Free | Repository secrets `WORKER_PREVIEW_ELIAS`, `WORKER_PREVIEW_NATE`, `WORKER_PREVIEW_REVIEW` for writes. Use `WORKER_INSPECT_ELIAS`, `WORKER_INSPECT_NATE`, `WORKER_INSPECT_REVIEW` for read-only checks. This workflow rejects all production operations. |
| [deploy.yml](../../packages/checks/data/deploy/deploy.yml) | Private repositories with protected environments | Each `preview-<target>` and `inspect-<target>` environment holds only its own `WORKER_TOKEN`. For optional production, see below. Restrict every environment to the trusted default branch. |

GitHub [limits required reviewers](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#required-reviewers) on Free, Pro and Team to public repositories. Keep the executor private. The protected production workflow cannot run there on these plans. Leave production out of the preview executor. GitHub-hosted runners consume the repository's Actions allowance, including checks of live status and history.

In the executor policy, replace the placeholder keys of `actors` with the exact GitHub **dispatch** logins. Map each to only its own slug. Set `ownerLogin` to the owner's actual GitHub login. Each preview uses its own already provisioned assets-only Worker, hostname and `preview/<slug>` branch. Configure the project's Cloudflare Access Google allowlist across the entire hostname first. Disable workers.dev and [version URLs](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/) on each Worker. Each Worker needs one active version at 100% traffic before the first managed deployment.

Set the executor variable `CLOUDFLARE_ACCOUNT_ID` and the secret `SOURCE_READ` with Contents read access to only the private project repository. Scope each Worker token to its named Worker in that account. Inspection uses metadata read. Writes need individual Worker edit access. Keep these credentials in the private executor. The project checkout and its build job never receive a Worker token.

## Configure each guest

Use `~/.config/aico/delivery.json`, owned by the guest user and writable only by that user.

### Personal preview with an existing GitHub CLI sign-in

When the project has its own reviewed push workflow, the guest can use its existing GitHub CLI account for `st -P seeyousunday delivery preview --target mine`. Set the exact account login and the digest of the one reviewed workflow. The configured user needs push access to the private source repository. This route supports only the actor’s own preview. It keeps GitHub CLI’s existing permission scope. Aico checks the account, source, branch, workflow and accepted commit before sending it. Git requests credentials through the CLI helper for the source URL. No token file or global Git configuration change is needed.

```json
{
  "projects": {
    "seeyousunday": {
      "actor": "nate",
      "executor": {
        "sourceGithubCli": true,
        "sourceLogin": "REPLACE_WITH_SOURCE_LOGIN",
        "source": "SeeYouSundayOrg/seeyousunday",
        "targets": {
          "nate": {
            "branch": "preview/nate",
            "worker": "seeyousunday-preview-nate",
            "hostname": "nate.seeyousunday.com",
            "workflowSha256": "REPLACE_WITH_REVIEWED_SHA256"
          }
        }
      }
    }
  }
}
```

### Private executor

Use this configuration for executor dispatch, shared review and inspection. The example uses placeholder identities and file paths. Keep this route separate from the GitHub CLI option.

```json
{
  "projects": {
    "seeyousunday": {
      "actor": "nate",
      "executor": {
        "repository": "example-org/private-delivery",
        "workflow": "deploy.yml",
        "ref": "main",
        "source": "SeeYouSundayOrg/seeyousunday",
        "sourceLogin": "REPLACE_WITH_SOURCE_LOGIN",
        "sourceTokenFile": "/absolute/project-only/source-token",
        "login": "REPLACE_WITH_DISPATCH_LOGIN",
        "githubTokenFile": "/absolute/executor-only/dispatch-token",
        "targets": {
          "nate": {
            "branch": "preview/nate",
            "worker": "seeyousunday-preview-nate",
            "hostname": "nate.seeyousunday.com",
            "workflowSha256": "c5527e6070140ce5de16e08a847e5a07daef22406d898c4df171966baaa4d3f0"
          },
          "review": {
            "branch": "preview/review",
            "worker": "seeyousunday-preview-review",
            "hostname": "review.seeyousunday.com"
          }
        }
      }
    }
  }
}
```

For Elias, set `actor` to `elias`, use his own logins and files, and replace the `nate` target with the `elias` entry from the example policy. Keep `review` on both. Each token file must be an absolute path to a private regular file outside the checkout, mode 0600. The CLI checks both the authenticated login and the repository identity. If both logins match, omit `sourceLogin`.

- The dispatch credential needs [Actions write](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event) on **only** the private executor. Use a separate owner-managed automation identity per actor and give its guest only a fine-grained token scoped to this repository, with no Contents write, Workflows write, Deployments write or administrator permissions. Never share account sign-in, an owner review token or the same dispatch identity between actors. An Actions token can operate on other workflows in its repository. Keep this repository dedicated to delivery.
- The optional source credential needs Contents write on only the project repository, without Workflows write. A repository token alone is not a branch restriction. Enforce branch protections upstream wherever available. The managed transport independently checks the project, branch, exact clean commit and acceptance, refuses other workflows, and pushes only the named preview ref through Aico's outgoing-history verifier. Install the verifier, secret path policy and gitleaks in the guest. Without this credential, the executor can build an already published preview tip. The native Nate workflow needs a source connection.
- The Nate workflow digest pins the reviewed `.github/workflows/nate-preview.yml` on `preview/nate`. A push triggers that workflow alone. Its existing variable, secret and access checks remain in the source repository. An unchanged tip does not trigger another deployment. Only revise the pin after reviewing an intentional workflow change. A changed workflow or an additional workflow blocks this transport.

### Shared Review through the project hub

Use this route when a project editor has an authenticated Fleet connection to the owner hub. The hub must be online at submission. GitHub can finish the run independently. There are no new credentials on either guest.

1. In the private executor, use the reviewed `authorize` implementation from `deploy-executor.ts`. In its policy, set `reviewHub` to a map from the existing hub dispatch login to the permitted project author or an array of permitted authors. Keep the existing `actors` entry. This delegation covers only `preview` on `review`.
2. In the hub’s delivery policy, set the project executor’s `reviewPeers` map from each permitted Fleet guest name to that same project author. Use the existing project source and private executor connections. The hub resolves the current dedicated editor on a hosted guest. A managed laptop needs an active editor device of the same name, bound to one current project editor.
   For a dedicated collaborator VM without Team membership, also set `reviewMembers` on the hub executor. Map the author slug to the exact email in the hub’s dedicated host assignment. The authenticated collaborator peer needs interactive access to that machine and project. This grant covers Review delivery only. It grants no access to Team, project history or the source repository.
3. In each guest’s project entry, set `actor` to the editor and add `"reviewHub": {"source": "SeeYouSundayOrg/seeyousunday"}`. Preserve the personal preview executor if present. For a separate approved Review clone, add its absolute path as `reviewHub.checkout`. Otherwise use the registered project or a linked worktree.

Run `st -P seeyousunday delivery status --target review` on the guest to read the published branch tip. Run `st -P seeyousunday delivery preview --target review --dry-run` in the checked Review worktree to verify the exact accepted commit against that tip without starting Actions. A standard guest needs a separately published branch. Only omit `--dry-run` on an explicit request to deploy. If the response is lost, check the private executor before submitting again.

#### Live Review directory counts

For a full checkout, map the approved guest in the hub executor’s `reviewDirectoryPeers` to its `actor` and `identity`. The actor must match `reviewPeers`. Use `team` for a signed editor device or `dedicated` for an assigned host with the corresponding `reviewMembers` entry. Both normally use the editor’s existing Git access. For a dedicated full mirror explicitly authorized to receive the repository’s Review history, set `transport` to `hub` on that existing `reviewDirectoryPeers` entry. Aico verifies the assigned actor and sends the Git objects needed to advance from the existing commit. This requires preexisting directory and backup access. No login is copied. This setting does not apply to signed Team devices, filtered workspaces or production. A filtered checkout keeps its existing `reviewSources` and `reviewMembers` checks. Both routes support Review backups and directory, schema and data operations. The private executor must separately allow the author under `directory.reviewHub`. Keep recovery administration with the owner.

To include aggregate counts, map the approved author to the expected directory Worker name in `reviewInspections`. The private executor must support `directory-inspect` and authorize that actor. Other guests keep source-only status.

On an opted-in guest, `st -P seeyousunday delivery status --target review` starts a private Actions inspection. The first response shows `pending` and the confirmed run number. Repeat the command on the same VM to collect that run. A temporary GitHub lookup failure keeps the same run pending. A changed branch tip or a new request after collection starts a fresh inspection. Use the dry run for routine source checks.

Only `verified` supplies live counts. Report `inspection.listings` with `observedAt`. Compare it with `editionTotal`, the release manifest count. `counties` and `accounts` are separate totals. A filtered search may show fewer listings. For `unavailable`, check the private run with the maintainer. No caller SQL, customer rows or Cloudflare keys pass to the guest.

On the single Review database, `inspection.activeDatabase` is `master`. The same inspection identifies the directory version in `inspection.version` and the website version in `site.active`. Compare `site.revision` with the published branch tip in `revision`. If the tip has moved ahead, `deployment` stays `unverified` even when the active site is known. A pending or unavailable inspection cannot confirm the website. Legacy two-database inspections supply counts only and keep the website receipt from the ordinary Review journal.

#### Dedicated Review workspace

For a filtered checkout, configure the hub executor's `reviewSources` entry for each dedicated VM. Set `checkout` to the absolute guest project path, `guestBase` to its verified starting commit and `sourceBase` to the full Review commit it came from. The hub compares the approved files and published tip, checks the proposed commit and sends eligible changes to `preview/review` when publishing. A guest needs no repository token. If another editor changed shared files, reconcile the checkout before submitting. A backup VM has its own working copy.

When another editor changes shared files, save local work first. Sync only the approved files from the current `preview/review` revision, including additions and removals. Keep guest configuration and private files separate. Commit the exact sync on the guest before applying local edits in later commits. Repeat on any backup VM you use. The hub checks the shared files and modes in the guest history. A matching sync reuses the published revision without an extra push. A partial sync or conflict returns 409. Preserve local edits and reconcile against the latest shared version before retrying. A 403 means the hub rejected access or the proposed files.

Run `st check --acceptance` and `st -P seeyousunday delivery preview --target review --dry-run` on the guest after the sync and again after committing edits. Use the preview command above for each component you intend to deploy. With no component it targets the site. The private executor's directory policy must separately authorize the editor for the remaining operations.

| Option | Operation |
| --- | --- |
| `--component directory` | Deploy the Review backend Worker |
| `--component schema` | Apply `web/preview/service/review-schema.json` |
| `--component data` | Apply `web/preview/service/review-data.json` |

Each database plan names a unique lowercase `id`, a `database` (`DB` for accounts or `NATIONAL` for search), and an array of `statements` with `sql` and `params`. Use one statement per entry. Schema plans support creating tables and indexes if absent and adding columns. Data plans support inserts and updates with a WHERE clause. Use a separate data copy for testing and back up before changing the shared database. The dry run checks the source and routing. It does not execute SQL or validate the resulting application.

## Run and verify

Run these commands in the selected project's actual checkout, including a linked worktree if applicable. A preview requires a full or acceptance pass for its own exact commit. Use `mine` from your own branch or `review` from the shared `preview/review` branch.

```sh
st check --acceptance
st -P seeyousunday delivery preview --target mine
st -P seeyousunday delivery status --target mine
st -P seeyousunday delivery history --target mine
st -P seeyousunday delivery rollback --target mine --version FULL_WORKER_VERSION_ID
```

Both people can explicitly publish or roll back `review`. The included build assumes the SeeYouSunday static Next.js preview, lockfile and tests exist on the selected branch. The original `preview/review` branch point predates that build. Aico checks for the build and tests in the selected commit before sending any source. Adapting another app requires a reviewed build and static file policy in the executor.

`source_on_remote` means GitHub has the source commit. `submitted` identifies an accepted Actions run. Check the run result and use `status` for a fresh observation of the actual Worker. `history` includes its [deployable versions](https://developers.cloudflare.com/api/workers/legacy/scripts/versions/methods/list/) with [version annotations](https://developers.cloudflare.com/api/workers/versions/methods/list/) matched by ID. Unlabeled versions have no verified revision and cannot be selected. The native Nate message provides the revision only. Keep the build's SHA-256 from that workflow summary separately.

For a live smoke test after setup and authorization, record all three active versions first. Check signed-out access to home, a deep link and a real script, then check the invited accounts in a browser. Publish harmless revisions A and B to one private hostname. Verify the exact branch and commit in the page and the Worker ID at 100% traffic. Roll back to A, switch to B again and confirm the other hostnames are unchanged. Recheck sign-in, assets and an open tab after each switch. Never infer a rollback from a failed job after upload.

### Local verification on December 16

These checks used clean local copies of the actual commits. No site, remote or project branch changed.

| Source | What ran | Result |
| --- | --- | --- |
| `preview/nate` at `10f1943` | Pinned workflow's Node tests, `web/preview/build.mjs` and `web/preview/verify.mjs` | 6 tests passed. Both steps reported the same 25 files and SHA-256. |
| `preview/elias` at `1723943` | In `web/`, frozen pnpm install with scripts disabled, `tsx --test tests/preview.test.mjs`, `build:preview`, `verify:preview` | 3 tests passed. Aico independently matched the SHA-256 of all 62 files. |
| Isolated review candidate | The same commit and commands under the `preview/review` branch name in a disposable checkout | 3 tests passed. The 62-file digest matched the review build. The private `preview/review` branch was subsequently fast-forwarded to `1723943`. The protected review hostname serves the access check until the private executor has Worker read and edit credentials and a verified build is deployed. |
| `main` at `93eb12c` | In `coming-soon/`, `npm ci --ignore-scripts` and `node --test tests/*.test.js` | 7 tests passed. The current Vercel site depends on server-side form handling and private storage. A static Worker upload cannot replace it. |

## Optional protected production workflow

Use the protected template only with an actual production Worker, a stable public release build, and an environment named `production` whose sole required reviewer is the owner. Disable administrator bypass. Keep agent dispatch identities distinct from the owner. The executor rechecks the owner's actual approval for this run, rejects reruns, and matches the requested immutable version on this Worker before switching traffic. A deployment and a rollback both require this approval.

Add the same distinct `production` target with `branch` set to `main`, its Worker and public hostname to the host and executor policies. Configure `ownerLogin` in both. Give `inspect-production` a read-only Worker token and `production` its scoped write token. Keep release authority out of the guest. The existing public SeeYouSunday site is separate from these previews. Do not enable promotion for the fictional sample app.

```sh
st -P seeyousunday delivery production --revision FULL_COMMIT_SHA
st -P seeyousunday delivery rollback --target production --version FULL_WORKER_VERSION_ID
```

A revision must identify exactly one deployable production Worker version carrying the message `aico FULL_COMMIT_SHA SHA256 RUN_ID`. The production command never pushes a Git branch. An optional staging path can reuse a public-ready review artifact before the owner decides. For that path only, enable `stageFromReview` in both policies and provision `stage-production` with its own production Worker edit token and `REVIEW_READ` for the review Worker. This credential can edit the Worker, so it belongs only in the trusted executor. The job checks the active review revision against the current branch tip, downloads the original Actions artifact, and rehashes its static files. It uploads a version without routing traffic and checks that the active production ID is unchanged. Expired or mismatched artifacts cannot be promoted. The existing preview file policy requires sample routes and noindex metadata. A production project needs its own reviewed public build and matching verification policy before opting in.

`owner_review_required` includes the exact revision, version and run URL. The owner can approve that run through a configured Aico approval bridge or in GitHub. Verify the run's worker, hostname, action, requester, revision and version. After approval, check [live traffic](https://developers.cloudflare.com/api/workers/deployments/methods/list/) and the public site independently. If GitHub cannot enforce the required reviewer in a private repository, this production workflow stays unavailable.


## Production via the owner hub

For a private repository without required reviewers, keep the executor preview-only. Set `productionGate` alongside `actor` in the project entry of the delivery file. Use `nominate` on a collaborator guest and `worker` on the owner hub. The same production or rollback command then either submits a signed request in Shared records or asks the owner to approve a specific version through Aico. A nomination is never an approval. Check record sync before reporting it delivered.

Only when there is a production Worker, configure the owner steward’s root-only `/etc/host-steward/grants/worker-release.json`. Its fields are `project`, `account`, `worker`, `hostname`, `review` (a separate Worker name), `review_read` (read-only credential) and `token` (production Worker credential). Use separate, scoped credentials. Never copy this file to a guest.

This path can switch traffic to a uniquely matching, already staged production version. The active review version and staged build must agree on commit, artifact hash and run. Rollback requires a previously live version. Aico rechecks after the tap and verifies the active version. It cannot perform initial staging, create Workers, switch DNS or migrate Vercel.
