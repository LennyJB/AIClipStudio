/**
 * Panneau d'outils de l'éditeur (PR B, zone gauche) : un onglet par famille, chacun branché sur
 * une fonction RÉELLE (opérations existantes). Chaque élément s'ajoute à la tête de lecture par un
 * clic, ou se glisse vers la timeline ou l'aperçu (même geste, à l'instant du dépôt).
 *
 * Onglets : Médias, Audio, Texte, Effets, Transitions, Filtres, Stickers, Références.
 */
import { useEffect, useState } from 'react';
import {
  EFFECT_CATALOG,
  EFFECT_TYPES_V2,
  MAX_TRANSITION_MS,
  MIN_TRANSITION_MS,
  NEUTRAL_COLOR,
  placeSegments,
  segmentsV2,
  TRANSITION_KINDS,
  type ClipProjectV2,
  type ColorAdjust,
  type EffectTypeV2,
  type Operation,
  type TransitionKind,
} from '@acs/timeline';
import { LibraryPanel } from '../../library/LibraryPanel';
import { libraryApi as defaultLibraryApi, type AssetDto, type LibraryApi } from '../../library/api';
import type { LibraryState } from '../../library/useLibrary';
import { styleApi, type FeatureDef, type ProjectStyle } from '../../style/api';
import { formatValue, TYPE_LABELS } from '../../style/StylePanel';
import { usePersistentState } from '../../ui/components';
import {
  addEffect,
  addImageOverlay,
  addManualCaption,
  addSfx,
  addTextOverlay,
  addVideoOverlay,
  setClipColor,
  setSegmentColor,
  setTransition,
  TRANSITION_LABELS,
  type Gesture,
  type PickedAsset,
} from '../actions';
import type { EditorDocument } from '../api';
import { ColorFields, ROLE_LABELS, StyleFields } from '../inspector/Inspector';
import type { Selection } from '../ui-store';
import { setToolPayload, type ToolPayload } from './dnd';

export const TOOL_TABS = [
  { id: 'medias', label: 'Médias', icon: '🖼' },
  { id: 'audio', label: 'Audio', icon: '♪' },
  { id: 'texte', label: 'Texte', icon: 'T' },
  { id: 'effets', label: 'Effets', icon: '✦' },
  { id: 'transitions', label: 'Transitions', icon: '⇄' },
  { id: 'filtres', label: 'Filtres', icon: '◐' },
  { id: 'stickers', label: 'Stickers', icon: '☺' },
  { id: 'references', label: 'Références', icon: '★' },
] as const;
export type ToolTab = (typeof TOOL_TABS)[number]['id'];

interface Props {
  projectId: string;
  doc: ClipProjectV2;
  server: EditorDocument;
  playheadMs: number;
  editable: boolean;
  selection: Selection | null;
  uuid: () => string;
  onGesture: (g: Gesture) => void;
  library?: Pick<LibraryState, 'assets'> | undefined;
  libraryApi?: LibraryApi | undefined;
}

const picked = (a: AssetDto): PickedAsset => ({
  id: a.id,
  kind: a.kind,
  width: a.width,
  height: a.height,
  durationMs: a.durationMs,
});

/** Filtres prêts à l'emploi (réglages de couleur v3). */
export const FILTER_PRESETS: { name: string; color: ColorAdjust }[] = [
  { name: 'Chaud', color: { brightness: 0.03, contrast: 1.05, saturation: 1.1, temperature: 0.5 } },
  { name: 'Froid', color: { brightness: 0, contrast: 1.05, saturation: 1, temperature: -0.5 } },
  { name: 'Vif', color: { brightness: 0.02, contrast: 1.15, saturation: 1.4, temperature: 0 } },
  { name: 'Contrasté', color: { brightness: 0, contrast: 1.35, saturation: 1.1, temperature: 0 } },
  { name: 'Doux', color: { brightness: 0.05, contrast: 0.9, saturation: 0.9, temperature: 0.1 } },
  { name: 'Noir et blanc', color: { brightness: 0, contrast: 1.1, saturation: 0, temperature: 0 } },
];

