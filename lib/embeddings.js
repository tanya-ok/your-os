import { ApiError } from './config.js';
import { readBoundedJSON } from './local-http.js';

const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9_.:/+-]{0,119}$/;
const RESPONSE_BYTES = 8 * 1024 * 1024;
const TIMEOUT = 45 * 1000;
const BATCH = 16;
const MIN_DIMENSIONS = 8;
const MAX_DIMENSIONS = 4096;

/** Accept only a literal loopback host and the exact embeddings path, like the chat endpoint. */
export function embeddingEndpoint(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(
    /^(https?):\/\/(localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?\/v1\/embeddings$/
  );
  if (!match || (match[3] && (+match[3] < 1 || +match[3] > 65535))) return null;
  return value;
}

export function embeddingModel(value) {
  return typeof value === 'string' && MODEL.test(value) && !/cloud/i.test(value) ? value : '';
}

function unit(values, dimensions) {
  if (!Array.isArray(values) || values.length !== dimensions)
    throw new ApiError('Local embedding server returned an invalid vector', 502);
  const vector = new Float32Array(dimensions);
  let norm = 0;
  for (let index = 0; index < dimensions; index++) {
    const value = values[index];
    if (typeof value !== 'number' || !Number.isFinite(value))
      throw new ApiError('Local embedding server returned an invalid vector', 502);
    vector[index] = value;
    norm += value * value;
  }
  norm = Math.sqrt(norm);
  if (!norm) throw new ApiError('Local embedding server returned an invalid vector', 502);
  for (let index = 0; index < dimensions; index++) vector[index] /= norm;
  return vector;
}

/**
 * Optional local embedding client. Returns null unless both the endpoint and the model are
 * configured, so semantic retrieval stays off by default.
 */
export function createEmbedder({ env = process.env, fetchImpl = fetch } = {}) {
  const endpoint = embeddingEndpoint(env.PERSONAL_OS_EMBEDDING_URL);
  const model = embeddingModel(env.PERSONAL_OS_EMBEDDING_MODEL);
  if (!endpoint || !model) return null;

  async function request(input) {
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new ApiError('Local embedding request timed out', 504));
        }, TIMEOUT);
      });
      const result = await Promise.race([
        (async () => {
          const response = await fetchImpl(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ model, input, encoding_format: 'float' }),
            signal: controller.signal,
            redirect: 'error',
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new ApiError(
              'Local embedding server rejected the request; check that it is running and the model is installed',
              502
            );
          }
          return await readBoundedJSON(response, controller.signal, RESPONSE_BYTES);
        })(),
        timeout,
      ]);
      if (!Array.isArray(result?.data) || result.data.length !== input.length)
        throw new ApiError('Local embedding server returned an invalid response', 502);
      // The API allows any order; the index field is authoritative.
      const ordered = new Array(input.length);
      for (const [position, item] of result.data.entries()) {
        const index = Number.isInteger(item?.index) ? item.index : position;
        if (index < 0 || index >= input.length || ordered[index])
          throw new ApiError('Local embedding server returned an invalid response', 502);
        ordered[index] = item.embedding;
      }
      return ordered;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(
        'Local embedding request failed; check that the embedding server is running',
        502
      );
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  /** Embed texts in order. Vectors are L2-normalized so a dot product is cosine similarity. */
  async function embed(texts) {
    if (!Array.isArray(texts) || texts.some((text) => typeof text !== 'string' || !text.trim()))
      throw new ApiError('Invalid embedding input');
    const vectors = [];
    let dimensions = 0;
    for (let offset = 0; offset < texts.length; offset += BATCH) {
      for (const values of await request(texts.slice(offset, offset + BATCH))) {
        if (!dimensions) {
          dimensions = Array.isArray(values) ? values.length : 0;
          if (dimensions < MIN_DIMENSIONS || dimensions > MAX_DIMENSIONS)
            throw new ApiError('Local embedding server returned an invalid vector', 502);
        }
        vectors.push(unit(values, dimensions));
      }
    }
    return vectors;
  }

  return { endpoint, model, embed };
}
