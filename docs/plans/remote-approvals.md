# Approvals away from the workstation

Open **Agent access requests → Approval keys and phones** at the secure Aico address. Registered keys work from a phone browser. The browser asks for any eligible key, so the order of the list and the names you give keys have no effect on access.

| Request | Approval options |
| --- | --- |
| Test, Chrome, email, individual DNS changes, a [Cloudflare backup setting change](cloudflare-profiles.md#local-project-backup-readers), GitHub production reviews, Worker releases and [signed collaborator updates](../../native/host-steward/collab-release.md) | Enrolled Android biometrics, a registered passkey or security key, or the desktop tray |
| GitHub admin, up to five minutes | Verified YubiKey by USB or NFC in the browser, or the desktop tray |
| Trust a new phone, passkey or YubiKey | Desktop tray only |

Before leaving, choose **Register YubiKey for GitHub admin** and use the key you will carry. Allow attestation when prompted. Even a previously registered key needs this step once because the original registration did not supply hardware proof. Compare the fingerprint and request type on your workstation before confirming with the desktop key. Existing routine registrations remain usable.

Run **Test an approval** from the phone and confirm with biometrics. Check the card clears on the desktop. Repeat in the browser using the travel key. For a real GitHub admin request, open the specific request in the phone browser. Older Android builds label the link **Review in Aico**. Check the reason and duration, use the verified key, and revoke the grant as soon as the operation finishes.

The workstation needs Python FIDO2 and cryptography. The verification service uses the production roots and FIDO intermediates from [Yubico’s attestation directory](https://developers.yubico.com/U2F/Attestation_and_Metadata/), stored as DER in the signed host package. Renew the pins from that directory if the production hierarchy changes. Self-attestation, preview roots, backup-eligible credentials and software passkeys cannot authorize GitHub admin. Each provider operation also needs its own scoped credential.

Enrollment, grant policy and key revocation are enforced on the host. Revoking a device ends its active grants. Names are display metadata. Notification preferences, quiet channels and Do Not Disturb stay in effect.
