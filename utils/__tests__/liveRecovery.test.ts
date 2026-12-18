import {
  LIVE_INITIAL_TIMEOUT_MS,
  LIVE_MAX_RECOVERY_ATTEMPTS,
  LIVE_RECOVERY_TIMEOUT_MS,
  LIVE_STABLE_RESET_MS,
  LIVE_STALL_TIMEOUT_MS,
  shouldRecoverLive,
} from "../liveRecovery";

describe("shouldRecoverLive（直播断流同台恢复判定）", () => {
  it("首播未成功就失败：不恢复，直接按坏源跳台", () => {
    expect(shouldRecoverLive({ hasPlayed: false, recoveryAttempts: 0 })).toBe(false);
  });

  it("已播出后卡顿/报错：先同台重载恢复", () => {
    expect(shouldRecoverLive({ hasPlayed: true, recoveryAttempts: 0 })).toBe(true);
    expect(shouldRecoverLive({ hasPlayed: true, recoveryAttempts: 1 })).toBe(true);
  });

  it("恢复次数用尽：不再恢复，上报坏源切线路/跳台", () => {
    expect(
      shouldRecoverLive({ hasPlayed: true, recoveryAttempts: LIVE_MAX_RECOVERY_ATTEMPTS }),
    ).toBe(false);
    expect(
      shouldRecoverLive({ hasPlayed: true, recoveryAttempts: LIVE_MAX_RECOVERY_ATTEMPTS + 1 }),
    ).toBe(false);
  });
});

describe("直播超时常量", () => {
  it("首播 15 秒、卡顿 30 秒、恢复等待 15 秒（与重写版口径对齐）", () => {
    expect(LIVE_INITIAL_TIMEOUT_MS).toBe(15_000);
    expect(LIVE_STALL_TIMEOUT_MS).toBe(30_000);
    expect(LIVE_RECOVERY_TIMEOUT_MS).toBe(15_000);
  });

  it("卡顿窗口长于首播窗口：清单刷新（约 9 秒一轮）有机会自恢复，不误杀", () => {
    expect(LIVE_STALL_TIMEOUT_MS).toBeGreaterThan(LIVE_INITIAL_TIMEOUT_MS);
  });

  it("稳定播满 60 秒才清零恢复次数，恢复上限为 2 次", () => {
    expect(LIVE_STABLE_RESET_MS).toBe(60_000);
    expect(LIVE_MAX_RECOVERY_ATTEMPTS).toBe(2);
  });
});
