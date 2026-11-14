import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolvePlayerShortcut } from './shortcut-policy.ts'

// The policy works on the event target's shape, not on a real DOM, so the
// tests describe focus the way the browser reports it.
function element(tagName, { matches = [], contentEditable = false } = {}) {
  return {
    tagName,
    isContentEditable: contentEditable,
    closest(selector) {
      return matches.some(match => selector.includes(match)) ? {} : null
    },
  }
}

const body = () => element('BODY')
const button = () => element('BUTTON', { matches: ['button'] })
const link = () => element('A', { matches: ['a[href]'] })
const menuItem = () => element('DIV', { matches: ['[role="menuitem"]'] })
const textInput = () => element('INPUT', { matches: ['input'] })
const editable = () => element('DIV', { contentEditable: true })

const press = (overrides) => resolvePlayerShortcut({
  key: ' ', shiftKey: false, target: body(), upNextVisible: false, overlayBlocksKeys: false, ...overrides,
})

test('the plain player map still works with nothing focused', () => {
  assert.equal(press({ key: ' ' }).action, 'toggle-playback')
  assert.equal(press({ key: 'f' }).action, 'toggle-fullscreen')
  assert.equal(press({ key: 'm' }).action, 'toggle-mute')
  assert.equal(press({ key: 'ArrowLeft' }).action, 'seek-back')
  assert.equal(press({ key: 'ArrowRight' }).action, 'seek-forward')
  assert.equal(press({ key: 'ArrowUp' }).action, 'volume-up')
  assert.equal(press({ key: 'ArrowDown' }).action, 'volume-down')
  assert.equal(press({ key: '7' }).action, 'timeline')
  assert.equal(press({ key: 'ArrowRight', shiftKey: true }).action, 'chapter-forward')
  assert.equal(press({ key: 'ArrowLeft', shiftKey: true }).action, 'chapter-back')
  assert.equal(press({ key: 'q' }).action, null, 'unmapped keys stay with the browser')
})

test('a focused button keeps Space and Enter', () => {
  for (const control of [button(), link(), menuItem()]) {
    assert.equal(press({ key: ' ', target: control }).action, null, 'Space activates the button natively')
    assert.equal(press({ key: 'Enter', target: control }).action, null, 'Enter activates the button natively')
  }
  // Arrows and digits stay global: a plain button does not use them.
  assert.equal(press({ key: 'ArrowRight', target: button() }).action, 'seek-forward')
  assert.equal(press({ key: '5', target: button() }).action, 'timeline')
})

test('text entry swallows every key', () => {
  for (const field of [textInput(), editable()]) {
    assert.equal(press({ key: ' ', target: field }).action, null)
    assert.equal(press({ key: 'f', target: field }).action, null, 'typing "f" must not toggle fullscreen')
    assert.equal(press({ key: 'ArrowLeft', target: field }).action, null)
    assert.equal(press({ key: '3', target: field }).action, null)
  }
})

test('the up-next countdown: Escape cancels, Enter plays the next video', () => {
  assert.equal(press({ key: 'Escape', upNextVisible: true }).action, 'cancel-up-next')
  assert.equal(press({ key: 'Enter', upNextVisible: true }).action, 'play-up-next')
  // A focused overlay button owns Enter — "Cancel" must not start the next
  // episode.
  assert.equal(press({ key: 'Enter', upNextVisible: true, target: button() }).action, null)
  // While the countdown runs, only fullscreen and mute stay reachable.
  assert.equal(press({ key: 'f', upNextVisible: true }).action, 'toggle-fullscreen')
  assert.equal(press({ key: 'm', upNextVisible: true }).action, 'toggle-mute')
  assert.equal(press({ key: 'ArrowRight', upNextVisible: true }).action, null)
  assert.equal(press({ key: ' ', upNextVisible: true }).action, null)
})

test('the resume prompt and the recommendation screen keep the surface', () => {
  assert.equal(press({ key: ' ', overlayBlocksKeys: true }).action, null)
  assert.equal(press({ key: 'ArrowRight', overlayBlocksKeys: true }).action, null)
  assert.equal(press({ key: 'f', overlayBlocksKeys: true }).action, 'toggle-fullscreen')
  assert.equal(press({ key: 'm', overlayBlocksKeys: true }).action, 'toggle-mute')
})

test('every handled key suppresses the browser default', () => {
  assert.equal(press({ key: ' ' }).preventDefault, true)
  assert.equal(press({ key: 'q' }).preventDefault, false, 'unhandled keys keep their default')
  assert.equal(press({ key: ' ', target: button() }).preventDefault, false)
})
