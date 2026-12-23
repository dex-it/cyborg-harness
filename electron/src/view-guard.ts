// Защита сессии окна с видами: разрешения Chromium и сеть. Зовётся из `guardNavigation`, без неё видов нет.
// CSP вида соединения WebRTC не ограничивает (директиву `webrtc` Chromium не исполняет), поэтому они закрыты настройками окна и сессии: из кадра это не меняется.
import type { Session, WebContents } from 'electron';

/** Прокси, которого нет (порт discard): всё, что сессия окна шлёт в сеть, здесь и заканчивается. */
export const DEAD_PROXY = 'http://127.0.0.1:9';

type PermissionSession = Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>;

// Сессии, обработчики разрешений которых уже поставил другой вызов: отказ по умолчанию их не затирает (порядок вызовов у приложения любой).
const claimed = new WeakSet<object>();

/** Обработчики разрешений сессии ставит вызывающий. */
export function claimPermissions(session: PermissionSession): void {
  claimed.add(session);
}

/** Страница окна с сервера разработки ходит на свой адрес напрямую, остальное - включая loopback - в прокси, которого нет. */
function proxyBypass(windowUrl: string): string {
  const url = new URL(windowUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '<-loopback>';
  return `<-loopback>;${url.hostname}:${url.port || (url.protocol === 'http:' ? '80' : '443')}`;
}

/**
 * Разрешения: отказ на всё (микрофон по окну доступа добавляет `guardMicrophone`).
 * Сеть: WebRTC без UDP мимо прокси, а прокси сессии окна ведёт в никуда, так что и TCP (TURN, ICE-TCP) некуда.
 * Сеть плагинов идёт через `ctx.os.net` главного процесса и от сессии окна не зависит.
 */
export function guardViewSession(contents: Pick<WebContents, 'session' | 'setWebRTCIPHandlingPolicy'>, windowUrl: string): void {
  const session = contents.session;
  if (!claimed.has(session)) {
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
  }
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  void session.setProxy({ mode: 'fixed_servers', proxyRules: DEAD_PROXY, proxyBypassRules: proxyBypass(windowUrl) });
}
