# Plan : références vidéo et éditeur inspiré de CapCut

Base : branche `feature/refonte-interface` (PR #33, non fusionnée). Les PR ci-dessous en dépendent.

## 1. Audit

### 1.1 Apprentissage du style (étape 10, déjà en place)

| Existant                                                                                                                                                       | Où                                                                                          | État                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------- |
| Profils de style (création, renommage, types de contenu)                                                                                                       | `services/api/src/style/service.ts`, `routes/style.ts`, `apps/web/src/style/StylePanel.tsx` | Complet                         |
| Références « vidéo montée » et **paires brut + montage**                                                                                                       | `style_references` (`kind: edited \| pair`)                                                 | Complet côté serveur            |
| Analyse locale (job `analyze_style_reference`) : coupes, durée des plans (médiane, 10e/90e centile), fondus au noir, arrêts sur image, sonie, silences, format | `packages/media/src/style-scan.ts`, `packages/style`                                        | Complet, **aucun appel payant** |
| Paire : alignement sonore des plans, coupes éditoriales, part du brut conservée                                                                                | `alignShots`, `pairObservation`                                                             | Complet                         |
| Apprentissage depuis les décisions dans l'éditeur (sous-titres, facecam, zooms, effets, sons)                                                                  | `editorObservation`                                                                         | Complet                         |
| Brouillon → validation ; une valeur manuelle n'est **jamais** remplacée ; une version validée n'est jamais modifiée                                            | `suggestFeatures`, `validate`                                                               | Complet                         |
| États d'une référence : `pending / analyzing / analyzed / failed`, relance, suppression                                                                        | repository + routes                                                                         | Complet                         |
| Catalogue de caractéristiques avec « mesurable par » et notes honnêtes (OCR / vision indisponibles)                                                            | `packages/style/src/catalog.ts`                                                             | Complet                         |

**Manques réels** :

- l'interface demande de **saisir un chemin**, au lieu d'utiliser l'explorateur natif (`/api/recordings/pick-files` existe déjà) ;
- aucune bibliothèque visuelle : ni miniature ni durée affichées ;
- aucun profil prêt pour Valorant, Fortnite, Minecraft ou Just Chatting (seule la création manuelle existe) ;
- pas de résumé lisible « voici ce que j'ai compris de votre style » ;
- **sous-titres, zooms, facecam, effets et musique d'une référence ne sont pas mesurables localement** (pas d'OCR ni de vision) : c'est volontaire et documenté.

### 1.2 Éditeur (étape 7)

| Existant                                                                                                                                                                                                                                                                                                                                          | Où                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Document v2 : **une** piste vidéo (segments source / arrêt sur image / vide, vitesse 1), sous-titres, effets (zoom, punch zoom, flash, shake, flou créatif, fondus et ducking audio, bip), calques (image, mème, texte, z-order), effets sonores de la bibliothèque, pistes audio de la source (gain, automatisation), masques de confidentialité | `packages/timeline/src/v2/schema.ts`, `ops.ts`                              |
| Journal d'opérations, annuler/rétablir, brouillons IndexedDB, synchronisation entre onglets, conflits, points de contrôle                                                                                                                                                                                                                         | `apps/web/src/editor/store.ts`, `drafts.ts`, `services/api/src/clips/edits` |
| Lecteur canvas (horloge audio, double tampon, aplats, poignées de calques)                                                                                                                                                                                                                                                                        | `editor/player/`                                                            |
| Timeline : règle, tête de lecture, coupe, rognage, déplacement de segments, suppression, arrêt sur image, aimantation, zoom, miniatures, formes d'onde, raccourcis (S, F, J/K/L, Suppr, flèches, Ctrl+Z/Y)                                                                                                                                        | `editor/timeline/Timeline.tsx`, `EditorPage.tsx`                            |
| Inspecteur (1 549 lignes, toutes les sections empilées)                                                                                                                                                                                                                                                                                           | `editor/inspector/Inspector.tsx`                                            |
| Rendu FFmpeg **fidèle à l'aperçu**, toile fixe **1080 × 1920 (9:16)**                                                                                                                                                                                                                                                                             | `packages/render`                                                           |

