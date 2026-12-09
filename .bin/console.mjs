import builtinConsole, { Console } from 'node:console';
import { syncBuiltinESMExports } from 'node:module';

/** Reserve stdout for CLI JSON or MCP frames, including named node:console imports. */
export function redirectConsole() {
  const redirected = new Console({ stdout: process.stderr, stderr: process.stderr });
  for (const name of Object.keys(redirected)) {
    if (name !== 'Console' && !name.startsWith('_') && typeof redirected[name] === 'function') {
      builtinConsole[name] = redirected[name].bind(redirected);
    }
  }
  globalThis.console = builtinConsole;
  syncBuiltinESMExports();
}
