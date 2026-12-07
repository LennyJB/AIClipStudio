# Types de contenu et segmentation temporelle (étape 9)

AI Clip Studio ne suppose plus qu'un enregistrement est du gaming. Il reconnaît localement les
formats **Gaming**, **Just Chatting**, **Réaction**, **Podcast / Discussion** et **IRL**, découpe
l'enregistrement en **segments horodatés** et adapte le repérage des moments au format de chaque
passage. Un stream qui change de format est résumé **Mixte** : aucun type unique n'est imposé à
un enregistrement varié.

## Ce qui est détecté, et comment

La détection (`packages/editorial/src/content/detect.ts`, version `content-v3`) est une fonction
pure, locale et déterministe. Elle n'appelle ni Claude API ni aucun service externe. Elle observe
plusieurs indices par blocs de 60 s, qui n'ont **pas le même rôle** :

- **désignent un format** (indices spécifiques) : les **mots prononcés** (expressions
  caractéristiques du profil de contenu et, pour le gaming, termes d'un profil de jeu
  spécifique) et, si le créateur l'a installée, la **reconnaissance d'image** ;
- **corroborent ou contredisent seulement** : la structure audio et l'activité de l'image. Elles
  ne peuvent jamais, seules, faire conclure à un format.

| Indice                               | Source                                                                    | Ce qu'il permet                                             |
| ------------------------------------ | ------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Transcription                        | expressions caractéristiques (`profiles/content/*.json`), termes du jeu   | « merci pour le sub », « je mets pause », « notre invité »… |
| Reconnaissance d'image (facultative) | modèle CLIP local, une image toutes les 20 s (voir ci-dessous)            | jeu, webcam, vidéo regardée, plateau avec micros, rue       |
| Structure audio                      | part de parole du micro et de Discord, équilibre entre voix               | voix seule (Just Chatting) ou échange équilibré (podcast)   |
| Activité visuelle                    | différence moyenne entre images clés, mesurée par FFmpeg (`scdet`, 64×36) | image fixe (webcam, plateau) ou animée (jeu, vidéo, rue)    |

### Reconnaissance d'image (facultative, locale)

Le panneau **Types de contenu** propose de télécharger le modèle **CLIP ViT-B/32** (OpenAI,
licence MIT, export ONNX), environ **608 Mo**, une seule fois :

- rien n'est téléchargé sans la case « J'accepte de télécharger 608 Mo » cochée **puis** le
  bouton ; le serveur refuse une demande qui ne porte pas la taille exacte ;
- révision figée sur Hugging Face, taille et **SHA-256** de chaque fichier vérifiées ; un fichier
  différent est refusé et rien de partiel n'est conservé (`.part` effacé) ;
- le modèle s'exécute sur le processeur de cet ordinateur (ONNX Runtime, déjà installé avec
  Faster-Whisper : aucune bibliothèque de plus). **Aucune image n'est envoyée.**
- « Supprimer le modèle… » retire ses fichiers (`storage/models/clip-vit-base-patch32/`).

Pendant la détection, FFmpeg lit l'original en lecture seule, ne décode que les images clés et en
garde une toutes les `CONTENT_VISION_INTERVAL_SEC` secondes (20 par défaut), vue de **deux
façons** : l'image **entière** (réduite dans 224×224, bandes noires) et son **centre** (60 % de
la largeur et de la hauteur). Les deux avis sont combinés, le centre pesant 60 %. Sans le
centre, une partie de jeu avec la webcam et le chat incrustés dans un coin était souvent prise
pour une discussion face caméra (mesuré sur un live Minecraft : la moitié des images) ; avec
lui, 47 images sur 49 sont reconnues comme du jeu, et une webcam plein écran reste « Just
Chatting » (elle occupe aussi le centre). Aucune image n'est écrite sur le disque. Chaque image est comparée à des descriptions (« a
screenshot of a video game », « a close-up webcam view of a person talking », « a web browser
showing a video being watched »…, dans `services/api/src/vision/model.ts`) ; la probabilité
moyenne de chaque format sur le bloc devient un indice :

