// Which files a load fetches: no imports, so the app can check its cache and sizes without loading the runtime.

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
