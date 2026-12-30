import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/board.module.css', import.meta.url), 'utf8')

describe('board responsive css', () => {
  it('user expanding a long detail text keeps the panel height and scrolls the text inside it', () => {
    // Given the board stylesheet
    // When the expanded clamp rule is read
    const rule = /\.clampBody\[data-expanded='true'\] \{([^}]*)\}/.exec(css)?.[1] ?? ''

    // Then the expanded body is bounded by the viewport and scrolls the rest
    expect(rule).toMatch(/max-height: max\(240px, calc\(100vh - 440px\)\)/)
    expect(rule).toContain('overflow-y: auto')
  })

  it('user on a wide board sees four equal columns filling one screen without horizontal overflow', () => {
    // Given the wide columns rule
    const columnsBlock = css.match(/(?:^|\n)\.columns\s*\{([^}]*)\}/m)?.[1] ?? ''
    // When the column track declaration is read
    // Then four minmax(0, 1fr) tracks fill one screen and horizontal overflow is off
    expect(columnsBlock).toContain('grid-template-columns: repeat(4, minmax(0, 1fr))')
    expect(columnsBlock).toContain('overflow-x: hidden')
    expect(columnsBlock).toContain('overflow-y: hidden')
    expect(columnsBlock).not.toContain('minmax(220px')
  })

  it('user in archive view sees the archive column span the full columns width at every container size', () => {
    // Given the archive modifier rule on the columns grid
    const archiveBase = css.match(/(?:^|\n)\.archiveColumns\s*\{([^}]*)\}/m)?.[1] ?? ''
    const narrowStart = css.indexOf('@container task-board-view (max-width: 880px)')
    const narrowBlock = css.slice(narrowStart, css.indexOf('@container task-board-view (max-width: 768px)'))
    // When the wide and narrow archive rules are read
    // Then archive uses one minmax(0, 1fr) track so its section width equals the columns content width
    expect(archiveBase).toContain('grid-template-columns: minmax(0, 1fr)')
    expect(narrowBlock).toMatch(/\.columns\.archiveColumns\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/s)
    expect(narrowBlock).toMatch(/\.columns\.archiveColumns\s*\{[^}]*overflow-x:\s*hidden/s)
  })

  it('user on a container up to 880px swipes four snap columns horizontally', () => {
    // Given the narrow columns container query
    const narrowStart = css.indexOf('@container task-board-view (max-width: 880px)')
    const narrowBlock = css.slice(narrowStart, css.indexOf('@container task-board-view (max-width: 768px)'))
    // When its columns and column rules are read
    // Then four 84cqw tracks scroll inline with mandatory snap points
    expect(narrowBlock).toMatch(/\.columns\s*\{[^}]*grid-template-columns:\s*repeat\(4,\s*84cqw\)/s)
    expect(narrowBlock).toMatch(/\.columns\s*\{[^}]*overflow-x:\s*auto/s)
    expect(narrowBlock).toMatch(/\.columns\s*\{[^}]*scroll-snap-type:\s*inline mandatory/s)
    expect(narrowBlock).toMatch(/\.column\s*\{[^}]*scroll-snap-align:\s*start[^}]*scroll-snap-stop:\s*always/s)
  })

  it('user never sees dead backlog or review status rules and keeps a bounded board frame', () => {
    // Given the whole board stylesheet
    const boardBlock = css.match(/(?:^|\n)\.board\s*\{([^}]*)\}/m)?.[1] ?? ''
    // When retired selectors and the board frame are inspected
    // Then retired backlog/review rules are absent and the board frame stays box-sized
    expect(css).not.toContain("data-status='backlog'")
    expect(css).not.toContain("data-status='review'")
    expect(boardBlock).toContain('box-sizing: border-box')
    expect(boardBlock).toContain('height: 100%')
  })

  it('user in a 1100px or narrower container sees tools wrap as one row without colliding with host meta', () => {
    // Given the header, tools and header detailMeta rules plus the 1100px container query
    const headerBlock = css.match(/(?:^|\n)\.boardHeader\s*\{([^}]*)\}/m)?.[1] ?? ''
    const toolsBlock = css.match(/(?:^|\n)\.boardTools\s*\{([^}]*)\}/m)?.[1] ?? ''
    const metaBlock = css.match(/\.boardHeader\s*>\s*\.detailMeta\s*\{([^}]*)\}/)?.[1] ?? ''
    const queryStart = css.indexOf('@container task-board-view (max-width: 1100px)')
    const headerQuery = css.slice(queryStart, css.indexOf('@container task-board-view (max-width: 880px)'))
    // When wrap and breakpoint rules are inspected
    // Then header and tools wrap, meta stays on one line, and tools take a full starting row below 1100px without squashed buttons
    expect(headerBlock).toContain('flex-wrap: wrap')
    expect(toolsBlock).toContain('flex-wrap: wrap')
    expect(toolsBlock).toContain('min-width: 0')
    expect(metaBlock).toContain('white-space: nowrap')
    expect(metaBlock).toContain('flex: 0 0 auto')
    expect(headerQuery).toMatch(/\.boardTools\s*\{[^}]*flex:\s*1 1 100%/s)
    expect(headerQuery).toMatch(/\.boardTools\s*\{[^}]*justify-content:\s*flex-start/s)
    expect(headerQuery).not.toContain('flex: 1 1 0')
  })

  it('user with project filters sees labels stay intact while selects can shrink inside the toolbar', () => {
    // Given projectFilter, its label and its inner select rules
    const filterBlock = css.match(/(?:^|\n)\.projectFilter\s*\{([^}]*)\}/m)?.[1] ?? ''
    const labelBlock = css.match(/\.projectFilterLabel\s*\{([^}]*)\}/)?.[1] ?? ''
    const selectRule = css.match(/\.projectFilter\s+\.select\s*\{([^}]*)\}/)?.[1] ?? ''
    // When shrink rules are read
    // Then the filter box and select can shrink with min-width 0 while labels stay fixed and buttons never compress text
    expect(filterBlock).toContain('min-width: 0')
    expect(labelBlock).toContain('flex: none')
    expect(selectRule).toContain('min-width: 0')
    expect(css).toMatch(/\.boardTools button\s*\{[^}]*flex-shrink:\s*0/s)
  })

  it('user on a phone gets container queries, dynamic viewport overlays and 44px touch targets', () => {
    // Given the container queries and phone media query
    const phone = css.slice(css.indexOf('@media (max-width: 768px)'))
    // When phone layout and touch rules are read
    // Then container context, 44px targets and safe areas all remain active
    expect(css).toMatch(/\[data-dsh-taskboard-view\]\s*\{[^}]*container-name:\s*task-board-view/s)
    expect(css).toContain('@container task-board-view (max-width: 768px)')
    expect(css).toContain('@container task-board-view (max-width: 600px)')
    expect(css).toContain('@media (max-width: 768px)')
    expect(css).toMatch(/\.modalBackdrop\s*\{[^}]*height:\s*100dvh/s)
    expect(css).toMatch(/\.modal,\s*\.detail\s*\{[^}]*height:\s*100dvh[^}]*max-height:\s*none/s)
    expect(css).toContain('env(safe-area-inset-top)')
    expect(css).toContain('env(safe-area-inset-bottom)')
    expect(phone).toMatch(/\.primaryButton,[\s\S]*?\.scheduleToggle\s*\{[^}]*min-height:\s*44px/s)
    expect(css).toMatch(/\.modalFooter\s*\{[^}]*position:\s*sticky[^}]*bottom:\s*0/s)
    expect(css).toMatch(/\.detailFooter\s*\{[^}]*flex-wrap:\s*wrap/s)
  })
})

