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
