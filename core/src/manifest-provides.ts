import { isValidId, show } from './manifest-fields.ts';
import { parseVersion } from './semver.ts';
import { readGuard, type MemberGuards } from './via-contract.ts';
import { isRecord } from './wire.ts';
import { msg, type Message } from './messages.ts';

export interface Provides {
  readonly provides: Record<string, string[]>;
  readonly guards?: Record<string, MemberGuards>;
  readonly deprecated?: Record<string, string[]>;
  readonly bundledOnly?: Record<string, string[]>;
}

const MEMBER = /^[A-Za-z_$][\w$]*$/;

/** Список имён членов пометки (`deprecated`, `bundledOnly`); существование члена в контракте ядро при разборе не видит (типов нет), проверяется вид имени и повтор. */
function readMembers(field: string, raw: unknown, errors: Message[]): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    errors.push(msg('manifestProvides.memberListShape', { field, raw: show(raw) }));
    return undefined;
  }
  const out: string[] = [];
  raw.forEach((member: unknown, i) => {
    if (typeof member !== 'string' || !MEMBER.test(member)) errors.push(msg('manifestProvides.memberShape', { field, i, member: show(member) }));
    else if (out.includes(member)) errors.push(msg('manifestProvides.memberRepeated', { field, i, member }));
    else out.push(member);
  });
  return out;
}

/** Значение - версия, список версий или `{ version, guard?, deprecated?, bundledOnly? }`. */
export function readProvides(raw: unknown, errors: Message[]): Provides {
  const out: Record<string, string[]> = {};
  const guards: Record<string, MemberGuards> = {};
  const deprecated: Record<string, string[]> = {};
  const bundledOnly: Record<string, string[]> = {};
  if (raw === undefined) return { provides: out };
  if (!isRecord(raw)) {
    errors.push(msg('manifestProvides.providesShape'));
    return { provides: out };
  }
  for (const [name, entry] of Object.entries(raw)) {
    if (!isValidId(name)) errors.push(msg('manifestProvides.badContractName', { name }));
    const full = isRecord(entry) ? entry : undefined;
    for (const key of Object.keys(full ?? {})) if (!['version', 'guard', 'deprecated', 'bundledOnly'].includes(key)) errors.push(msg('manifestProvides.unknownField', { name, key }));
    const guard = readGuard(`provides.${name}.guard`, full?.guard, errors);
    if (guard) guards[name] = guard;
    const marked = readMembers(`provides.${name}.deprecated`, full?.deprecated, errors);
    if (marked && marked.length > 0) deprecated[name] = marked;
    const closed = readMembers(`provides.${name}.bundledOnly`, full?.bundledOnly, errors);
    if (closed && closed.length > 0) bundledOnly[name] = closed;
    const value = full ? full.version : entry;
    const list: unknown = typeof value === 'string' ? [value] : value;
    const versions = Array.isArray(list) ? list.filter((v): v is string => typeof v === 'string' && parseVersion(v) !== null) : [];
    if (!Array.isArray(list) || versions.length === 0 || versions.length !== list.length) {
      errors.push(msg('manifestProvides.versionShape', { name, spec: show(value) }));
      continue;
    }
    const majors = versions.map((v) => parseVersion(v)?.[0]);
    if (new Set(majors).size !== majors.length) errors.push(msg('manifestProvides.sameMajor', { name }));
    out[name] = versions;
  }
  return { provides: out, ...(Object.keys(guards).length > 0 && { guards }), ...(Object.keys(deprecated).length > 0 && { deprecated }), ...(Object.keys(bundledOnly).length > 0 && { bundledOnly }) };
}
