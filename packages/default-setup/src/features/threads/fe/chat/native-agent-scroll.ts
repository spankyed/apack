import { onBeforeUnmount, ref, watch, type Ref } from 'vue'

export interface ClaudeAgentScrollPosition {
  following: boolean
  top: number
  historyPages?: number
  anchor?: { uuid: string; offset: number }
}

// A window remembers only the journals the reader has intentionally scrolled away from.
const readingPositions = new Map<string, ClaudeAgentScrollPosition>()

/** Follow output until a reader scrolls away; retain a native message across layout changes. */
export function useClaudeAgentScroll(options: {
  viewport: Ref<HTMLElement | undefined>
  content: Ref<HTMLElement | undefined>
  active: () => boolean
  initial?: ClaudeAgentScrollPosition
  journalKey?: string
  historyPages?(): number
  save(position: ClaudeAgentScrollPosition): void
}) {
  const journal = options.journalKey
  let position: ClaudeAgentScrollPosition = options.initial ?? (journal ? readingPositions.get(journal) : undefined)
    ?? { following: true, top: 0 }
  const following = ref(position.following)
  let frame: number | undefined, intentUntil = 0, pointer = false, intentRevision = 0
  let focusedControl: HTMLElement | undefined
  let disconnect: (() => void) | undefined
  function capture() {
    const element = options.viewport.value
    if (!element || !options.active() || !element.clientHeight) return
    const bounds = element.getBoundingClientRect()
    const first = [...element.querySelectorAll<HTMLElement>('[data-native-agent-message]')]
      .find(item => item.getBoundingClientRect().bottom > bounds.top)
    const historyPages = options.historyPages?.()
    position = { ...(!following.value && historyPages ? { historyPages } : {}), following: following.value, top: element.scrollTop,
      ...(first ? { anchor: { uuid: first.dataset.nativeAgentMessage!, offset: first.getBoundingClientRect().top - bounds.top } } : {}) }
    if (journal) {
      if (position.following) readingPositions.delete(journal)
      else readingPositions.set(journal, position)
    }
    options.save(position)
  }
  function reconcile() {
    frame = undefined
    const element = options.viewport.value
    if (!element || !options.active() || !element.clientHeight || !element.querySelector('[data-native-agent-message]')) return
    if (focusedControl && element.contains(focusedControl) && element.ownerDocument.activeElement === focusedControl) {
      const target = focusedControl.getBoundingClientRect()
      const top = element.getBoundingClientRect().top + element.clientTop + 4
      const bottom = top + element.clientHeight - 8
      const offset = target.top < top || target.height > bottom - top ? target.top - top : Math.max(0, target.bottom - bottom)
      if (offset) element.scrollTop += offset
      if (position.top !== element.scrollTop) capture()
      return
    }
    focusedControl = undefined
    if (following.value) element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight)
    else {
      const anchor = [...element.querySelectorAll<HTMLElement>('[data-native-agent-message]')]
        .find(item => item.dataset.nativeAgentMessage === position.anchor?.uuid)
      element.scrollTop = anchor && position.anchor
        ? element.scrollTop + anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - position.anchor.offset
        : position.top
    }
    // Keep the requested reading anchor while native frames hydrate or temporarily shrink.
    // Only a reader gesture may replace it with a newly chosen position.
    if (following.value) capture()
  }
  function schedule() { if (frame === undefined) frame = requestAnimationFrame(reconcile) }
  function intent(event: Event) {
    if (event instanceof KeyboardEvent) {
      if (event.target === focusedControl || !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return
      const viewport = options.viewport.value
      if (event.key === 'Home' && viewport && event.target === viewport && options.active() &&
        !event.defaultPrevented && !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        // A live redraw can restore the old anchor before the browser delivers its Home scroll event.
        event.preventDefault()
        viewport.scrollTop = 0
        keepReading()
        return
      }
    }
    focusedControl = undefined
    intentUntil = performance.now() + 500; intentRevision++
    if (event.type === 'pointerdown') pointer = true
    // Release the tail before the browser applies an upward gesture.
    if ((event instanceof WheelEvent && event.deltaY < 0) || (event instanceof KeyboardEvent && ['ArrowUp', 'PageUp', 'Home'].includes(event.key))) {
      following.value = false; capture()
    }
  }
  function focusControl(event: FocusEvent) {
    const target = event.target
    if (!options.active() || !(target instanceof HTMLElement) || !target.closest('[data-native-agent-message]') ||
      !target.matches('a[href],button,input,textarea,select,[role=combobox]')) return
    focusedControl = target
    following.value = false
    intentRevision++
    capture()
    schedule()
  }
  function released() { pointer = false }
  function scrolled() {
    const element = options.viewport.value
    if (!element || !options.active() || !element.clientHeight) return
    if (focusedControl && element.ownerDocument.activeElement === focusedControl) { schedule(); return }
    if (pointer || performance.now() < intentUntil) {
      following.value = element.scrollHeight - element.clientHeight - element.scrollTop <= 1
      capture()
    } else schedule()
  }
  function keepReading() {
    focusedControl = undefined
    // A pagination click is complete. Reflow must not inherit its scroll intent.
    intentUntil = 0
    pointer = false
    following.value = false
    intentRevision++
    capture()
  }
  function latest(expectedIntent?: number) {
    if (expectedIntent !== undefined && expectedIntent !== intentRevision) return
    focusedControl = undefined
    if (journal) readingPositions.delete(journal)
    following.value = true; intentUntil = 0; pointer = false; schedule()
  }
  watch([options.viewport, options.content], ([viewport, content]) => {
    disconnect?.()
    if (!viewport || !content) return
    const resize = new ResizeObserver(schedule), mutation = new MutationObserver(schedule)
    resize.observe(viewport); resize.observe(content)
    mutation.observe(content, { childList: true, subtree: true, characterData: true })
    viewport.addEventListener('scroll', scrolled, { passive: true })
    viewport.addEventListener('focusin', focusControl)
    for (const name of ['wheel', 'pointerdown', 'touchstart']) viewport.addEventListener(name, intent, { passive: true })
    viewport.addEventListener('keydown', intent)
    window.addEventListener('pointerup', released); window.addEventListener('pointercancel', released)
    disconnect = () => {
      resize.disconnect(); mutation.disconnect(); viewport.removeEventListener('scroll', scrolled)
      viewport.removeEventListener('focusin', focusControl)
      for (const name of ['wheel', 'pointerdown', 'touchstart']) viewport.removeEventListener(name, intent)
      viewport.removeEventListener('keydown', intent)
      window.removeEventListener('pointerup', released); window.removeEventListener('pointercancel', released)
    }
    schedule()
  }, { flush: 'post' })
  watch(options.active, active => { if (active) schedule() })
  onBeforeUnmount(() => { disconnect?.(); if (frame !== undefined) cancelAnimationFrame(frame) })
  return { following, keepReading, latest, position: () => position, intentRevision: () => intentRevision }
}
