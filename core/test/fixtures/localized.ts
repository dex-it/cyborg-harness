import type { PluginModule } from '../../src/plugin.ts';

// Отказ, чей текст составляет сам процесс хоста: вызов не объявленного в манифесте контракта.
const plugin: PluginModule = {
  activate(ctx) {
    ctx.commands.register('localized.refusal', () => {
      try {
        (ctx.contracts.get as (contract: string, major: number) => unknown)('test.undeclared', 1);
      } catch (error) {
        return (error as Error).message;
      }
      return undefined;
    });
  },
};
export default plugin;
