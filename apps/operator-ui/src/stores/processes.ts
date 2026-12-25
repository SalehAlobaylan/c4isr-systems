import { useSyncExternalStore } from 'react'

export type ProcessKind =
  | 'imagery_capture'
  | 'imagery_analysis'
  | 'acquisition'
  | 'environment_build'
  | 'simulation_run'
  | 'operational_solution'

export type ProcessStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled'

export interface ActiveProcess {
  id: string
  kind: ProcessKind
  title: string
  status: ProcessStatus
  progress: number
  stage?: string
  completedUnits?: number
  totalUnits?: number
  skippedUnits?: number
  findingsSoFar?: number
  errorCode?: string
  cancelable?: boolean
  updatedAt: string
}

let processes: ActiveProcess[] = []
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

export const processStore = {
  getSnapshot(): ActiveProcess[] {
    return processes
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  upsert(next: ActiveProcess) {
    const idx = processes.findIndex((p) => p.id === next.id)
    if (idx === -1) {
      processes = [next, ...processes].slice(0, 24)
    } else {
      const merged = { ...processes[idx], ...next }
      processes = processes.map((p, i) => (i === idx ? merged : p))
    }
    emit()
  },
  dismiss(id: string) {
    processes = processes.filter((p) => p.id !== id)
    emit()
  },
  clearFinished() {
    processes = processes.filter((p) => p.status === 'queued' || p.status === 'running')
    emit()
  },
}

export function useActiveProcesses(): ActiveProcess[] {
  return useSyncExternalStore(processStore.subscribe, processStore.getSnapshot, processStore.getSnapshot)
}
