# Publish one signed collaborator update

The workstation publishes a reviewed Aico package to the private release channel. An enrolled phone, passkey, security key or the desktop tray can approve it. Guests with automatic updates can install it once their sessions end.

## Provision once

The signed `[collab_release]` policy pins the channel name and numeric repository ID, the Ed25519 public key distributed to guests, the staging folder and the GitHub upload host. The owner provisions a dedicated fine-grained GitHub token with [Contents read and write](https://docs.github.com/en/rest/releases/releases#create-a-release) on **only** that private repository. GitHub enforces the token scope. Aico separately checks the repository identity, privacy and release sequence.

Keep the token in the configured root-owned file `/etc/host-steward/grants/collab-release.json`, mode 0600, with a numeric `repository_id` matching the policy and a string `token`. Keep the signing key on the workstation and the token out of chat, command arguments, manifests and guests.

## Publish

Use a fresh sequence number above the latest stable release. From an Aico agent session, stage the approved commit in the folder named for that sequence. Include `--team` only when shipping the team toolkit.

```sh
umask 077
st collab-release pack --commit "$COMMIT" --sequence "$N" --signing-key "$KEY_PATH" \
    --team "$TEAM_DIR" --out "$HOME/.local/state/aico/collab-publish/$N"
aico grants collab-release "$N"
```

Check the repository, release number, commit, team content and archive hash on the approval card. Leave the requesting command connected. The grant service checks the package and current channel again after approval. It uploads the signed manifest and matching archive to a new draft, compares both [GitHub asset digests](https://docs.github.com/en/rest/releases/assets#list-release-assets), then promotes the draft and verifies the latest stable release.

Only `{"state":"published"}` confirms success. A denial or an uncertain write consumes that sequence locally. If the response is lost, check the channel for a draft or a completed release before requesting another number. Aico never automatically retries a write or deletes an earlier release.
