/**
 * Parcours de l'enregistrement ACTIF, partagé par la barre latérale (pastilles d'état) et
 * l'espace de travail (étapes) : une seule lecture de l'API pour les deux.
 */
import { createContext, useContext, useMemo } from 'react';
import type { ReactNode } from 'react';
import type { Recording } from '../api';
import { useRecordings } from './data';
import { useWorkflow, type WorkflowStep } from './workflow';

interface WorkflowValue {
  recording: Recording | null;
  steps: WorkflowStep[] | null;
  refresh: () => void;
}

const WorkflowContext = createContext<WorkflowValue>({
  recording: null,
  steps: null,
  refresh: () => {},
});

export function WorkflowProvider({ children }: { children: ReactNode }) {
  const { recordings, activeId } = useRecordings();
  const recording = recordings?.find((r) => r.id === activeId) ?? null;
  const { steps, refresh } = useWorkflow(recording);
  const value = useMemo(() => ({ recording, steps, refresh }), [recording, steps, refresh]);
  return <WorkflowContext.Provider value={value}>{children}</WorkflowContext.Provider>;
}

export const useActiveWorkflow = () => useContext(WorkflowContext);

/** Première étape à traiter (ni terminée ni bloquée), sinon null. */
export function nextStep(steps: WorkflowStep[] | null): WorkflowStep | null {
  return (
    steps?.find((s) => s.state === 'running' || s.state === 'error') ??
    steps?.find((s) => s.state === 'todo') ??
    steps?.find((s) => s.state === 'partial' || s.state === 'stopped') ??
    null
  );
}
