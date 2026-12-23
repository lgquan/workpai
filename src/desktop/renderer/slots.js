import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots/src/client/index.ts'
import { createElement, useCallback, useSyncExternalStore } from 'react'

export function createSlots() {
  const core = new SlotCore()
  // DSH requires a parent registration to declare every child slot.
  core.register({
    name: 'root',
    children: {
      'conversation.composer.dock': { kind: 'list', scope: 'session' },
      'settings.section': { kind: 'list', scope: 'root' },
    },
  }, () => null)

  return {
    core,
    register(name, id, order, Component) {
      if (typeof id !== 'string' || !id.trim()) {
        throw new TypeError('Slot contributions require a non-empty id')
      }
      if (!Number.isFinite(order)) {
        throw new TypeError('Slot contributions require a finite order')
      }
      if (typeof Component !== 'function') {
        throw new TypeError('Slot contributions require a React component function')
      }
      return core.register({ name, id, order }, Component)
    },
  }
}

export function Slot({ registry, name, ...props }) {
  const { core } = registry
  const subscribe = useCallback((notify) => core.subscribe(name, notify), [core, name])
  const getVersion = useCallback(() => core.getVersion(name), [core, name])
  // Read the stable version first; DSH projects a fresh array of active entries.
  useSyncExternalStore(subscribe, getVersion, getVersion)
  return core.entriesOfSlot(name)
    .toSorted((left, right) => (left.options.order ?? 0) - (right.options.order ?? 0))
    .map(({ component, options }) => createElement(component, { ...props, key: options.id }))
}
