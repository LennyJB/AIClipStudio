/**
 * Mix d'ÉCOUTE de plusieurs pistes, calculé dans le navigateur à partir des extraits WAV déjà
 * préparés par le serveur (PCM 16 bits mono, même fréquence, même plage en temps source : les
 * échantillons sont donc alignés). Sert seulement à écouter un passage dans la revue : rien n'est
 * enregistré, exporté ni envoyé. Fonctions pures, sans API audio du navigateur.
 */

export interface PcmMono {
  sampleRate: number;
  /** Échantillons dans [-1, 1]. */
  samples: Float32Array;
}

/** Lit un WAV PCM 16 bits MONO (en-tête RIFF, blocs parcourus sans supposer leur ordre). */
export function parseWavPcm16Mono(buf: ArrayBuffer): PcmMono {
  const v = new DataView(buf);
  const tag = (o: number) =>
    String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (buf.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
    throw new Error('Extrait audio illisible (WAV attendu)');
  }
  let sampleRate = 0;
  let channels = 0;
  let bits = 0;
  let format = 0;
  let o = 12;
  while (o + 8 <= buf.byteLength) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    const body = o + 8;
    if (id === 'fmt ') {
      format = v.getUint16(body, true);
      channels = v.getUint16(body + 2, true);
      sampleRate = v.getUint32(body + 4, true);
      bits = v.getUint16(body + 14, true);
    } else if (id === 'data') {
      if (format !== 1 || bits !== 16 || channels !== 1) {
        throw new Error('Extrait audio inattendu : PCM 16 bits mono attendu');
      }
      const n = Math.floor(Math.min(size, buf.byteLength - body) / 2);
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = v.getInt16(body + 2 * i, true) / 32768;
      return { sampleRate, samples };
    }
    o = body + size + (size % 2);
  }
  throw new Error('Extrait audio sans données');
}

/**
 * Somme les pistes échantillon par échantillon (longueur de la plus longue). Seule correction : si
 * la somme sature, le tout est réduit d'un même facteur (aucune piste privilégiée, aucun effet).
 */
export function mixMono(tracks: readonly PcmMono[]): PcmMono {
  if (!tracks.length) throw new Error('Aucune piste à mixer');
  const rate = tracks[0]!.sampleRate;
  if (tracks.some((t) => t.sampleRate !== rate)) {
    throw new Error('Pistes à des fréquences différentes : mix impossible');
  }
  const out = new Float32Array(Math.max(...tracks.map((t) => t.samples.length)));
  for (const t of tracks) for (let i = 0; i < t.samples.length; i++) out[i]! += t.samples[i]!;
  let peak = 0;
  for (const s of out) peak = Math.max(peak, Math.abs(s));
  if (peak > 0.99) {
    const k = 0.99 / peak;
    for (let i = 0; i < out.length; i++) out[i]! *= k;
  }
  return { sampleRate: rate, samples: out };
}

/** Encode en WAV PCM 16 bits mono (lisible par la balise `<audio>`). */
export function encodeWavPcm16Mono({ sampleRate, samples }: PcmMono): ArrayBuffer {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) =>
    [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    v.setInt16(44 + 2 * i, Math.round(s < 0 ? s * 32768 : s * 32767), true);
  }
  return buf;
}
