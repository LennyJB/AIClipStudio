import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { contentDisposition } from '../clips/naming';
import type { Services } from '../services';
import { sendFile } from './clips';
import { parse } from './validation';

const IdParams = z.object({ id: z.string().min(1).max(100) });
const JobParams = z.object({ id: z.uuid() });

/**
 * Export brut (MP4 au format d'origine, vidéo copiée, une piste son mixée) d'une proposition
 * acceptée, pour un montage fait ailleurs.
 */
export function registerRawExportRoutes(app: FastifyInstance, services: Services) {
  const { rawExports } = services;

  /** 202 : export lancé ; 200 : même export déjà fait ou en cours (réutilisé). */
  app.post('/api/proposals/:id/raw-export', async (req, reply) => {
    const { id } = parse(IdParams, req.params);
    const r = await rawExports.request(id, req.body ?? {});
    return reply.status(r.reused ? 200 : 202).send(r);
  });

  app.get('/api/proposals/:id/raw-exports', async (req) => {
    const { id } = parse(IdParams, req.params);
    return { exports: rawExports.list(id) };
  });

  app.get('/api/raw-exports/:id/download', async (req, reply) => {
    const { id } = parse(JobParams, req.params);
    const f = await rawExports.open(id);
    return sendFile(req, reply, f, {
      'content-type': 'video/mp4',
      'content-disposition': contentDisposition(f.fileName),
    });
  });
}
