import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '@acs/shared';
import { PROTECTED_HEADERS } from '../clips/media-access';
import type { Services } from '../services';
import { parse } from './validation';

const ProfileParams = z.object({ id: z.string().min(1).max(64) });
const UuidParams = z.object({ id: z.uuid() });

function refusePreflight(_req: unknown, reply: FastifyReply) {
  return reply
    .status(403)
    .headers(PROTECTED_HEADERS)
    .send({ error: { code: 'FORBIDDEN', message: 'Accès refusé' } });
}

/**
 * Corps d'un téléversement : `application/octet-stream` uniquement (une page d'une autre
 * origine ne peut pas l'envoyer sans requête préliminaire, toujours refusée), lu EN FLUX.
 * L'annulation côté navigateur (onglet fermé, bouton Annuler) interrompt la réception.
 */
function uploadBody(req: FastifyRequest) {
  const type = String(req.headers['content-type'] ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase();
  if (type !== 'application/octet-stream') {
    (req.body as Readable | undefined)?.resume?.();
    throw new AppError('VALIDATION_FAILED', 'Corps attendu : application/octet-stream');
  }
  const ac = new AbortController();
  req.raw.once('close', () => {
    if (!req.raw.complete) ac.abort();
  });
  const length = Number(req.headers['content-length']);
  return {
    stream: req.body as Readable,
    length:
      req.headers['content-length'] !== undefined && Number.isFinite(length) ? length : undefined,
    signal: ac.signal,
  };
}

const FrameParams = z.object({ estimateId: z.uuid(), label: z.string().regex(/^F\d{1,2}$/u) });

/**
 * Style de montage (étape 10) : catalogue, profils (versions, brouillons, validation), vidéos
 * de référence et style appliqué à un projet. Tout est local, SAUF l'analyse visuelle (PR D) :
 * elle n'envoie quelques images à Claude qu'après estimation affichée et accord explicite
 * (`POST …/vision` avec plafond accepté et consentement), jamais d'office ni en tâche de fond.
 */
export function registerStyleRoutes(app: FastifyInstance, services: Services) {
  const { style, styleVision, editorMedia } = services;
  const access = editorMedia.access;
  // Mêmes contrôles que l'import de la bibliothèque de médias (§5.2) : bouclage, Host,
  // Origin, Sec-Fetch-Site. Aucun chemin ne vient de la requête.
  const guard = (req: FastifyRequest) => {
    access.assertLoopback(req);
    access.assertHost(req);
    access.assertMediaOrigin(req);
    access.assertFetchSite(req);
  };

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
  /** Espace occupé par les copies gérées, espace libre et plafond d'un téléversement. */
  app.get('/api/style-references/storage', async () => style.storageUsage());
  /**
   * Téléversement d'une vidéo MONTÉE (`?name=…&profileId=…`) : copiée en flux dans le stockage
   * géré ; l'original reste intact sur l'ordinateur de l'utilisateur.
   */
  app.post('/api/style-references/upload', async (req, reply) => {
    guard(req);
    const { stream, length, signal } = uploadBody(req);
    const r = await style.uploadReference(stream, req.query ?? {}, length, signal);
    return reply
      .status(r.created ? 201 : 200)
      .headers(PROTECTED_HEADERS)
      .send(r);
  });
  app.options('/api/style-references/upload', refusePreflight);
  /** Vidéo BRUTE facultative (`?name=…[&startMs=…&endMs=…]`) : associée ou remplacée. */
  app.put('/api/style-references/:id/raw', async (req, reply) => {
    guard(req);
    const { id } = parse(UuidParams, req.params);
    const { stream, length, signal } = uploadBody(req);
    return reply
      .headers(PROTECTED_HEADERS)
      .send(await style.attachRaw(id, stream, req.query ?? {}, length, signal));
  });
  /** Retire la vidéo brute ; la référence montée est conservée. */
  app.delete('/api/style-references/:id/raw', async (req, reply) => {
    guard(req);
    return reply
      .headers(PROTECTED_HEADERS)
      .send(await style.removeRaw(parse(UuidParams, req.params).id));
  });
  app.options('/api/style-references/:id/raw', refusePreflight);
  app.get('/api/style-references/:id', async (req) => ({
    reference: style.reference(parse(UuidParams, req.params).id),
  }));
  app.patch('/api/style-references/:id', async (req) => ({
    reference: style.updateReference(parse(UuidParams, req.params).id, req.body ?? {}),
  }));
  app.delete('/api/style-references/:id', async (req, reply) => {
    await style.deleteReference(parse(UuidParams, req.params).id);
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

  /* Analyse visuelle (PR D) : estimation locale, images montrées, appel payant sur accord. */
  app.post('/api/style-references/:id/vision/estimate', async (req) => {
    guard(req);
    return styleVision.estimate(parse(UuidParams, req.params).id);
  });
  app.get('/api/style-vision/:estimateId/frames/:label', async (req, reply) => {
    access.checkMediaRequest(req);
    const p = parse(FrameParams, req.params);
    const file = styleVision.frameFile(p.estimateId, p.label);
    return reply
      .headers({
        ...PROTECTED_HEADERS,
        'cache-control': 'private, no-store',
        'content-type': 'image/jpeg',
        'content-disposition': 'inline',
        'content-security-policy': "default-src 'none'; sandbox",
      })
      .send(createReadStream(file));
  });
  app.post('/api/style-references/:id/vision', async (req, reply) => {
    guard(req);
    return reply.status(202).send(styleVision.run(parse(UuidParams, req.params).id, req.body));
  });
  app.get('/api/style-references/:id/vision', async (req) => ({
    runs: styleVision.runs(parse(UuidParams, req.params).id),
    totalSpentUsd: styleVision.totalSpentUsd(),
  }));

  app.get('/api/clip-projects/:id/style', async (req) =>
    style.projectStyle(parse(UuidParams, req.params).id),
  );
}
