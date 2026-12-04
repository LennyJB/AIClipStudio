/**
 * Explication d'un échec CUDA à partir du message BRUT (CTranslate2, cuBLAS, cuDNN, pilote).
 * Le message d'origine est toujours conservé à côté : l'explication n'est qu'une aide, jamais
 * une reformulation qui masquerait l'erreur réelle.
 */
export type CudaFailureKind =
  | 'missing_libraries'
  | 'unsupported_gpu'
  | 'out_of_memory'
  | 'no_device'
  | 'driver'
  | 'worker_crash'
  | 'unknown';

export interface CudaFailureExplanation {
  kind: CudaFailureKind;
  /** Cause lisible, en français. */
  summary: string;
  /** Action concrète pour corriger, si elle est connue. */
  fix: string | null;
  /** Bibliothèques nommées dans le message (ex. cublas64_12.dll). */
  libraries: string[];
}

const GPU_REQUIREMENTS = 'packages/transcription/python/requirements-gpu.txt';

const RULES: readonly {
  kind: CudaFailureKind;
  test: RegExp;
  summary: string;
  fix: string | null;
}[] = [
  {
    kind: 'missing_libraries',
    test: /(cublas|cublaslt|cudnn|cudart|nvrtc)[\w.]*\s*(\.dll|\.so)?[^\n]*(not found|cannot be loaded|could not load|introuvable|unable to load|no such file)|could not load library|cannot open shared object/i,
    summary:
      'Bibliothèques NVIDIA (cuBLAS / cuDNN) introuvables pour le Python de la transcription : le GPU est visible, mais aucun calcul ne peut y être lancé.',
    fix: `Installer les bibliothèques NVIDIA dans le venv : .venv\\Scripts\\python.exe -m pip install -r ${GPU_REQUIREMENTS}, puis npm run doctor -- --gpu`,
  },
  {
    kind: 'unsupported_gpu',
    test: /no kernel image|unsupported gpu|compute capability|sm_\d+ is not compatible/i,
    summary:
      'Cette version de CTranslate2 ne contient pas de code pour ce GPU (architecture trop récente ou trop ancienne).',
    fix: 'Mettre à jour faster-whisper / ctranslate2 dans le venv, puis npm run doctor -- --gpu',
  },
  {
    kind: 'out_of_memory',
    test: /out of memory|cudaErrorMemoryAllocation|CUBLAS_STATUS_ALLOC_FAILED/i,
    summary: 'Mémoire GPU (VRAM) insuffisante pour ce modèle et ces réglages.',
    fix: 'Fermer les applications qui utilisent le GPU, réduire WHISPER_BATCH_SIZE ou utiliser WHISPER_COMPUTE_TYPE=int8_float16',
  },
  {
    kind: 'no_device',
    test: /no CUDA-capable device|cuda device count is 0|CUDA driver version is insufficient/i,
    summary: 'Aucun GPU CUDA utilisable n’est visible depuis le worker.',
    fix: 'Vérifier le pilote NVIDIA (nvidia-smi), puis npm run doctor -- --gpu',
  },
  {
    kind: 'driver',
    test: /driver|cudaErrorInsufficientDriver/i,
    summary: 'Pilote NVIDIA absent, trop ancien ou en erreur.',
    fix: 'Mettre à jour le pilote NVIDIA, puis npm run doctor -- --gpu',
  },
  {
    kind: 'worker_crash',
    test: /Arrêt du worker/i,
    summary: 'Le worker Python s’est arrêté brutalement pendant l’utilisation de CUDA.',
    fix: 'Consulter le détail ci-dessous et lancer npm run doctor -- --gpu',
  },
];

export function explainCudaFailure(raw: string): CudaFailureExplanation {
  const libraries = [
    ...new Set(
      [
        ...raw.matchAll(
          /\b((?:lib)?(?:cublas|cublasLt|cudnn\w*|cudart|nvrtc)[\w.]*?\.(?:dll|so(?:\.\d+)*))/gi,
        ),
      ].map((m) => m[1]!),
    ),
  ];
  for (const r of RULES) {
    if (r.test.test(raw)) return { kind: r.kind, summary: r.summary, fix: r.fix, libraries };
  }
  return {
    kind: 'unknown',
    summary: 'Échec CUDA non identifié : voir le message d’origine.',
    fix: 'Lancer npm run doctor -- --gpu pour un diagnostic complet',
    libraries,
  };
}
