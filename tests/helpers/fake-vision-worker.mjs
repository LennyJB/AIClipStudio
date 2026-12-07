// Faux worker de reconnaissance d'image (tests) : même protocole que vision.py, sans modèle.
// Requête JSON en premier argument. Scénario (variable FAKE_VISION_SCENARIO) :
//   { "everyMs": 20000, "spans": [{ "untilMs": 60000, "probs": { "gaming": 0.9, ... } }, ...] }
// Une image tous les `everyMs`, avec les probabilités de la plage qui la contient.
// La commande FFmpeg reçue est vérifiée (lecture des seules images clés, sortie brute).
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function main() {
  const req = JSON.parse(process.argv[2] ?? '{}');
  if (!Array.isArray(req.ffmpegArgs) || !req.ffmpegArgs.includes('nokey')) {
    return 'commande FFmpeg inattendue';
  }
  if (!req.ffmpegArgs.includes('rawvideo')) return 'sortie brute attendue';
  if (!Array.isArray(req.prompts) || req.prompts.length === 0) return 'descriptions absentes';
  const sc = JSON.parse(process.env.FAKE_VISION_SCENARIO ?? '{"everyMs":20000,"spans":[]}');
  if (sc.fail) return sc.fail;
  let n = 0;
  const end = sc.spans.at(-1)?.untilMs ?? 0;
  for (let t = 0; t < end; t += sc.everyMs) {
    const span = sc.spans.find((s) => t < s.untilMs);
    out({ type: 'frame', tMs: t, probs: span.probs });
    out({ type: 'progress', tMs: t });
    n++;
  }
  out({ type: 'done', frames: n, provider: 'fake' });
  return null;
}

const error = main();
if (error) {
  out({ type: 'error', message: error });
  // Code de sortie posé sans `process.exit` : la sortie standard est vidée avant la fin.
  process.exitCode = 1;
}