describe('task form regions (create/edit dialogs)', () => {
  it('user opening a task dialog gets a shell that itself never scrolls', () => {
    // Given the task board stylesheet
    // When a task dialog shell renders its body
    const modal = css.match(/^\.modal\s*\{([^}]*)\}/m)?.[1] ?? ''
    const body = css.match(/^\.modalBody\s*\{([^}]*)\}/m)?.[1] ?? ''

    // Then the shell keeps its height fixed and only the body owns the fallback
    expect(modal).toContain('overflow: hidden')
    expect(modal).toContain('max-height: calc(100vh - 96px)')
    expect(body).toContain('overflow-y: auto')
    expect(body).toContain('min-height: 0')
  })

  it('user expanding a region gets a chevron drawn from borders rather than a glyph', () => {
    // Given the task board stylesheet
    // When a form region renders its header
    const chevron = css.match(/^\.formSectionChevron\s*\{([^}]*)\}/m)?.[1] ?? ''

    // Then the chevron is drawn with borders and rotated when the region opens
    expect(chevron).toContain('border-left: 5px solid')
    expect(css).toMatch(/\.formSection\[data-open='true'\] \.formSectionChevron\s*\{[^}]*transform: rotate\(90deg\)/s)
  })
})


describe('task detail panel layout and type hierarchy', () => {
  const detailRegion = css.slice(
    css.indexOf('/* --- detail ---'),
    css.indexOf('/* --- constrained board containers ---'),
  )

  it('user on a wide viewport reads the card in two columns on one baseline', () => {
    // Given the detail region of the stylesheet
    // When the viewport can carry two reading tracks
    // Then the panel is wide enough for them and splits on one start line
    expect(detailRegion).toMatch(/\.detail \{[^}]*width: min\(960px, calc\(100vw - 48px\)\)/s)
    expect(detailRegion).toMatch(/\.detailColumns \{[^}]*align-items: start/s)
    expect(detailRegion).toMatch(/@media \(min-width: 1024px\) \{\s*\.detailColumns \{\s*grid-template-columns: minmax\(0, 1\.15fr\) minmax\(0, 0\.85fr\);\s*\}\s*\}/)
  })

  it('user on a phone falls back to one column with an 8px spacing rhythm', () => {
    // Given the phone treatment of the overlay
    const phone = css.slice(css.indexOf('@media (max-width: 768px)'), css.indexOf('* Polish pass'))

    // When the viewport is too narrow to carry two tracks
    // Then the grid collapses to one column and the panel keeps one rhythm of
    expect(phone).toMatch(/\.detailColumns \{[^}]*grid-template-columns: minmax\(0, 1fr\)/s)
    expect(phone).toMatch(/\.detailColumn \{[^}]*gap: 16px/s)
    expect(detailRegion).toMatch(/\.detailColumn \{[^}]*gap: 16px/s)
    expect(detailRegion).toMatch(/\.detailSection \{[^}]*gap: 8px/s)
  })

  it('user reading the panel never meets an 11px label, because the view has three sizes', () => {
    // Given every declared font size in the detail region
    const sizes = [...detailRegion.matchAll(/font-size:\s*([0-9.]+px)/g)].map(match => match[1])

    // When the panel paints its labels and body copy
    // Then none of them is 11px, and the view stays inside the three-step
    expect(sizes).not.toContain('11px')
    expect(new Set(sizes)).toEqual(new Set(['12px', '13px', '15px']))
  })

  it('user scanning execution rows sees one filled badge slot per outcome', () => {
    // Given the badge rules of the history
    const base = detailRegion.match(/^\.executionBadge \{([^}]*)\}/m)?.[1] ?? ''
    const succeeded = detailRegion.match(/\.executionBadge\[data-result='succeeded'\] \{([^}]*)\}/)?.[1] ?? ''
    const failed = detailRegion.match(/\.executionBadge\[data-result='failed'\] \{([^}]*)\}/)?.[1] ?? ''
    const cancelled = detailRegion.match(/\.executionBadge\[data-result='cancelled'\] \{([^}]*)\}/)?.[1] ?? ''

    // When each outcome paints its badge
    // Then every outcome paints a surface of its own instead of mixing a filled
    for (const rules of [base, succeeded, failed, cancelled]) {
      expect(rules).toContain('background: var(--dsw-alias-')
      expect(rules).not.toContain('background: transparent')
    }
    expect(base).toContain('var(--dsw-alias-state-warn-secondary)')
    expect(succeeded).toContain('var(--dsw-alias-state-success-secondary)')
    expect(failed).toContain('var(--dsw-alias-state-error-secondary)')
  })

  it('user in any theme sees tokens only, never a literal colour', () => {
    // Given the detail region the redesign owns
    // When a skin or a light/dark switch resolves the panel
    // Then no literal colour is written, so every theme keeps working by
    expect(detailRegion).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(detailRegion).not.toMatch(/\b(rgba?|hsla?|oklch|lab)\(/)
  })

  it('user folding history or acceptance sees the same motion reversed, and only a fade under reduced motion', () => {
    // Given the two folded regions of the panel
    // When either one opens or closes
    // Then both legs exist on the same travel...
    expect(detailRegion).toMatch(/\.executionExtra,[\s\S]{0,200}?animation: dshTbRowsIn var\(--dsh-tb-motion-enter\)/s)
    expect(detailRegion).toMatch(/\.executionExtra\[data-execution-fold='closing'\],[\s\S]{0,240}?animation: dshTbRowsOut var\(--dsh-tb-motion-close\)/s)
    expect(detailRegion).toMatch(/\.detailBody \.formSectionBody \{[^}]*animation: dshTbRowsIn/s)
    expect(detailRegion).toMatch(/\.detailBody \.formSectionBody\[data-state='closing'\] \{[^}]*animation: dshTbRowsOut/s)
    expect(detailRegion).toMatch(/@keyframes dshTbRowsIn \{\s*from \{ opacity: 0; transform: translateY\(-6px\); \}\s*to \{ opacity: 1; transform: translateY\(0\); \}/)
    expect(detailRegion).toMatch(/@keyframes dshTbRowsOut \{\s*from \{ opacity: 1; transform: translateY\(0\); \}\s*to \{ opacity: 0; transform: translateY\(-6px\); \}/)
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(reduced).toMatch(/\.executionExtra,[\s\S]{0,160}?animation: dshTbFadeIn/s)
    expect(reduced).toMatch(/\.executionExtra\[data-execution-fold='closing'\],[\s\S]{0,220}?animation: dshTbFadeOut/s)
  })
})

describe('task board columns and cards share the panel visual contract', () => {
  const block = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return css.match(new RegExp('(?:^|\\n)' + escaped + '\\s*\\{([^}]*)\\}', 'm'))?.[1] ?? ''
  }
  const surface = css.slice(css.indexOf('/* --- board frame ---'), css.indexOf('/* --- buttons ---'))

  it('user reading a column or a card never meets an 11px label, because the surface has three sizes', () => {
    // Given every declared font size on the board frame, its columns and its cards
    const sizes = [...surface.matchAll(/font-size:\s*([0-9.]+px)/g)].map(match => match[1])

    // When a column header, a card title, its excerpt and its meta line paint
    // Then none is 11px and the surface stays inside 15 title / 13 body / 12 meta
    expect(sizes).not.toContain('11px')
    expect(new Set(sizes)).toEqual(new Set(['12px', '13px', '15px']))

    for (const selector of ['.cardTag', '.tagFilterLabel', '.tagChip']) {
      expect(block(selector), selector).toContain('font-size: 12px')
    }
  })

  it('user scanning a column sees the card left edge under the header content box, on one shared rail', () => {
    // Given the column header and the cards container
    const header = block('.columnHeader')
    const cards = block('.cards')

    // When both lay out inside one column
    // Then each inset reads the column's rail token instead of a pixel value,
    expect(header).toContain('padding: 8px var(--dsh-tb-rail)')
    expect(header).toContain('min-height: calc(var(--dsh-tb-card-row) + 18px)')
    expect(cards).toContain('padding: 2px var(--dsh-tb-rail) 10px')
    expect(block('.board')).toContain('--dsh-tb-rail: 12px')
    expect(block('.cardGroupHeader')).toContain('padding: 4px 0 0')
  })

  it('user sees every card element on one content track, because the card is a two-track grid', () => {
    // Given the card and its outcome stripe
    const card = block('.card')
    const stripe = block('.card::before')

    // When a card paints its stripe, title row, excerpt, meta line, labels and actions
    // Then the stripe owns the first track and one placement rule puts every
    expect(card).toContain('grid-template-columns: var(--dsh-tb-card-stripe) minmax(0, 1fr)')
    expect(card).toContain('column-gap: var(--dsh-tb-card-inset)')
    expect(card).toContain('align-content: start')
    expect(stripe).toContain('width: var(--dsh-tb-card-stripe)')
    const trackSelector = [
      '.card > .cardTitleRow',
      '.card > .cardTags',
      '.card > .cardExcerpt',
      '.card > .cardMeta',
      '.card > .cardStatus',
    ].join(',\n')
    expect(block(trackSelector)).toContain('grid-column: 2')
    expect(css).not.toContain('.card > :not(.cardOpen)')
    expect(block('.card[data-compact]')).not.toMatch(/(?:^|\s)gap:/)
  })

  it('user hovering, focusing or following a run never sees the card resize', () => {
    // Given the card's state and interaction rules
    const stateRules = [
      '.card:hover',
      '.card:active',
      ".card[data-status='running']",
      '.cardOpen:focus-visible',
      '.cardAction:focus-visible',
      '.densityToggle:focus-visible',
      '.tagChip:focus-visible',
    ]

    // When each state paints
    // Then only paint properties change: a state rule never re-declares a box
    for (const selector of stateRules) {
      const rules = block(selector)
      expect(rules, selector).not.toBe('')
      expect(rules, selector).not.toMatch(/(?:^|[\s;])(padding|font-size|height|min-height|line-height|border-width|gap|row-gap|column-gap|margin):/)
    }
  })

  it('user sees the spinner, the result badge and the stamp inside reserved slots, so a state change cannot move the card', () => {
    // Given the card's rows and every transient box on them
    // When a card paints its status, its result badge or a running stamp
    // Then each row reserves one slot height and every box inside takes it
    expect(block('.cardMeta')).toContain('min-height: var(--dsh-tb-card-row)')
    expect(block('.cardStatus')).toContain('min-height: var(--dsh-tb-card-row)')
    expect(block('.cardStatus')).toContain('font-size: 12px')
    expect(block('.cardResult')).toContain('line-height: var(--dsh-tb-card-row)')
    expect(block('.cardSchedule')).toContain('height: var(--dsh-tb-card-row)')
    expect(block('.cardSubtask')).toContain('line-height: var(--dsh-tb-card-row)')
    expect(block('.cardSession')).toContain('height: var(--dsh-tb-card-row)')
    expect(block('.cardSpinnerSlot')).toContain('width: var(--dsh-tb-card-row)')
    expect(block('.cardSpinnerSlot')).toContain('height: var(--dsh-tb-card-row)')
    expect(block('.cardTime')).toContain('font-variant-numeric: tabular-nums')
    expect(block('.cardTags:empty')).toContain('display: none')
    expect(block('.card[data-compact]')).toContain('row-gap: 2px')
  })

  it('user scanning outcomes sees one filled badge slot per result, painted from tokens only', () => {
    // Given the card's result badge and its lineage badge
    const base = block('.cardResult')
    const succeeded = block(".cardResult[data-result='succeeded']")
    const failed = block(".cardResult[data-result='failed']")
    const cancelled = block(".cardResult[data-result='cancelled']")

    // When each outcome paints
    // Then every outcome paints a surface of its own, read from the same state
    for (const rules of [base, succeeded, failed, cancelled]) {
      expect(rules).toContain('background: var(--dsw-alias-')
      expect(rules).not.toContain('background: transparent')
      expect(rules).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(rules).not.toMatch(/\b(rgba?|hsla?|oklch|lab)\(/)
    }
    expect(base).toContain('var(--dsw-alias-state-warn-secondary)')
    expect(base).toContain('var(--dsw-alias-state-warn-primary)')
    expect(succeeded).toContain('var(--dsw-alias-state-success-secondary)')
    expect(failed).toContain('var(--dsw-alias-state-error-secondary)')
    expect(block(".cardSubtask[data-tone='failed']")).toContain('var(--dsw-alias-state-error-secondary)')
    expect(block(".cardSubtask[data-tone='running']")).toContain('var(--dsw-alias-state-warn-secondary)')
    expect(block(".cardSubtask[data-tone='done']")).toContain('var(--dsw-alias-state-success-secondary)')
    expect(surface).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })

  it('user reaching a quick action, the density switch or a label chip gets a 44px pointer target', () => {
    // Given the board's hit-size token
    expect(block('.board')).toContain('--dsh-tb-hit-size: 44px')

    // When a card quick action, a column density switch or a filter chip is pointer-reached
    // Then each expands its target to that token instead of growing its visible box
    for (const selector of ['.cardAction::after', '.densityToggle::after', '.tagChip::after']) {
      expect(block(selector), selector).toContain('width: var(--dsh-tb-hit-size)')
      expect(block(selector), selector).toContain('height: var(--dsh-tb-hit-size)')
    }
    for (const selector of ['.cardAction', '.densityToggle', '.tagChip']) {
      expect(block(selector), selector).toContain('position: relative')
    }
  })
})

describe('task detail panel fold rhythm and summary track', () => {
  const block = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return css.match(new RegExp('(?:^|\\n)' + escaped + '\\s*\\{([^}]*)\\}', 'm'))?.[1] ?? ''
  }
  const px = (body: string, property: string): number =>
    Number(body.match(new RegExp(property + ':\\s*(-?[0-9.]+)px'))?.[1])

  it('user reading three closed folds sees them on a 38px pitch instead of a 58px one', () => {
    // Given the fold group's gap, the section rhythm around it and the fold row
    const groupGap = px(block('.detailFolds'), 'gap')
    const sectionGap = px(block('.detailColumn'), 'gap')
    const rowBox = px(block('.detailBody .formSectionHeader'), 'min-height')
      + (/border:\s*1px solid/.test(block('.formSection')) ? 2 : 0)

    // When two folds sit next to each other
    // Then the whitespace between the rows and the row pitch are the tight ones
    expect(rowBox).toBeLessThanOrEqual(30)
    expect(groupGap).toBeLessThanOrEqual(12)
    expect(rowBox + groupGap).toBeLessThanOrEqual(44)

    expect(sectionGap).toBeGreaterThanOrEqual(16)
    expect(sectionGap).toBeLessThanOrEqual(20)
  })

  it('user pointer-reaching a fold row still gets the board 44px target', () => {
    // Given the fold header and the board's hit-size token
    expect(block('.board')).toContain('--dsh-tb-hit-size: 44px')
    expect(block('.detailBody .formSectionHeader')).toContain('position: relative')

    // When the row is reached
    // Then the target expands to the same token a card quick action uses
    const target = block('.detailBody .formSectionHeader::after')
    expect(target).toContain('width: var(--dsh-tb-hit-size)')
    expect(target).toContain('height: var(--dsh-tb-hit-size)')

    expect(block('.detailBody .formSection')).toContain('overflow: visible')
  })

  it('user reading three fold summaries sees them end on the panel one right track', () => {
    // Given the panel's own title and summary rules
    const title = block('.detailBody .formSectionTitle')
    const summary = block('.detailBody .formSectionSummary')

    // When a summary needs the room the label would otherwise take
    // Then both boxes shrink, so the label never pushes the summary off the row
    expect(title).toContain('flex: 0 1 auto')
    expect(title).toContain('min-width: 0')
    expect(summary).toContain('flex: 0 1 auto')
    expect(summary).toContain('min-width: 0')

    expect(summary).toContain('margin-left: auto')

    expect(title).toContain('text-overflow: ellipsis')
    expect(block('.formSectionSummary')).toContain('text-overflow: ellipsis')
    expect(block('.formSectionSummary')).toContain('white-space: nowrap')

    expect(block('.detailBody .formSectionHeader')).toContain('box-sizing: border-box')
  })

  it('user filling a task dialog reads the dialog spacing rhythm beside the panel folds', () => {
    // Given the region contract the dialogs share with the panel
    // When a dialog paints its fields and its folded regions
    // Then the rhythm around the regions is the dialog's own
    expect(block('.formSectionBody')).toContain('padding: 8px 10px 10px')
    expect(block('.modalBody')).toContain('gap: 8px')
  })
})

