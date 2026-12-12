# Collaborate from a Mac or phone

## Start with the browser

Only the person running the coding session needs an agent. Both people can use Aico in a browser during a voice call. The shared workspace must be online.

1. The owner opens **Settings → Collaborators**, expands the collaborator and checks the project and the machine running it. Leave the default at **Hidden** and set the project exception to **Watch**. Turn on **View changes** and **Review changes** for a two-way review. The collaborator also needs their invited Google account in the Cloudflare Access policy.
2. The owner opens the project session and chooses **Session menu → Copy session link**. The link selects that session and grants no access. Watch covers all sessions for that project on the selected machines, including output already in the session. Keep private work in a different project.
3. The collaborator signs in with the allowed Google account and opens the link. **Watching** means they can read and scroll. On a phone, drag to read a wide screen or use the session menu to reduce the text size. The person running the session keeps control of its size. Personal workstations block shared typing.
4. For SeeYouSunday, either person can open [Changes](https://aico.summitflow.dev/changes?project=seeyousunday). Open a diff, leave a review note and use **Open session** on a linked change to return to live work. The owner can open Changes alongside the session in Workbench on a larger screen. A preview link appears only when a preview has been registered and the viewer can reach it.
5. If a link no longer opens, check that the session is still running and the project and machine are still shared. If sign-in stops at Cloudflare, check the account and Access policy. Installing Ubuntu won’t fix sign-in.

To end viewing, change the project exception to **Hidden**. Changes has separate switches. Canceling a setup link leaves existing browser access in place.

## Optional local Ubuntu VM

Use this when the collaborator wants an independent Linux workspace on the Mac. Browser viewing and review work without a VM, subscription or downloaded bundle.

- Use an Aico checkout with the current join script and a saved **Connect my computer** setup. Check which revision you have on the Mac. The script exports committed files from that checkout. A local commit on the owner’s computer does not update the collaborator’s clone.
- For the managed domain option, download the private join bundle on the Mac. Keep it out of source control, messages and agent prompts. A bundle with no provisioned tunnel supports local use only. Custom domains need separate tunnel and Access configuration.
- The Lima template uses an Ubuntu guest with four CPUs, 8 GiB RAM and a 60 GiB virtual disk. It has no Mac home mount or SSH agent forwarding. The first run downloads and builds dependencies. Use a dedicated guest name. Keep personal accounts and existing development machines separate.

From the Aico repository root **on the Mac**, with Git, Node 22+ and Lima installed, use the command copied from the setup page. For example, for a device named `nate-mbp` run

```bash
./scripts/collab-join.sh --bundle "$HOME/Downloads/aico-join-nate-mbp.json"
```

Check the guest with `limactl list` and open [local Aico](http://localhost:3002). The optional [VM dashboard](http://127.0.0.1:7489) manages guests named `collab-*`. To free memory, stop the VM there or run `limactl stop collab-nate-mbp`. Start it again with `limactl start collab-nate-mbp`.

The script sets up Aico. It does not supply a project checkout, a development database or agent credentials. Follow the project README inside the guest if local development is needed.

## Separate hubs

A personal workstation is a browser host for shared sessions. Keep it out of fleet pairing. A standalone VM created from its bundle has no automatic link back. Continue to use the original workspace in the browser.

For two isolated collaboration hubs, submit the pairing string if the script prints one. Approval records the peer configuration. Check the pinned identities, forwarder on the dialing side, both host registries and the actual connection before relying on sync. Verify each feature separately. A saved pairing does not establish live session sharing, a preview route or an asynchronous review repository.
