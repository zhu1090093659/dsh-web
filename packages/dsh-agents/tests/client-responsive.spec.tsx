// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemberCard } from '../src/client/MemberCard.tsx'
import { SessionRow } from '../src/client/SessionRow.tsx'
import { t } from '../src/client/locales.ts'
import { mount, unmountAll } from './render.tsx'
import { memberOf } from './agents-fixtures.ts'
import css from '../src/client/agents.module.css'

function sheetPath(): string {
  const relative = '/src/client/agents.module.css'
  const candidates: string[] = [process.cwd() + '/packages/dsh-agents' + relative]
  let dir = process.cwd()
  for (let depth = 0; depth < 4; depth += 1) {
    candidates.push(dir + relative)
    dir = dirname(dir)
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('agents.module.css not found from ' + process.cwd())
}

const sheet = readFileSync(sheetPath(), 'utf8')
const liveSheet = readFileSync(sheetPath().replace('agents.module.css', 'team-live.module.css'), 'utf8')

function rule(selector: string): string {
  const start = sheet.indexOf(selector + ' {')
  if (start < 0) return ''
  const open = sheet.indexOf('{', start)
  const close = sheet.indexOf('}', open)
  return open < 0 || close < 0 ? '' : sheet.slice(open + 1, close)
}

function clippedSelectors(): string[] {
  const found: string[] = []
  for (const match of sheet.matchAll(/\.([A-Za-z][\w-]*)\s*\{([^}]*)\}/g)) {
    if (match[2].includes('white-space: nowrap')) found.push('.' + match[1])
  }
  return found
}

function must(container: ParentNode, selector: string): Element {
  const found = container.querySelector(selector)
  if (found === null) throw new Error('no element matching ' + selector)
  return found
}

afterEach(() => { unmountAll() })

