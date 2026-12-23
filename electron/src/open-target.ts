import { spawn } from 'node:child_process';
import { tr } from './messages.ts';

// Electron отдаёт открывающей программе окружение самого приложения, поэтому при слое управляемого окружения (право `env.layer`) открывает системная программа с ним.
const OPENERS: Partial<Record<NodeJS.Platform, string>> = { linux: 'xdg-open', darwin: 'open' };
/** Быстрый ненулевой выход открывателя - отказ, долгий - открыто. */
const EXIT_WAIT_MS = 1500;

export interface OpenOptions {
  readonly platform?: NodeJS.Platform;
  readonly opener?: string;
  readonly exitWaitMs?: number;
}

/** Открыть адрес или путь; ответ `''` - открыто, иначе причина отказа. Без `env`, без открывателя на платформе и когда его нет на диске - `fallback`. */
export async function openTarget(target: string, env: Readonly<Record<string, string>> | undefined, fallback: (target: string) => Promise<string>, options: OpenOptions = {}): Promise<string> {
  const opener = options.opener ?? OPENERS[options.platform ?? process.platform];
  if (env === undefined || opener === undefined) return fallback(target);
  const outcome = await new Promise<string | undefined>((resolve) => {
    // Адрес - отдельным аргументом без оболочки; значения переменных идут окружением, а не аргументами.
    const child = spawn(opener, [target], { detached: true, stdio: 'ignore', env });
    child.once('spawn', () => {
      const timer = setTimeout(() => {
        child.unref();
        resolve('');
      }, options.exitWaitMs ?? EXIT_WAIT_MS);
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code ? tr('electron.open.exitCode', { opener, code }) : '');
      });
    });
    child.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'ENOENT' ? undefined : error.message));
  });
  return outcome ?? fallback(target);
}
