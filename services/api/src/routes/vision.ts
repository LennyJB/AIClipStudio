import type { FastifyInstance } from 'fastify';
import type { Services } from '../services';

/**
 * Modèle de reconnaissance d'image (CLIP local, types de contenu v3) :
 *
 *  - `GET    /api/vision-model`          état (absent, installé, téléchargement en cours) ;
 *  - `POST   /api/vision-model/install`  téléchargement unique, `{ acceptDownloadBytes }` = taille
 *                                         exacte affichée au créateur ;
 *  - `DELETE /api/vision-model`          suppression des fichiers du modèle.
 *
 * Les deux actions sont réservées à l'interface locale (mêmes contrôles qu'une demande de jeton :
 * bouclage, `Host`, `Origin`, `Sec-Fetch-Site`, corps JSON) : une page web quelconque ne peut
 * ni déclencher un téléchargement ni supprimer le modèle.
 */
export function registerVisionRoutes(app: FastifyInstance, services: Services) {
  const { vision, editorMedia } = services;

  app.get('/api/vision-model', async () => vision.status());

  app.post('/api/vision-model/install', async (req, reply) => {
    editorMedia.access.checkTokenRequest(req);
    const status = await vision.requestInstall(req.body ?? {});
    return reply.status(status.state === 'installed' ? 200 : 202).send(status);
  });

  app.delete('/api/vision-model', async (req) => {
    editorMedia.access.checkTokenRequest(req);
    return vision.remove();
  });
}
