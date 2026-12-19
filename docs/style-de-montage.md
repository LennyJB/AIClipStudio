# Apprentissage du style de montage (étape 10)

Chaque créateur apprend à AI Clip Studio comment il veut que ses clips soient montés. L'application
apprend à partir de trois sources :

1. **Vidéos de référence déjà montées**, y compris celles d'autres créateurs.
2. **Paires brut + montage** : une vidéo brute et sa version montée, pour retrouver ce qui a été
   coupé.
3. **Vos décisions dans l'éditeur** : ce que vous changez dans vos propres montages.

Tout est fait **sur votre ordinateur**, avec FFmpeg et le document de montage. Aucune vidéo n'est
envoyée à un service externe et aucun appel payant n'est fait.

## Ce qui est appris, et ce qui ne l'est pas

Les capacités ont été vérifiées avant de choisir l'architecture. Il n'y a ni reconnaissance de
texte (OCR), ni OpenCV, ni reconnaissance de visage, de zoom, d'effet ou de musique. FFmpeg fournit
`scdet`, `blackdetect`, `freezedetect`, `loudnorm`, `silencedetect` et `astats`.

Le catalogue (`packages/style/src/catalog.ts`) indique, pour chaque caractéristique, quelles
sources peuvent **réellement** la mesurer. Une valeur prétendument « observée » par une source
incapable de la mesurer est ignorée, et refusée par le schéma.

