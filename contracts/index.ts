import type { Agent, AgentTool } from './agent.ts';
import type { Git } from './git.ts';
import type { TreeDecoration } from './tree.ts';
import type { Sessions } from './sessions.ts';
import type { Projects, ProjectSettings } from './projects.ts';
import type { Editor } from './editor.ts';

/** Карта контрактов: имя -> мажорная версия -> тип; правила дополнения - README.md рядом. */
export interface Contracts {
  'cyborg.agent': { 1: Agent };
  'cyborg.agent-tool': { 1: AgentTool };
  'cyborg.session-prompt': { 1: SessionPrompt };
  'cyborg.git': { 1: Git };
  /** Черновик PL-04. */
  'cyborg.tree-decoration': { 1: TreeDecoration };
  'cyborg.sessions': { 1: Sessions };
  'cyborg.projects': { 1: Projects };
  'cyborg.project-settings': { 1: ProjectSettings };
  'cyborg.editor': { 1: Editor };
}

export type * from './plugin.ts';
export type * from './view.ts';
export type * from './os.ts';
export type * from './agent.ts';
export type * from './git.ts';
export type * from './tree.ts';
export type * from './sessions.ts';
export type * from './projects.ts';
export type * from './editor.ts';
export type * from './elements.ts';

/** Ответ метода-подписки: снятие идёт поставщику через ядро, а при выгрузке любой из сторон ядро снимает подписку само. */
export interface Subscription {
  dispose(): void;
}

/**
 * Кратность many (ADR-CH-0004, п. 6): потребитель сессий собирает фрагменты всех поставщиков и передаёт в `launch({ promptFragments })`.
 * Порядок фрагментов: по `order` (меньше - раньше, без него - 1000), при равных - по id плагина-поставщика.
 */
export interface SessionPrompt {
  /** Пустая строка - вклада нет. */
  fragment(): string;
  /** С версии 1.1: место фрагмента в промпте. Конечное число; другое значение потребитель считает отсутствующим. Значение берётся на момент `provide`. */
  readonly order?: number;
}

export type ContractName = Extract<keyof Contracts, string>;
export type Major<K extends ContractName> = keyof Contracts[K] & number;
/** Версия, которую отдаёт поставщик: мажорная часть - из объявленных, дальше минорная и патч. */
export type VersionOf<K extends ContractName> = `${Major<K>}.${number}`;
export type MajorOf<V extends string> = V extends `${infer M extends number}.${string}` ? M : never;
export type ContractType<K extends ContractName, M extends Major<K>> = Contracts[K][M];

/** Контракт глазами потребителя: метод идёт через границу хоста и всегда асинхронный, данные - снимок на момент provide. */
export type Remote<T> = { readonly [P in keyof T]: RemoteMember<T[P]> };
type RemoteMember<X> = X extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : X;