- en dessous de 0,25 elle ne dit rien ; à partir de 0,65 elle est pleinement convaincante ;
- il faut au moins deux images reconnues dans le bloc ;
- un écran noir ou d'attente (« starting soon ») n'est attribué à aucun format.

Installer le modèle rend obsolètes les détections faites sans lui (clé d'entrée) : relancez la
détection. Sans modèle, la détection est **identique** à la version précédente.

**Limites assumées :**

- **Sans reconnaissance d'image**, l'activité visuelle distingue seulement une image fixe d'une
  image qui bouge ; un jeu, une vidéo regardée et une rue ne sont départagés que par la
  transcription. Sans mot caractéristique, la détection ne conclut pas.
- **Avec reconnaissance d'image**, une réaction à une vidéo de jeu ressemble à du jeu, une
  cinématique à une vidéo regardée : les mots et la correction du créateur départagent. Les
  seuils ne sont pas calibrés sur un grand corpus.
- **Pas de format sans indice spécifique.** Une image très animée ou deux voix équilibrées ne
  suffisent jamais : il faut des mots caractéristiques ou une image reconnue.
- **Jamais de certitude.** La confiance est plafonnée selon le nombre de **familles d'indices
  indépendantes** qui soutiennent le format : les mots, l'image (reconnaissance et activité
  regardent le même écran : une seule famille) et la répartition des voix. **0,6** pour une
  famille, **0,75** pour deux, **0,9** pour les trois. Seule la correction du créateur vaut 1.
- **Piste unique « Tout ».** La répartition de la parole est inconnue et n'est jamais inventée.
- **Profil de jeu générique.** Les termes du jeu ne servent pas d'indice.
- **Durée.** La reconnaissance parcourt les images clés de tout l'enregistrement : quelques
  minutes pour plusieurs heures sur un disque local, beaucoup plus depuis un dossier Google
  Drive non disponible hors connexion.
- **Précision des transitions.** Les changements de format sont situés à un bloc près (60 s).

## Incertitude : ne pas conclure plutôt que se tromper

Un bloc reste **indéterminé** dans ces cas :

- aucun format n'a d'indice spécifique suffisant (environ une expression caractéristique toutes
  les deux minutes) ;
- le meilleur format obtient moins de 0,35 ;
- l'écart avec le second est inférieur à 0,1 ;
- il n'y a ni parole ni image mesurée.

Les formats envisagés restent visibles (« pistes : Réaction, IRL »).

Les blocs sont ensuite lissés en segments :

- une minute ambiguë isolée au milieu d'un même format prend ce format ;
- un passage bref et peu sûr devient indéterminé ;
- une vraie pause de quelques minutes est conservée.

**Résumé de l'enregistrement.** Un format est significatif s'il couvre au moins 10 % de la durée
et au moins 5 min (ou au moins 25 % d'un enregistrement court).

| Formats significatifs | Résumé         |
| --------------------- | -------------- |
| 2 ou plus             | **Mixte**      |
| 1                     | ce format      |
| aucun                 | **Non conclu** |

## Correction par le créateur

Le panneau **Types de contenu** de l'enregistrement permet de :

- voir chaque segment avec son type, sa confiance, ses indices et les limites de la détection ;
- changer un type, couper un segment à un instant, fusionner deux segments, puis enregistrer ;
- revenir à la détection automatique.

Règles :

- une correction est une segmentation **complète** : contiguë, sans trou ni chevauchement, du
  début à la fin ;
- elle **l'emporte toujours**, y compris sur une détection relancée ensuite ;
- détections et corrections sont journalisées en **ajout seul** (migration 11) : l'historique
  est conservé ;
- une correction est idempotente par `requestId`.

## Effet sur l'analyse éditoriale

L'analyse utilise la segmentation **effective**, selon une règle unique (`resolveContent`,
`services/api/src/analysis/service.ts`), que le panneau affiche aussi :

- la dernière **correction** du créateur, si elle existe. Elle reste valable après une nouvelle
  transcription, une modification des profils ou du détecteur : elle porte sur la timeline de
  l'original (SourceMs), qui ne change jamais. Elle n'est remplacée que par le créateur ;
