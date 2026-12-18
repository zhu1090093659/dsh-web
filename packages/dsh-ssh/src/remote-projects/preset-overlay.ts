/**
 * Remote headless agent-preset overlay sources. The remote turn launcher
 * composes a shipped preset (or the installed liangshen preset) for headless
 * runs so preset selection keeps working without a running remote DSH web host.
 */

export const PRESET_MOUNT_HOOK_SOURCE = String.raw`
import process from 'node:process'

export const name = 'dsh-ssh-agent-preset'
export const inject = ['agentPresets']

export function apply(ctx) {
  const registry = ctx.agentPresets
  const mounted = new Map()
  const clearing = new Set()
  const scheduleClear = (agent) => {
    if (clearing.has(agent.id)) return
    clearing.add(agent.id)
    const entry = mounted.get(agent.id)
    let attempts = 60
    const attempt = () => {
      try {
        agent.session.append('agent-preset/selected', { agentPreset: null, ...(entry !== undefined ? { dshSshPreset: entry.preset } : {}) })
        mounted.delete(agent.id)
        clearing.delete(agent.id)
      } catch (error) {
        if (attempts-- > 0) {
          setTimeout(attempt, 5)
          return
        }
        clearing.delete(agent.id)
        try {
          process.stderr.write('dsh-ssh: could not normalize agent preset record: ' + (error && error.message ? error.message : String(error)) + '\n')
        } catch {}
      }
    }
    setTimeout(attempt, 0)
  }
  ctx.on('agent/created', async ({ agent }) => {
    const header = agent.session && agent.session.header
    if (header && header.origin === 'subagent') return
    if (typeof registry.composedPreset === 'function' && registry.composedPreset(agent.ctx) !== undefined) return
    let target = ''
    const seq = agent.session && typeof agent.session.seq === 'number' ? agent.session.seq : 0
    for (let index = seq - 1; index >= 0; index -= 1) {
      let event
      try { event = agent.session.eventAt(index) } catch { event = undefined }
      if (!event) continue
      if (event.type !== 'agent-preset/selected' || !event.data) continue
      const direct = typeof event.data.agentPreset === 'string' && event.data.agentPreset !== '' ? event.data.agentPreset : ''
      const carried = typeof event.data.dshSshPreset === 'string' && event.data.dshSshPreset !== '' ? event.data.dshSshPreset : ''
      const id = direct !== '' ? direct : carried
      if (id !== '') { target = id; break }
    }
    if (target === '') target = process.env.DSH_SSH_AGENT_PRESET || ''
    if (target === '') return
    try {
      await registry.mount(agent.ctx, target)
      mounted.set(agent.id, { agent: agent, preset: target })
      try { agent.session.append('agent-preset/selected', { agentPreset: null, dshSshPreset: target }) } catch {}
    } catch (error) {
      try {
        process.stderr.write('dsh-ssh: agent preset mount failed: ' + (error && error.message ? error.message : String(error)) + '\n')
      } catch {}
      throw error
    }
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'running' && mounted.has(agent.id)) scheduleClear(agent)
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/start') return
    const entry = mounted.get(session.id)
    if (entry !== undefined) scheduleClear(entry.agent)
  })
}
`

