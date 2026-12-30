/**
 * Resolves once `stream` has taken everything written to it before this call. A write to a pipe
 * stays buffered while the reader lags, and `process.exit` drops what is buffered.
 */
export function flushed(stream: Pick<NodeJS.WritableStream, 'write'>): Promise<void> {
  return new Promise((resolve) => stream.write('', () => resolve()))
}
