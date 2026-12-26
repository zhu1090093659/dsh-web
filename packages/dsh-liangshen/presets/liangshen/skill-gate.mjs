export const name = 'liangshen-skill-gate'

export const inject = ['tools']

export const SKILL_TOOL_NAME = 'skill'

export function skillsChosenOff(selection, defaultSelection) {
  if (Array.isArray(selection)) return selection.length === 0
  return (selection === undefined || selection === null) && defaultSelection === 'none'
}

export function resolveTurnSkillAllow({ skills, selection, defaultSelection }) {
  const enabled = new Set()
  for (const skill of Array.isArray(skills) ? skills : []) {
    if (typeof skill?.name !== 'string' || skill.name === '') continue
    if (skill.invocation?.modelInvocable !== true) continue
    enabled.add(skill.name)
  }
  let allowed
  if (Array.isArray(selection)) {
    allowed = [...new Set(selection.filter(name => typeof name === 'string' && enabled.has(name)))].sort()
  } else if (skillsChosenOff(selection, defaultSelection)) {
    allowed = []
  } else {
    allowed = [...enabled].sort()
  }
  return { allowedNames: allowed, removeSkillTool: allowed.length === 0 }
}

function readService(ctx, serviceName) {
  if (typeof ctx?.get !== 'function') return undefined
  try {
    return ctx.get(serviceName, false)
  } catch {
    return undefined
  }
}

function scopedToolsOf(agent) {
  const agentCtx = agent?.ctx
  if (agentCtx === undefined || agentCtx === null) return undefined
  if (typeof agentCtx.get === 'function') {
    try {
      const bound = agentCtx.get('tools', false)
      if (bound !== undefined && bound !== null) return bound
    } catch {
    }
  }
  return agentCtx.tools
}

export function apply(ctx, config = {}) {
  if (config?.enabled === false) return

  const defaultSelection = config?.defaultSkillSelection === 'none' ? 'none' : 'auto'
  const states = new Map()
  const disposers = []
  let disposed = false

  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`liangshen skill-gate: ${message}`)
    } catch {
    }
  }

  const applyMask = (agent, st, removeSkillTool) => {
    if (!removeSkillTool) {
      const lift = st.mask
      st.mask = undefined
      if (lift !== undefined) {
        try {
          lift()
        } catch (error) {
          warn(`lifting skill restriction failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return
    }
    if (st.mask !== undefined) return
    const scoped = scopedToolsOf(agent)
    if (typeof scoped?.restrict !== 'function') return
    try {
      const dispose = scoped.restrict({ deny: [SKILL_TOOL_NAME] })
      if (typeof dispose === 'function') st.mask = dispose
    } catch (error) {
      warn(`restricting skill tool failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const syncAgent = async (agent) => {
    if (disposed || typeof agent !== 'object' || agent === null) return
    const skills = readService(ctx, 'skills')
    if (typeof skills?.snapshot !== 'function') return
    let st = states.get(agent)
    if (st === undefined) {
      st = { allowed: new Set(), removeSkillTool: false, ready: false, seq: 0, lastSkills: [] }
      states.set(agent, st)
    }
    const seq = ++st.seq
    const cwd = agent.session?.header?.cwd
    const lookup = {
      scope: agent,
      ...(typeof cwd === 'string' && cwd !== '' ? { cwd } : {}),
    }
    let list = st.lastSkills
    try {
      const snapshot = await skills.snapshot(lookup)
      list = Array.isArray(snapshot?.skills) ? snapshot.skills : []
    } catch (error) {
      warn(`skill discovery failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (disposed || states.get(agent) !== st || st.seq !== seq) return
    st.lastSkills = list
    const policy = resolveTurnSkillAllow({ skills: list, selection: undefined, defaultSelection })
    st.allowed = new Set(policy.allowedNames)
    st.removeSkillTool = policy.removeSkillTool
    st.ready = true
    applyMask(agent, st, policy.removeSkillTool)
  }

  const refreshAll = async () => {
    const agents = readService(ctx, 'agents')
    const listed = typeof agents?.list === 'function' ? agents.list() : []
    await Promise.all((Array.isArray(listed) ? listed : []).map(agent => syncAgent(agent)))
  }

  const guard = (exec) => {
    if (exec?.name !== SKILL_TOOL_NAME) return undefined
    const name = typeof exec.arguments?.name === 'string' ? exec.arguments.name : ''
    if (name === '') return undefined
    const st = exec.agent !== undefined && exec.agent !== null ? states.get(exec.agent) : undefined
    if (st?.ready !== true) {
      if (defaultSelection === 'none') {
        return 'SKILL_NOT_IN_WHITELIST: default skill selection is none and the skill tool is unavailable'
      }
      return undefined
    }
    if (st.allowed.has(name)) return undefined
    return `SKILL_NOT_IN_WHITELIST: skill "${name}" is not in this session's enabled skill whitelist and cannot be loaded`
  }

  const disposeGuard = ctx.tools?.guard?.(guard)
  if (typeof disposeGuard === 'function') disposers.push(disposeGuard)

  if (typeof ctx.on === 'function') {
    const add = (event, listener, options) => {
      const dispose = options === undefined ? ctx.on(event, listener) : ctx.on(event, listener, options)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    add('agent/created', async ({ agent }) => {
      await syncAgent(agent)
      return undefined
    }, { global: true })
    add('agent/disposed', ({ agent }) => {
      const st = states.get(agent)
      states.delete(agent)
      if (st !== undefined) st.seq += 1
      const lift = st?.mask
      if (st !== undefined) st.mask = undefined
      if (lift !== undefined) {
        try {
          lift()
        } catch {
        }
      }
    }, { global: true })
    add('skills/change', async () => {
      await refreshAll().catch((error) => warn(String(error)))
    }, { global: true })
  }

  ctx.effect(() => () => {
    disposed = true
    for (const st of states.values()) {
      const lift = st.mask
      st.mask = undefined
      if (lift !== undefined) {
        try {
          lift()
        } catch {
        }
      }
    }
    states.clear()
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
      }
    }
  }, 'liangshen: skill gate')

  void refreshAll().catch((error) => warn(String(error)))
}