describe('agents page narrow viewport', () => {
  it('operator sees the page column keep a zero min-width chain so nothing overflows sideways', () => {
    // Given the page root, its scroll container and the card wrappers
    // When a 360px viewport lays them out
    // Then every flex/grid ancestor allows shrinking below its content width
    expect(rule('.page')).toContain('min-inline-size: 0')
    expect(rule('.page')).toContain('overflow: hidden')
    expect(rule('.body')).toContain('overflow-x: hidden')
    expect(rule('.memberCard')).toContain('min-inline-size: 0')
    expect(rule('.headerTitle')).toContain('min-inline-size: 0')
  })

  it('operator sees the squad form claim the panel width while the member form keeps its column', () => {
    // Given the two form widths
    // When a wide panel lays out the new-squad form
    // Then nothing caps the shared form class, the squad form fills its
    // container, and only the member form keeps the 560px reading column
    expect(rule('.form')).not.toContain('max-inline-size: 5')
    expect(rule('.formWide')).toContain('inline-size: 100%')
    expect(rule('.formWide')).toContain('max-inline-size: none')
    expect(rule('.memberForm')).toContain('max-inline-size: 560px')
    // And the wide layout's second column is a card, not a strip: the pair
    // lives in the breakpoint, which the single-class reader cannot see
    expect(rule('.formLayout')).toContain('grid-template-columns: minmax(0, 1fr)')
    expect(sheet).toContain('grid-template-columns: minmax(0, 1fr) minmax(240px, 340px)')
  })

  it('operator sees squad and member cards stack one per full-width row', () => {
    // Given both card lists
    // When the page is laid out at any viewport width
    // Then each card occupies its own full-width row instead of sharing a row with neighbours
    expect(rule('.squadGrid')).toContain('display: flex')
    expect(rule('.squadGrid')).toContain('flex-direction: column')
    expect(rule('.memberGrid')).toContain('display: flex')
    expect(rule('.memberGrid')).toContain('flex-direction: column')
    // And the only text that may be cut is the meta value, whose whole string
    // stays in its accessible name (pinned in the alignment suite below)
    expect(clippedSelectors()).toEqual(['.metaValue'])
  })

  it('operator sees the harness panel fill high-resolution widths while stacking saved profiles one per row', () => {
    // Given the Harness panel on a wide viewport, When its stylesheet is inspected, Then no fixed reading-width cap remains, result tiles stay fluid, and each saved profile keeps a full-width row of its own.
    expect(rule('.harnessPanel')).not.toContain('max-inline-size')
    expect(rule('.discoveryList')).toContain('repeat(auto-fit, minmax(min(220px, 100%), 1fr))')
    expect(rule('.harnessList')).toContain('display: flex')
    expect(rule('.harnessList')).toContain('flex-direction: column')
    expect(rule('.harnessList')).not.toContain('grid-template-columns')
  })

  it('operator sees the long brief clamped inside its wrapper instead of stretching the card', () => {
    // Given the member brief rule
    const brief = rule('.memberBrief')
    // When a long brief is rendered
    // Then the rule clamps at three lines and wraps anywhere it must
    expect(brief).toContain('-webkit-line-clamp: 3')
    expect(brief).toContain('overflow: hidden')
    expect(brief).toContain('overflow-wrap: anywhere')
    // And the rendered wrapper is the element that rule targets
    const briefText = 'A brief long enough to need the clamp: it reviews the diff, names the risky parts, and says what to test before the build runs.'
    const view = mount(
      <MemberCard
        member={memberOf({ brief: briefText })}
        run={undefined}
        busy={false}
        notice={undefined}
        onRun={() => {}}
        onOpenSession={undefined}
        onEdit={() => {}}
        onDelete={() => {}}
      />,
    )
    const wrapper = view.container.querySelector('[data-dsh-part="member-brief"]')
    expect(wrapper?.className).toBe(css.memberBrief)
    expect(wrapper?.textContent).toBe(briefText)
  })

  it('operator sees a narrow-viewport rule tighten the one page inset', () => {
    // Given the stylesheet
    // When the viewport is phone-wide
    // Then exactly one declaration moves and every gutter follows it, so the
    // cards keep usable width without three rules drifting apart
    expect(sheet).toContain('@media (max-width: 420px)')
    const narrow = sheet.slice(sheet.indexOf('@media (max-width: 420px)'))
    expect(narrow).toContain('--agents-inline-inset: 12px')
    expect(narrow).toContain('padding: 8px var(--agents-inline-inset) 20px')
  })

  it('operator sees live squad overview and detail fill the right-pane width', () => {
    // Given the live squad stylesheet
    // When the official right sidebar is wider than a phone-like column
    // Then neither the root nor its views cap the width or center themselves in unused gutters
    expect(liveSheet).toMatch(/\.root \{[^}]*width: 100%;/)
    const views = liveSheet.match(/\.overview, \.detail \{[^}]*\}/)?.[0] ?? ''
    expect(views).toContain('width: 100%')
    expect(views).not.toContain('max-width')
    expect(views).not.toContain('margin:')
    // And the narrow-pane padding adjustment stays in place.
    expect(liveSheet).toContain('@media (max-width: 360px)')
  })

  it('operator sees pet portraits sit directly on the pane without the initials background or inset', () => {
    // Given a live member wearing a pet portrait
    // When the small roster badge or large detail portrait is styled
    // Then the theme-coloured initials tile is removed and the sprite uses the available size
    expect(liveSheet).toMatch(/\.avatar\.avatarPet \{[^}]*padding: 0;[^}]*background: transparent;/)
    expect(liveSheet).toMatch(/\.avatar\.avatarLarge\.avatarPet \{[^}]*padding: 0;[^}]*background: transparent;/)
    // And member rows reserve a larger vertical slot for the moving portrait.
    expect(liveSheet).toMatch(/\.member \{[^}]*grid-template-columns: 52px minmax\(0, 1fr\) auto;[^}]*padding: 14px 12px;/)
    expect(liveSheet).toMatch(/\.avatar \{[^}]*width: 52px; height: 52px;/)
    expect(liveSheet).toMatch(/\.foldPanel \.member \{[^}]*padding-top: 10px; padding-bottom: 10px;/)
  })

  it('operator sees the filled action use the shared primary-button tokens', () => {
    // Given the primary action rule
    const primary = rule('.primary')
    // When a skin themes the page
    // Then the fill, its hover and the foreground come from the trio, never
    // from the brand colour (which would paint text and fill the same)
    expect(primary).toContain('var(--dsw-alias-button-primary-fill')
    expect(primary).toContain('var(--dsw-alias-label-primary-foreground')
    expect(rule('.primary:hover:not(:disabled)')).toContain('var(--dsw-alias-button-primary-hover')
    expect(sheet).not.toContain('--dsw-alias-brand-primary')
  })

  it('operator sees the stylesheet own every class it names', () => {
    // Given the stylesheet
    // When another package renames a private class
    // Then this page is unaffected, because it declares no global or foreign
    // selector and does not reach into a sibling plugin's surface
    expect(sheet).not.toContain(':global')
    expect(sheet).not.toContain('task-board')
    expect(sheet).not.toContain('module.css')
  })
})

