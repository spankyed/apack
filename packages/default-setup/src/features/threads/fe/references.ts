import { computed } from 'vue'
import { useView } from '#generated/fe.ts'
import type { ReferenceItem } from '@apackdev/sdk/fe/references'

/** Every thread a reference can name, from the threads feature's list view, kept current by the backend */
export const useItems = () => {
  const list = useView('threads', 'list')
  return computed((): ReferenceItem[] => (list.data ?? []).map((t) => ({
    id: t.id,
    shortCode: t.shortCode || t.id,
    label: t.topic || t.shortCode || t.id,
    type: 'thread' as const,
  })))
}