**Ce que le modèle actuel ne sait PAS faire**, et qui demande un changement de document et de rendu :

- plusieurs pistes vidéo ou l'insertion d'autres vidéos (seule la vidéo source est montée) ;
- les transitions entre plans ;
- les filtres de couleur ;
- la vitesse différente de 1 ;
- les musiques longues (la bibliothèque n'accepte que des sons courts) ;
- les stickers animés ;
- un autre format que 9:16.

## 2. Plan en PR dépendantes

**Décisions du créateur** : ordre A → B → C (C découpée en C1–C4), puis D par Claude vision
avec estimation du coût et validation explicite avant chaque appel. Chaque PR part de la
précédente tant que celle-ci n'est pas fusionnée ; aucune n'est fusionnée automatiquement.

### PR A — Références vidéo (Profils → Références vidéo) — réalisée

- **Web** : onglet « Références vidéo » dans Profils :
  - grille de cartes (miniature, durée, nom, profil, état) ;
  - import multiple par l'explorateur natif ;
  - paires (brut + montage) ;
  - suppression avec confirmation, relance de l'analyse ;
  - suivi en direct via la file des traitements.
- **Web** : profils prêts à créer (Valorant, Fortnite, Minecraft : `gaming` ; Just Chatting : `just_chatting`) avec les routes existantes. Le résumé lisible du profil sera généré localement à partir des valeurs mesurées : nombre de références, ce qui a été mesuré, ce qui ne l'est pas. Sans référence analysée, il affiche « style inconnu ».
- **Serveur** (petit) :
  - miniature d'une référence (une image extraite localement, en cache dérivé) ;
  - durée renvoyée à l'import (sonde existante) ;
  - variante du sélecteur de fichiers limitée à MP4 et MOV.
  - Aucune migration si la durée est lue depuis l'analyse ; sinon une **nouvelle** migration (jamais une ancienne modifiée).
- Tests : unitaires (cartes, états, import multiple, refus d'écrasement des valeurs manuelles), intégration (miniature), E2E.

### PR A2 — Téléversement des références et vidéo brute facultative — réalisée

Demandée après la PR A : l'import par chemin (saisie ou explorateur natif) est remplacé par un
vrai sélecteur de fichiers du navigateur. Les vidéos sont téléversées en flux et copiées dans
le stockage d'AI Clip Studio, avec progression, contrôle de taille et d'espace disque. La vidéo
brute devient facultative : associable plus tard, réductible à un extrait, retirable.
Migration 16. Détails : `docs/style-de-montage.md`.

### PR B — Éditeur en 4 zones (sans changer le document) — réalisée

Réalisée en une seule PR (choix du créateur), après la PR C : les onglets Transitions et Filtres
sont donc présents. Détails : `docs/architecture.md` §27.

- **Barre supérieure** : nom du projet, retour aux projets, annuler/rétablir, version et état de sauvegarde, paramètres du projet (mode, normalisation), format affiché (9:16, seul format rendu), bouton « Exporter » visible (rendu existant).
- **Panneau gauche à onglets**, chaque onglet branché sur une fonction réelle :

  | Onglet     | Contenu réel                                               |
  | ---------- | ---------------------------------------------------------- |
  | Médias     | images de la bibliothèque, vidéo source                    |
  | Audio      | effets sonores                                             |
  | Texte      | calque texte, sous-titre manuel, style des sous-titres     |
  | Effets     | zoom, punch zoom, flash, shake, flou, fondus, ducking, bip |
  | Stickers   | images et mèmes                                            |
  | Références | profil de style appliqué au projet                         |

  Transitions et Filtres n'apparaissent qu'avec la PR C : pas d'onglet vide.

- **Glisser-déposer** depuis le panneau vers la timeline ou l'aperçu : crée l'élément à l'instant du dépôt (opérations existantes `setEntity`).
- **Aperçu central** agrandi, ajusté à l'écran, barre de progression cliquable ; sélection et manipulation des calques (déjà présentes).
- **Panneau droit contextuel** : l'inspecteur est découpé par type de sélection (segment, calque, sous-titre, effet, effet sonore, piste audio, projet) au lieu de tout empiler.
- **Timeline agrandie et redimensionnable**, en-têtes de pistes, plus :
  - déplacement temporel des calques, effets et effets sonores par glisser ;
  - rognage de leurs bords ;
  - multi-sélection (Maj / Ctrl + clic, rectangle) avec suppression et déplacement groupés ;
  - aimantation étendue à tous les bords ;
  - un **seul lot d'historique** par geste.
- Le déplacement « entre pistes » se limite ici aux pistes compatibles : ordre z des calques.
- Panneaux gauche, droit et bas redimensionnables, préférences mémorisées. Tooltips et raccourcis (Ctrl+C/V/D, Maj pour le multi-sélection, Q/W pour rogner à la tête de lecture).
- Brouillons, synchronisation, conflits et historique : intacts, car on garde les mêmes opérations.
- Tests : unitaires (gestes → opérations, un lot par geste), E2E (glisser-déposer, déplacement, rognage, multi-sélection, annuler/rétablir), captures 1280 / 1920 / 2560.

### PR C — Document v3 : multi-pistes vidéo, transitions, filtres, vitesse (gros chantier serveur)

**Décisions du créateur (décembre 2026)** :

- PR C dans l'ordre (C1 → C4), **avant** la PR B ;
- **pas de musique** : le créateur l'ajoute lui-même (pistes de musique retirées de C1 et C2) ;
- vidéos importées **en calques** uniquement (jamais insérées dans la séquence) ;
- transitions **avec chevauchement** : les deux passages se superposent et le clip raccourcit
  de la durée de la transition ;
- couleur : un réglage pour **tout le clip**, remplaçable **passage par passage**.

**C1 — réalisée** : extensions dans le schéma du document, ABSENTES tant qu'elles ne sont pas
utilisées. Un document sans extension reste exactement un document v2 (même JSON, même
empreinte) : journaux et révisions existants valides, rien n'est réécrit ni migré. Dès qu'une
extension est utilisée, `schemaVersion` vaut 3 (déduit du contenu après chaque opération).

| Extension                                                                                  | Où dans le document                           | Opération                              |
| ------------------------------------------------------------------------------------------ | --------------------------------------------- | -------------------------------------- |
| Vitesse 0,5–2×                                                                             | `segments[i].speed` (segment source)          | `setSegmentStyle`                      |
| Transition d'entrée (fondu enchaîné, fondu au noir, glissement gauche / haut ; 100 ms–2 s) | `segments[i].transitionIn`                    | `setSegmentStyle`                      |
| Couleur (luminosité, contraste, saturation, température)                                   | `color` (clip), `segments[i].color` (passage) | `setColor`, `setSegmentStyle`          |
| Vidéo importée en calque (cadre, opacité, ordre, instant de départ, son réglable ou coupé) | `videos`                                      | `setEntity` / `removeEntity` (`video`) |

Règles : une transition relie deux passages montrant l'image (jamais en tête ni après un
vide) ; plus courte que chacun des deux ; un passage n'est jamais entièrement couvert par ses
transitions. Pendant une transition, un instant appartient au passage sortant. Couper, déplacer
en tête, supprimer sans décalage : la transition devenue orpheline disparaît (comportement de
l'opération). Le rendu refuse ces extensions en les nommant (`RENDER_FEATURE_UNSUPPORTED`)
jusqu'à la C3 ; une vidéo référencée est refusée tant que la bibliothèque n'accepte pas les
vidéos (C2).

- **C1** : schéma v3 et migration v2 → v3 **à la lecture** (les projets existants restent valides, rien n'est réécrit) :
  - pistes vidéo multiples (source + vidéos importées) ;
  - transitions entre plans adjacents (fondu, fondu au noir, glissement) ;
  - filtres (luminosité, contraste, saturation, température) ;
  - vitesse 0,5–2×.

  Nouvelles opérations, inverses, empreintes et tests de propriétés.

- **C2** : bibliothèque — vidéos. **Réalisée** : import de MP4, MOV, M4V, WebM, MKV (signature
  vérifiée, extension cohérente, démultiplexeur imposé), réception en flux avec progression,
  ré-encodage en tâche de fond (`import_video_asset`) en MP4 H.264 ≤ 1080p, ≤ 60 i/s, son AAC ;
  vignette, forme d'onde si la vidéo a du son ; lecture par morceaux (`Range`) après
  vérification de l'empreinte en flux. Limites `MEDIA_ASSET_MAX_VIDEO_MB` (2 Go) et
  `MEDIA_ASSET_MAX_VIDEO_SEC` (10 min). Migration 19 (table `media_assets` reconstruite avec le
  type `video` et `has_audio`). Une vidéo peut désormais être référencée par un calque vidéo ;
  son rendu reste refusé jusqu'à la C3.
- **C3** : rendu FFmpeg et parité avec l'image exacte. **Réalisée** :
  - vitesse : horodatages exacts par indice d'image et cadence arrondie vers le haut (l'image m
    montre l'image source floor(m × vitesse), vérifié de 0,5 à 2×), `atempo` pour le son ;
    masques temporels et automatisation du volume en temps SOURCE, avant le changement de vitesse ;
  - transitions : `xfade` (fondu, fondu au noir, glissements) calé sur la grille d'images,
    `acrossfade` sur exactement le chevauchement pour le son (sans les fondus de raccord) ;
  - couleur : `eq` puis `colorbalance` (température), sur l'image source avant la disposition ;
  - vidéos en calques : extrait recalé sur sa plage, même ordre d'empilement que les images, son
    mixé comme les effets sonores (sauf vidéo muette, sans son ou export sans son) ;
  - image exacte identique à l'export, y compris PENDANT une transition (deux lectures, même
    mélange) et avec une vidéo visible ; graphe inchangé pour un clip sans extension.
- **C4** : éditeur et aperçu. **Réalisée** :
  - lecteur : transitions mélangées en direct (le second tampon vidéo joue le passage entrant),
    vitesse (`playbackRate`), couleur (filtre SVG avant les aplats), vidéos en calques décodées et
    empilées avec les images, leur son mixé selon les mêmes règles que l'export ;
  - inspecteur : vitesse (préréglages 0,5–2× et champ), transition d'entrée (type, durée bornée par
    les deux passages), couleur du passage (remplace celle du clip), couleur du clip, vidéo en
    calque (plage, départ dans la vidéo, cadre, opacité, ordre, son coupé ou gain, retrait) ;
  - timeline : piste « Vidéos », zone de chevauchement des transitions, badge de vitesse.
  - Les onglets dédiés (Transitions, Filtres) arrivent avec l'éditeur en 4 zones (PR B).

### PR D — Analyse visuelle des références (voie retenue : Claude vision, sur accord) — réalisée

Réalisée : bouton « Analyse visuelle (Claude, payante) » sur chaque référence. Estimation locale
(images exactes affichées, coût estimé et coût maximal garanti), accord explicite (case à cocher et
plafond accepté), un seul appel, réponse validée par un schéma strict, coût réel enregistré,
images effacées. Mesure : sous-titres (présence, position, taille, couleurs, majuscules, lignes),
disposition et facecam. Détails : `docs/architecture.md` §28.

Pour mesurer sous-titres, zooms, facecam et effets d'une référence, il faut lire l'image. Deux voies sont possibles.

**Voie 1 : Claude (vision).**

- Une poignée d'images échantillonnées, avec estimation du coût affichée.
- Budget et validation explicite avant tout appel ; réponse validée par un schéma strict.
- Envoi d'images de vidéos publiées par le créateur.

**Voie 2 : OCR local (Tesseract).** Gratuit, mais c'est une dépendance à installer sur Windows et il ne détecte que le texte (pas les zooms ni la facecam).

Sans PR D, ces caractéristiques restent apprises depuis l'éditeur ou réglées à la main, comme aujourd'hui.

## 3. Conservé / refait

- **Conservé** :
  - document v2, opérations, journal, brouillons, synchronisation, conflits ;
  - lecteur canvas, rendu, bibliothèque ;
  - service et catalogue de style.
- **Refait** :
  - mise en page de l'éditeur (`EditorPage`) ;
  - inspecteur (découpé par sélection) ;
  - timeline (pistes, gestes, multi-sélection) ;
  - interface des profils et références.
- **Nouveau** : panneau d'outils à onglets, glisser-déposer, (PR C) document v3 et rendu associé.