export function ToolPanel(p: Props) {
  const [tab, setTab] = usePersistentState<ToolTab>('acs.editor.toolTab', 'medias');
  const current = TOOL_TABS.some((t) => t.id === tab) ? tab : 'medias';
  return (
    <aside className="editor-tools" aria-label="Outils">
      <div className="tool-tabs" role="tablist" aria-label="Familles d’outils">
        {TOOL_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`tool-tab-${t.id}`}
            aria-selected={current === t.id}
            aria-controls="tool-panel"
            data-testid={`tool-tab-${t.id}`}
            className={current === t.id ? 'active' : ''}
            onClick={() => setTab(t.id)}
            title={t.label}
          >
            <span aria-hidden="true" className="tool-tab-icon">
              {t.icon}
            </span>
            <span className="tool-tab-label">{t.label}</span>
          </button>
        ))}
      </div>
      <div
        className="tool-body"
        role="tabpanel"
        id="tool-panel"
        aria-labelledby={`tool-tab-${current}`}
      >
        {current === 'medias' && <MediaTab {...p} />}
        {current === 'audio' && <AudioTab {...p} />}
        {current === 'texte' && <TextTab {...p} />}
        {current === 'effets' && <EffectsTab {...p} />}
        {current === 'transitions' && <TransitionsTab {...p} />}
        {current === 'filtres' && <FiltersTab {...p} />}
        {current === 'stickers' && <StickersTab {...p} />}
        {current === 'references' && <ReferencesTab {...p} />}
      </div>
    </aside>
  );
}

/** Exécute un geste ; un refus devient un message (jamais d'exception affichée). */
function useRun(p: Props) {
  return (f: () => Gesture) => {
    try {
      p.onGesture(f());
    } catch (err) {
      p.onGesture({ ops: [], summary: err instanceof Error ? err.message : String(err) });
    }
  };
}

/** Bouton d'outil : clic = ajout à la tête de lecture ; glisser = dépôt sur la timeline. */
function ToolChip(props: {
  label: string;
  hint?: string | undefined;
  payload: ToolPayload;
  disabled: boolean;
  onAdd: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      className="tool-chip"
      draggable={!props.disabled}
      disabled={props.disabled}
      title={
        props.hint
          ? `${props.hint} — clic : à la tête de lecture ; glisser : où vous voulez`
          : 'Clic : à la tête de lecture ; glisser : où vous voulez'
      }
      data-testid={props.testId}
      onDragStart={(e) => setToolPayload(e, props.payload)}
      onClick={props.onAdd}
    >
      {props.label}
    </button>
  );
}

/* ------------------------------ Médias ------------------------------ */

function MediaTab(p: Props) {
  const run = useRun(p);
  const api = p.libraryApi ?? defaultLibraryApi;
  const rec = p.server.recording;
  return (
    <section aria-label="Médias">
      <h3>Médias</h3>
      <p className="small muted">
        Vidéo source : {rec.width ?? '?'}×{rec.height ?? '?'}
        {rec.fps ? ` · ${rec.fps} i/s` : ''}
        {rec.durationMs ? ` · ${(rec.durationMs / 60_000).toFixed(1)} min` : ''} (le montage se fait
        dans la piste Vidéo de la timeline).
      </p>
      <LibraryPanel
        api={api}
        kind="image"
        title="Images"
        onPick={(a) =>
          p.editable && run(() => addImageOverlay(p.doc, p.playheadMs, picked(a), 'image', p.uuid))
        }
        onDragAsset={(a, e) => setToolPayload(e, { type: 'image', asset: picked(a), as: 'image' })}
      />
      <h4>Vidéos en calques</h4>
      <p className="small muted">Posées par-dessus le clip (jamais insérées dans la séquence).</p>
      <LibraryPanel
        api={api}
        kind="video"
        title="Vidéos"
        onPick={(a) =>
          p.editable && run(() => addVideoOverlay(p.doc, p.playheadMs, picked(a), p.uuid))
        }
        onDragAsset={(a, e) => setToolPayload(e, { type: 'video', asset: picked(a) })}
      />
    </section>
  );
}

/* ------------------------------ Audio ------------------------------ */

function AudioTab(p: Props) {
  const run = useRun(p);
  const d = p.doc;
  const api = p.libraryApi ?? defaultLibraryApi;
  return (
    <section aria-label="Audio">
      <h3>Audio</h3>
      {d.audio.silent && (
        <p className="warning small">
          Export sans son : les effets sonores ne seront pas entendus.
        </p>
      )}
      <LibraryPanel
        api={api}
        kind="audio"
        title="Sons"
        onPick={(a) => p.editable && run(() => addSfx(d, p.playheadMs, picked(a), p.uuid))}
        onDragAsset={(a, e) => setToolPayload(e, { type: 'sfx', asset: picked(a) })}
      />
      <h4>Pistes de l’enregistrement</h4>
      <ul className="small">
        {d.audio.tracks.map((t) => (
          <li key={t.audioIndex}>
            {ROLE_LABELS[t.role] ?? t.role} : {t.enabled ? `${t.gainDb} dB` : 'désactivée'}
            {!p.server.audio.selected.some((x) => x.audioIndex === t.audioIndex) &&
              ' (non autorisée à l’export)'}
          </li>
        ))}
      </ul>
      <p className="small muted">Sélectionnez une piste dans la timeline pour régler son gain.</p>
    </section>
  );
}