describe('task form dialogs speak the panel fold contract on one type scale', () => {
  const block = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return css.match(new RegExp('(?:^|\\n)' + escaped + '\\s*\\{([^}]*)\\}', 'm'))?.[1] ?? ''
  }
  const dialogRegion = css.slice(css.indexOf('/* --- modals ---'), css.indexOf('/* --- detail ---'))

  it('user reading any task dialog stays inside 16 title / 13 body / 12 meta', () => {
    // Given every declared font size in the dialog region
    const sizes = [...dialogRegion.matchAll(/font-size:\s*([0-9.]+px)/g)].map(match => match[1])

    // When the dialog paints its title, its fields and its label rows
    // Then no size falls outside the three-step budget
    expect(new Set(sizes)).toEqual(new Set(['12px', '13px', '16px']))

    expect(block('.fieldHint')).toContain('font-size: 12px')
  })

  it('user never meets an 11px or 12.5px label anywhere in the stylesheet', () => {
    // Given the whole task board stylesheet
    // When any label, hint or meta line paints
    // Then neither retired size is declared anywhere
    expect(css).not.toMatch(/font-size:\s*11px/)
    expect(css).not.toMatch(/font-size:\s*12\.5px/)
  })

  it('user collapsing a task form region gets the panel fold row contract', () => {
    // Given the dialog's region row and the rules the panel's folds use
    // When the row paints its label, its summary and its chevron
    const header = block('.formSectionHeader')
    const title = block('.formSectionTitle')
    const summary = block('.formSectionSummary')

    // Then the row is a 12px header on the dialog's control height
    expect(header).toContain('font-size: 12px')
    expect(header).toContain('min-height: 28px')
    expect(header).toContain('box-sizing: border-box')

    expect(title).toContain('flex: 0 1 auto')
    expect(title).toContain('min-width: 0')
    expect(title).toContain('text-overflow: ellipsis')
    expect(summary).toContain('flex: 0 1 auto')
    expect(summary).toContain('margin-left: auto')
    expect(summary).toContain('text-overflow: ellipsis')

    expect(block('.formSectionChevron')).toContain('border-left: 5px solid')
    expect(css).toMatch(/\.formSection\[data-open='true'\] \.formSectionChevron\s*\{[^}]*transform: rotate\(90deg\)/s)
  })

  it('user pointer-reaching a collapsed region gets the board 44px target', () => {
    // Given the dialog region row and the board's hit-size token
    expect(block('.board')).toContain('--dsh-tb-hit-size: 44px')
    expect(block('.formSectionHeader')).toContain('position: relative')

    // When the row is reached
    // Then the target expands past the row exactly like the panel's fold row
    const target = block('.formSectionHeader::after')
    expect(target).toContain('width: var(--dsh-tb-hit-size)')
    expect(target).toContain('height: var(--dsh-tb-hit-size)')

    expect(block('.formSection')).toContain('overflow: visible')
    expect(block('.formSectionHeader')).toContain('border-radius: var(--dsw-radius-md, 9px)')
  })

  it('user opening a task dialog reads one title size and one meta size', () => {
    // Given the dialog's title, its confirmation copy and the label manager rows
    // When a dialog or a label row paints
    // Then the title takes the 16px step and every meta line the 12px one
    expect(block('.modalTitle')).toContain('font-size: 16px')
    expect(block('.confirmMessage')).toContain('font-size: 13px')
    expect(block('.tagManageName')).toContain('font-size: 13px')
    expect(block('.tagManageCount')).toContain('font-size: 12px')
    expect(block('.tagManageMerge')).toContain('font-size: 12px')
  })
})

