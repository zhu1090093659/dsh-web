import { useState, type FormEvent } from 'react'
import { SkillApi } from '../api.ts'
import { tt } from '../panel-helpers.ts'
import { HelpHint } from '../HelpHint.tsx'
import type { PanelController, SkillDraft } from './controller.ts'
import css from './panel.module.css'

type Feedback = { text: string; kind: 'ok' | 'error' }

export function CreateTab({ api, controller }: { api: SkillApi; controller: PanelController }): React.JSX.Element {
  const [template, setTemplate] = useState<SkillDraft | undefined>(() => controller.getSnapshot().template)
  const [root, setRoot] = useState<'user' | 'agents' | 'project'>('user')
  const [name, setName] = useState(template?.name ?? '')
  const [description, setDescription] = useState(template?.description ?? '')
  const [whenToUse, setWhenToUse] = useState(template?.whenToUse ?? '')
  const [content, setContent] = useState(template?.content ?? '')
  const [cwd, setCwd] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | undefined>(undefined)

  const reset = (): void => {
    setName('')
    setDescription('')
    setWhenToUse('')
    setContent('')
    setTemplate(undefined)
    controller.clearTemplate()
  }

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (name.trim() === '' || description.trim() === '' || content.trim() === '') {
      setFeedback({ text: tt('create.empty'), kind: 'error' })
      return
    }
    setBusy(true)
    try {
      const workspace = cwd ?? (await api.list()).cwd
      setCwd(workspace)
      const result = await api.create({
        root,
        name: name.trim(),
        description: description.trim(),
        whenToUse: whenToUse.trim() || undefined,
        content,
        cwd: workspace,
      })
      setFeedback({ text: tt('create.created', { path: result.path }), kind: 'ok' })
      reset()
    } catch (err) {
      setFeedback({ text: tt('create.failed', { error: err instanceof Error ? err.message : String(err) }), kind: 'error' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={css.tabBody}>
      <form className={css.form} onSubmit={(event) => { void submit(event) }}>
        {template !== undefined && (
          <div className={css.banner} data-dsh-part="template-banner">
            {tt('create.template', { name: template.from })}
            <button type="button" className={`${css.linkButton} ${css.bannerAction}`} onClick={reset}>{tt('create.templateClear')}</button>
          </div>
        )}
        <div className={css.field}>
          <span className={css.labelWithHelp}>
            <label htmlFor="skill-create-root" className={css.fieldLabel}>{tt('create.root')}</label>
            <HelpHint content={tt('create.note')} label={`? ${tt('create.root')}`} maxWidth={320} />
          </span>
          <select id="skill-create-root" className={css.select} value={root} onChange={(event) => { setRoot(event.target.value as 'user' | 'agents' | 'project') }}>
            <option value="user">{tt('create.root.user')}</option>
            <option value="agents">{tt('create.root.agents')}</option>
            <option value="project">{tt('create.root.project')}</option>
          </select>
        </div>
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('create.name')}</span>
          <input className={css.input} value={name} placeholder={tt('create.namePlaceholder')} onChange={(event) => { setName(event.target.value) }} />
        </label>
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('create.description')}</span>
          <input className={css.input} value={description} onChange={(event) => { setDescription(event.target.value) }} />
        </label>
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('create.whenToUse')}</span>
          <input className={css.input} value={whenToUse} onChange={(event) => { setWhenToUse(event.target.value) }} />
        </label>
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('create.content')}</span>
          <textarea className={`${css.input} ${css.textarea}`} value={content} onChange={(event) => { setContent(event.target.value) }} />
        </label>
        <button type="submit" className={css.primaryButton} disabled={busy}>{tt('create.submit')}</button>
        {feedback !== undefined && <p className={css.banner} data-kind={feedback.kind}>{feedback.text}</p>}
      </form>
    </div>
  )
}
