import { createActivation } from './activation.ts';
import { createCommands } from './commands.ts';
import { createContext } from './context-build.ts';
import { createContractCalls } from './contract-calls.ts';
import { createBridge } from './host-bridge.ts';
import { createHostPool } from './host-pool.ts';
import { createIdleWatch } from './idle-watch.ts';
import { buildKernel } from './kernel-api.ts';
import type { KernelContext, Parts } from './kernel-context.ts';
import type { Kernel, LoadOptions } from './kernel-types.ts';
import { createLifecycle } from './lifecycle.ts';
import { createMenus } from './menus.ts';
import { createKeyRegistry } from './keybindings.ts';
import { secretsReason } from './os-gateway.ts';
import { createOsRequests } from './os-requests.ts';
import { createPluginLog } from './plugin-log.ts';
import { createSections } from './sections.ts';
import { createViewChannels } from './view-channels.ts';
import { createViewsState } from './views-state.ts';
import { tr, setLanguage } from './messages.ts';

export type { DisableOptions, DisablePreview, EnabledChange, JournalEntry, Kernel, Keybinding, KeyPress, LoadOptions, NeighborInstance, UninstallReport, UserKeybinding, WatchdogOptions } from './kernel-types.ts';

/** Части ядра, у каждой своё состояние; зовут друг друга через `ctx.parts` в момент вызова. Раскладка по файлам - в SAD, раздел 3.2. */
const createParts = (ctx: KernelContext): Parts => ({
  pool: createHostPool(ctx),
  lifecycle: createLifecycle(ctx),
  activation: createActivation(ctx),
  contracts: createContractCalls(ctx),
  commands: createCommands(ctx),
  keyRegistry: createKeyRegistry(ctx),
  menus: createMenus(ctx),
  idleWatch: createIdleWatch(ctx),
  sections: createSections(ctx),
  osRequests: createOsRequests(ctx),
  views: createViewsState(ctx),
  viewChannels: createViewChannels(ctx),
  logs: createPluginLog(ctx),
  bridge: createBridge(ctx),
});

/**
 * Хранилище секретов недоступно по причине, которую знает приложение (на Linux нет хранилища паролей, TR-04): она словами идёт в журнал строк при запуске,
 * а не только в отказ первому вызвавшему плагину. Спрашивается одна `unavailableReason`, без `available()`: на macOS проба `safeStorage` дёрнула бы Keychain
 * (запрос доступа и ожидание) до того, как какой-нибудь плагин вообще попросил секрет.
 */
function announceSecrets(ctx: KernelContext): void {
  const reason = secretsReason(ctx.osEnv.secrets);
  if (reason !== undefined) ctx.parts.logs.hostLine(tr('loader.kernelSource'), tr('loader.secretsUnavailable', { reason }), 'warn');
}

export async function load(options: LoadOptions): Promise<Kernel> {
  if (options.language !== undefined) setLanguage(options.language);
  const ctx = await createContext(options, createParts);
  // Запись о флаге идёт первой в журнале запуска: она нужна, чтобы человек видел включённую запись данных, даже если дальше всё сломалось.
  if (options.traceArgs === true && options.onTrace !== undefined) ctx.record({ kind: 'trace-args', limit: ctx.limits.traceArgsBytes });
  announceSecrets(ctx);
  await ctx.parts.activation.start();
  await ctx.parts.menus.start();
  return buildKernel(ctx);
}
