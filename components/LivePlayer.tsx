import React, { useState, useEffect, useRef, useCallback } from "react";
import { View, StyleSheet, Text, ActivityIndicator } from "react-native";
import { VideoView, useVideoPlayer } from "expo-video";
import { useKeepAwake } from "expo-keep-awake";
import type { PlaybackStatus } from "@/stores/playerStore";
import { StyledButton } from "@/components/StyledButton";
import {
  LIVE_EDGE_SEEK_COOLDOWN_MS,
  LIVE_INITIAL_TIMEOUT_MS,
  LIVE_RECOVERY_TIMEOUT_MS,
  LIVE_STABLE_RESET_MS,
  LIVE_STALL_TIMEOUT_MS,
  liveEdgeSeekTarget,
  shouldRecoverLive,
} from "@/utils/liveRecovery";

interface LivePlayerProps {
  streamUrl: string | null;
  onPlaybackStatusUpdate: (status: PlaybackStatus) => void;
  /** V1.5：流加载失败/超时回调（每个 streamUrl 最多触发一次），供上层自动跳台 */
  onPlaybackError?: () => void;
  /** 失败页手动重试：上层重选当前频道（同台时换 key 重挂播放器） */
  onRetry?: () => void;
}

export default function LivePlayer({ streamUrl, onPlaybackStatusUpdate, onPlaybackError, onRetry }: LivePlayerProps) {
  const [isLoading, setIsLoading] = useState(false);
  const [isTimeout, setIsTimeout] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stableTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 断流恢复状态（见 utils/liveRecovery）：本条流是否播出过、已重载恢复
  // 几次、是否正在恢复重载中。换台时全部重置。
  const hasPlayedRef = useRef(false);
  const recoveryAttemptsRef = useRef(0);
  const recoveringRef = useRef(false);
  // 世代号：每次换台/卸载递增。恢复重载（replaceAsync）是异步的，期间
  // 用户换台后旧台的失败回调若照常执行，会误报新台（上层按当前频道
  // 跳台，把刚切过去的新台跳走）并清掉新台的超时计时；所有异步回调
  // （重载 settle、定时器、播放器事件）都先核对世代号，过期直接丢弃。
  const generationRef = useRef(0);
  // 恢复序号：每次同台恢复递增，旧一次恢复的 settle 回调不干扰新一次
  // （error 事件与重载失败双通道通知时，旧回调不能提前上报坏源）。
  const recoverySeqRef = useRef(0);
  // 最新一次恢复的 replaceAsync 是否还没 settle：没 settle 时来的
  // error 事件多半是同一次失败的双通道通知，等重载结果决定，
  // 不重复消耗恢复次数；已 settle 后来的 error 才是恢复后又失败。
  const replacePendingRef = useRef(false);
  // 上次跳直播边缘的时刻：seek 本身也会触发 loading 事件，冷却期内
  // 不再跳，防 seek→loading→seek 循环（判定见 utils/liveRecovery）
  const lastEdgeSeekAtRef = useRef(0);
  // V1.5：每个 streamUrl 只上报一次错误，避免上层重复跳台
  const errorReportedForRef = useRef<string | null>(null);
  // 最新错误回调的 ref：上层 handlePlaybackError 的依赖含 isPanelVisible，
  // 面板开关会改变其身份；但本组件的两个 effect 只依赖 streamUrl/player，
  // 面板开关不重跑，直接调 prop 会拿到过期闭包（isPanelVisible 恒为流开始
  // 加载时的 false），面板打开时仍自动跳台。ref 每渲染更新一次，
  // reportErrorOnce 永远调最新版本；不把 onPlaybackError 加进 effect 依赖，
  // 否则超时 effect 会在面板开关时重 arm，拖延超时判定。
  const onPlaybackErrorRef = useRef(onPlaybackError);
  onPlaybackErrorRef.current = onPlaybackError;
  useKeepAwake();

  // expo-video player: source changes auto-replace via replaceAsync.
  const player = useVideoPlayer(streamUrl ? { uri: streamUrl } : null);

  const reportErrorOnce = useCallback((url: string | null, generation: number) => {
    if (generation !== generationRef.current) return; // 旧台的迟到上报，丢弃
    if (!url || errorReportedForRef.current === url) return;
    errorReportedForRef.current = url;
    onPlaybackErrorRef.current?.();
  }, []);

  const clearStallTimer = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const clearStableTimer = useCallback(() => {
    if (stableTimerRef.current) {
      clearTimeout(stableTimerRef.current);
      stableTimerRef.current = null;
    }
  }, []);

  // 卡顿/加载超时到点时的处理（每渲染更新，定时器永远调最新版本，
  // 拿到当前 player/streamUrl，不受 effect 闭包过期影响）：
  // 已播出过且恢复次数未用尽 → 同台重载拉新清单续播；否则上报坏源。
  const stallHandlerRef = useRef<(generation: number) => void>(() => {});
  const armStallTimer = useCallback(
    (ms: number, generation: number) => {
      clearStallTimer();
      timeoutRef.current = setTimeout(() => {
        if (generation !== generationRef.current) return; // 旧台的计时，丢弃
        stallHandlerRef.current(generation);
      }, ms);
    },
    [clearStallTimer],
  );

  // 卡顿超时/播放错误/恢复重载失败的统一入口：恢复次数未用尽就同台
  // 重载再试（重载 promise reject 也走这里，剩余次数不浪费），用尽
  // 或首播失败才上报坏源交上层切线路/跳台。
  stallHandlerRef.current = (generation: number) => {
    if (!streamUrl || generation !== generationRef.current) return;
    if (
      shouldRecoverLive({
        hasPlayed: hasPlayedRef.current,
        recoveryAttempts: recoveryAttemptsRef.current,
      })
    ) {
      recoveryAttemptsRef.current += 1;
      const seq = ++recoverySeqRef.current;
      recoveringRef.current = true;
      replacePendingRef.current = true;
      setIsLoading(true);
      setIsTimeout(false);
      armStallTimer(LIVE_RECOVERY_TIMEOUT_MS, generation);
      // 同地址重载：重新拉清单（旧清单窗口播完/序号倒退时靠它续上）。
      const onSettled = (failed: boolean) => {
        // 换台/卸载后旧台回调、已被新一次恢复取代的旧回调、已播出
        // 确认（recovering 已清）后才迟到的失败，都不干扰当前播放
        if (generation !== generationRef.current || seq !== recoverySeqRef.current) return;
        replacePendingRef.current = false;
        if (failed && recoveringRef.current) {
          stallHandlerRef.current(generation);
        }
      };
      try {
        player.replaceAsync({ uri: streamUrl }).then(
          () => onSettled(false),
          () => onSettled(true),
        );
      } catch {
        onSettled(true);
      }
      return;
    }
    recoveringRef.current = false;
    replacePendingRef.current = false;
    clearStallTimer();
    setIsTimeout(true);
    setIsLoading(false);
    reportErrorOnce(streamUrl, generation);
  };

  // 播出确认：记 hasPlayed、撤卡顿计时、武装稳定计时（播满 60 秒
  // 恢复次数清零，偶发断流不累计；播几秒就断的台则不会无限重载）
  const confirmPlaying = useCallback(
    (generation: number) => {
      if (generation !== generationRef.current) return;
      hasPlayedRef.current = true;
      recoveringRef.current = false;
      replacePendingRef.current = false;
      clearStallTimer();
      clearStableTimer();
      stableTimerRef.current = setTimeout(() => {
        if (generation !== generationRef.current) return;
        recoveryAttemptsRef.current = 0;
      }, LIVE_STABLE_RESET_MS);
    },
    [clearStallTimer, clearStableTimer],
  );

  useEffect(() => {
    // 新一台新世代：旧台所有未 settle 的异步回调从此全部过期
    const generation = ++generationRef.current;
    clearStallTimer();
    clearStableTimer();

    // 换台后重置“已上报”标记与恢复状态：同一个 URL 再次切回来失败时
    // 也要重新上报，否则切回之前坏过的台会卡在“加载失败”且不再跳台
    errorReportedForRef.current = null;
    hasPlayedRef.current = false;
    recoveryAttemptsRef.current = 0;
    recoveringRef.current = false;
    replacePendingRef.current = false;
    lastEdgeSeekAtRef.current = 0;

    if (streamUrl) {
      setIsLoading(true);
      setIsTimeout(false);
      // 首播加载超时 15 秒：未播出过不做同台恢复，坏源尽快跳台
      armStallTimer(LIVE_INITIAL_TIMEOUT_MS, generation);
    } else {
      setIsLoading(false);
      setIsTimeout(false);
    }

    return () => {
      // 换台/卸载先让本台回调过期，再撤计时（顺序不能反：cleanup 与
      // 下一台 effect 之间迟到的旧回调也不能碰新台状态）
      generationRef.current += 1;
      clearStallTimer();
      clearStableTimer();
    };
  }, [streamUrl, armStallTimer, clearStallTimer, clearStableTimer]);

  // Bridge expo-video player events to the PlaybackStatus shape the
  // parent expects (same fields expo-av's AVPlaybackStatus carried).
  useEffect(() => {
    // 本 effect 在换台 effect 之后跑，读到的正是本台的世代号；换台后
    // 旧监听即使收到迟到事件（旧源的 error/playing）也直接丢弃，
    // 不误报新台、不把新台误记为已播出
    const generation = generationRef.current;
    const emit = (patch: Partial<PlaybackStatus>) => {
      onPlaybackStatusUpdate({
        isLoaded: player.status === 'readyToPlay',
        isPlaying: player.playing,
        isBuffering: player.status === 'loading',
        positionMillis: player.currentTime * 1000,
        durationMillis: Number.isFinite(player.duration) ? player.duration * 1000 : null,
        didJustFinish: false,
        ...patch,
      });
    };

    const subs = [
      player.addListener('statusChange', ({ status, error }) => {
        if (generation !== generationRef.current) return;
        if (status === 'readyToPlay') {
          confirmPlaying(generation);
          setIsLoading(false);
          setIsTimeout(false);
          // Autoplay live streams.
          player.play();
          emit({ isLoaded: true, isPlaying: player.playing, isBuffering: false, error: undefined });
        } else if (status === 'loading') {
          setIsLoading(true);
          clearStableTimer();
          // 重缓冲且已落后直播边缘过半个窗口：先 seek 跳回边缘拉最新
          // 分片，别追可能已滚出窗口的旧分片反复 rebuffer。不适用
          // （duration 非有限/位置语义不明等）时 liveEdgeSeekTarget
          // 返回 null，走下面原有卡顿计时+同台重载恢复。恢复重载中
          // 不跳（重载本身就是拉新清单回边缘）。
          if (
            hasPlayedRef.current &&
            !recoveringRef.current &&
            Date.now() - lastEdgeSeekAtRef.current >= LIVE_EDGE_SEEK_COOLDOWN_MS
          ) {
            const target = liveEdgeSeekTarget({
              hasPlayed: hasPlayedRef.current,
              durationSec: player.duration,
              currentTimeSec: player.currentTime,
            });
            if (target !== null) {
              lastEdgeSeekAtRef.current = Date.now();
              try {
                player.currentTime = target;
                player.play();
              } catch {
                // seek 失败不影响原有恢复路径
              }
            }
          }
          // 中途卡顿也会回到 loading：重新计时。已播出过给 30 秒自恢复
          // 窗口（清单刷新约 9 秒一轮，15 秒会在新清单到达前误杀跳台，
          // 表现为播几十秒自动断）；恢复重载中按 15 秒等就绪；首播 15 秒。
          // 超时后先同台重载恢复（见 stallHandlerRef），仍失败才跳台；
          // 否则直播中途断流只会一直转圈，永远不报错不跳台。
          armStallTimer(
            recoveringRef.current
              ? LIVE_RECOVERY_TIMEOUT_MS
              : hasPlayedRef.current
                ? LIVE_STALL_TIMEOUT_MS
                : LIVE_INITIAL_TIMEOUT_MS,
            generation,
          );
          emit({ isLoaded: false, isBuffering: true });
        } else if (status === 'error') {
          if (recoveringRef.current && replacePendingRef.current) {
            // 恢复重载还没 settle 就来的 error：多半是同一次失败的
            // 双通道通知（重载 promise 也会 reject）。等重载结果统一
            // 决定，不在这里重复消耗恢复次数、不撤恢复超时计时
            emit({ isLoaded: false, isPlaying: false, isBuffering: true });
            return;
          }
          clearStableTimer();
          clearStallTimer();
          if (hasPlayedRef.current) {
            // 已播出过才报错（清单过期/序号倒退等）：先同台重载恢复，
            // 不直接跳台；恢复次数用尽后 stallHandlerRef 会上报坏源
            emit({ isLoaded: false, isPlaying: false, isBuffering: true });
            stallHandlerRef.current(generation);
          } else {
            setIsLoading(false);
            setIsTimeout(true);
            emit({ isLoaded: false, isPlaying: false, isBuffering: false, error: error?.message });
            reportErrorOnce(streamUrl, generation); // V1.5：播放错误交由上层跳台
          }
        }
      }),
      player.addListener('playingChange', ({ isPlaying }) => {
        if (generation !== generationRef.current) return;
        if (isPlaying) {
          confirmPlaying(generation);
          setIsLoading(false);
          setIsTimeout(false);
        }
        emit({ isPlaying });
      }),
    ];

    return () => {
      subs.forEach((s) => s.remove());
    };
    // onPlaybackStatusUpdate is a stable parent callback (empty deps); re-subscribe per player/stream.
    // onPlaybackError is NOT stable (its deps include isPanelVisible) — it is read via
    // onPlaybackErrorRef, so the effects never capture a stale closure.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [player, streamUrl]);

  if (!streamUrl) {
    return (
      <View style={styles.container}>
        <Text style={styles.messageText}>按 OK 键选择频道</Text>
      </View>
    );
  }

  if (isTimeout) {
    return (
      <View style={styles.container}>
        <Text style={styles.messageText}>加载失败，请重试</Text>
        {/* 之前只有一句“请重试”，没有任何可点的重试入口：自动跳台耗尽后
            只能凭提示 toast 摸索左右键换台；给一个可聚焦的重试按钮 */}
        {onRetry && (
          <StyledButton
            text="重试"
            onPress={onRetry}
            style={styles.retryButton}
            // 电视上失败页打开时把焦点拉到重试按钮：否则焦点无处落，OK 按不到
            hasTVPreferredFocus
          />
        )}
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <VideoView
        player={player}
        style={styles.video}
        contentFit="contain"
        nativeControls={false}
      />
      {isLoading && (
        <View style={styles.loadingOverlay}>
          <ActivityIndicator size="large" color="#fff" />
          <Text style={styles.messageText}>加载中...</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "#000",
  },
  video: {
    flex: 1,
    alignSelf: "stretch",
  },
  messageText: {
    color: "#fff",
    fontSize: 16,
    marginTop: 10,
  },
  retryButton: {
    marginTop: 24,
    minWidth: 160,
  },
  loadingOverlay: {
    ...StyleSheet.absoluteFill,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "rgba(0, 0, 0, 0.5)",
  },
});
