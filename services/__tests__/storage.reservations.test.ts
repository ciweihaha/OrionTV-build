import { LiveReservationManager } from "../storage";
import type { LiveReservation } from "@/utils/liveReservation";

// 内存 AsyncStorage：get/set 往返，测持久化 blob
const mockStore = new Map<string, string>();
jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn(async (key: string) => mockStore.get(key) ?? null),
  setItem: jest.fn(async (key: string, value: string) => { mockStore.set(key, value); }),
  removeItem: jest.fn(async (key: string) => { mockStore.delete(key); }),
}));

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}));

jest.mock("@/utils/Logger", () => {
  const loggerStub = {
    withTag: () => ({
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }),
  };
  return { __esModule: true, default: loggerStub, Logger: loggerStub };
});

// 预约是纯本地存储，不应调 api；mock 仅为让 storage.ts 的 import 可解析
jest.mock("../api", () => ({
  api: {
    getPlayRecords: jest.fn(),
    savePlayRecord: jest.fn(),
    deletePlayRecord: jest.fn(),
    getFavorites: jest.fn(),
  },
}));

const RESERVATIONS_KEY = "mytv_live_reservations";
const HOUR = 3600_000;

function futureReservation(overrides: Partial<LiveReservation> = {}): LiveReservation {
  const now = Date.now();
  return {
    channelName: "CCTV-1 综合",
    channelUrl: "https://example.com/cctv1.m3u8",
    programmeTitle: "新闻联播",
    startAt: now + HOUR,
    endAt: now + 2 * HOUR,
    ...overrides,
  };
}

describe("LiveReservationManager（预约持久化）", () => {
  beforeEach(() => {
    mockStore.clear();
    jest.clearAllMocks();
  });

  it("toggle 加入后落盘，getAll 能读回", async () => {
    const item = futureReservation();
    const { list, added } = await LiveReservationManager.toggle(item);
    expect(added).toBe(true);
    expect(list).toEqual([item]);
    expect(JSON.parse(mockStore.get(RESERVATIONS_KEY) ?? "[]")).toEqual([item]);
    await expect(LiveReservationManager.getAll()).resolves.toEqual([item]);
  });

  it("toggle 同一条第二次取消预约", async () => {
    const item = futureReservation();
    await LiveReservationManager.toggle(item);
    const { list, added } = await LiveReservationManager.toggle(item);
    expect(added).toBe(false);
    expect(list).toEqual([]);
    await expect(LiveReservationManager.getAll()).resolves.toEqual([]);
  });

  it("remove 按 key 删除（提醒弹过后防重复弹）", async () => {
    const item = futureReservation();
    const other = futureReservation({ programmeTitle: "天气预报", startAt: item.startAt + 2 * HOUR, endAt: item.endAt + 2 * HOUR });
    await LiveReservationManager.toggle(item);
    await LiveReservationManager.toggle(other);
    const { reservationKey } = jest.requireActual("@/utils/liveReservation");
    const next = await LiveReservationManager.remove(reservationKey(item));
    expect(next).toEqual([other]);
    await expect(LiveReservationManager.getAll()).resolves.toEqual([other]);
  });

  it("getAll 清理已结束的预约、剔除脏数据", async () => {
    const now = Date.now();
    const ended = futureReservation({ programmeTitle: "已结束", startAt: now - 2 * HOUR, endAt: now - HOUR });
    const good = futureReservation();
    mockStore.set(RESERVATIONS_KEY, JSON.stringify([ended, good, { junk: true }, null]));
    await expect(LiveReservationManager.getAll()).resolves.toEqual([good]);
  });

  it("blob 损坏（非 JSON / 非数组）按无预约，不抛错", async () => {
    mockStore.set(RESERVATIONS_KEY, "not-json{{{");
    await expect(LiveReservationManager.getAll()).resolves.toEqual([]);
    mockStore.set(RESERVATIONS_KEY, JSON.stringify({ a: 1 }));
    await expect(LiveReservationManager.getAll()).resolves.toEqual([]);
  });
});
