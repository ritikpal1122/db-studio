#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Engine } from '@db-studio/engine';
import { createServer } from './server.js';

const engine = new Engine();
const server = createServer(engine);
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 3_000).unref();
  void engine.closeAll().finally(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.stdin.on('close', stop);
await server.connect(new StdioServerTransport());
