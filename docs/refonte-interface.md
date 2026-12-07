# Refonte de l'interface — audit et plan

## 1. Audit de l'existant (avant la refonte)

**Pile.** React 19 + TypeScript, Vite, zustand (éditeur), aucun routeur, aucune bibliothèque de
composants. Une seule feuille `styles.css` (≈ 960 lignes) et 4 petites feuilles par composant.

**Organisation.** Deux écrans seulement :

- l'accueil (`App.tsx` → `Home`) empile, dans une colonne de 960 px : état du serveur, centre
  des traitements, enregistrements, bibliothèque de médias, style de montage. Choisir un
  enregistrement ajoute en dessous, dans la même colonne, les panneaux Pistes audio,
  Transcription, Types de contenu, Analyse éditoriale (préparation locale + Claude), Revue et
  Clips (projet, audio exporté, rendu, export brut) : une très longue page ;
- l'éditeur (`#/editeur/<projet>`) : aperçu, inspecteur, barre d'outils, timeline, historique,
  rendu.

**Composants métier (conservés, logique inchangée).** `JobsCenter`, `Recordings`,
`ImportRecordings` (explorateur natif Windows), `RemoveRecordingDialog`, `TracksPanel`,
`TranscriptionPanel` / `TranscriptionProgress`, `ContentTypesPanel`, `AnalysisPanel`,
`ClaudeAnalysis`, `ReviewPanel` / `ProposalDetail` / `RejectDialog`, `clips/*`, `LibraryPanel`,
`StylePanel`, `editor/*` (store, lecteur, timeline, inspecteur).

**Interactions à préserver absolument.**

- Les traitements vivent côté serveur (file persistée) : aucun démontage de composant n'annule un
  traitement (seuls les boutons « Annuler » le font) — vérifié dans le code.
- Éditeur : raccourcis (S, F, Ctrl+Z, Ctrl+Maj+Z, flèches…), brouillons IndexedDB, synchronisation
  entre onglets, conflits, lecture seule, image exacte, rendu, bibliothèque, poignées de calques.
- Revue : raccourcis J / K / A / R, historique des décisions, réévaluation, détachement.
- Import : explorateur natif, sélection multiple, progression par fichier ; retrait protégé par
  confirmation (nom du fichier à retaper).
- Confidentialité et coûts : aucun appel payant sans action explicite et acceptation du budget ;
  préférences de style jamais modifiées sans validation.

**Problèmes constatés.** Page unique trop longue, largeur fixe de 960 px (y compris pour
l'éditeur), aucune navigation, hiérarchie faible (titres et listes HTML bruts), boutons natifs non
stylés à côté de boutons stylés, champs natifs, état des étapes invisible.

## 2. Plan de refonte

1. **Système de design** (`src/ui/`) : jetons de couleur (sombre par défaut, clair disponible),
   typographie, espacements, rayons, ombres, transitions ; composants réutilisables (boutons,
   badges d'état, barres de progression, panneaux, modale, notifications, infobulles, états vides,
   squelettes, champs) et jeu d'icônes SVG maison (aucune dépendance ajoutée). Les éléments natifs
   des panneaux existants (boutons, champs, tableaux, listes déroulantes, `details`) héritent du
   même style : cohérence immédiate sans réécrire leur logique.
2. **Coquille** : barre latérale réductible (état mémorisé), barre supérieure (section, enregistrement
   actif, traitements en cours avec accès direct, état du serveur et de Claude, paramètres), zone
   centrale pleine largeur. Navigation par l'URL (`#/…`) : un rechargement retrouve le même écran.
3. **Parcours par étapes** : états des 8 étapes calculés à partir des réponses existantes de l'API
   (aucune donnée inventée, aucun contrat modifié), rafraîchis tant qu'un traitement tourne ;
   chaque étape est une page dédiée de l'enregistrement actif.
4. **Écrans** : tableau de bord, enregistrements (tableau compact), pistes, transcription, types de
   contenu, analyse (préparation locale et analyse Claude séparées visuellement), revue, montage,
   profils de montage, bibliothèque, traitements, paramètres.
5. **Éditeur** : disposition de logiciel de montage, pleine largeur et pleine hauteur, inspecteur
   redimensionnable, timeline en bas ; aucune fonction ni raccourci retiré.
6. **Validation** : typecheck, lint, tests, build, E2E, captures 1920 × 1080 et 2560 × 1440.

## 3. Résultat

- **Navigation** : `#/` tableau de bord, `#/enregistrements`, `#/enregistrements/<id>/<étape>`
  (`apercu`, `pistes`, `transcription`, `contenu`, `analyse`, `revue`, `montage`), `#/editeur/<projet>`
  (inchangé), `#/profils`, `#/bibliotheque`, `#/traitements`, `#/parametres`.
- **États des étapes** (`src/app/workflow.ts`, testé) : lus sur `tracks`, `recordings/:id` (traitements),
  `content-types`, `analyses`, `review`, `clip-projects` ; une réponse indisponible laisse l'étape
  « à faire » sans détail. L'analyse n'est « terminée » qu'après une analyse Claude réussie : la
  préparation locale seule est signalée comme telle.
- **Traitements** : la file reste côté serveur. Changer d'écran ne déclenche aucune requête
  d'écriture (vérifié par un test jsdom et un test E2E sur l'API réelle).
- **Éditeur** : aperçu 9:16 aussi haut que possible, séparateur redimensionnable entre l'aperçu et
  l'inspecteur (souris ou flèches, largeur mémorisée), timeline en bas ; barre latérale repliée.
- **Limite connue** : l'API ne fournit pas d'aperçu vidéo d'une proposition avant la création de son
  projet de clip ; la revue garde l'écoute audio existante (aucun faux aperçu ajouté).

Captures (thème sombre) : `docs/captures/refonte/` — `avant-*.png` (ancienne page unique) et
`apres-*.png` (1920 × 1080, et `apres-2560-editeur.png` en 2560 × 1440).
