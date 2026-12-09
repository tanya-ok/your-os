import { ApiError } from './config.js';

/** Read a JSON body from a local model server without trusting its declared or actual size. */
export async function readBoundedJSON(response, signal, limit) {
  const length = response.headers?.get('content-length');
  if (length && Number(length) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new ApiError('Provider response is too large', 502);
  }
  if (!response.body?.getReader) throw new ApiError('Provider returned an invalid response', 502);
  const reader = response.body.getReader();
  const cancel = () => {
    reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new ApiError('Provider response is too large', 502);
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof ApiError) throw error;
    throw new ApiError('Provider returned an invalid response', 502);
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}
