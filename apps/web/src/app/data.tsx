/**
 * Données partagées par la coquille et les écrans : enregistrements, enregistrement actif,
 * traitements en cours (file réelle du serveur) et état du serveur. Tout vient de l'API ; rien
 * n'est inventé. Les traitements continuent côté serveur quel que soit l'écran affiché.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { api, fetchHealth, type HealthResponse, type JobListItem, type Recording } from '../api';

/* --------------------------- Enregistrements --------------------------- */

interface RecordingsValue {
  recordings: Recording[] | null;
  error: string | null;
  reload: () => void;
  upsert: (r: Recording) => void;
  remove: (id: string) => void;
  /** Dernier enregistrement ouvert (mémorisé dans ce navigateur). */
  activeId: string | null;
  setActiveId: (id: string | null) => void;
}

const RecordingsContext = createContext<RecordingsValue | null>(null);
const ACTIVE_KEY = 'acs.activeRecording';

function readActive(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

export function RecordingsProvider({ children }: { children: ReactNode }) {
  const [recordings, setRecordings] = useState<Recording[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeId, setActive] = useState<string | null>(readActive);

  const reload = useCallback(() => {
    api
      .recordings()
      .then((r) => {
        setRecordings(r.recordings);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);
  useEffect(reload, [reload]);

  const setActiveId = useCallback((id: string | null) => {
    setActive(id);
    try {
      if (id) window.localStorage.setItem(ACTIVE_KEY, id);
      else window.localStorage.removeItem(ACTIVE_KEY);
    } catch {
      // préférence non mémorisée : sans conséquence
    }
  }, []);

  const upsert = useCallback(
    (r: Recording) =>
      setRecordings((l) =>
        l?.some((x) => x.id === r.id) ? l.map((x) => (x.id === r.id ? r : x)) : [r, ...(l ?? [])],
      ),
    [],
  );
  const remove = useCallback(
    (id: string) => {
      setRecordings((l) => (l ?? []).filter((x) => x.id !== id));
      if (readActive() === id) setActiveId(null);
    },
    [setActiveId],
  );

  // Enregistrement actif disparu (retiré ailleurs) : oublié. Aucun choisi : le plus récent.
  const known = recordings?.some((r) => r.id === activeId) ?? true;
  const effectiveActive = (known ? activeId : null) ?? recordings?.[0]?.id ?? null;

  const value = useMemo(
    () => ({
      recordings,
      error,
      reload,
      upsert,
      remove,
      activeId: effectiveActive,
      setActiveId,
    }),
    [recordings, error, reload, upsert, remove, effectiveActive, setActiveId],
  );
  return <RecordingsContext.Provider value={value}>{children}</RecordingsContext.Provider>;
}

export function useRecordings(): RecordingsValue {
  const v = useContext(RecordingsContext);
  if (!v) throw new Error('useRecordings hors de RecordingsProvider');
  return v;
}

/* ------------------------------ Traitements ----------------------------- */

interface JobsValue {
  active: JobListItem[];
  /** Traitements échoués ou interrompus récents (à reprendre). */
  failed: number;
  reachable: boolean;
  /** Change à chaque fin de traitement : les écrans relisent alors leurs données. */
  generation: number;
}

const JobsContext = createContext<JobsValue>({
  active: [],
  failed: 0,
  reachable: true,
  generation: 0,
});

export function JobsProvider({
  children,
  pollMs = 2000,
  idlePollMs = 8000,
}: {
  children: ReactNode;
  pollMs?: number;
  idlePollMs?: number;
}) {
  const [state, setState] = useState<JobsValue>({
    active: [],
    failed: 0,
    reachable: true,
    generation: 0,
  });
  const previous = useRef<string>('');
  const busy = state.active.length > 0;

  useEffect(() => {
    let cancelled = false;
    const tick = () =>
      api.jobs({ status: ['running', 'queued', 'failed', 'interrupted'], limit: 100 }).then(
        (r) => {
          if (cancelled) return;
          const active = r.jobs.filter((j) => j.status === 'running' || j.status === 'queued');
          const key = active
            .map((j) => j.id)
            .sort()
            .join(',');
          setState((s) => ({
            active,
            failed: r.jobs.length - active.length,
            reachable: true,
            generation: key !== previous.current ? s.generation + 1 : s.generation,
          }));
          previous.current = key;
        },
        () => {
          if (!cancelled) setState((s) => ({ ...s, reachable: false }));
        },
      );
    void tick();
    const t = setInterval(() => void tick(), busy ? pollMs : idlePollMs);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [busy, pollMs, idlePollMs]);

  return <JobsContext.Provider value={state}>{children}</JobsContext.Provider>;
}

export const useJobs = () => useContext(JobsContext);

/* --------------------------------- Serveur ------------------------------- */

type HealthState =
  { kind: 'loading' } | { kind: 'ok'; health: HealthResponse } | { kind: 'error'; message: string };

const HealthContext = createContext<HealthState>({ kind: 'loading' });

export function HealthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<HealthState>({ kind: 'loading' });
  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      fetchHealth(controller.signal)
        .then((health) => setState({ kind: 'ok', health }))
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          setState({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
        });
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => {
      controller.abort();
      clearInterval(t);
    };
  }, []);
  return <HealthContext.Provider value={state}>{children}</HealthContext.Provider>;
}

export const useHealth = () => useContext(HealthContext);
