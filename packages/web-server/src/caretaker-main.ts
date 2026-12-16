// The caretaker CLI (`aico caretaker run|log|routes|drill`) as its own bundle,
// dist/aico-caretaker.mjs: caretaker imports @aico/agent (which loads @earendil-works/pi-coding-agent,
// ~0.4 s of startup), so keeping it separate lets dist/aico-web-cli.mjs stay fast for every other verb.

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCaretakerCli } from './caretaker-cli'
import { dataDirPath, loadConfig } from './config'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

runCaretakerCli(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  baseUrl: `http://127.0.0.1:${loadConfig().port}`,
  dataDir: dataDirPath(),
  repoRoot,
  env: process.env,
}).then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    console.error(error)
    process.exitCode = 1
  },
)
