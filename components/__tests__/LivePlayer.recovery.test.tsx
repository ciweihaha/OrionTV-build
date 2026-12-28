// 回归（第 9 轮）：直播同台恢复重载（replaceAsync）是异步的，期间用户
// 换台后，旧台重载的失败回调不能误报新台（上层 handlePlaybackError 按
// 当前频道跳台，误报会把刚切过去的新台跳走），也不能清掉新台的加载
// 超时计时；恢复重载本身失败（promise reject）时，剩余恢复次数还没
// 用完应先继续同台恢复，而不是直接上报坏源跳台。
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import LivePlayer from "../LivePlayer";

interface MockPlayer {
  status: string;
  playing: boolean;
  currentTime: number;
  duration: number;
  play: jest.Mock;
  replaceAsync: jest.Mock;
  addListener: jest.Mock;
  listeners: Record<string, ((payload: any) => void)[]>;
  emit: (event: string, payload: any) => void;
}

jest.mock("expo-video", () => {
  const listeners: Record<string, ((payload: any) => void)[]> = {};
  const player: MockPlayer = {
    status: "loading",
    playing: false,
    currentTime: 0,
    duration: NaN,
    play: jest.fn(),
    replaceAsync: jest.fn(() => Promise.resolve()),
    addListener: jest.fn((event: string, cb: (payload: any) => void) => {
      (listeners[event] = listeners[event] || []).push(cb);
      return {
        remove: () => {
          listeners[event] = listeners[event].filter((fn) => fn !== cb);
        },
      };
    }),
    listeners,
    emit: (event: string, payload: any) => {
      [...(listeners[event] || [])].forEach((cb) => cb(payload));
    },
  };
  (globalThis as any).__mockLivePlayer = player;
  return {
    VideoView: () => null,
    useVideoPlayer: jest.fn(() => player),
  };
});
jest.mock("expo-keep-awake", () => ({ useKeepAwake: jest.fn() }));

const player = () => (globalThis as any).__mockLivePlayer as MockPlayer;

