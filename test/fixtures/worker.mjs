// Fault-injection worker: argv <repoRoot> <mode>
// Writes its journal intent (fsync'd via Journal) BEFORE the ready marker,
// so a parent that sees the marker knows the intent is durable, then hangs
// until the parent SIGKILLs it (simulating a hard crash / power loss).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Journal } from '../../dist/journal.js';

const [repoRoot, mode] = process.argv.slice(2);
if (!repoRoot || !mode) {
  console.error('usage: worker.mjs <repoRoot> <mode>');
  process.exit(0); // tolerate runners that collect fixtures/ files bare
}

const journal = new Journal(path.join(repoRoot, '.agentresilience'));
journal.load();

if (mode === 'kill-after-intent') {
  journal.beginOp({
    taskId: 'task-worker', sessionId: 'sess-worker',
    opClass: 'C', intent: 'external-write', idempotencyKey: 'k1',
  });
  fs.writeFileSync(path.join(repoRoot, '.worker-ready'), 'ready\n');
} else if (mode === 'kill-after-write-before-result') {
  journal.beginOp({
    taskId: 'task-worker', sessionId: 'sess-worker',
    opClass: 'A', intent: 'write-work',
  });
  fs.writeFileSync(path.join(repoRoot, 'work.txt'), 'partial');
  fs.writeFileSync(path.join(repoRoot, '.worker-ready2'), 'ready\n');
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}

journal.close();
setInterval(() => {}, 1000); // hang until SIGKILL
