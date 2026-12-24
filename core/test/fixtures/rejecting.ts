import type { PluginModule } from '../../src/plugin.ts';

// Отказ ядра, который плагин не обработал: в журнал он приходит из процесса хоста.
const plugin: PluginModule = {
  activate(ctx) {
    ctx.commands.register('rejecting.go', () => {
      void Promise.resolve().then(() => (ctx.contracts.get as (contract: string, major: number) => unknown)('test.undeclared', 1));
    });
  },
};
export default plugin;
