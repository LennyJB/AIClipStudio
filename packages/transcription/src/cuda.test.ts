import { describe, expect, it } from 'vitest';
import { explainCudaFailure } from './cuda';

describe('explainCudaFailure', () => {
  it('reconnaît la DLL cuBLAS absente (cas constaté sous Windows) et donne la correction', () => {
    const e = explainCudaFailure(
      'RuntimeError: Library cublas64_12.dll is not found or cannot be loaded',
    );
    expect(e.kind).toBe('missing_libraries');
    expect(e.libraries).toEqual(['cublas64_12.dll']);
    expect(e.fix).toContain('requirements-gpu.txt');
  });

  it('reconnaît cuDNN absent à l’inférence', () => {
    const e = explainCudaFailure('Could not load library cudnn_ops64_9.dll. Error code 126');
    expect(e.kind).toBe('missing_libraries');
    expect(e.libraries).toEqual(['cudnn_ops64_9.dll']);
  });

  it('distingue la mémoire GPU insuffisante', () => {
    expect(explainCudaFailure('RuntimeError: CUDA failed with error out of memory').kind).toBe(
      'out_of_memory',
    );
  });

  it('distingue un GPU non pris en charge par CTranslate2', () => {
    expect(
      explainCudaFailure('CUDA failed with error no kernel image is available for execution').kind,
    ).toBe('unsupported_gpu');
  });

  it('distingue l’absence de GPU', () => {
    expect(
      explainCudaFailure('CUDA failed with error no CUDA-capable device is detected').kind,
    ).toBe('no_device');
  });

  it('ne prétend jamais connaître une cause inconnue', () => {
    const e = explainCudaFailure('RuntimeError: quelque chose d’autre');
    expect(e.kind).toBe('unknown');
    expect(e.libraries).toEqual([]);
  });
});
