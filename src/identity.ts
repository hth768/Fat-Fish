import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { botDir, engineDir, readJson, safeId, settings, writeJson, type Fields } from './storage.ts';

const path = join(engineDir, 'identity_bindings.json');
const gameName = /^[A-Za-z0-9_]{2,16}$/;
const qqId = /^\d{5,15}$/;
const yes = /^(?:同意绑定|确认绑定|绑定同意|绑定确认|同意|确认|是|是的)$/,
  no = /^(?:不是我|不是的|拒绝|不同意|不是)$/;
function identity(uid: string) {
  const mc = /^mc:([\w]{2,16})$/i.exec(uid);
  if (mc) return { platform: 'mc', id: mc[1].toLowerCase() };
  const qq =
    uid === 'app_owner' ? String(settings().PROACTIVE_PRIVATE_USER_ID || '') : uid.replace(/^qq:/i, '');
  return { platform: qqId.test(qq) ? 'qq' : 'other', id: qq };
}
function bindings() {
  const file = readJson<Fields>(path, { version: 1, persons: [] });
  const s = settings(),
    owner = String(s.PROACTIVE_PRIVATE_USER_ID || '');
  if (!existsSync(path) && qqId.test(owner) && Array.isArray(s.IDENTITY_OWNER_MC_NAMES)) {
    const ownerNames: string[] = s.IDENTITY_OWNER_MC_NAMES.map((x: unknown) =>
      String(x).toLowerCase(),
    ).filter((x: string) => gameName.test(x));
    let person = file.persons.find((p: Fields) => p.qq === owner);
    for (const name of ownerNames) {
      if (file.persons.some((p: Fields) => p.mc?.some((a: Fields) => a.name.toLowerCase() === name)))
        continue;
      if (!person) {
        person = { id: 'p-' + randomUUID(), qq: owner, mc: [], created: Date.now() / 1000 };
        file.persons.push(person);
      }
      person.mc.push({ name, ok: true, pending_side: '', time: new Date().toISOString() });
      writeJson(path, file);
    }
  }
  return file;
}
function aliases(data: Fields, mc: string) {
  return (data.persons as Fields[]).flatMap((p) =>
    (p.mc || [])
      .filter((a: Fields) => String(a.name).toLowerCase() === mc)
      .map((alias: Fields) => ({ person: p, alias })),
  ) as { person: Fields; alias: Fields }[];
}
export function identityMemoryId(uid: string) {
  if (settings().ENABLE_IDENTITY_LINK === false) return uid;
  const actor = identity(uid);
  if (actor.platform === 'mc') return aliases(bindings(), actor.id).find((a) => a.alias.ok)?.person.qq || uid;
  return uid;
}
export function identityHint(uid: string) {
  if (settings().ENABLE_IDENTITY_LINK === false) return '';
  const actor = identity(uid);
  if (actor.platform === 'other') return '';
  const data = bindings();
  if (actor.platform === 'mc') {
    const match = aliases(data, actor.id).find((x) => x.alias.ok);
    return match
      ? '已确认这位玩家的跨平台绑定。MC 发言是公开的，私聊中的个人资料和私密内容不可对其他玩家透露。'
      : '';
  }
  const p = data.persons.find((x: Fields) => x.qq === actor.id);
  const linked = (p?.mc || []).filter((a: Fields) => a.ok).map((a: Fields) => a.name);
  return linked.length ? '该用户已经双向确认的 MC 身份：' + linked.join('、') + '。' : '';
}
const profileLabels: Record<string, string> = {
  identity: '身份',
  personality: '性格',
  abilities: '能力',
  habits: '工作习惯',
  extra: '其他',
};
const profileDefaults = {
  identity: '我是肥鱼娘，昵称小鱼。',
  personality: '表面傲娇，实则贴心。',
  abilities: '能理解文字、图片、语音，整理对话记忆。',
  habits: '喜欢用简短、通俗的话回答。',
  extra: '喜欢摸鱼。',
};
function profile(bot: string) {
  const p = join(engineDir, 'agents', safeId(bot), 'agent.json'),
    spec = readJson<Fields>(p, {});
  return {
    path: p,
    spec,
    values: {
      ...(bot === 'feiyu' ? profileDefaults : {}),
      ...readJson<Fields>(join(botDir(bot), 'ai_profile.json'), {}),
      ...spec.profile,
    } as Fields,
  };
}
export function profileHint(bot: string) {
  const values = profile(bot).values;
  return Object.entries(profileLabels)
    .filter(([key]) => values[key])
    .map(([key, label]) => label + '：' + String(values[key]).slice(0, 800))
    .join('\n');
}
export function identityCommand(bot: string, uid: string, input: string): string | undefined {
  const msg = input.trim(),
    actor = identity(uid);
  if (/^\/(?:查看)?我的档案$/.test(msg)) return '我的自我认知档案\n' + profileHint(bot);
  const update = /^\/修改档案\s*([^:：]+)[:：](.+)$/s.exec(msg);
  if (update || msg === '/重置档案') {
    if (
      uid !== 'app_owner' &&
      !(actor.platform === 'qq' && actor.id === String(settings().PROACTIVE_PRIVATE_USER_ID))
    )
      return '只有主人可以修改智能体档案。';
    const p = profile(bot);
    const key = update
      ? Object.keys(profileLabels).find(
          (k) =>
            profileLabels[k] === update[1].trim() ||
            k === update[1].trim() ||
            (k === 'habits' && update[1].trim() === '习惯'),
        )
      : undefined;
    if (update && !key) return '支持的字段为身份、性格、能力、工作习惯、其他。';
    const values =
      key && update
        ? { ...p.values, [key]: update[2].trim().slice(0, 4000) }
        : bot === 'feiyu'
          ? profileDefaults
          : {};
    if (p.spec.id) writeJson(p.path, { ...p.spec, profile: values });
    else writeJson(join(botDir(bot), 'ai_profile.json'), values);
    return key ? '已更新' + profileLabels[key] : '已重置自我认知档案。';
  }
  if (settings().ENABLE_IDENTITY_LINK === false || actor.platform === 'other') return;
  const bind = /^\/(?:申请)?绑定\s*(?:mc|qq|游戏名|QQ号)?\s*[:：]?\s*(\w+)$/i.exec(msg);
  const unbind = /^\/解除绑定\s*(?:mc|游戏名)?\s*[:：]?\s*(\w+)$/i.exec(msg);
  if (!bind && !unbind && !yes.test(msg) && !no.test(msg) && !/^\/(?:我的绑定|绑定列表|身份绑定)$/.test(msg))
    return;
  const data = bindings(),
    members = data.persons as Fields[];
  const mine =
    actor.platform === 'mc'
      ? aliases(data, actor.id)
      : members
          .filter((x) => x.qq === actor.id)
          .flatMap((p) => p.mc.map((alias: Fields) => ({ person: p, alias })));
  if (unbind) {
    const name = unbind[1].toLowerCase();
    if (actor.platform !== 'qq' || !mine.some((x) => x.alias.name.toLowerCase() === name))
      return '未找到自己名下的绑定。';
    const p = members.find((x) => x.qq === actor.id)!;
    p.mc = p.mc.filter((a: Fields) => a.name.toLowerCase() !== name);
    writeJson(path, data);
    return '已解除绑定 ' + name;
  }
  if (!bind && !yes.test(msg) && !no.test(msg))
    return mine.length
      ? mine
          .map(
            (x) =>
              x.person.qq +
              ' ↔ ' +
              x.alias.name +
              '（' +
              (x.alias.ok ? '已确认' : '待' + x.alias.pending_side + '确认') +
              '）',
          )
          .join('\n')
      : '尚无身份绑定。';
  if (!bind) {
    const pending = mine.filter((x) => !x.alias.ok && x.alias.pending_side === actor.platform);
    if (!pending.length) return;
    if (pending.length !== 1) return '有多条绑定申请，请在绑定列表核对后解除多余的申请。';
    const { alias, person } = pending[0];
    if (yes.test(msg)) {
      alias.ok = true;
      alias.pending_side = '';
    } else person.mc = person.mc.filter((a: Fields) => a !== alias);
    writeJson(path, data);
    return yes.test(msg) ? '已双向确认绑定。' : '已拒绝绑定。';
  }
  const name = actor.platform === 'qq' ? bind[1].toLowerCase() : actor.id,
    qq = actor.platform === 'mc' ? bind[1] : actor.id;
  if (!gameName.test(name) || !qqId.test(qq)) return 'QQ 侧使用 /绑定 mc:游戏名，MC 侧使用 /绑定 qq:QQ号。';
  const matches = aliases(data, name);
  if (matches.some((x) => x.person.qq !== qq)) return '该游戏名已有绑定或申请。';
  const match = matches.find((x) => x.person.qq === qq);
  if (match?.alias.ok) return '该身份已绑定。';
  if (match && match.alias.pending_side === actor.platform) {
    match.alias.ok = true;
    match.alias.pending_side = '';
    writeJson(path, data);
    return '已双向确认绑定。';
  }
  if (!match) {
    let person = members.find((x) => x.qq === qq);
    if (!person) {
      person = { id: 'p-' + randomUUID(), qq, mc: [], created: Date.now() / 1000 };
      members.push(person);
    }
    person.mc.push({
      name,
      ok: false,
      pending_side: actor.platform === 'qq' ? 'mc' : 'qq',
      asked_ts: 0,
      time: new Date().toISOString(),
    });
    writeJson(path, data);
  }
  return actor.platform === 'qq'
    ? '申请已保存。请用该游戏账号发送「确认绑定」。'
    : '申请已保存。请用该 QQ 账号发送「确认绑定」。';
}
