// Which files a load fetches: no imports, so the app can check its cache and sizes without loading the runtime.

/** The fp16 weights come in this many parts, each under the 300 MiB a file that wrangler puts into R2. */
export const GPU_PARTS = 3;

export type ModelDtype = 'q8' | 'fp16';

/** The files a load fetches, below <MODEL_ID>/: the same tokenizer for both, and the ONNX file of the dtype. */
export function modelFiles(dtype: ModelDtype): string[] {
  const onnx = dtype === 'fp16' ? ['onnx/model_fp16.onnx', ...Array.from({ length: GPU_PARTS }, (_, i) => `onnx/model_fp16.onnx_data${i ? `_${i}` : ''}`)] : ['onnx/model_quantized.onnx'];
  return ['config.json', 'tokenizer.json', 'tokenizer_config.json', ...onnx];
}
