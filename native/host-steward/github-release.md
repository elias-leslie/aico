# One production review

From an Aico agent session on the owner's host, use one of these commands.

```text
aico grants releases [PROJECT]
aico grants release PROJECT RUN_ID
aico grants release https://github.com/OWNER/REPOSITORY/actions/runs/RUN_ID
```

Discovery queries waiting dispatches on the configured workflow and branch. It returns a JSON `releases` array after verifying each candidate against the run, repository, environment and pending deployment. A row's `state` is `waiting` when it can be requested. A prior local decision can remain visible while GitHub still lists the run.

The singular command prints the pending approval ID and URL, then stays connected for the signed decision. Only `{"state":"reviewed"}` exits successfully. It means GitHub accepted the review. Actions reports the deployment result. Denial records a local decision and sends no write. A lost response leaves the decision `unconfirmed`. Neither allows a second review of that run through Aico.

## Trusted settings

The grant daemon reads only the admin-provisioned `/etc/host-steward/grants/github-release.json` for the owner credential and project routes. It must be a private root-owned regular file with one link. Use a dedicated owner token scoped to the executor repositories with [Actions read and Deployments write](https://docs.github.com/en/rest/actions/workflow-runs?apiVersion=2026-03-10#review-pending-deployments-for-a-workflow-run). The owner must be the sole required reviewer on each executor's [production environment](https://docs.github.com/en/rest/deployments/environments?apiVersion=2026-03-10#get-an-environment).

The example uses fictitious IDs and omits the credential value.

```json
{
  "token": "",
  "owner": {"login": "reviewer", "id": 2},
  "projects": {
    "site": {
      "repository": "unit/executor",
      "repository_id": 4,
      "ref": "main",
      "workflow": "deploy.yml",
      "executor_sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "source": "unit/source",
      "branch": "main",
      "actors": {"tester": {"login": "dispatcher", "id": 3}},
      "worker": "prod-worker",
      "hostname": "unit.example"
    }
  }
}
```

`executor_sha` pins the entire reviewed executor commit. `ref` is the executor's default branch. The source repository and branch are separate. Both GitHub actor identities must match the configured dispatcher's login and numeric ID.

## Executor contract

Use a hosted `workflow_dispatch` workflow at `.github/workflows/<workflow>`. Its [run name](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#run-name) must be exactly

```text
aico-v1 <action> <project> <actor> <target> <worker> <hostname> <revision> <version>
```

Use single spaces, `production` or `rollback` for the action, `production` for the target, a full lowercase commit SHA and a lowercase version UUID. Truncated titles fail closed. The [run API](https://docs.github.com/en/rest/actions/workflow-runs?apiVersion=2026-03-10#get-a-workflow-run) documents `display_title` without guaranteeing dispatch inputs. When provided, inputs must match all eight fields plus `source` and `branch`.

The pinned executor must validate the original inputs, source, branch, actor and exact version before entering the production gate. It must restrict production to the full default branch ref and first attempt. GitHub's [review operation](https://docs.github.com/en/rest/actions/workflow-runs?apiVersion=2026-03-10#review-pending-deployments-for-a-workflow-run) addresses the run and environment without an attempt precondition. Aico rechecks the attempt last before consuming the tap and sending one POST.
