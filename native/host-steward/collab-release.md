# Publish one signed collaborator update

The workstation publishes a reviewed Aico package to the private release channel. An enrolled phone, passkey, security key or the desktop tray can approve it. Guests with automatic updates can install it once their sessions end.

## Provision once

The signed policy pins each private repository by name and numeric ID, along with the Ed25519 public key distributed to guests and the staging folder. Each named channel uses its own credential. Aico checks the repository identity, privacy and release sequence again for each approval.

### Named organization channel

For SeeYouSunday, use the installed, signed workstation service. Run this once on the workstation where the owner is signed in to GitHub.

```sh
sudo --non-interactive /usr/local/lib/host-steward/aico-grants setup-collab-release seeyousunday
```

Open the displayed loopback address in that browser. Register the private GitHub App, then choose **Only select repositories** and **aico-releases** in SeeYouSundayOrg. The local page handles GitHub’s one-time registration code. The signed service stores the new App key in its private credential directory and refuses to replace an existing key. Neither the owner nor the guest needs to copy a token. If registration succeeded but installation was interrupted, finish installing the existing app from the organization’s GitHub App settings.

Aico requests a [short-lived installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) limited to Contents write on the pinned repository. Uninstalling the App in GitHub stops new tokens. Guests use their own read access and keep their local update mode and signing keys.

### Default channel

The original personal repository uses a dedicated fine-grained GitHub token with [Contents read and write](https://docs.github.com/en/rest/releases/releases#create-a-release) on **only** that private repository.

Keep the token in the configured root-owned file `/etc/host-steward/grants/collab-release.json`, mode 0600, with a numeric `repository_id` matching the policy and a string `token`. Keep the signing key on the workstation and the token out of chat, command arguments, manifests and guests.

## Publish

For SeeYouSunday, stage the two signed files under `~/.local/state/aico/collab-publish/seeyousunday/$N` and run `aico grants collab-release "$N" --channel seeyousunday`. The first release requires an empty release and tag list and an explicit first-release policy. A draft or a failed read does not count as an empty channel.

For the default channel, omit the channel flag and use its own staging folder.

Use a fresh sequence number above the latest stable release. From an Aico agent session, stage the approved commit in the folder named for that sequence. Include `--team` only when shipping the team toolkit.

```sh
umask 077
st collab-release pack --commit "$COMMIT" --sequence "$N" --signing-key "$KEY_PATH" \
    --team "$TEAM_DIR" --out "$HOME/.local/state/aico/collab-publish/$N"
aico grants collab-release "$N"
```

Check the repository, release number, commit, team content and archive hash on the approval card. Leave the requesting command connected. The grant service checks the package and current channel again after approval. It uploads the signed manifest and matching archive to a new draft, compares both [GitHub asset digests](https://docs.github.com/en/rest/releases/assets#list-release-assets), then promotes the draft and verifies the latest stable release.

Only `{"state":"published"}` confirms success. A denial or an uncertain write consumes that sequence locally. If the response is lost, check the channel for a draft or a completed release before requesting another number. Aico never automatically retries a write or deletes an earlier release.
