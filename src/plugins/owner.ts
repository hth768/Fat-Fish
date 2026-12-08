import { settings } from '../storage.ts';

export function isPluginOwner(uid: string): boolean {
  if (uid === 'app_owner') return true;
  const cfg = settings(),
    owner = String(cfg.OWNER_QQ || cfg.PROACTIVE_PRIVATE_USER_ID || '').trim();
  return /^\d+$/.test(owner) && uid.replace(/^qq:/i, '') === owner;
}