function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("LivePlayer 同台恢复竞态", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    const p = player();
    p.status = "loading";
    p.playing = false;
    p.currentTime = 0;
    p.duration = NaN;
    p.play.mockClear();
    p.play.mockClear();
    p.replaceAsync.mockReset();
    p.replaceAsync.mockImplementation(() => Promise.resolve());
    Object.keys(p.listeners).forEach((k) => delete p.listeners[k]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function renderPlayer(streamUrl: string, onPlaybackError: jest.Mock) {
    let root!: TestRenderer.ReactTestRenderer;
    act(() => {
      root = TestRenderer.create(
        <LivePlayer
          streamUrl={streamUrl}
          onPlaybackStatusUpdate={jest.fn()}
          onPlaybackError={onPlaybackError}
        />,
      );
    });
    return root;
  }

  function playThenStall() {
    const p = player();
    act(() => {
      p.status = "readyToPlay";
      p.playing = true;
      p.emit("statusChange", { status: "readyToPlay" });
    });
    act(() => {
      p.status = "loading";
      p.emit("statusChange", { status: "loading" });
    });
    // 已播出后卡顿 30 秒 → 触发同台恢复重载
    act(() => {
      jest.advanceTimersByTime(30_000);
    });
  }

  it("恢复重载未完成时换台：旧台重载失败不误报新台、不清新台超时计时", async () => {
    const onPlaybackError = jest.fn();
    const pending = deferred();
    player().replaceAsync.mockImplementationOnce(() => pending.promise);
    const root = renderPlayer("https://example.com/a.m3u8", onPlaybackError);
    playThenStall();
    expect(player().replaceAsync).toHaveBeenCalledTimes(1);

    // 恢复重载还没回来，用户切到 B 台
    act(() => {
      root.update(
        <LivePlayer
          streamUrl="https://example.com/b.m3u8"
          onPlaybackStatusUpdate={jest.fn()}
          onPlaybackError={onPlaybackError}
        />,
      );
    });
    // 旧台（A）的重载这时才失败
    await act(async () => {
      pending.reject(new Error("old channel reload failed"));
      await Promise.resolve();
    });
    expect(onPlaybackError).not.toHaveBeenCalled();

    // B 台首播超时计时仍在：15 秒未就绪才上报（且只报一次）
    act(() => {
      jest.advanceTimersByTime(15_000);
    });
    expect(onPlaybackError).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it("恢复重载失败但恢复次数未用尽：继续同台恢复，不直接跳台", async () => {
    const onPlaybackError = jest.fn();
    const first = deferred();
    const second = deferred();
    player().replaceAsync
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const root = renderPlayer("https://example.com/a.m3u8", onPlaybackError);
    playThenStall();
    expect(player().replaceAsync).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.reject(new Error("reload 1 failed"));
      await Promise.resolve();
    });
    // 还有第 2 次恢复机会：应再次同台重载，而不是上报坏源
    expect(player().replaceAsync).toHaveBeenCalledTimes(2);
    expect(onPlaybackError).not.toHaveBeenCalled();

    // 第 2 次也失败：恢复次数用尽，上报坏源交上层跳台
    await act(async () => {
      second.reject(new Error("reload 2 failed"));
      await Promise.resolve();
    });
    expect(onPlaybackError).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it("恢复重载期间收到 error 事件：不重复消耗恢复次数，等重载结果决定", async () => {
    const onPlaybackError = jest.fn();
    const pending = deferred();
    player().replaceAsync.mockImplementationOnce(() => pending.promise);
    const root = renderPlayer("https://example.com/a.m3u8", onPlaybackError);
    playThenStall();
    expect(player().replaceAsync).toHaveBeenCalledTimes(1);

    // 重载还没 settle 就来 error（多半是同一次失败的双通道通知）：
    // 不能再开一次恢复把次数耗掉，也不能上报
    act(() => {
      player().emit("statusChange", {
        status: "error",
        error: { message: "reload failed" },
      });
    });
    expect(player().replaceAsync).toHaveBeenCalledTimes(1);
    expect(onPlaybackError).not.toHaveBeenCalled();

    // 重载成功回来、播出确认后一切正常，仍不上报
    await act(async () => {
      pending.resolve();
      await Promise.resolve();
    });
    act(() => {
      player().status = "readyToPlay";
      player().playing = true;
      player().emit("statusChange", { status: "readyToPlay" });
    });
    expect(onPlaybackError).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("重缓冲落后直播边缘过半个窗口：seek 跳回边缘，冷却内不重复跳", () => {
    const onPlaybackError = jest.fn();
    const root = renderPlayer("https://example.com/a.m3u8", onPlaybackError);
    const p = player();
    act(() => {
      p.status = "readyToPlay";
      p.playing = true;
      p.duration = 42;
      p.currentTime = 8; // 落后 34 秒，窗口 42 秒
      p.emit("statusChange", { status: "readyToPlay" });
    });
    act(() => {
      p.status = "loading";
      p.emit("statusChange", { status: "loading" });
    });
    // 跳到边缘前 12 秒拉最新分片，而不是追旧分片
    expect(p.currentTime).toBe(30);

    // seek 触发的再次 loading（位置又被报告为落后）冷却内不再跳
    act(() => {
      p.currentTime = 8;
      p.emit("statusChange", { status: "loading" });
    });
    expect(p.currentTime).toBe(8);
    expect(onPlaybackError).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("重缓冲但落后不多：不 seek，走原卡顿计时", () => {
    const onPlaybackError = jest.fn();
    const root = renderPlayer("https://example.com/a.m3u8", onPlaybackError);
    const p = player();
    act(() => {
      p.status = "readyToPlay";
      p.playing = true;
      p.duration = 42;
      p.currentTime = 30;
      p.emit("statusChange", { status: "readyToPlay" });
    });
    act(() => {
      p.status = "loading";
      p.emit("statusChange", { status: "loading" });
    });
    expect(p.currentTime).toBe(30);
    act(() => root.unmount());
  });
});
