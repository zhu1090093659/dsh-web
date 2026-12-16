import { describe, expect, it } from 'vitest'
import {
  pointerTravelStart,
  projectActionFeedback,
} from '../../src/client/action-overlay.ts'

describe('browser action overlay projection', () => {
  it('user watches a click and its pointer and target box land at the same proportions as the captured frame', () => {
    // Given a 1000x500 frame and a click at 250,125 inside a target at 200,100 sized 100x50
    // When the host feedback is projected into frame coordinates
    // Then the pointer is at one quarter across and one quarter down, and the box is one tenth across and one fifth wide
    expect(projectActionFeedback({
      tabId: 'tab-1',
      gesture: 'click',
      pointer: { x: 250, y: 125 },
      target: { x: 200, y: 100, width: 100, height: 50 },
    }, 1000, 500)).toEqual({
      pointer: { x: 0.25, y: 0.25 },
      target: { x: 0.2, y: 0.2, width: 0.1, height: 0.1 },
    })
  })

  it('user watches an edge target and geometry outside the viewport is clipped instead of escaping over the panel chrome', () => {
    // Given a pointer beyond the lower-right corner and a target crossing the left and bottom edges
    // When the feedback is projected
    // Then the pointer stops on the frame edge and the target is reduced to its visible intersection
    expect(projectActionFeedback({
      tabId: 'tab-1',
      gesture: 'hover',
      pointer: { x: 1200, y: 700 },
      target: { x: -20, y: 480, width: 50, height: 100 },
    }, 1000, 500)).toEqual({
      pointer: { x: 1, y: 1 },
      target: { x: 0, y: 0.96, width: 0.03, height: 0.04 },
    })
  })

  it('user triggers a target fully outside the frame and no target highlight is projected', () => {
    // Given a target box beyond the right edge and no pointer
    // When the feedback is projected
    // Then only an empty projection remains, so the frame border can still light without drawing a false box
    expect(projectActionFeedback({
      tabId: 'tab-1',
      gesture: 'press',
      target: { x: 1200, y: 20, width: 50, height: 20 },
    }, 1000, 500)).toEqual({})
  })

  it('user triggers feedback with unusable frame dimensions and nothing is projected', () => {
    // Given zero, negative or non-finite frame sizes
    // When the feedback is projected
    // Then the overlay refuses to divide by an unusable coordinate space
    const feedback = { tabId: 'tab-1', gesture: 'click' as const, pointer: { x: 10, y: 10 } }
    for (const [width, height] of [[0, 500], [1000, -1], [Number.NaN, 500], [1000, Number.POSITIVE_INFINITY]]) {
      expect(projectActionFeedback(feedback, width, height)).toBeNull()
    }
  })

  it('user sees the pointer travel from its previous position and enter from a nearby corner on the first action', () => {
    // Given a pointer target at 50%,50%, a target near the lower-right corner and a recorded previous position
    // When travel starts are computed
    // Then the first pointer enters from down-right or up-left when that stays in frame, and later pointers continue from the previous position
    expect(pointerTravelStart(undefined, { x: 0.5, y: 0.5 })).toEqual({ x: 0.555, y: 0.575 })
    expect(pointerTravelStart(undefined, { x: 0.98, y: 0.97 })).toEqual({ x: 0.925, y: 0.895 })
    expect(pointerTravelStart({ x: 0.2, y: 0.3 }, { x: 0.5, y: 0.5 })).toEqual({ x: 0.2, y: 0.3 })
  })
})
