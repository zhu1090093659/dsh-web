import type { UnifiedAsk } from './ask.ts'

export type ThreadReportState = 'working' | 'needs_you' | 'done' | 'error' | 'stopped'
export type EvidenceField = 'ran' | 'showed' | 'unverified'

export interface EvidenceReport {
  readonly ran: string
  readonly showed: string
  readonly unverified: string
}

export interface EvidenceCheck {
  readonly ok: boolean
  readonly missing: readonly EvidenceField[]
  readonly report: EvidenceReport
}

export interface LeadThreadView {
  readonly sessionId: string
  readonly label: string
  readonly state: ThreadReportState
  readonly lastReply?: string
  readonly ask?: UnifiedAsk
  readonly evidence?: EvidenceCheck
  readonly ciFailed?: boolean
}

export interface LeadDigestGroups {
  readonly needsYou: readonly LeadThreadView[]
  readonly completed: readonly LeadThreadView[]
  readonly running: readonly LeadThreadView[]
}

const SECTION_LABELS: Record<EvidenceField, readonly string[]> = {
  ran: ['跑了什么', '运行了什么', '执行了什么', 'What I ran', 'What was run', 'Ran', 'Commands run', 'Checks run', 'Commands executed'],
  showed: ['显示了什么', '验证结果', '运行结果', '结果与输出', '结果', '输出', 'What it showed', 'What that showed', 'What they showed', 'Showed', 'Results', 'Observed', 'Verification results'],
  unverified: ['哪些没验证', '哪些未验证', '未验证的部分', '未验证', '没有验证', '未测试', '未测', 'What I did not check', 'What I did not verify', 'Not verified', 'Not checked', 'Unverified', 'Untested'],
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const SECTION_PATTERNS: ReadonlyArray<{ field: EvidenceField; re: RegExp }> = (
  Object.keys(SECTION_LABELS) as EvidenceField[]
).map(field => ({
  field,
  re: new RegExp('^(?:' + SECTION_LABELS[field].map(escapeRegex).join('|') + ')(?:\\s*[:：])?\\s*(.*)$', 'i'),
}))

export function evaluateEvidenceReport(text: string): EvidenceCheck {
  const found: Record<EvidenceField, string[]> = { ran: [], showed: [], unverified: [] }
  let active: EvidenceField | undefined
  for (const rawLine of (text ?? '').split('\n')) {
    const cleaned = rawLine.replace(/^\s*(?:#{1,6}\s*|[-*]\s*)?/, '').replace(/\*\*/g, '').trim()
    let matched: EvidenceField | undefined
    let rest = ''
    for (const candidate of SECTION_PATTERNS) {
      const match = candidate.re.exec(cleaned)
      if (match !== null) {
        matched = candidate.field
        rest = (match[1] ?? '').trim()
        break
      }
    }
    if (matched !== undefined) {
      active = matched
      if (rest !== '') found[active].push(rest)
      continue
    }
    if (active !== undefined && cleaned !== '') found[active].push(rawLine.trim())
  }
  const report: EvidenceReport = {
    ran: found.ran.join('\n').trim(),
    showed: found.showed.join('\n').trim(),
    unverified: found.unverified.join('\n').trim(),
  }
  const missing = (['ran', 'showed', 'unverified'] as const).filter(field => report[field] === '')
  return { ok: missing.length === 0, missing, report }
}

export function buildEvidenceReworkPrompt(missing: readonly EvidenceField[]): string {
  const labels: Record<EvidenceField, string> = {
    ran: 'What I ran (跑了什么: every command or step)',
    showed: 'What it showed (显示了什么: the concrete output or observed result)',
    unverified: 'What I did not verify (哪些没验证: unchecked items and why, or state none)',
  }
  return [
    'Evidence check rejected your closing report because required sections are missing: ' + missing.map(field => labels[field]).join(', ') + '.',
    'Reply with a concise evidence report using three clearly labeled sections: "What I ran", "What it showed", and "What I did not verify" (Chinese equivalents 跑了什么 / 显示了什么 / 哪些没验证 are also accepted). Include the actual commands or steps and what each showed. Do not claim checks you did not run.',
  ].join('\n')
}

export function groupLeadThreads(threads: readonly LeadThreadView[]): LeadDigestGroups {
  const isNeedsYou = (thread: LeadThreadView): boolean =>
    thread.state === 'needs_you' || thread.state === 'error' || thread.state === 'stopped' || thread.ciFailed === true
  return {
    needsYou: threads.filter(isNeedsYou),
    completed: threads.filter(thread => !isNeedsYou(thread) && thread.state === 'done'),
    running: threads.filter(thread => !isNeedsYou(thread) && thread.state === 'working'),
  }
}

export function singleLine(text: string | undefined, max: number): string {
  const flat = (text ?? '').replace(/\s+/gu, ' ').trim()
  return flat.length <= max ? flat : flat.slice(0, Math.max(0, max - 3)) + '...'
}

export function buildLeadDigest(groups: LeadDigestGroups): { text: string; counts: { needsYou: number; completed: number; running: number } } {
  const lines: string[] = [
    '[Thread digest: grouped by who must act; this single summary replaces earlier status digests. Evidence in each completed line was checked for what ran, what it showed, and what was not verified.]',
  ]
  const section = (title: string, items: readonly string[]): void => {
    lines.push('', `${title} (${String(items.length)}):`)
    if (items.length === 0) lines.push('- none')
    else lines.push(...items.map(item => '- ' + item))
  }
  section('Needs you (需要你)', groups.needsYou.map(thread => {
    const tags: string[] = []
    if (thread.state === 'needs_you') tags.push('needs_you')
    if (thread.ciFailed === true) tags.push('ci_failed')
    if (thread.state === 'error') tags.push('error')
    if (thread.state === 'stopped') tags.push('stopped')
    const head = `${thread.label} [${tags.join(', ')}]`
    if (thread.ask !== undefined) {
      const questions = thread.ask.questions.map(question => question.question).join(' / ')
      return `${head} asks (${thread.ask.askId} v${String(thread.ask.version)}): ${singleLine(questions, 240)}`
    }
    return `${head}: ${singleLine(thread.lastReply, 240)}`
  }))
  section('Completed (已完成)', groups.completed.map(thread => {
    if (thread.evidence !== undefined && thread.evidence.ok) {
      const report = thread.evidence.report
      return `${thread.label}: ran: ${singleLine(report.ran, 180)} | showed: ${singleLine(report.showed, 180)} | unverified: ${singleLine(report.unverified, 120)}`
    }
    if (thread.evidence !== undefined && !thread.evidence.ok) {
      return `${thread.label} [evidence missing: ${thread.evidence.missing.join(', ')} — send back for evidence]: ${singleLine(thread.lastReply, 180)}`
    }
    return `${thread.label}: ${singleLine(thread.lastReply, 300)}`
  }))
  section('Running (运行中)', groups.running.map(thread => `${thread.label}: working` + (thread.lastReply === undefined ? '' : ' (' + singleLine(thread.lastReply, 140) + ')') ))
  return {
    text: lines.join('\n'),
    counts: { needsYou: groups.needsYou.length, completed: groups.completed.length, running: groups.running.length },
  }
}
