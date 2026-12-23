import type { NotifyClick } from '@cyborg-harness/contracts';
import { CoreError, errorMessage } from './errors.ts';
import type { BridgeEnd, KernelContext, OsRequests } from './kernel-context.ts';
import { checkArgs, type PluginManifest } from './manifest.ts';
import { parseNotice } from './notices.ts';
import { isRecord } from './wire.ts';
import { msg, tr, textField } from './messages.ts';

/** Право манифеста, по которому шлюз допускает вызов `ctx.os` (для записи трассы); у вызовов без права - undefined. */
const OS_RIGHTS: Readonly<Record<string, string>> = {
  'fs.readText': 'fs.read', 'fs.readSlice': 'fs.read', 'fs.readDataUrl': 'fs.read', 'fs.list': 'fs.read', 'fs.stat': 'fs.read', 'fs.watch': 'fs.read', 'fs.unwatch': 'fs.read', 'fs.realpath': 'fs.read',
  'fs.writeText': 'fs.write', 'fs.mkdir': 'fs.write', 'fs.remove': 'fs.write', 'fs.trash': 'fs.write',
  'process.run': 'process', 'process.spawn': 'process', 'process.write': 'process', 'process.kill': 'process', 'net.fetch': 'net', 'serve.http': 'serve', 'serve.close': 'serve', 'socket.serve': 'serve.socket', 'socket.close': 'serve.socket', 'socket.write': 'serve.socket', 'socket.destroy': 'serve.socket', 'env.get': 'env', 'envLayer.set': 'env.layer', 'envLayer.names': 'env.layer',
  'clipboard.readText': 'clipboard', 'clipboard.writeText': 'clipboard', 'secrets.resolve': 'secrets.ref',
  'shell.openPath': 'shell', 'shell.openExternal': 'shell', 'notify.show': 'notify', 'notify.close': 'notify',
  'ui.lock': 'ui.lock', 'ui.unlock': 'ui.lock', 'security.setRoots': 'security.roots',
};
const rightOf = (method: string): string | undefined => (method.startsWith('pty.') ? 'pty' : OS_RIGHTS[method]);

/** Запросы плагина к ядру из хоста: документы, `ctx.os` (в том числе уведомления и замок окна). */
export function createOsRequests(ctx: KernelContext): OsRequests {
  const { documents, gateway, layer, notices, osEnv } = ctx;

  async function notifyCall(m: PluginManifest, method: string, args: readonly unknown[]): Promise<string | undefined> {
    if (m.permissions.notify !== true) {
      ctx.record({ pluginId: m.id, kind: 'denied', method, ...textField('detail', msg('osRequest.noNotify')) });
      throw new CoreError('PermissionDenied', msg('osRequest.noNotifyFor', { id: m.id, method }));
    }
    if (method === 'notify.close') {
      notices.close(m.id, args[0]);
      return undefined;
    }
    const request = parseNotice(args, notices.limits);
    const click = request.onClick;
    if (click) {
      const spec = Object.hasOwn(m.commands, click.command) ? m.commands[click.command] : undefined;
      if (!spec) throw new CoreError('CommandNotFound', msg('osRequest.notifyCommand', { id: m.id, command: click.command }));
      checkArgs(click.command, spec, click.args ?? []);
    }
    return notices.show(m.id, request);
  }

  function lockCall(m: PluginManifest, method: string, args: readonly unknown[]): undefined {
    if (m.permissions['ui.lock'] !== true) {
      ctx.record({ pluginId: m.id, kind: 'denied', method, ...textField('detail', msg('osRequest.noUiLock')) });
      throw new CoreError('PermissionDenied', msg('osRequest.noUiLockFor', { id: m.id, method }));
    }
    if (method === 'ui.unlock') layer.release(m.id);
    else layer.lock(m.id, isRecord(args[0]) && args[0].hideNotifications === true);
    return undefined;
  }

  function attach({ live, onRequest }: BridgeEnd): void {
    onRequest('documents', { pluginId: 'string', method: ['list', 'open', 'save', 'close', 'reveal'], args: 'array' }, (p) => {
      const id = live(p.pluginId).id;
      if (p.method === 'list') return documents.list(id);
      if (p.method === 'open') return documents.open(id, p.args[0], p.args[1]);
      if (p.method === 'save') return documents.save(id, p.args[0], p.args[1]);
      if (p.method === 'close') return documents.close(id, p.args[0]);
      // Под чужим замком вкладку выбирает не плагин: как системный диалог, окно ему не принадлежит.
      if (!layer.allows(id)) throw new CoreError('Unavailable', msg('osRequest.windowLocked', { id }));
      ctx.options.onDocumentReveal?.(documents.reveal(id, p.args[0]));
      return undefined;
    });
    onRequest('os', { pluginId: 'string', method: 'string', args: 'array' }, (p, signal, op) => {
      const m = live(p.pluginId);
      // Сеть - Г5, остальное шлюз - Г4; отказ права тоже конец операции на этой границе.
      op.enter(p.method === 'net.fetch' ? 'net' : 'os');
      op.target(`os:${p.method}`, undefined, rightOf(p.method));
      if (p.method === 'ui.lock' || p.method === 'ui.unlock') {
        lockCall(m, p.method, p.args);
        return undefined;
      }
      if (p.method === 'notify.show' || p.method === 'notify.close') return notifyCall(m, p.method, p.args);
      if (p.method === 'window.focused') return ctx.parts.pool.focused();
      if (p.method === 'window.title') {
        layer.setTitle(m.id, p.args[0]);
        return undefined;
      }
      if (p.method === 'window.unsaved') {
        layer.setUnsaved(m.id, p.args[0], p.args[1]);
        return undefined;
      }
      if (p.method === 'window.running') {
        layer.setRunning(m.id, p.args[0]);
        return undefined;
      }
      // Системный диалог встал бы поверх экрана замка.
      if (p.method === 'dialog.open' && !layer.allows(m.id)) throw new CoreError('Unavailable', msg('osRequest.windowLocked', { id: m.id }));
      return gateway.call(m, p.method, p.args, signal);
    });
  }

  function clickNotice(pluginId: string, click: NotifyClick): void {
    const { commands, lifecycle, logs } = ctx.parts;
    osEnv.raiseWindow?.();
    // Под чужим замком окно поднимается, а команда не идёт: как и сочетание этого плагина.
    if (!layer.allows(pluginId)) return;
    const go = () => commands.runOwn(pluginId, click.command, [...(click.args ?? [])], 'user');
    // Хост перезапускается: команда появится, когда плагин снова поднимется.
    (commands.owners.has(click.command) ? go() : lifecycle.idle().then(go)).catch((error: unknown) => logs.pluginLine(pluginId, tr('osRequest.notificationClick', { error: errorMessage(error) }), 'warn'));
  }

  return { attach, clickNotice };
}