/* ------------------------------ Texte ------------------------------ */

function TextTab(p: Props) {
  const run = useRun(p);
  const d = p.doc;
  const [overlayText, setOverlayText] = useState('Texte');
  const [manualText, setManualText] = useState('');
  return (
    <section aria-label="Texte">
      <h3>Texte</h3>
      <h4>Calque texte</h4>
      <p className="insp-actions">
        <input
          type="text"
          placeholder="Texte du calque"
          value={overlayText}
          maxLength={120}
          disabled={!p.editable}
          onChange={(e) => setOverlayText(e.target.value)}
          data-testid="overlay-new"
        />
        <ToolChip
          label="Ajouter le calque texte"
          disabled={!p.editable || !overlayText.trim()}
          payload={{ type: 'text', text: overlayText.trim() }}
          onAdd={() => run(() => addTextOverlay(d, p.playheadMs, overlayText.trim(), p.uuid))}
          testId="add-text-overlay"
        />
      </p>
      <h4>Sous-titre ajouté</h4>
      <p className="insp-actions">
        <input
          type="text"
          placeholder="Sous-titre à ajouter"
          value={manualText}
          maxLength={200}
          disabled={!p.editable}
          onChange={(e) => setManualText(e.target.value)}
          data-testid="manual-new"
        />
        <ToolChip
          label="Ajouter le sous-titre"
          disabled={!p.editable || !manualText.trim()}
          payload={{ type: 'caption', text: manualText.trim() }}
          onAdd={() => {
            run(() => addManualCaption(d, p.playheadMs, manualText.trim(), p.uuid));
            setManualText('');
          }}
          testId="add-manual-caption"
        />
      </p>
      <h4>Sous-titres automatiques</h4>
      <label className="insp-field">
        <input
          type="checkbox"
          checked={d.captions.enabled}
          disabled={!p.editable}
          onChange={(e) =>
            p.onGesture({
              ops: [{ type: 'setCaptionsConfig', enabled: e.target.checked }],
              summary: e.target.checked ? 'sous-titres activés' : 'sous-titres désactivés',
            })
          }
        />{' '}
        Sous-titres
      </label>
      {(['mic', 'discord', 'mix'] as const).map((r) => {
        const ok = p.server.audio.captionRoles.includes(r);
        const on = d.captions.sources.includes(r);
        return (
          <label key={r} className="insp-field">
            <input
              type="checkbox"
              checked={on}
              disabled={!p.editable || (!ok && !on)}
              onChange={(e) =>
                p.onGesture({
                  ops: [
                    {
                      type: 'setCaptionsConfig',
                      sources: e.target.checked
                        ? [...d.captions.sources, r]
                        : d.captions.sources.filter((x) => x !== r),
                    },
                  ],
                  summary: `sous-titres ${ROLE_LABELS[r]}`,
                })
              }
            />{' '}
            {ROLE_LABELS[r]} {!ok && <span className="small muted">(non autorisé)</span>}
          </label>
        );
      })}
      <h4>Style des sous-titres</h4>
      <StyleFields
        style={null}
        base={d.captions.style}
        disabled={!p.editable}
        onChange={(style) =>
          style &&
          p.onGesture({
            ops: [{ type: 'setCaptionsConfig', style }],
            summary: 'style des sous-titres',
          })
        }
      />
    </section>
  );
}

/* ------------------------------ Effets ------------------------------ */

function EffectsTab(p: Props) {
  const run = useRun(p);
  const group = (cat: 'visual' | 'audio') =>
    EFFECT_TYPES_V2.filter((t) => EFFECT_CATALOG[t].category === cat);
  const chip = (t: EffectTypeV2) => (
    <ToolChip
      key={t}
      label={EFFECT_CATALOG[t].label}
      hint={EFFECT_CATALOG[t].hint}
      disabled={!p.editable}
      payload={{ type: 'effect', effect: t }}
      onAdd={() => run(() => addEffect(p.doc, t, p.playheadMs, p.uuid))}
      testId={`add-effect-${t}`}
    />
  );
  return (
    <section aria-label="Effets">
      <h3>Effets</h3>
      <h4>Image</h4>
      <div className="tool-grid">{group('visual').map(chip)}</div>
      <h4>Son</h4>
      <div className="tool-grid">{group('audio').map(chip)}</div>
      <p className="warning small">Le flou n’est pas une protection : utilisez une zone masquée.</p>
    </section>
  );
}

