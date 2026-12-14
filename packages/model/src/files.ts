// Which files a load fetches: no imports, so the app can check its cache and sizes without loading the runtime.

export const MODEL_ID = 'bardsai/eu-pii-anonimization-multilang-v3';

/** The graphics card's file before its dtype suffix: fp16 with the word table in 8 bit (scripts/make-gpu-model.py).
 * A new name for each new build, so a browser never joins parts of an older one from its cache. */
export const GPU_FILE = 'model_w8';
/** Its weights come in this many parts, each under the 300 MiB a file that wrangler puts into R2. */
export const GPU_PARTS = 2;

export type ModelDtype = 'q8' | 'fp16';

/** The files a load fetches, below <MODEL_ID>/: the same tokenizer for both, and the ONNX file of the dtype. */
export function modelFiles(dtype: ModelDtype): string[] {
  const gpu = `onnx/${GPU_FILE}_fp16.onnx`;
  const onnx = dtype === 'fp16' ? [gpu, ...Array.from({ length: GPU_PARTS }, (_, i) => `${gpu}_data${i ? `_${i}` : ''}`)] : ['onnx/model_quantized.onnx'];
  return ['config.json', 'tokenizer.json', 'tokenizer_config.json', ...onnx];
}

/** Size and SHA-256 of every file either dtype loads. scripts/model.ts downloads and uploads exactly these; a new
 * build of the graphics card's model changes GPU_FILE and its lines here together. */
export const MODEL_FILES: Record<string, { size: number; sha256: string }> = {
  'config.json': { size: 6415, sha256: '9f34718817db63125b1dcd85b0b6923381ea7c443802675e81dd163d1f12b06c' },
  'tokenizer.json': { size: 34363188, sha256: '609d8f4c067cd3950f88594c5a802616cea245823836ef5848ee4fc40aab5b6f' },
  'tokenizer_config.json': { size: 573, sha256: '02055b886266b1a475bc324da83e273fe96e4974002f9d970f26e94aa73e5885' },
  'onnx/model_quantized.onnx': { size: 308593401, sha256: '762c851fd948915cc40c5b226f0c8d19dd3a48064a171368fbc56ba97a8d1ce5' },
  'onnx/model_w8_fp16.onnx': { size: 674692, sha256: '1d4afbaeb6e1f048ba5b5e81df519763523f732187a229dc6bd59b43f9de67f2' },
  'onnx/model_w8_fp16.onnx_data': { size: 267379712, sha256: 'e98a64bd4f4fc7105fd8e85f97eecb73c0ccf95cd403ef7f5431a618eb72f506' },
  'onnx/model_w8_fp16.onnx_data_1': { size: 151770624, sha256: 'b3ad029f9888f500bc612c6791aa630a1f280335b57b08d27d0dfa6d3a2c1fa1' },
};
