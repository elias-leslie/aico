#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const usage = `node scripts/collab-mac-refresh.mjs --commit FULL_SHA --kit ORIGINAL_KIT_DIR
  --guest collab-NAME --signing-key FILE --out NEW_DIR`
const files = {
  'AicoMenu.swift': 'native/lima-host/AicoMenu.swift',
  'install-menu.sh': 'native/lima-host/install-menu.sh',
  'setup-assist.mjs': 'scripts/setup-assist.mjs',
  'setup-assist-route.mjs': 'scripts/setup-assist-route.mjs',
}
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function instructions(guest, commit) {
  return `# Aico Mac refresh

This package refreshes the Mac menu and Setup Assist helper for the existing \`${guest}\` guest. Its source is commit \`${commit}\`. Each refresh is optional and can be done separately. This package contains everything needed for the Mac refresh while your Ubuntu workspace stays in its present power state.

## Verify the package

Save the extracted files in a new private folder. Keep your original kit. Compare the SHA-256 below with the value the sender gave you separately.

\`\`\`sh
shasum -a 256 SHA256SUMS
\`\`\`

In the extracted folder, set \`original_updates\` to the path to \`Updates.json\` from your original, trusted kit. Verify the signature against that kit’s pinned public keys, then verify the files.

\`\`\`sh
original_updates='/absolute/path/to/original/kit/Updates.json'
node -e '
const { readFileSync } = require("node:fs");
const { createPublicKey, verify } = require("node:crypto");
const { keys } = JSON.parse(readFileSync(process.argv[1], "utf8"));
const sums = readFileSync("SHA256SUMS");
const signature = readFileSync("SHA256SUMS.sig");
const valid = keys.some(key => verify(null, sums,
  createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), signature));
if (!valid) { console.error("Invalid refresh signature"); process.exit(1); }
' "$original_updates" && shasum -a 256 -c SHA256SUMS
\`\`\`

Continue after the signature and every file verify. Stop on any mismatch.

## Refresh the Aico VM menu

Run these commands in Terminal from this verified folder. The refresh keeps your installed guest, local Aico and Preview URLs, and Lima location. Apple’s command line developer tools are required to build the menu.

\`\`\`sh
bash install-menu.sh --guest ${guest} --refresh
bash install-menu.sh --guest ${guest} --refresh --check
\`\`\`

If this Mac has never had the Aico VM menu, install it with \`bash install-menu.sh --guest ${guest}\` for the default local ports or add the same \`--web-url\` and \`--preview-url\` options you used at setup. Check it with the same install arguments and \`--check\`.

Open **Aico** in the menu bar. Check Ubuntu’s power state and its CPU, RAM and disk allocations. The menu uses a graceful shutdown for Stop and Restart. **Change Resources** is available while Ubuntu is stopped. Disk capacity can only grow, and edits take effect the next time you start Ubuntu.

## Refresh Setup Assist

Keep this verified folder as the new helper location and leave your original kit in place. Finish your current report or wait before using the old helper’s \`stop\` command. Start the new \`setup-assist.mjs\` using the same hub, project and local environment as before. The saved thread, queued reports and replies stay on this Mac. Start without \`--new-session\` to reuse the thread, then open the helper link. Reload the signed-in Setup Assist tab before clicking Connect so it can relay the new protected browser setup.

If you use the Setup Assist MCP connector, point its script argument to the absolute path of the new \`setup-assist.mjs\`. Keep the same hub and project arguments. Run \`node setup-assist.mjs status\` from the verified folder to check the connection.

## Optional protected browser access

Only the VM owner or their authorized helper should run this. Leave the updated helper connected to the original signed-in tab. To inspect an offer for this running Ubuntu guest, run \`node setup-assist-route.mjs --guest ${guest}\`. Check the site, project and offer fingerprint against the hub owner's offer. Review existing access at http://127.0.0.1:3002/collaborators inside Ubuntu. A person with shell or Join access can use files and signed-in tools across Ubuntu.

You or your authorized local agent can compare the offer, review the permissions and run the exact \`--approve\` command printed by the inspection when the guest is idle. The local approval covers this offer and the displayed access, including Work and Join grants. The hub owner's fingerprint is for comparison only. If permissions change, inspect again before approving. The command starts one outbound connector and keeps existing permissions. Check the named sign-in from another device. Keep using loopback on this Mac.

To withdraw someone's access, open People in local Collaborators and remove their launch and Join permissions or revoke the person. Running jobs can continue. To stop protected browser access for everyone on this VM, run \`node setup-assist-route.mjs --guest ${guest} --stop\`. This also disables startup of that connector. To verify and start the same installation again, run \`node setup-assist-route.mjs --guest ${guest} --resume\`.
`
}

