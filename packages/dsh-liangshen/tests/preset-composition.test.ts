
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it } from 'vitest'

import { PERSONA_SECTION_NAMES, PLAN_POLICY_SECTION_NAME, name as promptName } from '../presets/liangshen/minimal-prompt.mjs'
import { name as catalogName } from '../presets/liangshen/tool-catalog.mjs'
import { type CompositionRow, applyPresetOverrides, readCompositionRows } from '../src/composition.ts'
import { resolveConfig } from '../src/index.ts'

const preset = readFileSync(join(process.cwd(), 'presets/liangshen/agent.cordis.yml'), 'utf8')
const presetDir = join(process.cwd(), 'presets', 'liangshen')

function readable(text: string): boolean {
  try {
    readCompositionRows(text, presetDir)
    return true
  } catch {
    return false
  }
}

function row(id: string): string {
  const start = preset.indexOf(`- id: ${id}\n`)
  if (start < 0) return ''
  const rest = preset.slice(start + 1)
  const next = rest.search(/^\S/m)
  return next < 0 ? rest : rest.slice(0, next)
}

const PAGING_ROWS = ['tool-catalog', 'tool-activate', 'working-context']

function leafRows(rows: readonly CompositionRow[]): CompositionRow[] {
  return rows.flatMap((row) =>
    Array.isArray(row.config) ? leafRows(row.config as CompositionRow[]) : [row])
}

