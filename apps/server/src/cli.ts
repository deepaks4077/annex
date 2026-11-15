#!/usr/bin/env bun
/** Shared release/dev entry point: alexagent [open [--print]]. */
import { loadConfig } from './config.ts';
import { AlreadyRunning } from './lock.ts';
import { openAlexAgent } from './cli/open.ts';

const args = process.argv.slice(2);
try {
  if (args[0] === 'open') await openAlexAgent(loadConfig(), args.includes('--print'));
  else if (args.length) throw new Error('Usage: alexagent [open [--print]]');
  else {
    try {
      await import('./main.ts');
    } catch (error) {
      if (!(error instanceof AlreadyRunning)) throw error;
      try {
        await openAlexAgent(loadConfig(), process.env.ALEXAGENT_OPEN_PRINT === '1');
      } catch {
        throw new Error(
          `${error.message}. It may still be starting or shutting down. Wait a moment, then run bun run start again.`,
        );
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not open Annex.');
  process.exitCode = 1;
}
