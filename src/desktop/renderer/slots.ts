import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createElement, useCallback, useSyncExternalStore } from 'react'
import type { ChangeEventHandler, FunctionComponent } from 'react'
import type { SettingsInput, Usage } from '../typed/contract.js'

export interface SettingsProps {
  settings: SettingsInput & { hasApiKey: boolean }
  change(field: keyof SettingsInput): ChangeEventHandler<HTMLInputElement>
  disabled: boolean
  pickWorkspace(): Promise<void>
}

export interface UsageProps { usage?: Usage }

interface Contributions {
  'conversation.composer.dock': UsageProps
  'settings.section': SettingsProps
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    root: { kind: 'single', scope: 'root' }
    'conversation.composer.dock': { kind: 'list', scope: 'session', owner: UsageProps }
    'settings.section': { kind: 'list', scope: 'root', owner: SettingsProps }
  }
}

type Registration = {
  [Name in keyof Contributions]: [
    name: Name, id: string, order: number, Component: FunctionComponent<Contributions[Name]>,
  ]
}[keyof Contributions]

export type Slots = ReturnType<typeof createSlots>

export function createSlots() {
  const core = new SlotCore()
  // DSH requires a parent registration to declare every child slot.
  core.register({
    name: 'root',
    children: {
      'conversation.composer.dock': { kind: 'list', scope: 'session' },
      'settings.section': { kind: 'list', scope: 'root' },
    },
  }, ({ renderSlot }) => null)

  return {
    core,
    register(...[name, id, order, Component]: Registration) {
      if (typeof id !== 'string' || !id.trim()) {
        throw new TypeError('Slot contributions require a non-empty id')
      }
      if (!Number.isFinite(order)) {
        throw new TypeError('Slot contributions require a finite order')
      }
      if (typeof Component !== 'function') {
        throw new TypeError('Slot contributions require a React component function')
      }
      // Narrow the tuple before DSH checks each slot's owner props.
      if (name === 'settings.section') return core.register({ name, id, order }, Component)
      return core.register({ name, id, order }, Component)
    },
  }
}

type SlotProps = {
  [Name in keyof Contributions]: { name: Name; registry: Slots } & Contributions[Name]
}[keyof Contributions]

export function Slot({ registry, name, ...props }: SlotProps) {
  const { core } = registry
  const subscribe = useCallback((notify: () => void) => core.subscribe(name, notify), [core, name])
  const getVersion = useCallback(() => core.getVersion(name), [core, name])
  // Read the stable version first; DSH projects a fresh array of active entries.
  useSyncExternalStore(subscribe, getVersion, getVersion)
  return core.entriesOfSlot(name)
    .toSorted((left, right) => (left.options.order ?? 0) - (right.options.order ?? 0))
    // StoredEntry erases the component type. Both the registration above and SlotProps
    // constrain each named list to exactly the matching owner props.
    .map(({ component, options }) => createElement(component as FunctionComponent<typeof props>, { ...props, key: options.id }))
}
