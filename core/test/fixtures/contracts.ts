// Тесты гоняют границу хоста формами, которых в настоящем контракте быть не должно: синхронный метод, зависание, падение процесса.
import type { Subscription } from '@cyborg-harness/contracts';

declare module '@cyborg-harness/contracts' {
  interface Contracts {
    'test.files': { 1: TestFiles; 2: TestFiles };
    'test.clock': { 1: { tick(): Promise<() => number> } };
    'test.tab': { 1: { readonly kind: string } };
    'test.flaky': { 1: object };
    'test.ticker': { 1: Ticker };
    'test.guarded': { 1: Guarded };
    'test.cancel': { 1: Cancellable };
    'test.state': { 1: TestState };
    'test.sessions': { 1: TestSessions };
  }
}

/** Поставщик с членом только для поставки (`bundledOnly`). */
export interface TestSessions {
  list(): Promise<readonly string[]>;
  send(text: string): Promise<string>;
}

/** Поставщик с отменой: последний аргумент члена - сигнал (SAD 4, «Отмена запросов»). */
export interface Cancellable {
  slow(label: string, signal?: AbortSignal): Promise<string>;
  watch(listener: (n: number) => void, signal?: AbortSignal): Promise<Subscription>;
  listeners(): number;
}

/** Состояние владельца, которое читают пункты меню (K-08): булевы члены без аргументов. */
export interface TestState {
  isOpen(): Promise<boolean>;
  hasProject(): Promise<boolean>;
}

export interface Ticker {
  onTick(listener: (n: number, label: string) => void, label?: string): Subscription;
  tick(n: number): void;
  listeners(): number;
}

export interface TestFiles {
  readonly root?: string;
  read?(path: string): string | Promise<string>;
  write?(path: string): void;
  fail?(): Promise<never>;
  leak?(): Promise<{ cb: () => number }>;
  hang?(): never;
  crash?(): never;
}

/** Поставщик с `guard` в манифесте: путь аргумента проверяется у вызывающего (`via-contract`). */
export interface Guarded {
  read(path: string): Promise<string>;
  open(spec: { path: string }): Promise<string>;
  size(path: string): Promise<number>;
  reveal?(path: string): Promise<void>;
}
