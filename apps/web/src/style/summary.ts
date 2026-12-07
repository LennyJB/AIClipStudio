/**
 * Résumé LISIBLE d'un profil de style, calculé localement à partir des seules valeurs du profil
 * (aucun appel externe, aucune donnée supposée). Sans référence analysée ni montage appris, le
 * style est déclaré inconnu : rien n'est inventé.
 */
import type { FeatureDef, ProfileDetail, Scalar, StyleReference, StyleSource } from './api';

export function formatValue(def: FeatureDef | undefined, v: Scalar | undefined): string {
  if (v === undefined) return '—';
  if (typeof v === 'boolean') return v ? 'oui' : 'non';
  if (typeof v === 'number' && def?.type.kind === 'number') {
    if (def.type.unit === 'ratio') return `${Math.round(v * 100)} %`;
    if (def.type.unit === 'ms') return v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v} ms`;
    return `${v} ${def.type.unit}`;
  }
  return String(v);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export interface SummaryGroup {
  group: string;
  label: string;
  items: { key: string; label: string; value: string; manual: boolean }[];
}

export interface ProfileSummaryView {
  state: 'unknown' | 'to_learn' | 'draft' | 'validated';
  headline: string;
  /** Provenance des valeurs (références, paires, montages, réglages manuels). */
  provenance: string[];
  groups: SummaryGroup[];
  /** Caractéristiques sans valeur : à régler à la main ou à apprendre de vos montages. */
  missing: { key: string; label: string; measurable: boolean }[];
}

const plural = (n: number, one: string, many: string) => `${n} ${n > 1 ? many : one}`;

export function summarizeProfile(
  detail: ProfileDetail,
  catalog: { groups: Record<string, string>; features: FeatureDef[] },
  references: readonly StyleReference[],
): ProfileSummaryView {
  const version = detail.draft ?? detail.active;
  const analyzed = references.filter(
    (r) => r.profileId === detail.profile.id && r.status === 'analyzed',
  );
  const features = version?.features ?? {};
  const keys = Object.keys(features);

  let state: ProfileSummaryView['state'];
  let headline: string;
  if (!keys.length) {
    state = analyzed.length ? 'to_learn' : 'unknown';
    headline = analyzed.length
      ? `${plural(analyzed.length, 'référence analysée', 'références analysées')} : lancez « Apprendre » pour proposer un brouillon à valider.`
      : 'Style inconnu : aucune référence analysée ni montage appris pour ce profil. Rien n’est supposé.';
  } else if (detail.draft) {
    state = 'draft';
    headline = `Brouillon v${detail.draft.version} à relire : il ne sert à rien tant que vous ne l’avez pas validé.`;
  } else {
    state = 'validated';
    headline = `Version validée v${detail.active!.version} : appliquée aux nouveaux projets de ce format.`;
  }

  const sources = new Map<StyleSource, number>();
  let manual = 0;
  for (const fv of Object.values(features)) {
    if (fv.origin === 'manual') manual++;
    for (const s of fv.sources) sources.set(s, Math.max(sources.get(s) ?? 0, fv.samples));
  }
  const provenance: string[] = [];
  const evidence = version?.evidence as
    { references?: unknown[]; projects?: unknown[] } | undefined;
  const refCount = Array.isArray(evidence?.references) ? evidence.references.length : null;
  const projCount = Array.isArray(evidence?.projects) ? evidence.projects.length : null;
  if (refCount) provenance.push(plural(refCount, 'vidéo de référence', 'vidéos de référence'));
  else if (sources.has('reference') || sources.has('pair')) provenance.push('vidéos de référence');
  if (projCount) provenance.push(plural(projCount, 'de vos montages', 'de vos montages'));
  else if (sources.has('editor')) provenance.push('vos montages');
  if (manual) provenance.push(plural(manual, 'réglage manuel', 'réglages manuels'));

  const byKey = new Map(catalog.features.map((f) => [f.key, f]));
  const groups: SummaryGroup[] = [];
  for (const [group, label] of Object.entries(catalog.groups)) {
    const items = catalog.features
      .filter((f) => f.group === group && features[f.key] !== undefined)
      .map((f) => ({
        key: f.key,
        label: f.label,
        value: formatValue(byKey.get(f.key), features[f.key]!.value),
        manual: features[f.key]!.origin === 'manual',
      }));
    if (items.length) groups.push({ group, label, items });
  }
  const missing = catalog.features
    .filter((f) => features[f.key] === undefined)
    .map((f) => ({ key: f.key, label: f.label, measurable: f.measuredBy.length > 0 }));
  return { state, headline, provenance, groups, missing };
}

/** Ce qu'une analyse de référence a réellement mesuré (grandeurs agrégées seulement). */
export function referenceFindings(
  r: StyleReference,
  catalog: { features: FeatureDef[] } | null,
): { label: string; value: string }[] {
  const values = r.analysis?.observation.values ?? {};
  const defs = new Map((catalog?.features ?? []).map((f) => [f.key, f]));
  return Object.entries(values)
    .filter(([k]) => defs.has(k))
    .map(([k, v]) => ({ label: defs.get(k)!.label, value: formatValue(defs.get(k), v) }));
}