export const PRESET_OVERLAY_HELPER_SOURCE = String.raw`
function preparePresetOverlay(opts) {
  const fsH = require('node:fs')
  const pathH = require('node:path')
  const osH = require('node:os')
  const modH = require('node:module')
  function expandHomeH(value) {
    if (!value) return value
    if (value === '~') return osH.homedir()
    if (value.startsWith('~/')) return pathH.join(osH.homedir(), value.slice(2))
    return value
  }
  function resolveRealBin(raw) {
    if (raw && raw !== 'dsh') {
      try { return fsH.realpathSync(expandHomeH(raw)) } catch {}
    }
    const dirs = (process.env.PATH || '').split(pathH.delimiter).filter(Boolean)
    for (const dir of dirs) {
      const candidate = pathH.join(dir, 'dsh')
      try {
        fsH.accessSync(candidate, fsH.constants.X_OK)
        return fsH.realpathSync(candidate)
      } catch {}
    }
    return null
  }
  const realBin = resolveRealBin(opts.dshBin)
  if (!realBin) throw new Error('dsh binary not found for agent preset overlay')
  const req = modH.createRequire(realBin)
  const presetId = opts.presetId
  const outDir = opts.outDir
  fsH.mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const builtinIds = ['standard', 'chat', 'ptc', 'minimal', 'cordis']
  let presetPatchPath = ''
  if (builtinIds.indexOf(presetId) >= 0) {
    const candidates = []
    try {
      candidates.push(pathH.join(pathH.dirname(req.resolve('@deepseek-ai/dsh-web-app/package.json')), 'presets', presetId + '.patch.yml'))
    } catch {}
    try {
      candidates.push(pathH.join(pathH.dirname(req.resolve('@deepseek-ai/dsh-sdk-preset/package.json')), 'presets', presetId + '.patch.yml'))
    } catch {}
    for (const candidate of candidates) {
      if (fsH.existsSync(candidate)) { presetPatchPath = candidate; break }
    }
    if (presetPatchPath === '') throw new Error('agent preset patch not found: ' + presetId)
  } else if (presetId !== 'liangshen') {
    throw new Error('unsupported remote agent preset: ' + presetId)
  }
  let hostPatch = ''
  try {
    req.resolve('@deepseek-ai/dsh-cordis-host-runner/package.json')
    hostPatch += '- insert:\n    - id: cordis-host-runner\n      name: "@deepseek-ai/dsh-cordis-host-runner"\n'
  } catch {}
  if (presetId === 'liangshen') {
    const home = opts.dshHome ? expandHomeH(opts.dshHome) : pathH.join(osH.homedir(), '.dsh')
    const profiles = ['web', 'desktop', 'headless', 'sdk-preset']
    let packageDir = null
    for (const profile of profiles) {
      const candidate = pathH.join(home, 'profiles', profile, 'node_modules', '@linxin666', 'dsh-liangshen')
      if (!fsH.existsSync(pathH.join(candidate, 'package.json'))) continue
      try { packageDir = fsH.realpathSync(candidate) } catch { packageDir = candidate }
      break
    }
    if (!packageDir) throw new Error('liangshen agent preset package not found on remote host')
    const pkg = JSON.parse(fsH.readFileSync(pathH.join(packageDir, 'package.json'), 'utf8'))
    let entry = pathH.join(packageDir, 'lib', 'index.js')
    const exported = pkg.exports && pkg.exports['.']
    if (exported) {
      const target = typeof exported === 'string' ? exported : (exported.import || exported.default)
      if (target) entry = pathH.resolve(packageDir, target)
    } else if (pkg.main) {
      entry = pathH.resolve(packageDir, pkg.main)
    }
    if (!fsH.existsSync(entry)) throw new Error('liangshen preset entry not found: ' + entry)
    hostPatch += '- insert:\n    - id: liangshen\n      name: ' + JSON.stringify(entry) + '\n'
  }
  const presetPatches = []
  if (presetPatchPath !== '') presetPatches.push(presetPatchPath)
  if (hostPatch !== '') {
    const hostPath = pathH.join(outDir, 'host.patch.yml')
    fsH.writeFileSync(hostPath, hostPatch, { mode: 0o600 })
    presetPatches.push(hostPath)
  }
  const hookPath = pathH.join(outDir, 'mount-agent-preset.mjs')
  fsH.writeFileSync(hookPath, opts.hookSource, { mode: 0o600 })
  const hookPatchPath = pathH.join(outDir, 'hook.patch.yml')
  fsH.writeFileSync(hookPatchPath, '- insert:\n    - id: dsh-ssh-agent-preset\n      name: ' + JSON.stringify(hookPath) + '\n', { mode: 0o600 })
  presetPatches.push(hookPatchPath)
  let modelPatchPath = ''
  if (opts.provider && opts.model) {
    const modelPath = pathH.join(outDir, 'model.yml')
    let yaml = '- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n'
    yaml += '    provider: ' + JSON.stringify(opts.provider) + '\n'
    yaml += '    model: ' + JSON.stringify(opts.model) + '\n'
    if (opts.reasoningEffort) yaml += '    reasoningEffort: ' + JSON.stringify(opts.reasoningEffort) + '\n'
    fsH.writeFileSync(modelPath, yaml, { mode: 0o600 })
    modelPatchPath = modelPath
  }
  return { realBin: realBin, presetPatches: presetPatches, modelPatchPath: modelPatchPath }
}
`

const PRESET_OVERLAY_SHELL_CLI_SOURCE = String.raw`
function presetShellQuoteH(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}
const fsS = require('node:fs')
const pathS = require('node:path')
try {
  const argsS = process.argv.slice(1)
  const optsS = {
    dshBin: argsS[0] || 'dsh',
    dshHome: argsS[1] || '',
    presetId: argsS[2] || '',
    outDir: argsS[3] || '',
    provider: argsS[4] || '',
    model: argsS[5] || '',
    reasoningEffort: argsS[6] || '',
    hookSource: HOOK_SOURCE,
  }
  const resS = preparePresetOverlay(optsS)
  const argvS = [resS.realBin, '--profile', 'headless']
  if (resS.modelPatchPath) argvS.push('--patch', resS.modelPatchPath)
  for (const patchS of resS.presetPatches) argvS.push('--patch', patchS)
  argvS.push('--json')
  const wrapperS = '#!/bin/sh\n' +
    'export DSH_SSH_AGENT_PRESET=' + presetShellQuoteH(optsS.presetId) + '\n' +
    'exec ' + argvS.map(presetShellQuoteH).join(' ') + ' "$@" -\n'
  fsS.writeFileSync(pathS.join(optsS.outDir, 'run.sh'), wrapperS, { mode: 0o700 })
} catch (error) {
  process.stderr.write('dsh-ssh: preset overlay preparation failed: ' + (error && error.message ? error.message : String(error)) + '\n')
  process.exit(1)
}
`

export function buildPresetOverlayShellScript(): string {
  return [
    'const HOOK_SOURCE = ' + JSON.stringify(PRESET_MOUNT_HOOK_SOURCE),
    PRESET_OVERLAY_HELPER_SOURCE,
    PRESET_OVERLAY_SHELL_CLI_SOURCE,
  ].join('\n')
}

export function buildImagePresetOverlaySource(): string {
  return [
    'const HOOK_SOURCE = ' + JSON.stringify(PRESET_MOUNT_HOOK_SOURCE),
    PRESET_OVERLAY_HELPER_SOURCE,
  ].join('\n')
}
