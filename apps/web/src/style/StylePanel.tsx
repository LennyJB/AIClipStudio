import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge, Button, Callout, Facts, Field, Panel, Skeleton, type Tone } from '../ui/components';
import {
  styleApi,
  type FeatureDef,
  type FeatureValue,
  type ProfileDetail,
  type ProfileSummary,
  type Scalar,
  type StyleReference,
} from './api';
import { formatValue, summarizeProfile } from './summary';

export { formatValue } from './summary';

export const TYPE_LABELS: Record<string, string> = {
  gaming: 'Gaming',
  just_chatting: 'Just Chatting',
  reaction: 'Réaction',
  podcast: 'Podcast',
  irl: 'IRL',
  mixed: 'Mixte (tout format)',
};
const GAME_LABELS: Record<string, string> = {
  valorant: 'Valorant',
  fortnite: 'Fortnite',
  minecraft: 'Minecraft',
  generic: 'Jeu générique',
};
const SOURCE_LABELS: Record<string, string> = {
  reference: 'référence',
  pair: 'paire brut/montage',
  editor: 'vos montages',
  vision: 'analyse visuelle (Claude)',
};

const describe = (fv: FeatureValue | undefined) =>
  !fv
    ? ''
    : fv.origin === 'manual'
      ? 'réglé par vous'
      : `appris (${fv.samples} obs. · ${fv.sources.map((s) => SOURCE_LABELS[s]).join(', ')})`;

/** État affiché d'un profil (pastille). */
export function profileState(p: ProfileSummary): { label: string; tone: Tone } {
  if (p.draftPending) return { label: 'Brouillon à valider', tone: 'warn' };
  if (p.activeVersion) return { label: `Validé v${p.activeVersion}`, tone: 'ok' };
  return { label: 'Style inconnu', tone: 'neutral' };
}

