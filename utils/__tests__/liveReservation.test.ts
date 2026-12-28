import {
  LiveReservation,
  MAX_LIVE_RESERVATIONS,
  RESERVATION_REMIND_LEAD_MS,
  dueReservation,
  isReserved,
  pruneExpiredReservations,
  removeReservation,
  reservationKey,
  sanitizeReservations,
  toggleReservation,
} from "../liveReservation";

const HOUR = 3600_000;
const BASE = 1_800_000_000_000; // 固定基准时刻，避免依赖真实时钟

function makeReservation(overrides: Partial<LiveReservation> = {}): LiveReservation {
  return {
    channelName: "CCTV-1 综合",
    channelUrl: "https://example.com/cctv1.m3u8",
    programmeTitle: "新闻联播",
    startAt: BASE + HOUR,
    endAt: BASE + 2 * HOUR,
    ...overrides,
  };
}

describe("reservationKey / isReserved（频道名+节目名+起止时间匹配）", () => {
  it("四要素全同才算同一条预约", () => {
    const item = makeReservation();
    expect(isReserved([item], item)).toBe(true);
    expect(isReserved([item], makeReservation({ channelName: "CCTV-2" }))).toBe(false);
    expect(isReserved([item], makeReservation({ programmeTitle: "焦点访谈" }))).toBe(false);
    expect(isReserved([item], makeReservation({ startAt: BASE + 2 * HOUR }))).toBe(false);
    expect(isReserved([item], makeReservation({ endAt: BASE + 3 * HOUR }))).toBe(false);
  });

  it("channelUrl 不同不影响匹配（同台换线路仍是同一条预约）", () => {
    const item = makeReservation();
    expect(
      isReserved([item], makeReservation({ channelUrl: "https://example.com/backup.m3u8" })),
    ).toBe(true);
  });

  it("台名/节目名含分隔符样式字符也不碰撞", () => {
    const a = makeReservation({ channelName: "A B", programmeTitle: "C" });
    const b = makeReservation({ channelName: "A", programmeTitle: "B C" });
    expect(reservationKey(a)).not.toBe(reservationKey(b));
  });
});

describe("toggleReservation（切换预约）", () => {
  it("没有时加入，added=true", () => {
    const item = makeReservation();
    const { list, added } = toggleReservation([], item);
    expect(added).toBe(true);
    expect(list).toEqual([item]);
  });

  it("已有时取消，added=false 且只删那一条", () => {
    const item = makeReservation();
    const other = makeReservation({ programmeTitle: "天气预报", startAt: BASE + 3 * HOUR, endAt: BASE + 4 * HOUR });
    const { list, added } = toggleReservation([item, other], item);
    expect(added).toBe(false);
    expect(list).toEqual([other]);
  });

  it("连切两次回到原样", () => {
    const item = makeReservation();
    const once = toggleReservation([], item);
    const twice = toggleReservation(once.list, item);
    expect(twice).toEqual({ list: [], added: false, rejected: false });
  });

  it("加入后按开始时间升序", () => {
    const late = makeReservation({ programmeTitle: "晚", startAt: BASE + 5 * HOUR, endAt: BASE + 6 * HOUR });
    const early = makeReservation({ programmeTitle: "早", startAt: BASE + HOUR, endAt: BASE + 2 * HOUR });
    const { list } = toggleReservation([late], early);
    expect(list.map((r) => r.programmeTitle)).toEqual(["早", "晚"]);
  });

  it("超上限丢最晚的，不无限增长", () => {
    const full = Array.from({ length: MAX_LIVE_RESERVATIONS }, (_, i) =>
      makeReservation({
        programmeTitle: `节目${i}`,
        startAt: BASE + (i + 2) * HOUR,
        endAt: BASE + (i + 3) * HOUR,
      }),
    );
    const earliest = makeReservation({ programmeTitle: "最早", startAt: BASE, endAt: BASE + HOUR });
    const { list } = toggleReservation(full, earliest);
    expect(list).toHaveLength(MAX_LIVE_RESERVATIONS);
    expect(list[0].programmeTitle).toBe("最早");
  });

  it("已满时加最晚的一条：被上限截掉，added=false 且 rejected=true（不假报已预约）", () => {
    const full = Array.from({ length: MAX_LIVE_RESERVATIONS }, (_, i) =>
      makeReservation({
        programmeTitle: `节目${i}`,
        startAt: BASE + (i + 2) * HOUR,
        endAt: BASE + (i + 3) * HOUR,
      }),
    );
    const latest = makeReservation({
      programmeTitle: "最晚",
      startAt: BASE + (MAX_LIVE_RESERVATIONS + 10) * HOUR,
      endAt: BASE + (MAX_LIVE_RESERVATIONS + 11) * HOUR,
    });
    const { list, added, rejected } = toggleReservation(full, latest);
    expect(added).toBe(false);
    expect(rejected).toBe(true);
    expect(list).toHaveLength(MAX_LIVE_RESERVATIONS);
    expect(list.some((r) => r.programmeTitle === "最晚")).toBe(false);
  });
});

