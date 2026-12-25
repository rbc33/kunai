import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Registration } from '../protocol'

export const HOME = path.join(process.env.KUNAI_HOME || os.homedir(), '.kunai')

export interface Registered {
  id: string
  registration: Registration
}

export const contains = (folder: string, file: string): boolean => file === folder || file.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep)

/** Every folder that was opened with Kunai. Its window may be closed now. */
export function registrations(): Registered[] {
  const all: Registered[] = []
  let names: string[] = []
  try {
    names = fs.readdirSync(path.join(HOME, 'servers'))
  } catch {}
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const registration: Registration = JSON.parse(fs.readFileSync(path.join(HOME, 'servers', name), 'utf8'))
      if (Array.isArray(registration.folders)) all.push({ id: name.slice(0, -5), registration })
    } catch {}
  }
  return all
}

/** The windows whose folders hold a path, the closest folder first. */
export function serversFor(cwd: string): Registered[] {
  const depth = (r: Registered) => Math.max(-1, ...r.registration.folders.filter((f) => contains(f, cwd)).map((f) => f.length))
  return registrations().map((r) => ({ r, d: depth(r) })).filter(({ d }) => d >= 0).sort((a, b) => b.d - a.d).map(({ r }) => r)
}
