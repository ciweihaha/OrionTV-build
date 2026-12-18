import React, { useState, useEffect, useRef, useCallback } from "react";
import { View, StyleSheet, Text, ActivityIndicator } from "react-native";
import { VideoView, useVideoPlayer } from "expo-video";
import { useKeepAwake } from "expo-keep-awake";
import type { PlaybackStatus } from "@/stores/playerStore";
import { StyledButton } from "@/components/StyledButton";
import {
  LIVE_INITIAL_TIMEOUT_MS,
  LIVE_RECOVERY_TIMEOUT_MS,
  LIVE_STABLE_RESET_MS,
  LIVE_STALL_TIMEOUT_MS,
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

  const reportErrorOnce = useCallback((url: string | null) => {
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
  const stallHandlerRef = useRef<() => void>(() => {});
  const armStallTimer = useCallback(
    (ms: number) => {
      clearStallTimer();
      timeoutRef.current = setTimeout(() => stallHandlerRef.current(), ms);
    },
    [clearStallTimer],
  );

  stallHandlerRef.current = () => {
    if (!streamUrl) return;
    if (
      shouldRecoverLive({
        hasPlayed: hasPlayedRef.current,
        recoveryAttempts: recoveryAttemptsRef.current,
      })
    ) {
      recoveryAttemptsRef.current += 1;
      recoveringRef.current = true;
      setIsLoading(true);
      setIsTimeout(false);
      armStallTimer(LIVE_RECOVERY_TIMEOUT_MS);
      // 同地址重载：重新拉清单（旧清单窗口播完/序号倒退时靠它续上）。
      // 重载本身失败就不再等，直接按坏源上报。
      player.replaceAsync({ uri: streamUrl }).catch(() => {
        recoveringRef.current = false;
        clearStallTimer();
        setIsTimeout(true);
        setIsLoading(false);
        reportErrorOnce(streamUrl);
      });
      return;
    }
    recoveringRef.current = false;
    setIsTimeout(true);
    setIsLoading(false);
    reportErrorOnce(streamUrl);
  };

  // 播出确认：记 hasPlayed、撤卡顿计时、武装稳定计时（播满 60 秒
  // 恢复次数清零，偶发断流不累计；播几秒就断的台则不会无限重载）
  const confirmPlaying = useCallback(() => {
    hasPlayedRef.current = true;
    recoveringRef.current = false;
    clearStallTimer();
    clearStableTimer();
    stableTimerRef.current = setTimeout(() => {
      recoveryAttemptsRef.current = 0;
    }, LIVE_STABLE_RESET_MS);
  }, [clearStallTimer, clearStableTimer]);

  useEffect(() => {
    clearStallTimer();
    clearStableTimer();

    // 换台后重置“已上报”标记与恢复状态：同一个 URL 再次切回来失败时
    // 也要重新上报，否则切回之前坏过的台会卡在“加载失败”且不再跳台
    errorReportedForRef.current = null;
    hasPlayedRef.current = false;
    recoveryAttemptsRef.current = 0;
    recoveringRef.current = false;

    if (streamUrl) {
      setIsLoading(true);
      setIsTimeout(false);
      // 首播加载超时 15 秒：未播出过不做同台恢复，坏源尽快跳台
      armStallTimer(LIVE_INITIAL_TIMEOUT_MS);
    } else {
      setIsLoading(false);
      setIsTimeout(false);
    }

    return () => {
      clearStallTimer();
      clearStableTimer();
    };
  }, [streamUrl, armStallTimer, clearStallTimer, clearStableTimer]);

  // Bridge expo-video player events to the PlaybackStatus shape the
  // parent expects (same fields expo-av's AVPlaybackStatus carried).
  useEffect(() => {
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
        if (status === 'readyToPlay') {
          confirmPlaying();
          setIsLoading(false);
          setIsTimeout(false);
          // Autoplay live streams.
          player.play();
          emit({ isLoaded: true, isPlaying: player.playing, isBuffering: false, error: undefined });
        } else if (status === 'loading') {
          setIsLoading(true);
          clearStableTimer();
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
          );
          emit({ isLoaded: false, isBuffering: true });
        } else if (status === 'error') {
          clearStableTimer();
          clearStallTimer();
          if (
            shouldRecoverLive({
              hasPlayed: hasPlayedRef.current,
              recoveryAttempts: recoveryAttemptsRef.current,
            })
          ) {
            // 已播出过才报错（清单过期/序号倒退等）：先同台重载恢复，
            // 不直接跳台；恢复次数用尽后 stallHandlerRef 会上报坏源
            emit({ isLoaded: false, isPlaying: false, isBuffering: true });
            stallHandlerRef.current();
          } else {
            setIsLoading(false);
            setIsTimeout(true);
            emit({ isLoaded: false, isPlaying: false, isBuffering: false, error: error?.message });
            reportErrorOnce(streamUrl); // V1.5：播放错误交由上层跳台
          }
        }
      }),
      player.addListener('playingChange', ({ isPlaying }) => {
        if (isPlaying) {
          confirmPlaying();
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
