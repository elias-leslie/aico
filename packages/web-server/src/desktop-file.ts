import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute } from 'node:path'
import { resolveSafePath } from '@aico/tether-client/files'
import { DESKTOP_FILE_EXTENSIONS } from './config'
import { HttpError } from './tether'

/** Only a regular, readable local document may be opened. Check again at click time. */
export function desktopFile(host: string | undefined, path: string) {
  if (!host || !isAbsolute(path) || path.startsWith('//') || path.split('/').includes('..'))
    return undefined
  const target = resolveSafePath('/', path.slice(1), { anywhere: true })
  if (!DESKTOP_FILE_EXTENSIONS.has(extname(target).toLowerCase())) return undefined
  const stat = statSync(target)
  if (!stat.isFile() || (stat.mode & 0o111) !== 0) return undefined
  accessSync(target, constants.R_OK)
  return { host, path: target }
}

/** The app gets desktop settings, never the web server's credentials. No shell or user-supplied command. */
export async function launchDocument(path: string): Promise<void> {
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
    throw new HttpError(503, 'No desktop is signed in. Download the file to open a copy here.')
  const env: NodeJS.ProcessEnv = {}
  for (const key of [
    'HOME',
    'USER',
    'LOGNAME',
    'PATH',
    'LANG',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XAUTHORITY',
    'DBUS_SESSION_BUS_ADDRESS',
    'XDG_RUNTIME_DIR',
    'XDG_DATA_HOME',
    'XDG_DATA_DIRS',
    'XDG_CONFIG_HOME',
    'XDG_CURRENT_DESKTOP',
    'XDG_SESSION_TYPE',
  ])
    env[key] = process.env[key]
  await new Promise<void>((resolve, reject) => {
    const child = spawn('gio', ['open', path], { cwd: homedir(), env, stdio: 'ignore' })
    child.once('error', () =>
      reject(new HttpError(503, 'The desktop opener is unavailable. Try Download.')),
    )
    child.once('exit', (code) => {
      if (code === 0) resolve()
      else
        reject(
          new HttpError(
            503,
            'Couldn’t open this file. Check the default app on the desktop or try Download.',
          ),
        )
    })
  })
}