function FeatureInput({
  def,
  value,
  onChange,
}: {
  def: FeatureDef;
  value: Scalar | undefined;
  onChange: (v: Scalar) => void;
}) {
  const t = def.type;
  const label = `Valeur : ${def.label}`;
  if (t.kind === 'boolean')
    return (
      <input
        type="checkbox"
        aria-label={label}
        checked={value === true}
        onChange={(e) => onChange(e.target.checked)}
      />
    );
  if (t.kind === 'enum')
    return (
      <select
        aria-label={label}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="" disabled>
          —
        </option>
        {t.options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  if (t.kind === 'color')
    return (
      <input
        type="color"
        aria-label={label}
        value={typeof value === 'string' ? value : '#ffffff'}
        onChange={(e) => onChange(e.target.value.toUpperCase())}
      />
    );
  return (
    <input
      type="number"
      aria-label={label}
      min={t.min}
      max={t.max}
      step={t.integer ? 1 : 'any'}
      value={typeof value === 'number' ? value : ''}
      onChange={(e) => onChange(Number(e.target.value))}
    />
  );
}

function ProfileGroup({
  title,
  profiles,
  selected,
  onSelect,
}: {
  title: string;
  profiles: ProfileSummary[];
  selected: string;
  onSelect: (id: string) => void;
}) {
  if (!profiles.length) return null;
  return (
    <div className="profile-group">
      <h3>{title}</h3>
      <div className="profile-chips">
        {profiles.map((p) => {
          const st = profileState(p);
          return (
            <button
              key={p.id}
              type="button"
              className={`profile-chip${p.id === selected ? ' active' : ''}`}
              aria-pressed={p.id === selected}
              data-testid={`profile-${p.id}`}
              onClick={() => onSelect(p.id)}
            >
              <span className="profile-chip-name">
                {p.name}
                {p.archived ? ' (archivé)' : ''}
              </span>
              <Badge tone={st.tone} dot>
                {st.label}
              </Badge>
              <span className="profile-chip-meta">
                {p.references} réf. · {p.applications} projet(s)
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Style de montage (étape 10) : profils par format, par jeu et personnalisés ; résumé lisible
 * de ce qui a été appris (et de ce qui ne l'est pas) ; brouillon à valider, modifier ou refuser.
 * Les vidéos de référence sont gérées dans l'onglet « Références vidéo » (ReferenceLibrary).
 */
export function StylePanel({
  pollMs = 1000,
  refreshKey = 0,
}: {
  pollMs?: number;
  /** Change quand une référence a changé ailleurs : le profil est relu. */
  refreshKey?: number;
}) {
  const [catalog, setCatalog] = useState<{
    groups: Record<string, string>;
    features: FeatureDef[];
  } | null>(null);
  const [profiles, setProfiles] = useState<ProfileSummary[]>([]);
  const [selected, setSelected] = useState('gaming');
  const [detail, setDetail] = useState<ProfileDetail | null>(null);
  const [refs, setRefs] = useState<StyleReference[]>([]);
  const [edits, setEdits] = useState<Record<string, Scalar>>({});
  const [clears, setClears] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [games, setGames] = useState<string[]>([]);
  const [newName, setNewName] = useState('');
  const [newTypes, setNewTypes] = useState<string[]>([]);
  const [newGame, setNewGame] = useState('');

  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const reload = useCallback(
    () =>
      Promise.all([styleApi.profiles(), styleApi.references()]).then(([p, r]) => {
        setProfiles(p.profiles);
        setRefs(r.references);
      }),
    [],
  );
  const loadDetail = useCallback((id: string) => styleApi.profile(id).then(setDetail), []);

  useEffect(() => {
    styleApi.catalog().then(setCatalog, fail);
    styleApi.games().then(
      (g) => setGames(g.games.filter((x) => x !== 'generic')),
      () => undefined,
    );
  }, []);
  useEffect(() => {
    reload().catch(fail);
  }, [reload, refreshKey]);
  useEffect(() => {
    loadDetail(selected).catch(fail);
  }, [selected, loadDetail, refreshKey]);

  const analyzing = refs.some((r) => r.status === 'analyzing');
  useEffect(() => {
    if (!analyzing) return;
    const t = setInterval(() => {
      reload()
        .then(() => loadDetail(selected))
        .catch(() => undefined);
    }, pollMs);
    return () => clearInterval(t);
  }, [analyzing, pollMs, reload, loadDetail, selected]);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      await reload();
      await loadDetail(selected);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const shown = detail?.draft ?? detail?.active ?? null;
  const byGroup = useMemo(() => {
    const m = new Map<string, FeatureDef[]>();
    for (const f of catalog?.features ?? []) m.set(f.group, [...(m.get(f.group) ?? []), f]);
    return m;
  }, [catalog]);
  const summary = useMemo(
    () => (detail && catalog ? summarizeProfile(detail, catalog, refs) : null),
    [detail, catalog, refs],
  );
  const dirty = Object.keys(edits).length > 0 || clears.length > 0;
  const baseVersion = detail?.versions.at(-1)?.version ?? 0;
  const analyzedHere = refs.filter((r) => r.profileId === selected && r.status === 'analyzed');

  const formats = profiles.filter((p) => p.builtin && !p.gameId);
  const byGame = profiles.filter((p) => p.gameId);
  const custom = profiles.filter((p) => !p.builtin && !p.gameId);
  const select = (id: string) => {
    setEdits({});
    setClears([]);
    setSelected(id);
  };

  return (
    <div className="style-layout" aria-label="Style de montage" data-testid="style-panel">
      <aside className="style-profiles" aria-label="Profils">
        <ProfileGroup title="Par jeu" profiles={byGame} selected={selected} onSelect={select} />
        <ProfileGroup title="Par format" profiles={formats} selected={selected} onSelect={select} />
        <ProfileGroup
          title="Personnalisés"
          profiles={custom}
          selected={selected}
          onSelect={select}
        />
        <details className="profile-new">
          <summary>Nouveau profil personnalisé</summary>
          <Field label="Nom">
            <input
              aria-label="Nom du profil"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </Field>
          <Field label="Jeu" hint="Un profil de jeu ne sert qu’aux passages de jeu de ce jeu.">
            <select
              aria-label="Jeu du profil"
              value={newGame}
              onChange={(e) => setNewGame(e.target.value)}
            >
              <option value="">(tout jeu)</option>
              {games.map((g) => (
                <option key={g} value={g}>
                  {GAME_LABELS[g] ?? g}
                </option>
              ))}
            </select>
          </Field>
          {!newGame && (
            <fieldset className="profile-types">
              <legend>Formats</legend>
              {Object.entries(TYPE_LABELS).map(([t, l]) => (
                <label key={t}>
                  <input
                    type="checkbox"
                    checked={newTypes.includes(t)}
                    onChange={(e) =>
                      setNewTypes((x) => (e.target.checked ? [...x, t] : x.filter((y) => y !== t)))
                    }
                  />{' '}
                  {l}
                </label>
              ))}
            </fieldset>
          )}
          <Button
            disabled={busy || !newName.trim()}
            onClick={() =>
              void act(async () => {
                const p = await styleApi.createProfile(
                  newName.trim(),
                  newGame ? ['gaming'] : newTypes,
                  newGame || null,
                );
                setNewName('');
                setNewTypes([]);
                setNewGame('');
                select(p.profile.id);
              })
            }
          >
            Créer
          </Button>
        </details>
      </aside>

      <div className="style-main">
        {error && (
          <Callout tone="danger" role="alert">
            {error}
          </Callout>
        )}
        {!detail ? (
          <Skeleton lines={6} />
        ) : (
          <>
            <Panel
              title={detail.profile.name}
              subtitle={
                <>
                  {detail.profile.gameId
                    ? `Passages de jeu ${GAME_LABELS[detail.profile.gameId] ?? detail.profile.gameId}`
                    : detail.profile.contentTypes.map((t) => TYPE_LABELS[t] ?? t).join(', ') ||
                      'aucun format (jamais appliqué)'}
                  {' · '}
                  {detail.profile.activeVersion
                    ? `version validée ${detail.profile.activeVersion}`
                    : 'non validé : jamais appliqué'}
                  {detail.draft && ` · brouillon v${detail.draft.version} à valider`}
                  {` · appliqué à ${detail.profile.applications} projet(s)`}
                </>
              }
              icon="sparkles"
              data-testid="style-profile"
              actions={
                <>
                  <Button
                    icon="sparkles"
                    disabled={busy}
                    onClick={() => void act(() => styleApi.learn(selected))}
                    title={
                      analyzedHere.length
                        ? `${analyzedHere.length} référence(s) analysée(s) et vos montages de ce format`
                        : 'Vos montages de ce format (aucune référence analysée)'
                    }
                  >
                    Apprendre (références et montages)
                  </Button>
                  {detail.draft && (
                    <>
                      <Button
                        variant="ghost"
                        disabled={busy || dirty}
                        onClick={() =>
                          void act(() => styleApi.reject(selected, detail.draft!.version))
                        }
                      >
                        Refuser le brouillon
                      </Button>
                      <Button
                        variant="primary"
                        icon="check"
                        disabled={busy || dirty}
                        onClick={() =>
                          void act(() =>
                            styleApi.validate(selected, detail.draft!.version, detail.draft!.hash),
                          )
                        }
                      >
                        Valider le brouillon v{detail.draft.version}
                      </Button>
                    </>
                  )}
                </>
              }
            >
              {summary && (
                <div
                  className="style-summary"
                  data-testid="style-summary"
                  data-state={summary.state}
                >
                  <Callout
                    tone={
                      summary.state === 'validated'
                        ? 'ok'
                        : summary.state === 'draft'
                          ? 'warn'
                          : 'info'
                    }
                    title={summary.headline}
                  >
                    {summary.provenance.length > 0 && (
                      <p className="small">Appris de : {summary.provenance.join(', ')}.</p>
                    )}
                  </Callout>
                  {summary.groups.map((g) => (
                    <div key={g.group} className="style-summary-group">
                      <h3>{g.label}</h3>
                      <Facts
                        items={g.items.map((i) => ({
                          label: i.label,
                          value: i.manual ? `${i.value} (réglé par vous)` : i.value,
                        }))}
                      />
                    </div>
                  ))}
                  {summary.missing.length > 0 && (
                    <details className="style-missing">
                      <summary>
                        Inconnu pour l’instant ({summary.missing.length}) : rien n’est supposé
                      </summary>
                      <p className="small muted">
                        {summary.missing
                          .map((m) => (m.measurable ? m.label : `${m.label} (non mesurable)`))
                          .join(' · ')}
                      </p>
                    </details>
                  )}
                </div>
              )}
              {detail.draft && detail.active && detail.changes.length > 0 && (
                <p className="warning small" data-testid="style-changes">
                  Le brouillon change {detail.changes.length} caractéristique(s) par rapport à la
                  version validée (surlignées).
                </p>
              )}
            </Panel>

            <Panel
              title="Valeurs du profil"
              subtitle="Modifier crée un brouillon ; la version validée n’est jamais changée en silence."
              icon="sliders"
              flush
              actions={
                <Button
                  variant="primary"
                  disabled={busy || !dirty}
                  onClick={() =>
                    void act(async () => {
                      await styleApi.editDraft(selected, baseVersion, edits, clears);
                      setEdits({});
                      setClears([]);
                    })
                  }
                >
                  Enregistrer mes réglages (brouillon)
                </Button>
              }
            >
              <table className="style-table">
                <thead>
                  <tr>
                    <th>Caractéristique</th>
                    <th>Validé</th>
                    <th>{detail.draft ? 'Brouillon' : 'Valeur'}</th>
                    <th>Provenance</th>
                    <th>Modifier</th>
                  </tr>
                </thead>
                {[...byGroup.entries()].map(([g, defs]) => (
                  <tbody key={g}>
                    <tr>
                      <th colSpan={5}>{catalog?.groups[g] ?? g}</th>
                    </tr>
                    {defs.map((d) => {
                      const a = detail.active?.features[d.key];
                      const s = shown?.features[d.key];
                      const changed = detail.changes.includes(d.key);
                      const unmeasurable = d.measuredBy.length === 0;
                      return (
                        <tr
                          key={d.key}
                          className={changed ? 'style-changed' : undefined}
                          data-feature={d.key}
                        >
                          <td>
                            {d.label}
                            {d.note && (
                              <span className="muted small" title={d.note}>
                                {' '}
                                {unmeasurable ? '(non mesurable)' : 'ⓘ'}
                              </span>
                            )}
                          </td>
                          <td>{formatValue(d, a?.value)}</td>
                          <td>
                            {clears.includes(d.key)
                              ? '(retiré)'
                              : formatValue(d, edits[d.key] ?? s?.value)}
                          </td>
                          <td className="muted small">{describe(s)}</td>
                          <td>
                            <FeatureInput
                              def={d}
                              value={edits[d.key] ?? s?.value}
                              onChange={(v) => {
                                setEdits((e) => ({ ...e, [d.key]: v }));
                                setClears((c) => c.filter((k) => k !== d.key));
                              }}
                            />
                            {s && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                aria-label={`Retirer ${d.label}`}
                                onClick={() => setClears((c) => [...c, d.key])}
                              >
                                ×
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                ))}
              </table>
            </Panel>
          </>
        )}
      </div>
    </div>
  );
}
