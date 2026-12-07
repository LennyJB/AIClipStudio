/**
 * Parcours d'un enregistrement en 8 étapes. L'état de chaque étape est DÉDUIT des réponses
 * existantes de l'API (pistes, traitements, types de contenu, analyses, revue, clips) : aucune
 * donnée inventée, aucun contrat modifié. Une réponse indisponible laisse l'étape « à faire »
 * sans détail, jamais un état supposé.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  analysisApi,
  api,
  clipsApi,
  contentApi,
  reviewApi,
  type ClipListItem,
  type ContentTypesView,
  type Job,
  type Recording,
  type ReviewList,
  type TrackOverview,
} from '../api';
import { useJobs } from './data';
import type { RecordingStep } from './router';

export type StepState = 'todo' | 'running' | 'done' | 'blocked' | 'error';

export interface WorkflowStep {
  key:
    'import' | 'pistes' | 'transcription' | 'contenu' | 'analyse' | 'revue' | 'montage' | 'export';
  label: string;
  /** Écran de l'étape. */
  route: RecordingStep;
  state: StepState;
  detail: string | null;
  progress: number | null;
}

export const STEP_STATE_LABELS: Record<StepState, string> = {
  todo: 'À faire',
  running: 'En cours',
  done: 'Terminée',
  blocked: 'Bloquée',
  error: 'En erreur',
};

export interface WorkflowInputs {
  recording: Recording;
  tracks: { tracks: TrackOverview[]; toTranscribe: number[]; unconfirmed: number[] } | null;
  jobs: Job[] | null;
  content: ContentTypesView | null;
  runs: { status: string; mode: string }[] | null;
  review: ReviewList | null;
  clips: ClipListItem[] | null;
}

const isActive = (j: Job) => j.status === 'running' || j.status === 'queued';
const latestOfType = (jobs: Job[] | null, type: string) =>
  jobs?.find((j) => j.type === type) ?? null; // l'API les renvoie du plus récent au plus ancien

