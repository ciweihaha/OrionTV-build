/**
 * 直播断流恢复判定（纯逻辑，供 LivePlayer 使用并单测）。
 *
 * 背景：自家直播清单窗口很短（央视台实测 3 个分片、约 15–22 秒，
 * TARGETDURATION 9 秒），且清单刷新偶尔返回旧序号（服务端缓存不一致，
 * 实测序号会倒退）。播放器播完已知窗口后进入缓冲，若此时直接按坏源
 * 跳台，用户看到的就是“播几十秒自动断/跳台”——其实同台重载一次
 * 拉到新清单就能续播。
 *
 * 策略：
 * - 首播加载超时仍 15 秒（坏源尽快跳台，与重写版一致）；
 * - 已播出过再卡顿，给 30 秒自恢复窗口（与重写版卡死看门狗一致）：
 *   清单刷新周期约 9 秒量级，15 秒判定会在新清单到达前误杀；
 * - 30 秒仍卡或播放报错，先同台重载（replaceAsync 同地址拉新清单）
 *   最多 2 次，仍失败才上报坏源交上层切备用线路/跳台；
 * - 稳定播满 60 秒后恢复次数清零，避免偶发断流累计到上限后
 *   再断就直接跳台；反之播几秒就断的台不会无限重载。
 */

/** 首播加载超时：15 秒未就绪按坏源处理 */
export const LIVE_INITIAL_TIMEOUT_MS = 15_000;

/** 已播出后卡顿超时：30 秒仍无数据才进入同台重载恢复 */
export const LIVE_STALL_TIMEOUT_MS = 30_000;

/** 同台重载恢复的单次等待：与首播一致，15 秒未就绪算恢复失败 */
export const LIVE_RECOVERY_TIMEOUT_MS = 15_000;

/** 同台重载恢复次数上限（超过后上报坏源，交上层切线路/跳台） */
export const LIVE_MAX_RECOVERY_ATTEMPTS = 2;

/** 稳定播满此时长后，恢复次数清零 */
export const LIVE_STABLE_RESET_MS = 60_000;

export interface LiveRecoveryState {
  /** 本条流是否已成功播出过（readyToPlay / playing） */
  hasPlayed: boolean;
  /** 本轮已用掉的同台重载恢复次数 */
  recoveryAttempts: number;
}

/**
 * 卡顿超时/播放错误时，是否先同台重载恢复而不是直接上报坏源。
 * 没播出过（首播失败）不恢复：坏源尽快跳台，不拖延。
 */
export function shouldRecoverLive(state: LiveRecoveryState): boolean {
  return state.hasPlayed && state.recoveryAttempts < LIVE_MAX_RECOVERY_ATTEMPTS;
}

// ---------- 重缓冲时跳回直播边缘（2026-12-27 直播卡顿排查） ----------
// 自家清单窗口约 36–48 秒（6 分片 × 6–8 秒）。卡顿/重缓冲期间播放位置
// 停在原地、窗口继续往前滚，落后超过半个窗口时再追旧分片只会反复
// rebuffer（旧分片可能已滚出窗口）；直接 seek 到接近边缘处，让播放器
// 拉最新分片续播。seek 目标离边缘留 12 秒（约 2 个分片）垫子，避免
// 贴边一抖就再卡。
//
// 适用性守卫（expo-video 的 duration/currentTime 语义随流而变，不满足
// 一律不跳、走原有同台重载恢复）：
// - 没播出过不跳（首播位置本就在边缘附近，跳了只会扰乱起播）；
// - duration 非有限（直播常见 Infinity/NaN）或不在 20–600 秒（窗口
//   量级之外：太短没必要跳、太长多半是点播/回看语义）不跳；
// - currentTime 非有限/为负/已越过 duration 不跳；
// - 落后量（duration - currentTime）须同时 > 18 秒且 > 窗口一半。

/** 落后直播边缘超过此时长（秒）才考虑跳边缘 */
export const LIVE_EDGE_MIN_LAG_SEC = 18;
/** seek 目标与直播边缘的距离（秒）：留约 2 个分片的缓冲垫 */
export const LIVE_EDGE_BACKOFF_SEC = 12;
/** 两次跳边缘的最小间隔：防 seek→loading→seek 循环 */
export const LIVE_EDGE_SEEK_COOLDOWN_MS = 60_000;

export interface LiveEdgeState {
  /** 本条流是否已成功播出过 */
  hasPlayed: boolean;
  /** 播放器报告的总时长/窗口时长（秒），直播可能为 Infinity/NaN */
  durationSec: number;
  /** 当前播放位置（秒） */
  currentTimeSec: number;
}

/**
 * 重缓冲时是否应跳回直播边缘；应跳时返回 seek 目标位置（秒），
 * 不适用返回 null（调用方走原有恢复逻辑）。
 */
export function liveEdgeSeekTarget(state: LiveEdgeState): number | null {
  const { hasPlayed, durationSec, currentTimeSec } = state;
  if (!hasPlayed) return null;
  if (!Number.isFinite(durationSec) || durationSec < 20 || durationSec > 600) return null;
  if (!Number.isFinite(currentTimeSec) || currentTimeSec < 0 || currentTimeSec >= durationSec) {
    return null;
  }
  const lagSec = durationSec - currentTimeSec;
  if (lagSec <= LIVE_EDGE_MIN_LAG_SEC || lagSec <= durationSec / 2) return null;
  const target = durationSec - LIVE_EDGE_BACKOFF_SEC;
  // 目标必须明显在当前位置之前（至少前进 6 秒），否则跳了没意义
  if (target <= currentTimeSec + 6) return null;
  return target;
}