| Caractéristique                                            | Vidéo montée                                    | Paire brut + montage | Vos montages (éditeur)      |
| ---------------------------------------------------------- | ----------------------------------------------- | -------------------- | --------------------------- |
| Coupes par minute, durée des plans                         | ✅ changements de plan visibles                 | ✅                   | ✅ segments exacts          |
| Coupes **éditoriales** (saut dans le brut)                 | ❌                                              | ✅ alignement sonore | ✅                          |
| Part du brut conservée                                     | ❌                                              | ✅                   | ✅                          |
| Durée du montage, format vertical                          | ✅                                              | ✅                   | durée ✅                    |
| Fondus au noir                                             | ✅ (pas les fondus enchaînés ni les animations) | ✅                   | ❌ (absents de l'éditeur)   |
| Arrêts sur image                                           | ✅                                              | ✅                   | ✅                          |
| Sonie intégrée, plage de sonie, part de silence            | ✅                                              | ✅                   | sonie (normalisation) ✅    |
| Sous-titres (police, taille, couleurs, position, karaoké…) | ❌ pas d'OCR                                    | ❌                   | ✅ réglages exacts          |
| Disposition et facecam                                     | ❌ pas de détection de visage                   | ❌                   | ✅                          |
| Zooms (fréquence, intensité)                               | ❌                                              | ❌                   | ✅                          |
| Effets visuels, effets sonores, images ajoutées            | ❌                                              | ❌                   | ✅                          |
| Musique de fond                                            | ❌                                              | ❌                   | ❌ réglage manuel seulement |
| Densité générale                                           | indice dérivé de ce qui est mesuré              | idem                 | idem                        |

Une caractéristique non mesurable est affichée comme telle dans l'interface, avec son
explication. Vous pouvez toujours la régler à la main.

**Contenu des références :**

- jamais de transcription, d'image ni de son conservés ;
- seulement des grandeurs agrégées : comptes par minute, durées médianes, sonie, parts.

On apprend un style, jamais le contenu, les dialogues ou les événements d'une vidéo.

## Paire brut + montage : comment l'alignement fonctionne

1. Les plans de la version montée sont détectés par leurs changements d'image.
2. Une **enveloppe sonore** à 20 Hz (niveau RMS par fenêtre de 50 ms) est extraite des deux
   vidéos.
3. Chaque plan est recherché dans le brut par corrélation normalisée. La recherche se fait
   d'abord après le plan précédent, puis dans tout le brut.

Un plan est aligné si sa corrélation est d'au moins **0,85**. Un plan muet ou trop court, ou un
plan sans correspondance nette, n'est **pas** aligné. Si moins de la moitié des plans sont
alignés, aucune structure n'est déduite et la limite est affichée.

À partir de l'alignement, on distingue :

- les **coupes éditoriales** : un saut ou un retour en arrière dans le brut ;
- les **raccords continus** : la scène filmée change, mais le montage ne coupe pas.

On calcule aussi la **part du brut conservée**.

**Limites de l'alignement :**

- une musique ajoutée par-dessus la voix, ou un son très retravaillé, fait échouer l'alignement :
  la paire est alors traitée comme une simple référence ;
- les changements de vitesse ne sont pas détectés ;
- un brut très long est entièrement décodé pour son son : comptez quelques minutes pour plusieurs
  heures de stream.

## Profils, brouillons et validation

- **Six profils sont fournis** : Gaming, Just Chatting, Réaction, Podcast / Discussion, IRL et
  Mixte. Mixte s'applique à tout format qui n'a pas de profil propre.
- **Profils personnalisés** : vous choisissez leur nom et les formats auxquels ils s'appliquent.
  Ils peuvent être archivés. Ceux qui n'ont aucun format ne sont jamais appliqués
  automatiquement.
- **Associer une référence à un profil** : c'est fait à l'import ou plus tard. Seules les
  références associées et analysées servent à apprendre ce profil.

**Fonctionnement des versions :**

- **Apprendre** crée un nouveau **brouillon**. Les valeurs sont agrégées (médiane et dispersion
  pour les nombres, majorité pour les choix) à partir des références associées et des projets du
  même format que vous avez modifiés dans l'éditeur.
- **Une valeur réglée à la main n'est jamais remplacée** par l'apprentissage.
- Toute modification crée une **nouvelle version**. Les versions et les validations sont en ajout
  seul (migration 12) : **une version validée n'est jamais modifiée**.
- **Valider** porte sur une version précise. L'empreinte des valeurs affichées est vérifiée : vous
  validez exactement ce que vous avez vu. **Seule une version validée est utilisée.** Un brouillon
  ne change rien tant qu'il n'est pas validé.
- Les changements du brouillon par rapport à la version validée sont surlignés.

## Application aux nouveaux clips, selon le passage

À la création d'un projet de clip :

1. On détermine le **type de contenu de l'extrait** : type majoritaire sur ses bornes, d'après la
   segmentation de l'étape 9 (jamais une détection obsolète). Sans segmentation, l'extrait est
   considéré comme du gaming, l'hypothèse historique.
2. On choisit le **profil validé** de ce format, sinon le profil Mixte. Si plusieurs profils
   conviennent, le plus récemment validé l'emporte.

Un même stream peut donc produire des clips Gaming et des clips Just Chatting, avec des styles
différents.

**Ce qui est appliqué**, uniquement ce que le document sait représenter :

- le style des sous-titres et leur affichage ;
- la disposition. La facecam n'est appliquée que si un cadrage avec facecam est validé ;
- la hauteur de la facecam ;
- le mode de montage. L'indication de la proposition elle-même reste prioritaire ;
- la normalisation de la sonie.

Le rythme, les zooms et les effets restent des **repères** enregistrés avec le projet
(`GET /api/clip-projects/:id/style`) : **aucune coupe ni aucun effet n'est inventé** dans le
montage.

L'application est tracée : profil, version, format de l'extrait et valeurs appliquées. **Sans
profil validé**, un projet est créé exactement comme avant l'étape 10.

Les règles de consentement ne changent pas. Le style ne peut pas activer des sous-titres sans
piste autorisée, et ne touche jamais aux règles d'export audio.

## API

| Méthode              | Route                                 | Rôle                                                                          |
| -------------------- | ------------------------------------- | ----------------------------------------------------------------------------- |
| GET                  | `/api/style/catalog`                  | Caractéristiques, groupes, sources capables de les mesurer, limites           |
| GET / POST           | `/api/style-profiles`                 | Liste ; création d'un profil personnalisé `{ name, contentTypes }`            |
| GET / PATCH          | `/api/style-profiles/:id`             | Détail (versions validée et brouillon, changements) ; nom, formats, archivage |
| POST                 | `/api/style-profiles/:id/learn`       | Apprend un brouillon `{ requestId }`                                          |
| PUT                  | `/api/style-profiles/:id/draft`       | Réglages manuels `{ requestId, baseVersion, set, clear }`                     |
| POST                 | `/api/style-profiles/:id/validate`    | Validation `{ requestId, version, featuresHash }`                             |
| POST                 | `/api/style-profiles/:id/reject`      | Refus du brouillon en attente `{ requestId, version }`                        |
| GET                  | `/api/style-references`               | Liste                                                                         |
| POST                 | `/api/style-references/upload`        | Téléversement d'une vidéo montée (corps brut, `?name=…&profileId=…`)          |
| GET                  | `/api/style-references/storage`       | Espace occupé (montées, brutes), espace libre, plafond, formats acceptés      |
| GET / PATCH / DELETE | `/api/style-references/:id`           | Détail ; association à un profil ; retrait (copies gérées supprimées)         |
| PUT / DELETE         | `/api/style-references/:id/raw`       | Vidéo brute facultative (`?name=…[&startMs=…&endMs=…]`) ; retrait             |
| POST                 | `/api/style-references/:id/analyze`   | Analyse locale (job `analyze_style_reference`, voie `heavy`)                  |
| GET                  | `/api/style-references/:id/thumbnail` | Miniature JPEG locale (cache régénérable dans `processing/`)                  |
| GET                  | `/api/clip-projects/:id/style`        | Style appliqué à un projet (profil, version, valeurs, repères)                |

Depuis la migration 16, les vidéos de référence sont **téléversées** depuis le navigateur et
**copiées** dans `storage/style-references/` (voir plus bas). Les fichiers d'origine ne sont jamais
modifiés ni supprimés. Une copie modifiée depuis son import est refusée à l'analyse. L'API n'expose
que le nom du fichier, jamais un chemin.

## Seuils (prudents, non calibrés sur un grand corpus)

| Seuil                        | Valeur                                                        |
| ---------------------------- | ------------------------------------------------------------- |
| Changement de plan (`scdet`) | 12                                                            |
| Passage par le noir          | au moins 0,1 s, pixels sous 10 %                              |
| Image figée                  | au moins 0,4 s                                                |
| Silence                      | sous −40 dB pendant au moins 0,3 s                            |
| Alignement                   | corrélation d'au moins 0,85, variation sonore d'au moins 2 dB |

Votre correction reste la référence : réglez à la main ce qui ne vous convient pas.

## Références vidéo et profils par jeu (migration 15)

Écran **Profils de montage**, deux onglets :

- **Références vidéo** : import de plusieurs MP4/MOV par l'explorateur Windows (ou d'une paire
  montage + brut), cartes avec miniature, durée, dimensions, état (en attente, en cours,
  terminée, erreur) et ce qui a été mesuré ; association à un profil, relance de l'analyse,
  retrait après confirmation (le fichier n'est jamais touché). Hors Windows, le chemin se saisit.
- **Profils** : profils par jeu (Valorant, Fortnite, Minecraft), par format et personnalisés,
  avec un **résumé lisible** calculé localement (provenance réelle, valeurs, inconnues). Sans
  référence analysée ni montage appris : « style inconnu », rien n'est supposé. Le brouillon se
  valide, se modifie ou se **refuse**.

Règles :

- un profil de jeu ne s'applique qu'aux passages de jeu (type Gaming) des enregistrements de ce
  jeu ; sinon le profil du format, puis Mixte. Jamais le style d'un autre jeu ;
- une analyse ne modifie aucun profil : « Apprendre » crée un brouillon ; les valeurs manuelles
  sont conservées ;
- un brouillon refusé (journal en ajout seul) n'est ni appliqué, ni validable, ni repris comme
  base ; réapprendre les mêmes observations ne le repropose pas ;
- durée et dimensions sont lues à l'import ; les références plus anciennes sont complétées par
  leur prochaine analyse.

Limite connue : sous-titres, zooms, facecam et effets d'une référence ne sont pas mesurables
localement. L'analyse visuelle par Claude (sur accord explicite, avec coût affiché) fera
l'objet d'une PR dédiée.

## Téléversement des références et vidéo brute facultative (migration 16)

L'ancien import par chemin (saisie, ou explorateur natif Windows renvoyant un chemin) est
**supprimé**. L'onglet **Références vidéo** propose un vrai sélecteur de fichiers du navigateur
(`<input type="file" multiple>`, bouton « Parcourir les fichiers ») :

- formats acceptés : MP4, MOV, M4V pour une vidéo montée ; MKV, MP4, MOV, M4V, TS pour une
  vidéo brute. Le navigateur filtre, le serveur revérifie : extension, puis sonde FFprobe ;
- noms et tailles affichés ; format, fichier vide, taille (`STYLE_REFERENCE_MAX_MB`, 8 Go par
  défaut) et espace disque sont contrôlés **avant** l'envoi ; « Importer et analyser » reste
  désactivé tant qu'aucun fichier valide n'est choisi ;
- chaque fichier est envoyé à son tour, avec sa **progression** (octets envoyés), puis son
  analyse locale est suivie jusqu'à la fin (progression du traitement) ; une erreur (format,
  taille, espace disque, fichier illisible, doublon) est affichée pour CE fichier sans bloquer
  les autres ; l'envoi peut être annulé ;
