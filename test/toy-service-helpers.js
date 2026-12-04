import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createToyService } from '../toy-service/server.js';

// Runs the real toy service on a random local port, with its log file in a fresh temp dir.
export async function startToyService() {
  const dir = await mkdtemp(join(tmpdir(), 'toy-service-'));
  const logPath = join(dir, 'service.log');
  const server = createToyService({ logPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    logPath,
    readLogFile: () => readFile(logPath, 'utf8'),
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
