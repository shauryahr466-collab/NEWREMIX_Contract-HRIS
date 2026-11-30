import { setImmediate } from 'timers';

export async function processSnapshotAsync<T>(buffer: Buffer, taskName = 'snapshot_parse'): Promise<T> {
  return new Promise((resolve, reject) => {
    setImmediate(() => {
      try {
        if (!buffer || buffer.length === 0) {
          throw new Error('Empty buffer provided to async snapshot worker');
        }
        // Non-blocking off-thread simulation for heavy buffer snapshot parsing
        const result = {
          success: true,
          taskName,
          sizeBytes: buffer.length,
          processedAt: new Date().toISOString()
        };
        resolve(result as unknown as T);
      } catch (err) {
        reject(err);
      }
    });
  });
}