describe('task markdown renderer speaks one three-step scale', () => {
  const markdownCss = readFileSync(new URL('../src/client/board/task-markdown.module.css', import.meta.url), 'utf8')

  const rules = (selector: string): string[] => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp('(?:^|\\n)' + escaped + '\\s*\\{([^}]*)\\}', 'gm')
    return [...markdownCss.matchAll(pattern)].map(match => match[1])
  }
  // The first matching selector owns the property because a selector may also close a shared list.
  const block = (selector: string, property = 'font-size'): string =>
    rules(selector).find(body => body.includes(property + ':')) ?? rules(selector)[0] ?? ''
  const declaration = (body: string, property: string): string | undefined =>
    body.match(new RegExp('(?:^|[\\s;])' + property + ':\\s*([^;]+);'))?.[1]?.trim()

  it('user reading a task description meets three sizes only, never a seven-rung ladder', () => {
    // Given every font size the renderer declares
    const sizes = [...markdownCss.matchAll(/font-size:\s*([0-9.]+px)/g)].map(match => match[1])

    // When a description or a prompt renders inside the detail panel
    // Then the scale is the panel's own three steps: 16 headline, 13 body, 12 meta
    expect(new Set(sizes)).toEqual(new Set(['12px', '13px', '16px']))

    for (const retired of ['11px', '12.5px', '14px', '15px']) {
      expect(markdownCss, retired).not.toMatch(new RegExp('font-size:\\s*' + retired.replace('.', '\\.')))
    }
  })

  it('user scanning h1-h6 sees two sizes, and the levels below them split by weight and colour', () => {
    // Given the six heading rules and the block they inherit from
    const headings = [1, 2, 3, 4, 5, 6].map(depth => block(`.heading${depth}`))
    const shared = markdownCss.match(/\.heading1,[\s\S]*?\{([^}]*)\}/)?.[1] ?? ''
    const size = (body: string): string | undefined => declaration(body, 'font-size')
    const weight = (body: string): string | undefined => declaration(body, 'font-weight')
    const colour = (body: string): string | undefined => declaration(body, 'color')

    // When every depth paints
    // Then the two top levels are the 16px step...
    expect(headings.slice(0, 2).map(size)).toEqual(['16px', '16px'])
    expect(headings.slice(2).map(size)).toEqual(['13px', '13px', '13px', '13px'])
    expect(size(block('.markdownRoot'))).toBe('13px')

    expect(headings.map(weight)).toEqual(['700', '600', '600', '600', '500', '500'])
    expect(shared).toContain('color: var(--dsw-alias-label-primary)')
    expect(colour(headings[2])).toBeUndefined()
    expect(colour(headings[3])).toBe('var(--dsw-alias-label-secondary)')
    expect(colour(headings[4])).toBe('var(--dsw-alias-label-secondary)')
    expect(colour(headings[5])).toBe('var(--dsw-alias-label-tertiary)')
  })
})

