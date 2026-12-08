/**
 * The chip is a pure function of card state because the board renders it for every
 * card on every mirror frame; untargeted cards render nothing.
 */
import type { SshCardDecorationProps } from '../seat-props.ts'
import { sshCardView, type SshCardPhase } from './model.ts'
import { useHostHalfStatus } from './summary.ts'
import { t, type TaskBoardSshKey } from '../locales.ts'
import css from '../ssh.module.css'

const PLUGIN_ATTR = 'task-board-ssh'

export function phaseKey(phase: SshCardPhase): TaskBoardSshKey {
  return `run.${phase}`
}

export function SshCardDecoration({ task }: SshCardDecorationProps) {
  const view = sshCardView(task)
  const hostHalf = useHostHalfStatus()
  const target = view.target
  if (target === undefined) return null
  if (hostHalf === 'unmounted') return null
  const isProxy = target.mode === 'proxy'
  const state = isProxy ? t('detail.mode.proxy') : t(phaseKey(view.phase))
  return (
    <span
      className={css.badge}
      data-dsh-plugin={PLUGIN_ATTR}
      data-dsh-part="badge"
      data-run={isProxy ? 'idle' : view.phase}
      title={t('card.badgeTitle', { host: target.host, state })}
    >
      <span className={css.badgeDot} aria-hidden="true" />
      <span className={css.badgeHost}>{target.host}</span>
      <span className={css.badgeSeparator} aria-hidden="true">{' · '}</span>
      <span className={css.badgeState}>{state}</span>
    </span>
  )
}