- sinon la dernière **détection automatique**, **seulement si elle est à jour** : sa clé
  d'entrée (original, transcriptions, rôles des pistes, profil de jeu, profils de contenu,
  présence de vidéo, version du détecteur ; `services/api/src/content/key.ts`) doit être celle
  d'aujourd'hui. Une détection obsolète est **ignorée** : l'analyse se fait comme sans
  segmentation, jusqu'à une nouvelle détection ;
- sinon aucune.

La clé d'entrée de l'analyse contient exactement la segmentation utilisée (bornes, types,
provenance) et l'empreinte des profils de contenu ; rien quand aucune n'est utilisée.

1. **Repérage local.** Chaque case de 5 s est notée avec la pondération du format de son
   passage (`localWeights` du profil). Un rire ou une interjection pèse plus en Just Chatting
   et en Réaction. Une question suivie d'une réponse pèse plus en podcast. Le volume reste
   plafonné à 0,25 : **un pic sonore seul ne crée jamais de fenêtre**, quel que soit le seuil.
2. **Requêtes à Claude.** Un bloc de contexte est ajouté au message de chaque tranche de repérage
   et de chaque fenêtre. Il donne :
   - les formats du passage et leur provenance (confirmé par le créateur, confiance
     automatique, ou format non établi) ;
   - les critères du format.

   Il est présenté comme un **contexte, jamais une preuve** : en cas de contradiction, la
   transcription prime. Les prompts système ne changent pas (cache intact).

3. **Clé d'entrée.** La segmentation fait partie de la clé de l'analyse. Une correction produit
   donc une nouvelle préparation.

**Gaming inchangé.** Un enregistrement sans segmentation, ou dont tous les passages sont gaming
ou indéterminés, est analysé **exactement** comme avant l'étape 9 :

- même pondération ;
- mêmes requêtes ;
- même clé : une préparation existante est réutilisée.

Le gaming reste la référence historique : son profil n'a pas de pondération propre.

**Confidentialité et consentement inchangés.** La détection lit la transcription déjà produite
et l'image de l'original, en lecture seule. Elle n'envoie rien et ne modifie pas les règles
d'export audio. Le texte Discord non autorisé n'est jamais transmis, quel que soit le format.

## API

| Méthode | Route                                      | Rôle                                                                  |
| ------- | ------------------------------------------ | --------------------------------------------------------------------- |
| GET     | `/api/recordings/:id/content-types`        | Détection, correction, segmentation effective et résumé               |
| POST    | `/api/recordings/:id/content-types/detect` | Détection (job `detect_content_types`, voie `analysis`) ; `force`     |
| PUT     | `/api/recordings/:id/content-types`        | Correction `{ requestId, segments }` ; `segments: null` = automatique |
| GET     | `/api/vision-model`                        | État du modèle de reconnaissance d'image (absent, installé, en cours) |
| POST    | `/api/vision-model/install`                | Téléchargement `{ acceptDownloadBytes }` (taille exacte), job         |
| DELETE  | `/api/vision-model`                        | Suppression des fichiers du modèle                                    |

Les deux actions sur le modèle sont réservées à l'interface locale (boucle locale, `Host`,
`Origin`, `Sec-Fetch-Site`, corps JSON) : une page web quelconque ne peut ni lancer un
téléchargement ni supprimer le modèle.

La détection exige une transcription terminée (`ANALYSIS_NOT_READY` sinon). Une détection
identique (mêmes transcriptions, original, profils, reconnaissance d'image et version du
détecteur) est réutilisée.

## Profils de contenu

`profiles/content/<type>.json` (schéma `ContentProfileSchema`, `packages/shared/src/content.ts`) :

- `context` et `analysisHints` : transmis comme contexte à l'analyse ;
- `detectionCues` : expressions caractéristiques, des indices de transcription seulement ;
- `localWeights` : pondération propre au format. La somme vaut 1 et le volume est plafonné à
  0,25. Elle est absente pour le gaming, qui garde la pondération historique.

Modifier un profil change l'empreinte des détections (« à relancer ») et celle des analyses
d'enregistrements non gaming.
