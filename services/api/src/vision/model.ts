/**
 * Modèle de reconnaissance d'image LOCAL (détection des types de contenu, détecteur v3).
 *
 * CLIP ViT-B/32 (OpenAI, licence MIT), export ONNX de Xenova, à une RÉVISION FIGÉE : chaque
 * fichier a sa taille et son empreinte SHA-256, vérifiées au téléchargement (un fichier modifié
 * sur le serveur est refusé). Encodeurs d'image et de texte en pleine précision (choix du
 * créateur : ≈ 610 Mo).
 */
import { stableHash } from '@acs/editorial';
import type { ContentType } from '@acs/shared';

export interface ModelFile {
  /** Nom du fichier dans le dossier du modèle. */
  name: string;
  /** Chemin dans le dépôt Hugging Face. */
  path: string;
  size: number;
  sha256: string;
}

export interface VisionModelManifest {
  id: string;
  name: string;
  license: string;
  repo: string;
  revision: string;
  files: ModelFile[];
}

export const CLIP_MODEL: VisionModelManifest = {
  id: 'clip-vit-base-patch32',
  name: 'CLIP ViT-B/32 (OpenAI)',
  license: 'MIT',
  repo: 'Xenova/clip-vit-base-patch32',
  revision: '6b7c523703ae26e39be4b03774966f8571c7f523',
  files: [
    {
      name: 'vision_model.onnx',
      path: 'onnx/vision_model.onnx',
      size: 351_685_709,
      sha256: 'fd6e1402a588279d1723c7534d4bcba5bc0b14b47dfab0e46f8c47b8270d7d40',
    },
    {
      name: 'text_model.onnx',
      path: 'onnx/text_model.onnx',
      size: 254_058_553,
      sha256: '3f6571f5bad13a97c469c1622e1cfc4d9aef78b79fdbfcff804ca357bfada8cc',
    },
    {
      name: 'tokenizer.json',
      path: 'tokenizer.json',
      size: 2_224_119,
      sha256: 'f7f3b7af117d467b58374797691a6438d3e6b9e9cef800dfd5dced7f697a90cd',
    },
  ],
};

export const totalBytes = (m: VisionModelManifest) => m.files.reduce((a, f) => a + f.size, 0);

export const fileUrl = (baseUrl: string, m: VisionModelManifest, f: ModelFile) =>
  `${baseUrl}/${m.repo}/resolve/${m.revision}/${f.path}`;

/** Étiquette d'une description : un type de contenu, ou `none` (écran d'attente, noir…). */
export type VisionLabel = ContentType | 'none';

/**
 * Descriptions comparées à chaque image (classification « zero-shot »). Plusieurs descriptions
 * par type : leurs probabilités s'additionnent. `none` absorbe les images sans contenu (écran
 * noir, « je reviens », écran de démarrage) pour qu'elles ne soient attribuées à aucun format.
 * En anglais : langue d'entraînement de CLIP.
 */
export const VISION_PROMPTS: readonly { label: VisionLabel; text: string }[] = [
  { label: 'gaming', text: 'a screenshot of a video game' },
  { label: 'gaming', text: 'gameplay footage of a video game with a HUD' },
  { label: 'gaming', text: 'a live stream of a video game with a small webcam overlay' },
  { label: 'just_chatting', text: 'a streamer talking to the camera in their room' },
  { label: 'just_chatting', text: 'a close-up webcam view of a person talking' },
  { label: 'just_chatting', text: 'a webcam view of a person in their room with a chat overlay' },
  // Réaction : l'ÉCRAN montre une vidéo (lecteur, navigateur) ; une simple webcam n'en est pas une.
  { label: 'reaction', text: 'a web browser showing a video being watched' },
  {
    label: 'reaction',
    text: 'a YouTube video player filling the screen with a small webcam in the corner',
  },
  { label: 'podcast', text: 'a podcast recording with people and microphones' },
  { label: 'podcast', text: 'two people talking at a table with microphones' },
  { label: 'irl', text: 'an outdoor street scene filmed with a phone' },
  { label: 'irl', text: 'a person walking outside filming with a camera' },
  { label: 'none', text: 'a black screen' },
  { label: 'none', text: 'a screen with text saying starting soon or be right back' },
];

/**
 * Identité de la reconnaissance d'image (clé d'entrée d'une détection) : modèle, révision,
 * descriptions et intervalle. Toute modification périme les détections existantes.
 */
export function visionIdentity(m: VisionModelManifest, intervalSec: number) {
  return stableHash({ id: m.id, rev: m.revision, prompts: VISION_PROMPTS, intervalSec });
}
