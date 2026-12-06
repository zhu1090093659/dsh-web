
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { dshHome } from './dsh-home.ts'

// Accept only one safe path segment so config cannot traverse outside the profiles directory.
const PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export const LAN_BIND_BLOCK_BEGIN = '# --- remote-web-ui lan-bind block (managed - do not edit) ---'
export const LAN_BIND_BLOCK_END = '# --- end remote-web-ui lan-bind block ---'

export type LanBindHost = string

export function profilePatchFile(profile: string, home: string = dshHome()): string {
  if (!PROFILE_PATTERN.test(profile)) {
    throw new Error(`remote-bridge: unsafe lan-bind profile ${JSON.stringify(profile)}`)
  }
  const file = resolve(join(home, 'profiles', profile, 'cordis.patch.yml'))
  const root = resolve(join(home, 'profiles')) + sep
  if (!file.startsWith(root)) {
    throw new Error(`remote-bridge: lan-bind profile ${JSON.stringify(profile)} escapes the profiles directory`)
  }
  return file
}

function readPatchContent(file: string): string {
  if (!existsSync(file)) return ''
  return readFileSync(file, 'utf8')
}


interface BlockItem {

  start: number

  end: number

  text: string
}








function blockItems(region: string): BlockItem[] {
  const items: BlockItem[] = []
  let start = -1
  let offset = 0
  for (const line of region.split('\n')) {
    if (line.startsWith('- ') || line === '-') {
      if (start !== -1) items.push({ start, end: offset, text: region.slice(start, offset) })
      start = offset
    }
    offset += line.length + 1
  }
  if (start !== -1) items.push({ start, end: region.length, text: region.slice(start) })
  return items
}











function isManagedWebserverItem(item: string): boolean {
  return /^- id:\s*['"]?webserver['"]?[ \t]*(?:\r?\n|$)/.test(item)
}










function managedRegion(content: string, begin: number, end: number): string {
  const newlineAfterBegin = content.indexOf('\n', begin)
  const innerStart = newlineAfterBegin === -1 ? content.length : newlineAfterBegin + 1
  const endLineStart = end === -1 ? content.length : content.lastIndexOf('\n', end - 1) + 1
  return content.slice(innerStart, Math.max(innerStart, endLineStart))
}

// Remove only this plugin's row; foreign rows inside the markers must remain byte-identical.
















export function stripManagedBlock(content: string): string {
  let text = content
  for (;;) {
    const begin = text.indexOf(LAN_BIND_BLOCK_BEGIN)
    if (begin === -1) return text
    const end = text.indexOf(LAN_BIND_BLOCK_END, begin)
    const blockStart = text.lastIndexOf('\n', begin - 1) + 1
    const newlineAfterEnd = end === -1 ? -1 : text.indexOf('\n', end)
    const resumeAt = end === -1 ? text.length : (newlineAfterEnd === -1 ? text.length : newlineAfterEnd + 1)
    const region = managedRegion(text, begin, end)
    let kept = ''
    let cursor = 0
    for (const item of blockItems(region)) {
      if (!isManagedWebserverItem(item.text)) continue
      kept += region.slice(cursor, item.start)
      cursor = item.end
    }
    kept += region.slice(cursor)
    text = text.slice(0, blockStart) + kept + text.slice(resumeAt)
  }
}


export interface ManagedBindState {
  host: LanBindHost | (string & {})
  port: number | undefined
}






export function managedBindOf(content: string): ManagedBindState | undefined {
  const begin = content.indexOf(LAN_BIND_BLOCK_BEGIN)
  if (begin === -1) return undefined
  const end = content.indexOf(LAN_BIND_BLOCK_END, begin)
  const region = managedRegion(content, begin, end)





  const items = blockItems(region).filter(item => isManagedWebserverItem(item.text))
  const scope = items.length > 0 ? items.map(item => item.text).join('') : region
  const hostMatch = /host:\s*'([^']+)'/.exec(scope)
  const portMatch = /port:\s*(\d+)/.exec(scope)
  return {
    host: hostMatch?.[1] ?? '',
    port: portMatch !== null ? Number(portMatch[1]) : undefined,
  }
}


export function lanBindState(profile: string, home: string = dshHome()): { blockPresent: boolean; host?: string; port?: number } {
  const state = managedBindOf(readPatchContent(profilePatchFile(profile, home)))
  if (state === undefined) return { blockPresent: false }
  return { blockPresent: true, host: state.host, port: state.port }
}


export interface LegacyBlockCleanup {

  removed: boolean

  host: string | undefined

  port: number | undefined
}

// Rewrite atomically and surface failures because a silent failure leaves the legacy block active.




















export function removeManagedBlock(profile: string, home: string = dshHome()): LegacyBlockCleanup {
  const file = profilePatchFile(profile, home)
  if (!existsSync(file)) return { removed: false, host: undefined, port: undefined }
  const content = readFileSync(file, 'utf8')
  const state = managedBindOf(content)
  const stripped = stripManagedBlock(content)
  if (stripped === content) return { removed: false, host: undefined, port: undefined }
  const mode = statSync(file).mode & 0o777
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.remote-web-ui-tmp-${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(temp, stripped, { mode })
  renameSync(temp, file)
  return { removed: true, host: state?.host, port: state?.port }
}