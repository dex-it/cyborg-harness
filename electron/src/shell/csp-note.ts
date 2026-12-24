import { renderMessage, type Message } from '@cyborg-harness/core/window';
import { msg, tr } from '../messages.ts';

/** Что оболочка берёт из события `securitypolicyviolation`. */
export interface Violation {
  readonly violatedDirective: string;
  readonly blockedURI: string;
}

/**
 * Что отклонила CSP и что делать: идёт в консоль фрейма (`violationNote`) и в журнал плагина (#160), без этого вставленный `<style>` не применяется молча.
 * Инлайн-стиль под строгой CSP называет флаг манифеста (K-05); прочее - директиву и адрес.
 */
export function violationMessage(violation: Violation): Message {
  const { violatedDirective: directive, blockedURI: blocked } = violation;
  if (blocked === 'inline' && directive.startsWith('style-src')) return msg('electron.csp.inlineStyle', { directive });
  const what = blocked === 'inline' && directive.startsWith('script-src') ? msg('electron.csp.inlineScript') : blocked;
  return msg('electron.csp.blocked', { what, directive, suffix: msg('electron.csp.suffix') });
}

export const violationDetail = (violation: Violation): string => renderMessage(violationMessage(violation));

/** Строка для консоли фрейма вида об отказе CSP. */
export function violationNote(plugin: string, violation: Violation): string {
  return tr('electron.csp.rejected', { plugin, violation: violationMessage(violation) });
}
