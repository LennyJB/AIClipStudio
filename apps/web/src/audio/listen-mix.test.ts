import { describe, expect, it } from 'vitest';
import { encodeWavPcm16Mono, mixMono, parseWavPcm16Mono } from './listen-mix';

const pcm = (values: number[], sampleRate = 48_000) => ({
  sampleRate,
  samples: Float32Array.from(values),
});

describe('mix d’écoute', () => {
  it('WAV : encodage puis lecture à l’identique (précision 16 bits)', () => {
    const src = pcm([0, 0.5, -0.5, 0.25, -1, 0.999]);
    const back = parseWavPcm16Mono(encodeWavPcm16Mono(src));
    expect(back.sampleRate).toBe(48_000);
    expect(back.samples.length).toBe(6);
    back.samples.forEach((s, i) => expect(s).toBeCloseTo(src.samples[i]!, 3));
  });

  it('lit un WAV avec un bloc supplémentaire avant les données (ex. LIST de FFmpeg)', () => {
    const plain = new Uint8Array(encodeWavPcm16Mono(pcm([0.5, -0.5])));
    const list = new Uint8Array(
      [...'LIST'].map((c) => c.charCodeAt(0)).concat([4, 0, 0, 0, 1, 2, 3, 4]),
    );
    const withList = new Uint8Array(plain.length + list.length);
    withList.set(plain.subarray(0, 36));
    withList.set(list, 36);
    withList.set(plain.subarray(36), 36 + list.length);
    const back = parseWavPcm16Mono(withList.buffer);
    expect(back.samples[0]).toBeCloseTo(0.5, 3);
    expect(back.samples[1]).toBeCloseTo(-0.5, 3);
  });

  it('refuse ce qui n’est pas un WAV PCM 16 bits mono', () => {
    expect(() => parseWavPcm16Mono(new ArrayBuffer(8))).toThrow(/WAV attendu/);
    const stereo = new Uint8Array(encodeWavPcm16Mono(pcm([0, 0])));
    new DataView(stereo.buffer).setUint16(22, 2, true);
    expect(() => parseWavPcm16Mono(stereo.buffer)).toThrow(/mono attendu/);
  });

  it('somme alignée, longueur de la plus longue piste, sans modifier un mix qui ne sature pas', () => {
    const m = mixMono([pcm([0.1, 0.2, 0.3]), pcm([0.1, -0.2])]);
    expect([...m.samples].map((s) => +s.toFixed(5))).toEqual([0.2, 0, 0.3]);
  });

  it('saturation : toutes les pistes réduites d’un même facteur, jamais d’écrêtage', () => {
    const m = mixMono([pcm([0.9, 0.45]), pcm([0.9, 0.45])]);
    expect(Math.max(...m.samples)).toBeCloseTo(0.99, 5);
    // Rapport conservé entre les échantillons : aucune déformation.
    expect(m.samples[1]! / m.samples[0]!).toBeCloseTo(0.5, 5);
  });

  it('refuse des fréquences différentes ou une liste vide', () => {
    expect(() => mixMono([pcm([0], 48_000), pcm([0], 16_000)])).toThrow(/fréquences/);
    expect(() => mixMono([])).toThrow(/Aucune piste/);
  });
});
