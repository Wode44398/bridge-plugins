import path from 'node:path';
import { normPath, pathKey, keyPrefix, within, safeId } from './utils.mjs';

const STORE_KEY = 'protections';

export function createProtectionStore(ctx) {
  function loadRaw() {
    const arr = ctx.store.get(STORE_KEY, []);
    return Array.isArray(arr) ? arr : [];
  }

  function saveRaw(arr) {
    ctx.store.set(STORE_KEY, arr);
  }

  function pruneExpired(now = Date.now()) {
    const raw = loadRaw();
    const kept = raw.filter((r) => r && r.path && (r.permanent || (Number(r.expireAt) > now)));
    if (kept.length !== raw.length) {
      saveRaw(kept);
    }
    return kept;
  }

  function listAll(now = Date.now()) {
    return pruneExpired(now);
  }

  function listVisible(ident, now = Date.now()) {
    const all = pruneExpired(now);
    if (ident.isAdmin) return all;
    return all.filter((r) => {
      if (r.scope === 'member' && r.ownerId === ident.userId) return true;
      // Also show admin rules that cover member's sandbox so member understands why it's locked
      if (r.scope === 'admin' && ident.memberRoot) {
        return within(ident.memberRoot, r.path) || within(r.path, ident.memberRoot);
      }
      return false;
    });
  }

  function prepareRules(rulesList) {
    const list = rulesList || pruneExpired();
    return list
      .filter((r) => r && r.path)
      .map((r) => {
        const rk = r._key || pathKey(r.path);
        return { ...r, _key: rk, _prefix: r._prefix || keyPrefix(rk) };
      });
  }

  function getEffectiveProtectionByKey(tk, preparedList) {
    let bestAdmin = null;
    let bestMember = null;

    for (let i = 0; i < preparedList.length; i++) {
      const r = preparedList[i];
      const isDirect = r._key === tk;
      const isAncestor = !isDirect && tk.startsWith(r._prefix);
      if (!isDirect && !isAncestor) continue;

      const candidate = { ...r, inherited: isAncestor };
      if (r.scope === 'admin') {
        if (!bestAdmin || !candidate.inherited) bestAdmin = candidate;
      } else {
        if (!bestMember || !candidate.inherited) bestMember = candidate;
      }
    }

    const active = bestAdmin || bestMember;
    if (!active) return null;

    return {
      locked: true,
      id: active.id,
      scope: active.scope,
      adminLocked: Boolean(bestAdmin),
      memberLocked: Boolean(bestMember),
      inherited: active.inherited,
      permanent: Boolean(active.permanent),
      expireAt: active.permanent ? null : Number(active.expireAt || 0),
      reason: active.reason || '',
      ownerId: active.ownerId || '',
      ownerName: active.ownerName || '',
      rulePath: active.path,
      memberNote: bestMember ? (bestMember.reason || '成员已保护') : '',
    };
  }

  function getEffectiveProtection(targetPath, rulesList) {
    const prepared = Array.isArray(rulesList) && rulesList[0]?._prefix ? rulesList : prepareRules(rulesList);
    return getEffectiveProtectionByKey(pathKey(targetPath), prepared);
  }

  function addOrUpdate(ident, input) {
    const targetPath = normPath(input?.path);
    if (!targetPath) throw new Error('路径不能为空');
    if (!ident.isAdmin && !within(ident.memberRoot, targetPath)) {
      throw new Error('只能保护自己工作空间内的文件或文件夹');
    }

    const scope = ident.isAdmin ? 'admin' : 'member';
    const permanent = Boolean(input?.permanent);
    let expireAt = null;
    if (!permanent) {
      if (input?.expireAt) {
        const ts = Number(input.expireAt);
        if (!Number.isFinite(ts) || ts <= Date.now()) {
          throw new Error('到期时间必须晚于当前时间');
        }
        expireAt = ts;
      } else {
        const days = Math.max(1, Math.min(3650, Number(input?.days) || 7));
        expireAt = Date.now() + days * 86_400_000;
      }
    }

    const reason = String(input?.reason || '').trim().slice(0, 200);
    const list = pruneExpired();
    const tk = pathKey(targetPath);

    // Replace existing rule with same path + same scope
    const idx = list.findIndex((r) => pathKey(r.path) === tk && r.scope === scope);
    const rule = {
      id: idx >= 0 ? list[idx].id : safeId('prot'),
      path: targetPath,
      name: path.basename(targetPath) || targetPath,
      scope,
      ownerId: ident.userId,
      ownerName: ident.userName,
      permanent,
      expireAt,
      reason,
      createdAt: idx >= 0 ? list[idx].createdAt : Date.now(),
      updatedAt: Date.now(),
    };

    if (idx >= 0) list[idx] = rule;
    else list.unshift(rule);

    saveRaw(list);
    return rule;
  }

  function remove(ident, { id, path: targetPath }) {
    const list = pruneExpired();
    const tk = targetPath ? pathKey(targetPath) : '';
    const idx = list.findIndex((r) => (id ? r.id === id : (tk && pathKey(r.path) === tk && (ident.isAdmin || r.scope === 'member'))));
    if (idx < 0) throw new Error('未找到对应的保护规则');
    const rule = list[idx];

    if (!ident.isAdmin) {
      if (rule.scope === 'admin') {
        throw new Error('该目录由管理员锁定保护，普通成员无权解除');
      }
      if (rule.ownerId !== ident.userId) {
        throw new Error('无权解除他人的保护规则');
      }
    }

    list.splice(idx, 1);
    saveRaw(list);
    return rule;
  }

  return {
    listAll,
    listVisible,
    prepareRules,
    getEffectiveProtection,
    getEffectiveProtectionByKey,
    addOrUpdate,
    remove,
  };
}
