import { createReadStream } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PROTECTED_HEADERS } from '../clips/media-access';
import { fileNameOf, filterPickedPaths, REFERENCE_EXTENSIONS } from '../recordings/file-picker';
import type { Services } from '../services';
import { parse } from './validation';

const ProfileParams = z.object({ id: z.string().min(1).max(64) });
const UuidParams = z.object({ id: z.uuid() });
const PickBody = z.object({ purpose: z.enum(['edited', 'raw']).default('edited') }).strict();

/**
 * Style de montage (étape 10) : catalogue, profils (versions, brouillons, validation), vidéos
 * de référence et style appliqué à un projet. Tout est local : aucune route n'appelle un service
 * externe ni ne transmet de vidéo.
 */
export function registerStyleRoutes(app: FastifyInstance, services: Services) {
  const { style, filePicker, editorMedia } = services;
  const access = editorMedia.access;

  app.get('/api/style/catalog', async () => style.catalog());

  app.get('/api/style-profiles', async () => ({ profiles: style.listProfiles() }));
  app.post('/api/style-profiles', async (req, reply) =>
    reply.status(201).send(await style.createProfile(req.body ?? {})),
  );
  app.get('/api/style-profiles/:id', async (req) =>
    style.profile(parse(ProfileParams, req.params).id),
  );
  app.patch('/api/style-profiles/:id', async (req) =>
    style.updateProfile(parse(ProfileParams, req.params).id, req.body ?? {}),
  );
  /** Apprend un BROUILLON (références associées + décisions dans l'éditeur). */
  app.post('/api/style-profiles/:id/learn', async (req) =>
    style.learn(parse(ProfileParams, req.params).id, req.body ?? {}),
  );
  /** Modification manuelle : nouvelle version (brouillon). */
  app.put('/api/style-profiles/:id/draft', async (req) =>
    style.editDraft(parse(ProfileParams, req.params).id, req.body ?? {}),
  );
  /** Validation explicite d'une version : seule une version validée est appliquée. */
  app.post('/api/style-profiles/:id/validate', async (req) =>
    style.validate(parse(ProfileParams, req.params).id, req.body ?? {}),
  );

  /** Refus explicite du brouillon en attente (jamais appliqué, jamais repris). */
  app.post('/api/style-profiles/:id/reject', async (req) =>
    style.reject(parse(ProfileParams, req.params).id, req.body ?? {}),
  );

  app.get('/api/style-references', async () => ({ references: style.listReferences() }));
  /**
   * Fenêtre NATIVE de sélection (mêmes protections que l'import d'enregistrements) : vidéos
   * montées en MP4/MOV/M4V, ou vidéo brute d'une paire (tous les formats pris en charge).
   * Les fichiers restent référencés, jamais copiés.
   */
  app.post('/api/style-references/pick-files', async (req) => {
    access.checkTokenRequest(req);
    const { purpose } = parse(PickBody, req.body ?? {});
    const picked = await filePicker.pickVideos(purpose === 'edited' ? 'references' : 'recordings');
    const { accepted, rejected } =
      purpose === 'edited'
        ? filterPickedPaths(picked, REFERENCE_EXTENSIONS)
        : filterPickedPaths(picked);
    return {
      cancelled: picked.length === 0,
      files: accepted.map((p) => ({ path: p, fileName: fileNameOf(p) })),
      rejected,
    };
  });
  app.post('/api/style-references', async (req, reply) => {
    const r = await style.importReference(req.body ?? {});
    return reply.status(r.created ? 201 : 200).send(r);
  });
  app.get('/api/style-references/:id', async (req) => ({
    reference: style.reference(parse(UuidParams, req.params).id),
  }));
  app.patch('/api/style-references/:id', async (req) => ({
    reference: style.updateReference(parse(UuidParams, req.params).id, req.body ?? {}),
  }));
  app.delete('/api/style-references/:id', async (req, reply) => {
    style.deleteReference(parse(UuidParams, req.params).id);
    return reply.status(204).send();
  });
  /** Miniature (JPEG local, mêmes protections que les médias de l'éditeur). */
  app.get('/api/style-references/:id/thumbnail', async (req, reply) => {
    access.checkMediaRequest(req);
    const file = await style.thumbnail(parse(UuidParams, req.params).id);
    return reply
      .headers({
        ...PROTECTED_HEADERS,
        'cache-control': 'private, max-age=3600',
        'content-type': 'image/jpeg',
        'content-disposition': 'inline',
        'content-security-policy': "default-src 'none'; sandbox",
      })
      .send(createReadStream(file));
  });
  app.post('/api/style-references/:id/analyze', async (req, reply) =>
    reply.status(202).send(style.analyzeReference(parse(UuidParams, req.params).id)),
  );

  app.get('/api/clip-projects/:id/style', async (req) =>
    style.projectStyle(parse(UuidParams, req.params).id),
  );
}