describe('task dialog folds ride the panel fold motion pair', () => {
  const detailRegion = css.slice(
    css.indexOf('/* --- detail ---'),
    css.indexOf('/* --- constrained board containers ---'),
  )

  const animatedRule = (source: string, selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp('(?:^|\\n)[ \\t]*' + escaped + '\\s*\\{([^}]*)\\}', 'gm')
    return [...source.matchAll(pattern)].map(match => match[1]).find(body => body.includes('animation:')) ?? ''
  }
  const animationOf = (body: string): string => body.match(/animation:\s*([^;]+);/)?.[1]?.trim() ?? ''

  it('user folding a dialog region gets the panel pair instead of a third disclosure style', () => {
    // Given the panel's fold body and the dialog's fold body
    const panelIn = animatedRule(detailRegion, '.detailBody .formSectionBody')
    const panelOut = animatedRule(detailRegion, ".detailBody .formSectionBody[data-state='closing']")
    const dialogIn = animatedRule(css, '.formSectionBody')
    const dialogOut = animatedRule(css, ".formSectionBody[data-state='closing']")

    // When either surface opens or closes
    // Then the entry legs are one animation on one travel and one duration token
    expect(animationOf(panelIn)).toBe('dshTbRowsIn var(--dsh-tb-motion-enter) var(--dsh-tb-ease) both')
    expect(animationOf(dialogIn)).toBe(animationOf(panelIn))
    expect(animationOf(panelOut)).toBe('dshTbRowsOut var(--dsh-tb-motion-close) var(--dsh-tb-ease) both')
    expect(animationOf(dialogOut)).toBe(animationOf(panelOut))

    expect(css.match(/@keyframes dshTbRowsIn \{/g)).toHaveLength(1)
    expect(css.match(/@keyframes dshTbRowsOut \{/g)).toHaveLength(1)
    expect(css).toMatch(/@keyframes dshTbRowsIn \{\s*from \{ opacity: 0; transform: translateY\(-6px\); \}/)
    expect(css).toMatch(/@keyframes dshTbRowsOut \{\s*from \{ opacity: 1; transform: translateY\(0\); \}/)
  })

  it('user with reduced motion sees both folds fade only, and unmount waits the close duration', () => {
    // Given the reduced-motion block the pair degrades to
    const reduced = detailRegion.slice(detailRegion.indexOf('@media (prefers-reduced-motion: reduce)'))
    const panelIn = animatedRule(reduced, '.detailBody .formSectionBody')
    const panelOut = animatedRule(reduced, ".detailBody .formSectionBody[data-state='closing']")
    const dialogIn = animatedRule(reduced, '.formSectionBody')
    const dialogOut = animatedRule(reduced, ".formSectionBody[data-state='closing']")

    // When either fold opens or closes without motion
    // Then both keep the same opacity-only fade...
    expect(animationOf(panelIn)).toBe('dshTbFadeIn var(--dsh-tb-motion-close) linear both')
    expect(animationOf(dialogIn)).toBe(animationOf(panelIn))
    expect(animationOf(panelOut)).toBe('dshTbFadeOut var(--dsh-tb-motion-close) linear both')
    expect(animationOf(dialogOut)).toBe(animationOf(panelOut))
    expect(animationOf(dialogOut)).toContain('var(--dsh-tb-motion-close)')
    expect(css).toMatch(/--dsh-tb-motion-close:\s*140ms/)
    expect(animationOf(dialogOut)).not.toContain('translateY')
  })
})
