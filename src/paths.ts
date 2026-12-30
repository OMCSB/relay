import os from 'node:os';
import path from 'node:path';

export function userHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME || os.homedir();
}

export function relayHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.RELAY_HOME || path.join(userHome(env), '.relay');
}
