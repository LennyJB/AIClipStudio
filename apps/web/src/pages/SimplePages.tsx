/**
 * Écrans simples de la coquille : ils présentent les panneaux existants (profils, bibliothèque,
 * traitements) sans changer leur fonctionnement, et les paramètres d'affichage.
 */
import { useHealth } from '../app/data';
import { href } from '../app/router';
import { useTheme } from '../app/theme';
import { JobsCenter } from '../components/JobsCenter';
import { LibraryPanel } from '../library/LibraryPanel';
import { useState } from 'react';
import { ReferenceLibrary } from '../style/ReferenceLibrary';
import { StylePanel } from '../style/StylePanel';
import {
  Badge,
  ButtonLink,
  Callout,
  EmptyState,
  Facts,
  Panel,
  Skeleton,
  Tabs,
  usePersistentState,
} from '../ui/components';
import { PageHeader } from './PageHeader';

export function ProfilesPage() {
  const [tab, setTab] = usePersistentState<'profils' | 'references'>('acs.profilesTab', 'profils');
  // Une référence analysée ou réassignée : le profil affiché est relu.
  const [refreshKey, setRefreshKey] = useState(0);
  return (
    <div className="page page-embedded">
      <PageHeader
        title="Profils de montage"
        description="Style appris par jeu et par format de contenu. Vos réglages ne sont jamais modifiés en silence : tout changement proposé passe par un brouillon que vous validez, modifiez ou refusez."
      />
      <div className="profiles-tabs">
        <Tabs
          label="Profils de montage"
          value={tab}
          onChange={setTab}
          items={[
            { value: 'profils', label: 'Profils' },
            { value: 'references', label: 'Références vidéo' },
          ]}
        />
      </div>
      {tab === 'profils' ? (
        <StylePanel refreshKey={refreshKey} />
      ) : (
        <ReferenceLibrary onChanged={() => setRefreshKey((n) => n + 1)} />
      )}
    </div>
  );
}

export function LibraryPage() {
  return (
    <div className="page page-embedded">
      <PageHeader
        title="Bibliothèque"
        description="Images, mèmes, effets sonores et vidéos utilisables dans l’éditeur, avec leurs droits d’usage."
      />
      <LibraryPanel />
    </div>
  );
}

export function JobsPage() {
  return (
    <div className="page page-embedded">
      <PageHeader
        title="Traitements"
        description="File réelle du serveur. Changer d’écran ou recharger la page n’interrompt rien : seul « Annuler » arrête un traitement."
      />
      <JobsCenter />
    </div>
  );
}

export function SettingsPage() {
  const health = useHealth();
  const [theme, setTheme] = useTheme();
  return (
    <div className="page page-narrow">
      <PageHeader
        title="Paramètres"
        description="État du serveur et préférences d’affichage de ce navigateur."
      />
      <div className="stack">
        <Panel title="Serveur" icon="server">
          {health.kind === 'loading' && <Skeleton lines={3} />}
          {health.kind === 'error' && (
            <Callout tone="danger" title="Serveur injoignable" role="alert">
              {health.message}
            </Callout>
          )}
          {health.kind === 'ok' && (
            <Facts
              items={[
                {
                  label: 'API',
                  value: (
                    <Badge tone={health.health.status === 'ok' ? 'ok' : 'warn'} dot>
                      {health.health.status} · v{health.health.version}
                    </Badge>
                  ),
                },
                { label: 'Base de données', value: health.health.database },
                {
                  label: 'Clé Claude API',
                  value: health.health.claudeConfigured ? (
                    <Badge tone="ok">Configurée sur le serveur</Badge>
                  ) : (
                    <Badge tone="neutral">Absente</Badge>
                  ),
                },
              ]}
            />
          )}
          <p className="small muted">
            Les clés API restent sur le serveur (fichier <code>.env</code>) : elles ne sont jamais
            envoyées à l’interface. Sans clé, tout fonctionne sauf l’analyse avec Claude.
          </p>
        </Panel>
        <Panel title="Affichage" icon="dashboard">
          <div className="setting-row">
            <div>
              <strong>Thème</strong>
              <p className="small muted">Sombre par défaut, pensé pour le montage.</p>
            </div>
            <div className="segmented" role="radiogroup" aria-label="Thème">
              {(
                [
                  ['dark', 'Sombre'],
                  ['light', 'Clair'],
                ] as const
              ).map(([v, l]) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={theme === v}
                  className={theme === v ? 'active' : undefined}
                  onClick={() => setTheme(v)}
                >
                  {l}
                </button>
              ))}
            </div>
          </div>
        </Panel>
        <Panel title="Traitements" icon="activity">
          <p className="small muted">
            Transcription, analyse et rendu tournent sur le serveur, dans une file persistée : ils
            continuent quel que soit l’écran affiché et reprennent après un redémarrage.
          </p>
          <ButtonLink href={href.jobs()} icon="arrowRight" size="sm">
            Voir les traitements
          </ButtonLink>
        </Panel>
      </div>
    </div>
  );
}

export function NotFound({ what = 'Cette page n’existe pas.' }: { what?: string }) {
  return (
    <div className="page">
      <EmptyState
        icon="alert"
        title="Page introuvable"
        action={
          <ButtonLink href={href.dashboard()} variant="primary" icon="dashboard">
            Tableau de bord
          </ButtonLink>
        }
      >
        {what}
      </EmptyState>
    </div>
  );
}
