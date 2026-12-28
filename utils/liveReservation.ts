/**
 * 直播节目预约（纯逻辑，无存储/UI 依赖，便于单测）。
 *
 * 用户在节目单里对未来节目按 OK 预约；直播页内定时检查，到开始前
 * 1 分钟至节目结束前弹提醒。应用关掉时不提醒（无后台/系统通知，
 * 这是已知限制）：预约本身持久化保存，下次打开直播页若节目还没
 * 结束，仍会补弹一次；已结束的预约自动清理。
 */

export interface LiveReservation {
  /** 频道名（节目单弹窗所属频道） */
  channelName: string;
  /** 频道地址：提醒“立即前往”按它定位频道（列表刷新重排也不怕） */
  channelUrl: string;
  /** 节目名 */
  programmeTitle: string;
  /** 开始时间戳（毫秒） */
  startAt: number;
  /** 结束时间戳（毫秒） */
  endAt: number;
}

/** 提前提醒量：开始前 1 分钟起弹 */
export const RESERVATION_REMIND_LEAD_MS = 60_000;

/** 预约上限：防无限增长（与收藏频道同口径） */
export const MAX_LIVE_RESERVATIONS = 100;

/**
 * 预约唯一键：频道名 + 节目名 + 起止时间。
 * 分隔符用 \u0001（台名/节目名里不会出现），避免拼接碰撞。
 */
export function reservationKey(
  r: Pick<LiveReservation, "channelName" | "programmeTitle" | "startAt" | "endAt">,
): string {
  return [r.channelName, r.programmeTitle, r.startAt, r.endAt].join("\u0001");
}

export function isReserved(
  list: LiveReservation[],
  target: Pick<LiveReservation, "channelName" | "programmeTitle" | "startAt" | "endAt">,
): boolean {
  const key = reservationKey(target);
  return list.some((r) => reservationKey(r) === key);
}

/**
 * 切换预约：已有则取消，没有则加入（按开始时间升序，超上限丢最晚的）。
 * rejected=true 表示预约已满且本次这条正是被上限截掉的最晚一条：
 * 以前无条件 added=true，界面提示“已预约”但列表里根本没有这条、
 * 到时也不会提醒。调用方须按 rejected 提示已满，不能当取消处理。
 */
export function toggleReservation(
  list: LiveReservation[],
  item: LiveReservation,
): { list: LiveReservation[]; added: boolean; rejected: boolean } {
  const key = reservationKey(item);
  if (list.some((r) => reservationKey(r) === key)) {
    return { list: list.filter((r) => reservationKey(r) !== key), added: false, rejected: false };
  }
  const next = [...list, item]
    .sort((a, b) => a.startAt - b.startAt)
    .slice(0, MAX_LIVE_RESERVATIONS);
  const added = next.some((r) => reservationKey(r) === key);
  return { list: next, added, rejected: !added };
}

/** 按唯一键删除一条（提醒弹过后删除，防重复弹） */
export function removeReservation(list: LiveReservation[], key: string): LiveReservation[] {
  return list.filter((r) => reservationKey(r) !== key);
}

/** 清理已结束的预约（endAt <= now） */
export function pruneExpiredReservations(
  list: LiveReservation[],
  nowMs: number,
): LiveReservation[] {
  return list.filter((r) => r.endAt > nowMs);
}

/**
 * 到时判定：开始前 1 分钟到节目结束前（含正在播）都算到时。
 * 多条同时到时取开始最早的一条，一次只弹一个，关掉后下一次检查再弹下一条。
 */
export function dueReservation(
  list: LiveReservation[],
  nowMs: number,
): LiveReservation | null {
  let due: LiveReservation | null = null;
  for (const r of list) {
    if (r.startAt - RESERVATION_REMIND_LEAD_MS <= nowMs && nowMs < r.endAt) {
      if (!due || r.startAt < due.startAt) due = r;
    }
  }
  return due;
}

/** 读侧校验：脏数据（非数组、字段缺失/类型不对、时间倒挂）一律剔除 */
export function sanitizeReservations(value: unknown): LiveReservation[] {
  if (!Array.isArray(value)) return [];
  const clean: LiveReservation[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const r = entry as Record<string, unknown>;
    if (
      typeof r.channelName !== "string" || !r.channelName ||
      typeof r.channelUrl !== "string" ||
      typeof r.programmeTitle !== "string" || !r.programmeTitle ||
      typeof r.startAt !== "number" || !Number.isFinite(r.startAt) ||
      typeof r.endAt !== "number" || !Number.isFinite(r.endAt) ||
      r.endAt <= r.startAt
    ) {
      continue;
    }
    const item: LiveReservation = {
      channelName: r.channelName,
      channelUrl: r.channelUrl,
      programmeTitle: r.programmeTitle,
      startAt: r.startAt,
      endAt: r.endAt,
    };
    const key = reservationKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(item);
  }
  clean.sort((a, b) => a.startAt - b.startAt);
  return clean.slice(0, MAX_LIVE_RESERVATIONS);
}