/** Calcul pur (testé) : état des étapes à partir des réponses de l'API. */
export function computeWorkflow(i: WorkflowInputs): WorkflowStep[] {
  const steps: WorkflowStep[] = [];
  const push = (s: Omit<WorkflowStep, 'progress'> & { progress?: number | null }) =>
    steps.push({ progress: null, ...s });

  // 1. Import : l'enregistrement existe ; un fichier abîmé reste signalé.
  push({
    key: 'import',
    label: 'Importer',
    route: 'apercu',
    state: i.recording.health?.status === 'degraded' ? 'error' : 'done',
    detail:
      i.recording.health?.status === 'degraded' ? 'Fichier partiellement exploitable' : 'Importé',
  });

  // 2. Pistes audio : rôles confirmés par le créateur.
  const unconfirmed = i.tracks?.unconfirmed.length ?? null;
  push({
    key: 'pistes',
    label: 'Pistes audio',
    route: 'pistes',
    state: unconfirmed === null ? 'todo' : unconfirmed === 0 ? 'done' : 'todo',
    detail:
      unconfirmed === null
        ? null
        : unconfirmed === 0
          ? `${i.tracks!.tracks.length} piste(s) confirmée(s)`
          : `${unconfirmed} rôle(s) à confirmer`,
  });

  // 3. Transcription.
  const tj = latestOfType(i.jobs, 'transcribe_recording');
  const transcribed =
    i.tracks?.tracks.some((t) => t.transcription?.status === 'completed') ?? false;
  const remaining = i.tracks?.toTranscribe.length ?? null;
  let tState: StepState = 'todo';
  let tDetail: string | null = null;
  if (tj && isActive(tj)) {
    tState = 'running';
    tDetail = tj.status === 'queued' ? 'En attente' : 'Transcription en cours';
  } else if (transcribed && remaining === 0) {
    tState = 'done';
    tDetail = 'Toutes les pistes utiles';
  } else if (tj && (tj.status === 'failed' || tj.status === 'interrupted')) {
    tState = 'error';
    tDetail = tj.status === 'failed' ? 'Échec : voir le détail' : 'Interrompue : reprise possible';
  } else if (transcribed) {
    tDetail = `${remaining ?? '?'} piste(s) restante(s)`;
  }
  push({
    key: 'transcription',
    label: 'Transcription',
    route: 'transcription',
    state: tState,
    detail: tDetail,
    progress: tj && isActive(tj) ? tj.progress : null,
  });

  // 4. Types de contenu (nécessite une transcription).
  let cState: StepState = transcribed ? 'todo' : 'blocked';
  let cDetail: string | null = transcribed ? null : 'Transcription requise';
  if (i.content?.job && isActive(i.content.job)) {
    cState = 'running';
    cDetail = 'Détection en cours';
  } else if (i.content?.effective) {
    cState = 'done';
    cDetail = i.content.effective.source === 'manual' ? 'Corrigés à la main' : 'Détectés';
    if (i.content.detection?.stale && i.content.effective.source === 'auto') {
      cState = 'todo';
      cDetail = 'Détection à refaire';
    }
  }
  push({
    key: 'contenu',
    label: 'Types de contenu',
    route: 'contenu',
    state: cState,
    detail: cDetail,
    progress: i.content?.job && isActive(i.content.job) ? i.content.job.progress : null,
  });

  // 5. Analyse : préparation locale, puis analyse avec Claude (proposant les clips).
  const claude = i.runs?.filter((r) => r.mode === 'claude') ?? [];
  const local = i.runs?.filter((r) => r.mode !== 'claude') ?? [];
  const aj =
    latestOfType(i.jobs, 'run_analysis') ?? latestOfType(i.jobs, 'prepare_analysis') ?? null;
  let aState: StepState = transcribed ? 'todo' : 'blocked';
  let aDetail: string | null = transcribed ? null : 'Transcription requise';
  if (aj && isActive(aj)) {
    aState = 'running';
    aDetail = aj.type === 'run_analysis' ? 'Analyse avec Claude' : 'Préparation locale';
  } else if (claude.some((r) => r.status === 'completed')) {
    aState = 'done';
    aDetail = 'Analyse terminée';
  } else if (
    claude[0] &&
    ['failed', 'interrupted', 'budget_exhausted'].includes(claude[0].status)
  ) {
    aState = 'error';
    aDetail = claude[0].status === 'budget_exhausted' ? 'Budget atteint' : 'Analyse non terminée';
  } else if (local.some((r) => r.status === 'completed')) {
    aDetail = 'Préparation locale prête';
  }
  push({
    key: 'analyse',
    label: 'Analyse',
    route: 'analyse',
    state: aState,
    detail: aDetail,
    progress: aj && isActive(aj) ? aj.progress : null,
  });

  // 6. Revue des propositions.
  const counts = i.review?.counts;
  let rState: StepState = 'blocked';
  let rDetail: string | null = 'Aucune proposition';
  if (counts && counts.all > 0) {
    rState = counts.to_review > 0 ? 'todo' : 'done';
    rDetail =
      counts.to_review > 0
        ? `${counts.to_review} à revoir sur ${counts.all}`
        : `${counts.accepted} acceptée(s)`;
  } else if (!i.review) {
    rState = 'todo';
    rDetail = null;
  }
  push({ key: 'revue', label: 'Revue', route: 'revue', state: rState, detail: rDetail });

  // 7. Montage : un projet par proposition acceptée.
  const accepted = i.clips?.filter((c) => c.decision === 'accepted' && !c.readOnly) ?? [];
  const projects = i.clips?.filter((c) => c.project) ?? [];
  let mState: StepState = accepted.length ? 'todo' : 'blocked';
  let mDetail: string | null = accepted.length
    ? `${accepted.length} clip(s) accepté(s)`
    : 'Aucun clip accepté';
  if (projects.length && accepted.length && projects.length >= accepted.length) {
    mState = 'done';
    mDetail = `${projects.length} projet(s)`;
  } else if (projects.length) {
    mDetail = `${projects.length} projet(s) sur ${accepted.length}`;
  }
  if (!i.clips) {
    mState = 'todo';
    mDetail = null;
  }
  push({ key: 'montage', label: 'Montage', route: 'montage', state: mState, detail: mDetail });

  // 8. Export : rendu final réussi.
  const renders = projects.map((c) => c.project!.lastRender).filter((r) => r !== null);
  const finals = renders.filter((r) => r!.kind === 'final' && r!.status === 'succeeded');
  const rendering = renders.some((r) => ['queued', 'running', 'finalizing'].includes(r!.status));
  let eState: StepState = projects.length ? 'todo' : 'blocked';
  let eDetail: string | null = projects.length ? null : 'Projet de clip requis';
  if (rendering) {
    eState = 'running';
    eDetail = 'Rendu en cours';
  } else if (finals.length) {
    eState = 'done';
    eDetail = `${finals.length} export(s)`;
  } else if (renders.some((r) => r!.status === 'failed')) {
    eState = 'error';
    eDetail = 'Rendu en échec';
  }
  if (!i.clips) {
    eState = 'todo';
    eDetail = null;
  }
  push({ key: 'export', label: 'Export', route: 'montage', state: eState, detail: eDetail });

  return steps;
}

const settle = <T>(p: Promise<T>) => p.then((v) => v as T | null).catch(() => null);

/**
 * États du parcours d'un enregistrement, relus à chaque fin de traitement (file du serveur) et
 * périodiquement tant qu'un traitement de cet enregistrement tourne.
 */
export function useWorkflow(recording: Recording | null) {
  const { generation, active } = useJobs();
  // Étapes associées à l'enregistrement lu : un autre enregistrement n'affiche jamais celles-ci.
  const [result, setResult] = useState<{ id: string; steps: WorkflowStep[] } | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  const id = recording?.id ?? null;
  const busyHere = active.some((j) => j.recordingId === id);

  useEffect(() => {
    if (!recording) return;
    let cancelled = false;
    const rid = recording.id;
    void Promise.all([
      settle(api.tracks(rid)),
      settle(api.recordingJobs(rid)),
      settle(contentApi.view(rid)),
      settle(analysisApi.runs(rid).then((r) => r.runs)),
      settle(reviewApi.list(rid)),
      settle(clipsApi.list(rid).then((r) => r.items)),
    ]).then(([tracks, jobs, content, runs, review, clips]) => {
      if (cancelled) return;
      setResult({
        id: rid,
        steps: computeWorkflow({ recording, tracks, jobs, content, runs, review, clips }),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [recording, generation, tick]);

  // Pendant un traitement de cet enregistrement : progression relue toutes les 3 s.
  useEffect(() => {
    if (!busyHere) return;
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [busyHere, refresh]);

  const steps = result && result.id === id ? result.steps : null;
  return { steps, refresh };
}