/* ------------------------------ Transitions ------------------------------ */

/** Coupes pouvant recevoir une transition : passage précédé d'un passage montrant l'image. */
export function transitionCuts(d: ClipProjectV2) {
  const placed = placeSegments(segmentsV2(d.segments));
  const dur = (k: number) => placed[k]!.editEndMs - placed[k]!.editStartMs;
  return d.segments.flatMap((s, i) => {
    const prev = d.segments[i - 1];
    if (i === 0 || s.kind === 'gap' || !prev || prev.kind === 'gap') return [];
    return [
      {
        index: i,
        segmentId: s.id,
        atMs: placed[i]!.editStartMs,
        current: s.transitionIn ?? null,
        maxMs: Math.max(
          MIN_TRANSITION_MS,
          Math.min(MAX_TRANSITION_MS, dur(i - 1) - 100, dur(i) - 100),
        ),
      },
    ];
  });
}

function TransitionsTab(p: Props) {
  const run = useRun(p);
  const [durMs, setDurMs] = useState(500);
  const cuts = transitionCuts(p.doc);
  const all = (kind: TransitionKind | null) => {
    const ops: Operation[] = [];
    for (const c of cuts) {
      ops.push(
        ...setTransition(
          p.doc,
          c.segmentId,
          kind ? { kind, durMs: Math.min(durMs, c.maxMs) } : null,
        ).ops,
      );
    }
    run(() => ({
      ops,
      summary: kind
        ? `transitions : ${TRANSITION_LABELS[kind]} à toutes les coupes`
        : 'transitions retirées',
    }));
  };
  return (
    <section aria-label="Transitions">
      <h3>Transitions</h3>
      <p className="small muted">
        Glissez une transition sur un passage de la piste vidéo (elle s’applique à son entrée), ou
        réglez chaque coupe ci-dessous. Les deux passages se superposent : le clip raccourcit
        d’autant.
      </p>
      <label className="insp-field">
        Durée (ms){' '}
        <input
          type="number"
          min={MIN_TRANSITION_MS}
          max={MAX_TRANSITION_MS}
          step={50}
          value={durMs}
          onChange={(e) =>
            setDurMs(
              Math.min(
                MAX_TRANSITION_MS,
                Math.max(MIN_TRANSITION_MS, Number(e.target.value) || 500),
              ),
            )
          }
          data-testid="transition-default-duration"
        />
      </label>
      <div className="tool-grid">
        {TRANSITION_KINDS.map((k) => (
          <ToolChip
            key={k}
            label={TRANSITION_LABELS[k]}
            disabled={!p.editable || !cuts.length}
            payload={{ type: 'transition', kind: k, durMs }}
            onAdd={() => all(k)}
            testId={`transition-all-${k}`}
          />
        ))}
      </div>
      <p className="small muted">Clic : à toutes les coupes.</p>
      {cuts.length > 0 && (
        <button type="button" disabled={!p.editable} onClick={() => all(null)}>
          Retirer toutes les transitions
        </button>
      )}
      <h4>Coupes</h4>
      {!cuts.length && (
        <p className="small muted">
          Aucune coupe entre deux passages : coupez le clip (S) pour en créer.
        </p>
      )}
      <ul className="tool-cuts" data-testid="transition-cuts">
        {cuts.map((c) => (
          <li key={c.segmentId}>
            <span className="mono small">{(c.atMs / 1000).toFixed(2)} s</span>{' '}
            <select
              value={c.current?.kind ?? ''}
              disabled={!p.editable}
              aria-label={`Transition avant le segment ${c.index + 1}`}
              onChange={(e) => {
                const kind = e.target.value as TransitionKind | '';
                run(() =>
                  setTransition(
                    p.doc,
                    c.segmentId,
                    kind ? { kind, durMs: Math.min(c.current?.durMs ?? durMs, c.maxMs) } : null,
                  ),
                );
              }}
            >
              <option value="">Coupe franche</option>
              {TRANSITION_KINDS.map((k) => (
                <option key={k} value={k}>
                  {TRANSITION_LABELS[k]}
                </option>
              ))}
            </select>
            {c.current && <span className="small muted"> {c.current.durMs} ms</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ------------------------------ Filtres ------------------------------ */

function FiltersTab(p: Props) {
  const run = useRun(p);
  const segId = p.selection?.kind === 'segment' ? p.selection.id : null;
  const seg = segId ? p.doc.segments.find((s) => s.id === segId && s.kind !== 'gap') : undefined;
  const apply = (color: ColorAdjust | null, toSegment: boolean) =>
    run(() => (toSegment && seg ? setSegmentColor(p.doc, seg.id, color) : setClipColor(color)));
  return (
    <section aria-label="Filtres">
      <h3>Filtres</h3>
      <p className="small muted">
        Clic : à tout le clip{seg ? ' (Maj + clic : au passage sélectionné)' : ''}. Glisser sur un
        passage de la piste vidéo : à ce passage seulement.
      </p>
      <div className="tool-grid">
        {FILTER_PRESETS.map((f) => (
          <button
            key={f.name}
            type="button"
            className="tool-chip"
            draggable={p.editable}
            disabled={!p.editable}
            data-testid={`filter-${f.name}`}
            onDragStart={(e) => setToolPayload(e, { type: 'filter', name: f.name, color: f.color })}
            onClick={(e) => apply(f.color, e.shiftKey)}
          >
            {f.name}
          </button>
        ))}
      </div>
      <button
        type="button"
        disabled={!p.editable || !p.doc.color}
        onClick={() => apply(null, false)}
      >
        Retirer le filtre du clip
      </button>
      <h4>Réglage fin du clip</h4>
      <ColorFields
        value={p.doc.color ?? NEUTRAL_COLOR}
        disabled={!p.editable}
        testPrefix="clip-color"
        onCommit={(c) =>
          apply(
            c.brightness === 0 && c.contrast === 1 && c.saturation === 1 && c.temperature === 0
              ? null
              : c,
            false,
          )
        }
      />
      {seg && (
        <p className="small muted">
          Passage sélectionné : réglez sa couleur propre dans le panneau de droite.
        </p>
      )}
    </section>
  );
}

/* ------------------------------ Stickers ------------------------------ */

function StickersTab(p: Props) {
  const run = useRun(p);
  return (
    <section aria-label="Stickers">
      <h3>Stickers et mèmes</h3>
      <p className="small muted">
        Images de la bibliothèque posées en mème (calque court, au-dessus du clip).
      </p>
      <LibraryPanel
        api={p.libraryApi ?? defaultLibraryApi}
        kind="image"
        title="Stickers"
        onPick={(a) =>
          p.editable && run(() => addImageOverlay(p.doc, p.playheadMs, picked(a), 'meme', p.uuid))
        }
        onDragAsset={(a, e) => setToolPayload(e, { type: 'image', asset: picked(a), as: 'meme' })}
      />
    </section>
  );
}

/* ------------------------------ Références ------------------------------ */

function ReferencesTab(p: Props) {
  const [style, setStyle] = useState<ProjectStyle | null>(null);
  const [defs, setDefs] = useState<FeatureDef[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void Promise.all([styleApi.projectStyle(p.projectId), styleApi.catalog()])
      .then(([s, c]) => {
        if (!alive) return;
        setStyle(s);
        setDefs(c.features);
      })
      .catch((err: unknown) => alive && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      alive = false;
    };
  }, [p.projectId]);
  const byKey = new Map(defs.map((f) => [f.key, f]));
  return (
    <section aria-label="Références">
      <h3>Références</h3>
      {error && <p className="error small">{error}</p>}
      {!style && !error && <p className="small muted">Chargement…</p>}
      {style && !style.applied && (
        <p className="small muted" data-testid="style-none">
          Aucun profil de style appliqué à ce clip. Les profils et leurs références vidéo se gèrent
          dans « Profils ».
        </p>
      )}
      {style?.applied && (
        <>
          <p data-testid="style-applied">
            Profil appliqué : <strong>{style.profileName}</strong> (version {style.version},{' '}
            {TYPE_LABELS[style.contentType] ?? style.contentType})
          </p>
          <ul className="small">
            {Object.entries(style.values).map(([k, v]) => (
              <li key={k}>
                {byKey.get(k)?.label ?? k} : {formatValue(byKey.get(k), v)}
              </li>
            ))}
          </ul>
          <p className="small muted">
            Valeurs appliquées à la création du clip. Pour les changer, réglez le clip ici ou
            modifiez le profil dans « Profils ».
          </p>
        </>
      )}
    </section>
  );
}
