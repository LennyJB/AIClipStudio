/**
 * Images pour la reconnaissance d'image locale (CLIP, détection des types de contenu v3).
 *
 * Commande FFmpeg construite ICI (et testée) puis exécutée par le worker Python, sans shell :
 *  - seules les images clés sont décodées (`-skip_frame nokey`, comme l'activité visuelle) :
 *    un enregistrement de plusieurs heures est parcouru sans tout décoder ;
 *  - au plus une image toutes les `intervalSec` secondes (`select`) ;
 *  - image ENTIÈRE réduite dans 224×224 avec bandes noires (aucun recadrage : une facecam ou un
 *    chat dans un coin restent visibles), en RGB brut sur la sortie standard ;
 *  - `showinfo` donne l'instant source (pts_time) de chaque image sur la sortie d'erreur.
 *
 * Lecture seule de l'original ; aucune image n'est écrite sur le disque.
 */

/** Côté des images transmises au modèle (entrée de CLIP ViT-B/32). */
export const VISION_FRAME_SIZE = 224;

export function visionFrameArgs(file: string, intervalSec: number): string[] {
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
    throw new RangeError('intervalSec doit être positif');
  }
  const s = VISION_FRAME_SIZE;
  return [
    '-nostdin',
    '-hide_banner',
    '-nostats',
    // `info` : niveau auquel `showinfo` écrit les instants des images.
    '-v',
    'info',
    '-skip_frame',
    'nokey',
    '-i',
    file,
    '-map',
    '0:v:0',
    '-an',
    '-sn',
    '-dn',
    '-vf',
    [
      `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${intervalSec})'`,
      `scale=${s}:${s}:force_original_aspect_ratio=decrease:flags=bicubic`,
      `pad=${s}:${s}:(ow-iw)/2:(oh-ih)/2:color=black`,
      'format=rgb24',
      'showinfo',
    ].join(','),
    '-fps_mode',
    'vfr',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    '-',
  ];
}
