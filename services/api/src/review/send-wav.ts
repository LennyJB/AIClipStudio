import { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { decideRange, rangeHeaders } from './http-range';
import type { OpenedFile } from './servable-file';

/**
 * Envoie un extrait WAV déjà ouvert et vérifié (`openServableFile`), avec requêtes partielles
 * (Range). HEAD : mêmes en-têtes, sans corps. Jamais mis en cache par le navigateur.
 */
export async function sendWav(req: FastifyRequest, reply: FastifyReply, file: OpenedFile) {
  const { handle, size } = file;
  const header = (n: string) => {
    const v = req.headers[n];
    return Array.isArray(v) ? v[0] : v;
  };
  const decision = decideRange(header('range'), size, header('if-range'));
  reply.headers({
    'content-type': 'audio/wav',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-disposition': 'inline',
    ...rangeHeaders(decision, size),
  });
  const status = decision.kind === 'unsatisfiable' ? 416 : decision.kind === 'partial' ? 206 : 200;
  if (decision.kind === 'unsatisfiable' || req.method === 'HEAD' || size === 0) {
    await handle.close();
    // Un flux vide conserve le Content-Length annoncé (taille réelle pour HEAD).
    return reply.status(status).send(Readable.from([]));
  }
  const stream =
    decision.kind === 'partial'
      ? handle.createReadStream({ start: decision.start, end: decision.end })
      : handle.createReadStream();
  return reply.status(status).send(stream);
}
