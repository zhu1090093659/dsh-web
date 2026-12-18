import {
  useCallback,
  useEffect,
  useState,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react'
import { IconCheckOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteModelOption } from '../../protocol.ts'
import { tt } from '../panel/helpers.ts'
import { PERMISSION_PRESETS, type RemotePermissionPreset } from './composer-shared.tsx'
import css from './remote-projects.module.css'

export interface PopoverMenuState<K extends string> {
  popover: K
  setPopover: (next: SetStateAction<K>) => void
  close: () => void
  toggle: (key: K) => void
  select: (action: () => void, after?: () => void) => void
}

export function usePopoverMenu<K extends string>(
  none: K,
  anchorRef: RefObject<HTMLElement | null>,
  focusRef?: RefObject<HTMLElement | null>,
  menuRef?: RefObject<HTMLElement | null>,
): PopoverMenuState<K> {
  const [popover, setPopover] = useState<K>(none)
  const close = useCallback(() => { setPopover(none) }, [none])
  const toggle = useCallback((key: K) => {
    setPopover(prev => (prev === key ? none : key))
  }, [none])
  const select = useCallback((action: () => void, after?: () => void) => {
    action()
    setPopover(none)
    after?.()
  }, [none])

  useEffect(() => {
    if (popover === none) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (
        target !== null
        && (anchorRef.current?.contains(target) === true || menuRef?.current?.contains(target) === true)
      ) return
      close()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        close()
        focusRef?.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [popover, none, close, anchorRef, focusRef, menuRef])

  return { popover, setPopover, close, toggle, select }
}

export function PermissionMenuItems({
  selected,
  onSelect,
}: {
  selected: string
  onSelect: (preset: RemotePermissionPreset) => void
}): ReactNode {
  return (
    <>
      {PERMISSION_PRESETS.map(preset => {
        const active = selected === preset.value
        return (
          <button
            key={preset.value}
            type="button"
            role="menuitemradio"
            aria-checked={active}
            className={active ? `${css.popoverRow} ${css.popoverRowActive}` : css.popoverRow}
            onClick={() => { onSelect(preset.value) }}
          >
            <span className={css.popoverRowIcon} aria-hidden="true">{preset.menuIcon()}</span>
            <span className={css.popoverRowText}>
              <span className={css.popoverRowTitle}>{tt(preset.labelKey)}</span>
              <span className={css.popoverRowDesc}>{tt(preset.descKey)}</span>
            </span>
            <span className={css.popoverRowCheck} aria-hidden="true">
              {active && <IconCheckOutlineRegular size={14} />}
            </span>
          </button>
        )
      })}
    </>
  )
}

export function ModelMenuList({
  groups,
  isSelected,
  onSelect,
  meta,
}: {
  groups: ReadonlyArray<[string, { label: string; items: RemoteModelOption[] }]>
  isSelected: (option: RemoteModelOption) => boolean
  onSelect: (option: RemoteModelOption) => void
  meta?: (option: RemoteModelOption) => string | undefined
}): ReactNode {
  if (groups.length === 0) {
    return <div className={css.menuEmpty}>{tt('projects.composer.noModels')}</div>
  }
  return (
    <div className={css.modelScroll}>
      {groups.map(([providerId, group]) => (
        <div key={providerId}>
          <div className={css.modelGroupTitle}>{group.label}</div>
          {group.items.map(option => {
            const selected = isSelected(option)
            const extra = meta?.(option)
            return (
              <button
                key={`${option.provider}:${option.id}`}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={selected ? `${css.popoverRow} ${css.popoverRowActive}` : css.popoverRow}
                onClick={() => { onSelect(option) }}
              >
                <span className={css.popoverRowText}>
                  <span className={css.popoverRowTitle}>{option.name}</span>
                </span>
                {extra !== undefined && <span className={css.menuItemMeta}>{extra}</span>}
                <span className={css.popoverRowCheck} aria-hidden="true">
                  {selected && <IconCheckOutlineRegular size={14} />}
                </span>
              </button>
            )
          })}
        </div>
      ))}
    </div>
  )
}