- les analyses continuent sur le serveur si l'on change de page ; seul l'envoi a besoin de
  l'onglet ouvert.

Côté serveur (`services/api/src/style/reference-store.ts`) :

- le corps (`application/octet-stream`, `Content-Length` obligatoire) est écrit **en flux** sur
  le disque, jamais entièrement en mémoire (1,2 Go reçus en 2,4 s pour +3 Mo de mémoire dans le
  test `style-upload-large.integration.test.ts`) ;
- refus avant d'écrire si la taille dépasse le plafond (413 `FILE_TOO_LARGE`) ou si l'espace
  libre ne laisse pas 512 Mo de marge (507 `DISK_SPACE_LOW`) ; un corps plus long ou plus court
  que la taille annoncée est refusé ;
- réception dans `style-references/incoming/` puis déplacement atomique ; un envoi interrompu
  ou refusé ne laisse rien (les restes d'un arrêt brutal sont nettoyés au démarrage) ;
- mêmes protections que l'import de la bibliothèque de médias : bouclage, `Host`, `Origin`,
  `Sec-Fetch-Site`, requête préliminaire refusée ;
- en base, la copie est désignée par un chemin **relatif** au stockage (`source_storage =
'managed'`). Les références importées avant restent `external` : toujours analysées et
  affichées, et leur fichier n'est jamais supprimé.

Vidéo brute (**facultative**) :

- associable à tout moment à une référence montée déjà importée (« Associer une vidéo brute »),
  remplaçable, et **retirable sans toucher la référence montée** (la copie brute est supprimée,
  la référence est ré-analysée seule) ;
- pour un live de plusieurs Go, on peut ne garder qu'un **extrait** (début, fin) : le fichier
  entier est transmis, puis seul l'extrait est conservé (copie des flux, sans ré-encodage) ; le
  reste est effacé aussitôt. Le début de l'extrait et sa durée sont enregistrés ;
- avec les deux vidéos, l'analyse locale compare montage et brut (plans retrouvés, coupes
  éditoriales, part conservée) ; avec la seule vidéo montée, l'analyse se fait normalement ;
- la vidéo montée d'une référence reste immuable (règle de la base resserrée en migration 16 :
  seul le brut peut changer).

Espace disque : la bibliothèque affiche l'espace occupé par les copies (montées, brutes) et
l'espace libre. Retirer une référence supprime ses copies gérées et sa miniature.

Aucune vidéo n'est envoyée à Claude. L'analyse visuelle par Claude (PR D, réalisée, voir `docs/architecture.md` §28) n'envoie que des
images représentatives, après affichage du coût et accord explicite.