function discoveryOwners(text = preset): CompositionRow[] {
  return leafRows(readCompositionRows(text, presetDir))
    .filter((entry) =>
      typeof entry.config === 'object' && entry.config !== null && !Array.isArray(entry.config)
      && (entry.config as Record<string, unknown>).modelDiscovery === true)
}
describe('liangshen preset composition', () => {
  it('is structurally valid for the preset loader', () => {
    expect(readable(preset)).toBe(true)
  })

  it('operator loading the bundled preset gets tool-cua with exposedTool cua', () => {
    // Given the bundled LiangShen preset row for tool-cua
    const cua = row('tool-cua')

    // When inspecting its declared plugin and config
    // Then tool-cua is present with exposedTool set to cua
    expect(cua).toContain("name: '@deepseek-ai/dsh-tool-cua'")
    expect(cua).toContain('exposedTool: cua')
  })

  it('mounts the minimal-prompt and tool-catalog plugins', () => {
    expect(promptName).toBe('liangshen-minimal-prompt')
    expect(catalogName).toBe('liangshen-tool-catalog')
    expect(row('minimal-prompt')).toContain('name: ./minimal-prompt.mjs')
    expect(row('tool-catalog')).toContain('name: ./tool-catalog.mjs')
    expect(preset).not.toContain('tool-bootstrap')
  })

  it('keeps the persona row on the current schema with the discipline prefix', () => {
    const persona = row('persona')
    expect(persona).toContain("name: '@deepseek-ai/dsh-persona'")
    expect(persona).toContain('prefix: |-')
    expect(persona).toContain('You are a helpful software engineer assistant.')
    expect(persona).toContain('Batch independent read-only work')
    expect(persona).toContain('Sequence dependencies, writes and UI actions')
    expect(persona).toContain('observe current state before retrying')
    expect(persona).toContain('Verify the outcome against the request')
    expect(persona).not.toMatch(/run_code|native inspection|Promise\.all|stop thinking/)
    expect(persona).not.toContain('text:')
    expect(persona).not.toContain('complete:')
    expect(persona).not.toContain('includeRuntimeContext')
  })

  it('declares the plugin configs explicitly', () => {
    expect(row('minimal-prompt')).toContain('keepPlanPolicy: true')
    expect(row('minimal-prompt')).toContain('instructionSource: host')
    expect(row('minimal-prompt')).toContain('instructionMaxBytes: 65536')
    expect(row('minimal-prompt')).toContain('dispatcher: true')
    expect(row('tool-catalog')).toContain('descriptionMaxLength: 200')
  })

  it("declares the 'ptc' presentation, its executor, and gentle paging without retired keys", () => {
    expect(row('tool-catalog')).toContain("presentation: 'ptc'")
    expect(row('tool-catalog')).not.toContain('ptcPresentation')
    expect(row('tool-catalog')).not.toContain('anchorTools')
    expect(row('tool-registry-ptc')).toContain("name: '@deepseek-ai/dsh-tool-registry-ptc'")
  })

  it('operator gets the shipped paging default entry by entry, on every row that pages from it', () => {
    // Given the shipped composition, read the way the preset loader reads it
    // When each paging row's pagedToolPatterns is parsed
    // Then all three carry the same shipped list, so the restriction, the
    const shipped = ['mcp__*', 'browser_*', 'task_board_*', 'team_*', 'squad*', 'ui_*', 'ssh_*']
    const declared = `pagedToolPatterns: [${shipped.map(pattern => `'${pattern}'`).join(', ')}]`
    const parsedRows = leafRows(readCompositionRows(preset, presetDir) as CompositionRow[])
    for (const id of PAGING_ROWS) {
      const matched = parsedRows.filter(entry => entry.id === id)
      expect(matched, id).toHaveLength(1)
      expect((matched[0].config as Record<string, unknown>).pagedToolPatterns, id).toEqual(shipped)
      expect(row(id), id).toContain(declared)
      expect(row(id), id).not.toContain('maxActiveNamespaces')
      expect((matched[0].config as Record<string, unknown>).idleReclaimSteps, id).toBe(0)
      expect(row(id), id).toContain('idleReclaimSteps: 0')
    }
  })

  it('mounts working-context, tool-activate and dispatch-guard, and no route guard or retired guard row', () => {
    expect(row('tool-activate')).toContain('name: ./tool-activate.mjs')
    expect(row('working-context')).toContain('name: ./working-context.mjs')
    expect(row('subagent-routes')).toBe('')
    expect(row('dispatch-guard')).toContain('name: ./dispatch-guard.mjs')
    expect(row('dispatch-guard')).not.toContain('disabled: true')
    expect(row('guard')).toBe('')
  })

  it('operator maps resolved planApprovalGate onto the shipped dispatch-guard row and keeps preset YAML loadable', () => {
    // Given the shipped preset rows and default or overridden host settings, When
    // applyPresetOverrides maps planApprovalGate to planApprovalGate, Then the
    // dispatch-guard row stays mounted with the mapped boolean and rows stay loadable.
    const shippedRows = readCompositionRows(preset, presetDir)
    const defaults = resolveConfig({})
    expect(defaults.planApprovalGate).toBe(true)
    const guarded = applyPresetOverrides(shippedRows, { planApprovalGate: defaults.planApprovalGate })
    const relaxed = applyPresetOverrides(shippedRows, { planApprovalGate: false })
    for (const [rowsList, expected] of [[guarded, true], [relaxed, false]] as const) {
      const matched = rowsList.filter(entry => (entry as CompositionRow).id === 'dispatch-guard')
      expect(matched).toHaveLength(1)
      const entry = matched[0] as CompositionRow
      expect(entry.name).toMatch(/dispatch-guard\.mjs$/)
      expect(entry.disabled).toBeUndefined()
      expect(entry.config).toEqual({ planApprovalGate: expected })
    }
  })

  it('does not mount reasoning-effort plugin', () => {
    expect(row('reasoning-effort')).toBe('')
  })

  it('operator gets the human /goal command beside the goal tool from the preset', () => {
    // Given: the shipped composition, read the way the preset loader reads it.
    const rows = readCompositionRows(preset, presetDir) as CompositionRow[]
    // When: the goals section's rows are inspected.
    const commandGoal = rows.filter((entry) => entry.id === 'command-goal')
    const goalTool = rows.filter((entry) => entry.id === 'tool-goal')
    // The goal command must stay top-level so it resolves the host `commands` service.
    // Then: the human /goal command is one TOP-LEVEL row. The builtin
    expect(commandGoal.map((entry) => entry.name)).toEqual(['@deepseek-ai/dsh-command-goal'])
    expect(goalTool.map((entry) => entry.name)).toEqual(['@deepseek-ai/dsh-tool-goal'])
    expect(preset.match(/name: '@deepseek-ai\/dsh-command-goal'/gu)).toHaveLength(1)
    const nested = rows
      .filter((entry) => Array.isArray(entry.config))
      .flatMap((entry) => leafRows(entry.config as CompositionRow[]))
    expect(nested.map((entry) => entry.id)).not.toContain('command-goal')
    const stripped = preset.replace("- id: command-goal\n  name: '@deepseek-ai/dsh-command-goal'\n", '')
    expect(stripped).not.toBe(preset)
    expect((readCompositionRows(stripped, presetDir) as CompositionRow[]).map((entry) => entry.id))
      .not.toContain('command-goal')
  })

  it('keeps the native and ptc presentation variants structurally valid', () => {
    for (const mode of ['native', 'ptc']) {
      const variant = preset.replace("presentation: 'ptc'", `presentation: '${mode}'`)
      if (mode !== 'ptc') expect(variant).not.toBe(preset)
      expect(readable(variant), mode).toBe(true)
    }
  })

  it('ships the balanced tool-result pruning budgets', () => {
    const pruner = row('compaction')
    expect(pruner).toContain('thresholdChars: 4096')
    expect(pruner).toContain('headChars: 2048')
    expect(pruner).toContain('tailChars: 1024')
  })

  it('keeps run_code the only model-authored orchestration surface', () => {
    expect(preset).not.toContain('workflow-ptc')
    expect(preset).not.toContain('@deepseek-ai/dsh-tool-workflow')
    expect(preset).not.toContain('@deepseek-ai/dsh-tool-ralph')
  })

  it('accepts the persona section name the installed SDK registers', () => {
    expect(PERSONA_SECTION_NAMES).toContain(PERSONA_PREFIX_SECTION)
    expect(PERSONA_SECTION_NAMES).not.toContain(PERSONA_SUFFIX_SECTION)
    expect(PLAN_POLICY_SECTION_NAME).toBe('plan:policy')
  })

  it('operator gets child-model selection from the spawn delegation row alone', () => {
    // Given: the shipped composition, read the way the preset loader reads it.
    // When: the delegation rows are inspected for the child-model opt-in.
    // Then: the spawn row sets both current upstream knobs, so the tool
    const spawn = row('tool-subagent')
    expect(spawn).toContain('modelSelection: true')
    expect(spawn).toContain('modelDiscovery: true')
    expect(spawn).not.toContain('modelSelectionSettings')
    // Only the spawn row may enable discovery: the fixed tool name permits one
    // owner per scope, and a second owner fails composition.
    const fork = row('tool-subagent-fork')
    expect(fork).not.toMatch(/\bmodelSelection(?:Settings)?: true/)
    expect(fork).not.toContain('modelDiscovery')
    expect(discoveryOwners().map((owner) => owner.id)).toEqual(['tool-subagent'])
    const forked = preset.replace(
      '        provider: fork\n        toolName: subagent_fork\n',
      '        provider: fork\n        toolName: subagent_fork\n        modelDiscovery: true\n',
    )
    expect(forked).not.toBe(preset)
    expect(discoveryOwners(forked).map((owner) => owner.id))
      .toEqual(['tool-subagent', 'tool-subagent-fork'])
  })
})