describe("dueReservation（到时判定：开始前 1 分钟至结束前）", () => {
  const item = makeReservation(); // BASE+1h ~ BASE+2h

  it("开始前超过 1 分钟不到时", () => {
    expect(dueReservation([item], item.startAt - RESERVATION_REMIND_LEAD_MS - 1)).toBeNull();
  });

  it("开始前正好 1 分钟到时", () => {
    expect(dueReservation([item], item.startAt - RESERVATION_REMIND_LEAD_MS)).toEqual(item);
  });

  it("开始前 30 秒、刚开始、播到一半都到时", () => {
    expect(dueReservation([item], item.startAt - 30_000)).toEqual(item);
    expect(dueReservation([item], item.startAt)).toEqual(item);
    expect(dueReservation([item], item.startAt + HOUR / 2)).toEqual(item);
  });

  it("节目结束（含正好结束）不再提醒", () => {
    expect(dueReservation([item], item.endAt)).toBeNull();
    expect(dueReservation([item], item.endAt + HOUR)).toBeNull();
  });

  it("多条同时到时取开始最早的一条", () => {
    const later = makeReservation({
      programmeTitle: "稍晚",
      startAt: item.startAt + 30_000,
      endAt: item.endAt + HOUR,
    });
    expect(dueReservation([later, item], item.startAt)).toEqual(item);
  });

  it("空表不到时", () => {
    expect(dueReservation([], BASE)).toBeNull();
  });
});

describe("pruneExpiredReservations / removeReservation", () => {
  it("只清已结束的（含正好结束）", () => {
    const ended = makeReservation({ programmeTitle: "已结束", startAt: BASE - 2 * HOUR, endAt: BASE });
    const live = makeReservation();
    expect(pruneExpiredReservations([ended, live], BASE)).toEqual([live]);
  });

  it("提醒后按 key 删除防重复弹，删完不再到时", () => {
    const item = makeReservation();
    const next = removeReservation([item], reservationKey(item));
    expect(next).toEqual([]);
    expect(dueReservation(next, item.startAt)).toBeNull();
  });
});

describe("sanitizeReservations（读侧脏数据校验）", () => {
  it("非数组按空表", () => {
    expect(sanitizeReservations(null)).toEqual([]);
    expect(sanitizeReservations("x")).toEqual([]);
    expect(sanitizeReservations({})).toEqual([]);
  });

  it("剔除字段缺失/类型不对/时间倒挂的条目，保留合法条目", () => {
    const good = makeReservation();
    const dirty = [
      good,
      null,
      { ...good, channelName: "" },
      { ...good, programmeTitle: 123 },
      { ...good, startAt: "soon" },
      { ...good, startAt: BASE + 2 * HOUR, endAt: BASE + HOUR },
      { ...good, endAt: Number.NaN },
    ];
    expect(sanitizeReservations(dirty)).toEqual([good]);
  });

  it("重复条目去重并按开始时间排序", () => {
    const late = makeReservation({ programmeTitle: "晚", startAt: BASE + 5 * HOUR, endAt: BASE + 6 * HOUR });
    const early = makeReservation({ programmeTitle: "早" });
    expect(sanitizeReservations([late, early, { ...early }]).map((r) => r.programmeTitle))
      .toEqual(["早", "晚"]);
  });
});
