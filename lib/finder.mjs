// Runs one file search on its own thread. A search pattern from an AI can be
// endlessly slow, and here it can be stopped without freezing AI Room.
import { parentPort, workerData } from 'node:worker_threads';
import { look } from './tools.mjs';

const { name, args, project } = workerData;
look(name, args, project).then((text) => parentPort.postMessage({ text }), (e) => parentPort.postMessage({ error: e.message }));