function pack({ commit, kit, guest, 'signing-key': keyFile, out }) {
  if (![commit, kit, guest, keyFile, out].every(Boolean)) throw new Error(usage)
  if (
    commit.length !== 40 ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    guest.trim() !== guest ||
    !/^collab-[a-z0-9][a-z0-9-]{0,27}$/.test(guest)
  ) {
    throw new Error('Supply a full commit SHA and a collaboration guest name.')
  }
  const original = JSON.parse(readFileSync(join(kit, 'Updates.json'), 'utf8'))
  const meta = lstatSync(keyFile)
  if (!meta.isFile() || meta.mode & 0o077 || meta.uid !== process.getuid()) {
    throw new Error('Use a private signing key file owned by you.')
  }
  const signer = createPrivateKey(readFileSync(keyFile))
  const pub = createPublicKey(signer)
  if (
    pub.asymmetricKeyType !== 'ed25519' ||
    !original.keys?.includes(pub.export({ format: 'der', type: 'spki' }).toString('base64'))
  ) {
    throw new Error('The signing key is absent from the original kit’s pinned keys.')
  }
  // Use only the requested commit’s known Mac files. Never read device state or the kit contents into the ZIP.
  const git = (args) =>
    execFileSync('git', args, {
      cwd: new URL('../', import.meta.url),
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  if (git(['cat-file', '-t', commit]).toString().trim() !== 'commit') {
    throw new Error('Select a committed source revision.')
  }
  const items = Object.fromEntries(
    Object.entries(files).map(([name, path]) => [name, git(['show', `${commit}:${path}`])]),
  )
  items['READ-ME.md'] = Buffer.from(instructions(guest, commit))
  const sums = Buffer.from(
    Object.entries(items)
      .map(([name, bytes]) => `${sha256(bytes)}  ${name}\n`)
      .join(''),
  )
  items.SHA256SUMS = sums
  items['SHA256SUMS.sig'] = sign(null, sums, signer)

  const folder = resolve(out)
  mkdirSync(folder, { mode: 0o700 })
  for (const [name, bytes] of Object.entries(items)) {
    writeFileSync(join(folder, name), bytes, { flag: 'wx', mode: 0o600 })
  }
  const zip = 'Mac-Refresh.zip'
  execFileSync('python3', ['-I', '-m', 'zipfile', '-c', zip, ...Object.keys(items)], {
    cwd: folder,
    stdio: 'ignore',
  })
  return {
    guest,
    commit,
    zip: join(folder, zip),
    sha256: sha256(readFileSync(join(folder, zip))),
    manifestSha256: sha256(sums),
  }
}

try {
  process.umask(0o077)
  const options = Object.fromEntries(
    ['commit', 'kit', 'guest', 'signing-key', 'out'].map((name) => [name, { type: 'string' }]),
  )
  const { values } = parseArgs({ options: { ...options, help: { type: 'boolean' } } })
  console.log(values.help ? usage : JSON.stringify(pack(values)))
} catch (error) {
  console.error(error.message || 'Could not package the Mac refresh.')
  process.exitCode = 1
}