describe('agents squad rows on a narrow viewport', () => {
  it('operator sees the new row grids cap their track floor at the column width', () => {
    // Given the live-team and run-history grids
    // When a 360px column lays them out
    // Then min() caps each track at 100% instead of a fixed 260/320px floor
    expect(rule('.teamGrid')).toContain('minmax(min(260px, 100%), 1fr)')
    expect(rule('.runGrid')).toContain('minmax(min(320px, 100%), 1fr)')
    expect(rule('.teamGrid')).toContain('min-inline-size: 0')
    expect(rule('.runGrid')).toContain('min-inline-size: 0')
  })

  it('operator sees a squad row wrap a long name instead of truncating it', () => {
    // Given the row and its title rule
    expect(rule('.row')).toContain('min-inline-size: 0')
    expect(rule('.rowTitle')).toContain('min-inline-size: 0')
    expect(rule('.rowTitle')).toContain('overflow-wrap: anywhere')
    // When a teammate carries a name longer than the row
    expect(rule('.rowTitle')).not.toContain('text-overflow')
    expect(rule('.rowTitle')).not.toContain('nowrap')
    const longName = 'A teammate name long enough that the row has to wrap it rather than cut it'
    const view = mount(
      <SessionRow
        variant="teammate"
        title={longName}
        badge={t('squad.teammate')}
        status={{ label: t('squad.status.running'), tone: 'active' }}
      />,
    )
    // Then the whole name renders inside the wrapping title
    const title = must(view.container, '[data-dsh-part="squad-team-row"] h5')
    expect(title.className).toBe(css.rowTitle)
    expect(title.textContent).toBe(longName)
  })

  it('operator sees a run status announced, written out and drawn, never colour alone', () => {
    // Given one run-history row
    const view = mount(
      <SessionRow
        variant="squad-run"
        title={t('squad.lead')}
        badge={t('squad.kind.squad')}
        status={{ label: t('member.status.running'), tone: 'active' }}
        time={{ iso: '1970-01-01T00:00:01.000Z', label: t('member.status.running') }}
      />,
    )
    // When it renders
    const status = must(view.container, '[data-dsh-part="run-status"]')
    // Then the live region carries the state as text, with a decorative glyph
    // beside it and the colour slot as reinforcement only
    expect(status.getAttribute('role')).toBe('status')
    expect(status.textContent).toBe(t('member.status.running'))
    expect(status.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    expect(status.className).toContain(css.toneActive)
  })

  it('operator sees the run status line reserve its height so a run cannot move its neighbours', () => {
    // Given the two status lines
    expect(rule('.runStatus')).toContain('min-block-size: 18px')
    expect(rule('.rowStatus')).toContain('min-block-size: 18px')
    // When a member that never ran renders its card
    const view = mount(
      <MemberCard
        member={memberOf()}
        run={undefined}
        busy={false}
        notice={undefined}
        onRun={() => {}}
        onOpenSession={undefined}
        onEdit={() => {}}
        onDelete={() => {}}
      />,
    )
    // Then the line is already there, empty, holding its space
    expect(must(view.container, '[data-dsh-part="member-run-status"]').textContent).toBe('')
  })

  it('operator sees every action keep a 44px touch target', () => {
    // Given the three action rules the page ships
    // When the page is driven from a phone
    // Then every one of them is at least 44x44 CSS pixels
    expect(rule('.primary')).toContain('min-block-size: 44px')
    expect(rule('.secondary')).toContain('min-block-size: 44px')
    expect(rule('.danger')).toContain('min-block-size: 44px')
  })

  it('operator sees motion stay reversible and vanish under the reduced-motion preference', () => {
    // Given the stylesheet
    // When the reader has not asked for reduced motion
    // Then the only motion is a reversible background transition, never an
    // entrance animation that keeps anyone waiting
    expect(sheet).toContain('transition: background-color 120ms ease')
    expect(sheet).not.toContain('@keyframes')
    expect(sheet).not.toContain('animation:')
    // And the preference removes it without moving anything
    expect(sheet).toContain('@media (prefers-reduced-motion: reduce)')
    const reduced = sheet.slice(sheet.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(reduced).toContain('transition: none')
  })
})

describe('agents page alignment anchors', () => {
  it('operator sees every member card keep its status and actions together in one compact footer', () => {
    // Given the card column and its bottom bar
    // When the card has no run yet, then the empty status must not reserve a separate vertical row above the actions
    // The status and actions share one horizontal footer, with the actions pushed to the trailing edge
    expect(rule('.memberCard')).toContain('flex-direction: column')
    expect(rule('.memberFooter')).toContain('display: flex')
    expect(rule('.memberFooter')).toContain('align-items: center')
    expect(rule('.memberActions')).toContain('margin-inline-start: auto')
    // And the row the rule targets is the trailing block of the card on both,
    // the short card and the one whose brief fills every clamped line
    const clampedBrief = 'A brief long enough to fill all three clamped lines, so this card is the taller of the two and its neighbour has to keep up.'
    for (const brief of ['Short', clampedBrief]) {
      const view = mount(
        <MemberCard
          member={memberOf({ brief })}
          run={undefined}
          busy={false}
          notice={undefined}
          onRun={() => {}}
          onOpenSession={undefined}
          onEdit={() => {}}
          onDelete={() => {}}
        />,
      )
      const card = must(view.container, '[data-dsh-part="member-card"]')
      const footer = card.lastElementChild
      expect(footer?.className).toBe(css.memberFooter)
      expect(footer?.lastElementChild?.className).toBe(css.memberActions)
    }
  })

  it('operator sees the meta block spend three equal tracks so every card aligns its label row', () => {
    // Given the meta block of a card
    const meta = rule('.meta')
    // When two cards pin values of very different length
    // Then the block is a grid of three equal tracks, so a long pin cannot take
    // a neighbour's width and push its own value onto a second line
    expect(meta).toContain('display: grid')
    expect(meta).toContain('grid-template-columns: repeat(3, minmax(0, 1fr))')
    expect(rule('.metaItem')).toContain('min-inline-size: 0')
    const view = mount(
      <MemberCard
        member={memberOf({ model: 'magpie/ollama-cloud/deepseek-v4.1-flash:1017' })}
        run={undefined}
        busy={false}
        notice={undefined}
        onRun={() => {}}
        onOpenSession={undefined}
        onEdit={() => {}}
        onDelete={() => {}}
      />,
    )
    const list = must(view.container, 'dl')
    expect(list.className).toBe(css.meta)
    // And each cell keeps its own label directly above its own value
    const cells = Array.from(list.children)
    expect(cells.map(cell => cell.querySelector('dt')?.textContent)).toEqual([
      t('member.preset'),
      t('member.permission'),
      t('member.model'),
    ])
    for (const cell of cells) {
      expect(cell.className).toBe(css.metaItem)
      expect(cell.children.length).toBe(2)
      expect(cell.children[0].tagName).toBe('DT')
      expect(cell.children[1].tagName).toBe('DD')
    }
  })

  it('operator sees a clipped meta value keep its full text in its accessible name', () => {
    // Given the rule that holds a value to one line
    const value = rule('.metaValue')
    expect(value).toContain('white-space: nowrap')
    expect(value).toContain('overflow: hidden')
    expect(value).toContain('text-overflow: ellipsis')
    // When the track is far narrower than the pin it carries
    const pin = 'magpie/ollama-cloud/deepseek-v4.1-flash:1017'
    const view = mount(
      <MemberCard
        member={memberOf({ model: pin })}
        run={undefined}
        busy={false}
        notice={undefined}
        onRun={() => {}}
        onOpenSession={undefined}
        onEdit={() => {}}
        onDelete={() => {}}
      />,
    )
    const cell = Array.from(view.container.querySelectorAll('dd')).find(node => node.textContent === pin)
    if (cell === undefined) throw new Error('no value node carrying the whole pin')
    // Then the clip is visual only: the whole pin is the node's text, its
    // tooltip and its accessible name
    expect(cell.className).toBe(css.metaValue)
    expect(cell.getAttribute('title')).toBe(pin)
    expect(cell.getAttribute('aria-label')).toBe(pin)
  })

  it('operator sees the page header put the title and the refresh control on one baseline', () => {
    // Given the header row
    const header = rule('.header')
    // When the title block and the 44px refresh control share it
    // Then one baseline anchors both, so the control is not nudged per element
    expect(header).toContain('display: flex')
    expect(header).toContain('align-items: baseline')
    expect(header).toContain('padding: 16px var(--agents-inline-inset) 8px')
  })

  it('operator sees the header, the scrolling body and the banner share exactly one inline inset', () => {
    // Given the three surfaces that carry the page gutter
    // When a panel, a card grid and the header row are measured against the
    // page edge
    // Then all three resolve one declaration, so no box can sit a hairline off
    // the box beside it
    expect(rule('.page')).toContain('--agents-inline-inset: 16px')
    expect(rule('.header')).toContain('var(--agents-inline-inset)')
    expect(rule('.body')).toContain('var(--agents-inline-inset)')
    expect(rule('.banner')).toContain('var(--agents-inline-inset)')
    // And the panel and the grid inside the body spend no page inset of their
    // own, so they end on the edge the body hands them
    expect(rule('.panel')).toContain('padding: 12px')
    expect(rule('.memberGrid')).toContain('padding: 0')
  })

  it('operator sees an inline run notice sit above the compact status and action footer', () => {
    // Given a card that reports the outcome of its last run attempt inline
    const message = t('member.runStarted', { session: 'session-42' })
    const view = mount(
      <MemberCard
        member={memberOf()}
        run={undefined}
        busy={false}
        notice={{ memberId: 'member-1', kind: 'ok', message }}
        onRun={() => {}}
        onOpenSession={undefined}
        onEdit={() => {}}
        onDelete={() => {}}
      />,
    )
    const card = must(view.container, '[data-dsh-part="member-card"]')
    // When the card's blocks are read in document order
    const order = Array.from(card.children)
    const notice = order.find(node => node.textContent === message)
    if (notice === undefined) throw new Error('no notice node inside the card')
    const footer = card.lastElementChild
    if (footer === null) throw new Error('the member card has no trailing footer')
    // Then the notice is announced above the footer, while the always-mounted status and the actions share that final row
    expect(notice.getAttribute('role')).toBe('status')
    expect(footer.className).toBe(css.memberFooter)
    expect(footer.lastElementChild?.className).toBe(css.memberActions)
    expect(order.indexOf(notice)).toBeLessThan(order.indexOf(footer))
    const status = must(footer, '[data-dsh-part="member-run-status"]')
    expect(status.parentElement).toBe(footer)
  })
})
