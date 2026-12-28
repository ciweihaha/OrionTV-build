import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { View, FlatList, ScrollView, StyleSheet, ActivityIndicator, BackHandler, useTVEventHandler, Text, TouchableOpacity, TVFocusGuideView } from "react-native";
import type { TVRemoteEvent, ScrollViewInstance } from "react-native";
import { useRouter } from "expo-router";
import LivePlayer from "@/components/LivePlayer";
import { StyledButton } from "@/components/StyledButton";
import { getPlayableUrl, getCachedM3u, refreshM3u, prefetchLivePlaylists, Channel } from "@/services/m3u";
import { DEFAULT_EPG_URL, EpgData, getCachedEpg, isEpgCacheFresh, refreshEpg, findEpgForChannel, currentProgrammes, programmeProgress } from "@/services/epg";
import { ThemedView } from "@/components/ThemedView";
import { useSettingsStore } from "@/stores/settingsStore";
import { useResponsiveLayout } from "@/hooks/useResponsiveLayout";
import { getCommonResponsiveStyles } from "@/utils/ResponsiveStyles";
import ResponsiveNavigation from "@/components/navigation/ResponsiveNavigation";
import ResponsiveHeader from "@/components/navigation/ResponsiveHeader";
import { LiveChannelPrefsManager, LiveLastChannel, LiveReservationManager } from "@/services/storage";
import {
  LiveReservation,
  MAX_LIVE_RESERVATIONS,
  dueReservation,
  isReserved,
  reservationKey,
} from "@/utils/liveReservation";
import { Logger } from "@/utils/Logger";
import { Colors } from "@/constants/Colors";

const logger = Logger.withTag('LiveScreen');
const colors = Colors.dark;

// 天光云影同款常量：面板 15 秒无操作自动关闭（UI_SCREEN_AUTO_CLOSE_DELAY）
const PANEL_AUTO_CLOSE_MS = 15_000;
// 换台信息条显示时长：天光云影是 1.5 秒（UI_TEMP_PANEL_SCREEN_SHOW_DURATION），
// 这里多显示正在/稍后两个节目，4 秒才够看完
const TEMP_BAR_MS = 4000;
// 提示消息显示时长
const MESSAGE_MS = 3000;
// 数字换台：输入完成后提交的等待时间（毫秒）
const DIGIT_COMMIT_MS = 1500;
// 坏源自动跳台的连续失败上限（防死循环）
const MAX_AUTO_SKIP = 5;
// 收藏虚拟分组 key（不与真实分组名冲突）
const FAV_GROUP = "__fav__";
// 预约提醒检查粒度：15 秒一查（开始前 1 分钟窗口内必能查到）
const RESERVATION_CHECK_MS = 15_000;

/**
 * Android TV 数字键 keyCode → 数字：KEYCODE_0..9 = 7..16，
 * RN useTVEventHandler 对未映射键上报 String(keyCode)；同时兼容直接上报 "0"-"9" 的设备。
 */
const DIGIT_KEY_MAP: Record<string, string> = {
  "7": "0", "8": "1", "9": "2", "10": "3", "11": "4",
  "12": "5", "13": "6", "14": "7", "15": "8", "16": "9",
};

/** 换台信息条：频道信息（台号+台名+正在/稍后节目）或一条提示消息 */
type TempBarState = { kind: 'channel' } | { kind: 'message'; text: string };

/** 频道卡片布局（电视与触摸设备不同尺寸；getItemLayout 与样式共用同一份数字） */
function getCardLayout(deviceType: string) {
  const isTV = deviceType === 'tv';
  const isTab = deviceType === 'tablet';
  return {
    width: isTV ? 230 : isTab ? 190 : 160,
    height: isTV ? 84 : 72,
    gap: 14,
  };
}

/** 台号：全列表全局序号，两位补零（天光云影 channelNoText 同款） */
function channelNoText(index: number): string {
  return String(index + 1).padStart(2, '0');
}

/** 右上角日期时间：11月12日 周四 18:30 */
function formatDateTime(nowMs: number): string {
  const d = new Date(nowMs);
  const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 周${weekdays[d.getDay()]} ${hh}:${mm}`;
}

/** 节目时间：08:00 */
function formatProgrammeTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

interface ChannelCardProps {
  item: Channel;
  isFavRow: boolean;
  isCurrent: boolean;
  isFocused: boolean;
  isFav: boolean;
  now?: { title: string; progress: number };
  styles: ReturnType<typeof createResponsiveStyles>;
  onSelect: (channel: Channel) => void;
  onToggleFav: (channel: Channel) => void;
  onFocusCard: (channel: Channel, isFavRow: boolean) => void;
  /** 仅当前台（所属分组行）传入：面板打开时显式 focus() 把光标落到它身上 */
  cardRef?: React.Ref<any>;
  /** 节目单弹窗打开时传 false：面板在弹窗背后不可聚焦，焦点不出弹窗 */
  focusable?: boolean;
}

// 频道卡片（memo，模块级）：面板每次焦点移动都重渲染，旧版 renderChannelCard
// 是普通函数，所有可见卡片跟着全量重渲染。memo 后只有 isFocused/isCurrent/
// isFav/now 变化的卡片重渲染；now 每 30 秒 tick 才换引用，焦点移动不影响它。
const ChannelCard = React.memo(function ChannelCard({
  item,
  isFavRow,
  isCurrent,
  isFocused,
  isFav,
  now,
  styles,
  onSelect,
  onToggleFav,
  onFocusCard,
  cardRef,
  focusable = true,
}: ChannelCardProps) {
  return (
    <TouchableOpacity
      ref={cardRef}
      focusable={focusable}
      onPress={() => onSelect(item)}
      onLongPress={() => onToggleFav(item)}
      onFocus={() => onFocusCard(item, isFavRow)}
      // 当前台同时在收藏行和所属分组行出现：首选焦点只给所属分组那张卡，
      // 否则两张卡都抢焦点，落点不确定
      hasTVPreferredFocus={focusable && isCurrent && !isFavRow}
      activeOpacity={0.8}
      style={[
        styles.channelCard,
        isCurrent && styles.channelCardCurrent,
        isFocused && styles.channelCardFocused,
      ]}
    >
      <View style={styles.channelCardText}>
        <Text
          numberOfLines={1}
          style={[styles.channelCardName, isFocused && styles.channelCardTextFocused]}
        >
          {isFav ? `★ ${item.name}` : item.name}
        </Text>
        <Text
          numberOfLines={1}
          style={[styles.channelCardProgramme, isFocused && styles.channelCardTextFocused]}
        >
          {now?.title ?? ""}
        </Text>
      </View>
      {now && (
        <View style={styles.cardProgressTrack}>
          <View style={[isFocused ? styles.progressFillLight : styles.progressFill, { width: `${now.progress * 100}%` }]} />
        </View>
      )}
    </TouchableOpacity>
  );
});

export default function LiveScreen() {
  const m3uUrl = useSettingsStore((s) => s.m3uUrl);
  const router = useRouter();

  // 响应式布局配置
  const responsiveConfig = useResponsiveLayout();
  const commonStyles = getCommonResponsiveStyles(responsiveConfig);
  const { deviceType, spacing } = responsiveConfig;
  const cardLayout = useMemo(() => getCardLayout(deviceType), [deviceType]);

  const [channels, setChannels] = useState<Channel[]>([]);
  const [groupedChannels, setGroupedChannels] = useState<Record<string, Channel[]>>({});
  const [channelGroups, setChannelGroups] = useState<string[]>([]);
  const [favChannels, setFavChannels] = useState<LiveLastChannel[]>([]);
  // 收藏 URL 集合：原来每张卡每渲染都 favChannels.some() 一次（O(收藏数)），
  // 面板每 30 秒 tick + 每次焦点移动都全量重算；Set 查一次 O(1)
  const favUrlSet = useMemo(
    () => new Set(favChannels.map((f) => f.url)),
    [favChannels]
  );

  const [currentChannelIndex, setCurrentChannelIndex] = useState(0);
  /** 当前频道的线路下标（同名多地址频道合并而来，左右键切换） */
  const [currentUrlIdx, setCurrentUrlIdx] = useState(0);
  /** 重挂 LivePlayer 的序号：选了当前正在播的台时 index 不变，streamUrl 也不变，
   *  换 key 才能让播放器重新加载（重试坏台） */
  const [retrySeq, setRetrySeq] = useState(0);
  /** 手动重载 m3u 的序号：加载失败后点“重试”时 +1，触发 loadChannels 重新跑 */
  const [reloadSeq, setReloadSeq] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [isPanelVisible, setIsPanelVisible] = useState(false);
  /** 节目单数据（天光云影同款来源 ysp.ciweihaha.dpdns.org/epg.xml） */
  const [epg, setEpg] = useState<EpgData | null>(null);
  /** 节目单弹窗打开的频道（null = 关闭） */
  const [epgDialogChannel, setEpgDialogChannel] = useState<Channel | null>(null);
  /** 面板里最后聚焦的频道（菜单键打开它的节目单） */
  const [focusedChannel, setFocusedChannel] = useState<Channel | null>(null);
  // 焦点所在行：同一频道同时在收藏行和分组行出现时，只高亮真正获焦的那张卡
  //（只凭 channel id 判 isFocused，两张卡会同时高亮）
  const [focusedIsFavRow, setFocusedIsFavRow] = useState(false);
  /** 换台信息条（频道信息或提示消息），null = 隐藏 */
  const [tempBar, setTempBar] = useState<TempBarState | null>(null);
  /** 当前时间戳（30 秒一跳）：驱动右上角时钟与节目进度条刷新 */
  const [nowMs, setNowMs] = useState(() => Date.now());
  /** 节目单弹窗内当前聚焦的行下标（null = 还没聚焦到行）：焦点行强高亮靠它，
   *  原来只有“正在播”灰底，遥控器光标落在哪行根本看不出来 */
  const [epgFocusedIndex, setEpgFocusedIndex] = useState<number | null>(null);
  /** 已预约的未来节目（持久化在 AsyncStorage，见 LiveReservationManager） */
  const [reservations, setReservations] = useState<LiveReservation[]>([]);
  /** 节目单弹窗内预约切换的即时反馈文案（行状态之外再给一句明确提示） */
  const [epgFeedback, setEpgFeedback] = useState<string | null>(null);
  /** 到时提醒（null = 无）：started 区分“即将开始/已开始”文案 */
  const [reservationReminder, setReservationReminder] = useState<{
    reservation: LiveReservation;
    started: boolean;
  } | null>(null);
  /** 提醒弹窗内焦点落在哪个按钮（焦点强高亮，与节目单行同口径） */
  const [reminderFocusedButton, setReminderFocusedButton] = useState<'goto' | 'ignore'>('goto');

  const tempTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const panelTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const digitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const digitBufRef = useRef("");                          // TV 事件闭包内读最新缓冲
  const failCountRef = useRef(0);                          // 连续失败计数（坏源跳台）
  const triedLinesRef = useRef<Set<number>>(new Set());  // 本轮自动备用已试过的线路下标
  const lastChannelRestoredRef = useRef(false);            // 上次频道只恢复一次
  const channelsRef = useRef<Channel[]>([]);               // 数字换台闭包内读最新列表
  const currentChannelIndexRef = useRef(0);                // 刷新闭包内读最新序号
  const focusedChannelRef = useRef<Channel | null>(null);  // 面板打开后判用户是否已移动光标
  const panelScrollRef = useRef<ScrollViewInstance>(null);         // 面板纵向滚动（定位当前分组）
  const groupOffsetRef = useRef<Map<string, number>>(new Map()); // 分组在面板内的纵向偏移
  const rowListRefs = useRef<Map<string, FlatList<Channel>>>(new Map()); // 各分组横排列表
  const currentCardRef = useRef<any>(null);                // 当前台卡片（显式聚焦）
  const reservationsRef = useRef<LiveReservation[]>([]);   // 定时检查闭包内读最新预约表
  const reservationReminderRef = useRef<typeof reservationReminder>(null); // 同上：提醒开着不重复弹
  const reminderGotoRef = useRef<any>(null);               // 提醒“立即前往”按钮（显式聚焦）
  const epgPreferredRowRef = useRef<any>(null);            // 节目单首选行（正在播/首行，显式聚焦）
  const epgFocusedIndexRef = useRef<number | null>(null);  // 节目单焦点行（定时落焦闭包读最新值）

  useEffect(() => { channelsRef.current = channels; }, [channels]);
  useEffect(() => { reservationsRef.current = reservations; }, [reservations]);
  useEffect(() => { reservationReminderRef.current = reservationReminder; }, [reservationReminder]);
  useEffect(() => { currentChannelIndexRef.current = currentChannelIndex; }, [currentChannelIndex]);
  useEffect(() => { epgFocusedIndexRef.current = epgFocusedIndex; }, [epgFocusedIndex]);
  useEffect(() => { focusedChannelRef.current = focusedChannel; }, [focusedChannel]);

  // 时钟：30 秒刷新一次（右上角时间 + 节目进度）
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  // 组件卸载时清理全部定时器，防止 setState 到已卸载组件
  useEffect(() => {
    return () => {
      if (tempTimer.current) clearTimeout(tempTimer.current);
      if (panelTimer.current) clearTimeout(panelTimer.current);
      if (digitTimer.current) clearTimeout(digitTimer.current);
    };
  }, []);

  // 收藏频道加载（V1.5）
  useEffect(() => {
    LiveChannelPrefsManager.getFavChannels().then(setFavChannels).catch(() => {});
  }, []);

  // 预约表加载：读出时已清理已结束的预约（关应用期间错过的不会补弹已结束的，
  // 还没结束的会在下面定时检查里补弹一次）
  useEffect(() => {
    LiveReservationManager.getAll().then(setReservations).catch(() => {});
  }, []);

  // ---------- 换台信息条（天光云影 PanelTempScreen 同款） ----------

  const showTempBar = useCallback((state: TempBarState, ms: number) => {
    setTempBar(state);
    if (tempTimer.current) clearTimeout(tempTimer.current);
    tempTimer.current = setTimeout(() => setTempBar(null), ms);
  }, []);

  const showChannelTempBar = useCallback(() => {
    showTempBar({ kind: 'channel' }, TEMP_BAR_MS);
  }, [showTempBar]);

  const showMessage = useCallback((text: string) => {
    showTempBar({ kind: 'message', text }, MESSAGE_MS);
  }, [showTempBar]);

  const hideTempBar = useCallback(() => {
    if (tempTimer.current) clearTimeout(tempTimer.current);
    setTempBar(null);
  }, []);

  // ---------- 频道面板开关与 15 秒自动关闭 ----------

  const pokePanelTimer = useCallback(() => {
    if (panelTimer.current) clearTimeout(panelTimer.current);
    panelTimer.current = setTimeout(() => {
      setIsPanelVisible(false);
      setEpgDialogChannel(null);
      setEpgFocusedIndex(null);
      setEpgFeedback(null);
    }, PANEL_AUTO_CLOSE_MS);
  }, []);

  const openPanel = useCallback(() => {
    hideTempBar();
    // 选台光标先落当前台：高亮态立刻对准正在播的台，不等原生焦点
    // 慢慢找（hasTVPreferredFocus 在当前台不在首屏分组时常落空，
    // 焦点会停在面板顶部当前信息或第一张卡上，看着像没光标）
    const cur = channelsRef.current[currentChannelIndexRef.current];
    if (cur) {
      setFocusedChannel(cur);
      setFocusedIsFavRow(false);
    }
    setIsPanelVisible(true);
    pokePanelTimer();
  }, [hideTempBar, pokePanelTimer]);

  // 面板打开后把当前台滚进可视区并显式聚焦：纵向滚到当前分组、
  // 横向滚到当前台，再 focus() 当前卡。只靠 hasTVPreferredFocus 时，
  // 当前分组在折叠下方/当前台在横排深处，卡片未挂载或不在可视区，
  // 原生焦点落不到它身上。用户已在 220ms 内移动光标（focusedChannel
  // 已不是当前台）则不抢焦点。
  useEffect(() => {
    if (!isPanelVisible) return;
    const cur = channelsRef.current[currentChannelIndexRef.current];
    if (!cur) return;
    const group = cur.group || "Other";
    const idxInGroup = channelsRef.current
      .filter((c) => (c.group || "Other") === group)
      .findIndex((c) => c.id === cur.id);
    const scrollToCurrent = () => {
      const y = groupOffsetRef.current.get(group);
      if (y != null) {
        panelScrollRef.current?.scrollTo({ y: Math.max(0, y - 4), animated: false });
      }
      if (idxInGroup > 0) {
        try {
          rowListRefs.current.get(group)?.scrollToIndex({
            index: idxInGroup,
            viewPosition: 0.5,
            animated: false,
          });
        } catch {
          // 列表尚未量好尺寸时 scrollToIndex 会抛：initialScrollIndex 已兜底定位
        }
      }
    };
    const scrollTimer = setTimeout(scrollToCurrent, 120);
    const focusTimer = setTimeout(() => {
      if (focusedChannelRef.current?.id !== cur.id) return; // 用户已移动光标，不抢
      scrollToCurrent();
      if (deviceType === 'tv') currentCardRef.current?.focus();
    }, 220);
    return () => {
      clearTimeout(scrollTimer);
      clearTimeout(focusTimer);
    };
    // 只在面板开关时跑：channels/currentChannelIndex 经 ref 读最新值，
    // 入依赖会在面板打开期间换台/刷新时反复抢焦点
  }, [isPanelVisible, deviceType]);

  const closePanel = useCallback(() => {
    if (panelTimer.current) clearTimeout(panelTimer.current);
    setIsPanelVisible(false);
    setEpgDialogChannel(null);
    setEpgFocusedIndex(null);
    setEpgFeedback(null);
  }, []);

  // 返回键：预约提醒开着先关提醒（等同忽略），节目单弹窗开着先关弹窗，
  // 面板开着关面板（天光云影同款层级）
  useEffect(() => {
    if (!isPanelVisible && !epgDialogChannel && !reservationReminder) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (reservationReminder) {
        setReservationReminder(null);
        return true;
      }
      if (epgDialogChannel) {
        setEpgDialogChannel(null);
        setEpgFocusedIndex(null);
        setEpgFeedback(null);
        pokePanelTimer();
        return true;
      }
      closePanel();
      return true;
    });
    return () => sub.remove();
  }, [isPanelVisible, epgDialogChannel, reservationReminder, pokePanelTimer, closePanel]);

  // ---------- 分组构建（V1.5：有收藏时在最前插入收藏虚拟分组） ----------

  const buildGroups = useCallback((list: Channel[], favs: LiveLastChannel[]) => {
    const groups: Record<string, Channel[]> = {};
    if (favs.length > 0) {
      // 三轮闭环 R2：收藏分组过滤走 Set——原来每频道扫一遍收藏表
      // （频道数×收藏数），与卡片星标已改 Set 的口径对齐。
      const favUrls = new Set(favs.map((f) => f.url));
      groups[FAV_GROUP] = list.filter((c) => favUrls.has(c.url));
    }
    for (const channel of list) {
      const groupName = channel.group || "Other";
      if (!groups[groupName]) groups[groupName] = [];
      groups[groupName].push(channel);
    }
    return groups;
  }, []);

  // 收藏变化 → 重建分组（收藏虚拟组置顶）
  useEffect(() => {
    const groups = buildGroups(channels, favChannels);
    setGroupedChannels(groups);
    setChannelGroups(Object.keys(groups));
  }, [channels, favChannels, buildGroups]);

  // ---------- m3u 加载（V1.5：缓存秒进 + 后台刷新 + 恢复上次频道） ----------

  useEffect(() => {
    let cancelled = false;
    const loadChannels = async () => {
      if (!m3uUrl) return;
      setIsLoading(true);
      lastChannelRestoredRef.current = false;
      // step 1 恢复的频道 URL（同步记下）：刷新若在渲染同步 ref 之前完成，
      // currentChannelIndexRef/channelsRef 还是旧值，靠它重定位
      let restoredUrl: string | null = null;

      // 1) 缓存优先（内存 → 磁盘）：有缓存先渲染，直播页秒开
      const cached = await getCachedM3u(m3uUrl);
      if (cancelled) return;
      if (cached.length > 0) {
        setChannels(cached);
        setIsLoading(false);
        if (!lastChannelRestoredRef.current) {
          lastChannelRestoredRef.current = true;
          const last = await LiveChannelPrefsManager.getLastChannel();
          const idx = last ? cached.findIndex((c) => c.url === last.url) : -1;
          if (idx >= 0) {
            restoredUrl = cached[idx].url;
            setCurrentChannelIndex(idx);
          }
        }
      }

      // 2) 网络刷新（无缓存时这就是首次加载；有缓存时为后台更新）
      const fresh = await refreshM3u(m3uUrl);
      if (cancelled) return;
      if (fresh.length > 0) {
        setChannels(fresh);
        if (!lastChannelRestoredRef.current) {
          lastChannelRestoredRef.current = true;
          const last = await LiveChannelPrefsManager.getLastChannel();
          const idx = last ? fresh.findIndex((c) => c.url === last.url) : -1;
          if (idx >= 0) {
            setCurrentChannelIndex(idx);
          }
        } else {
          // 缓存已恢复过上次频道：刷新返回的列表可能重排/增删，旧序号会
          // 指向另一个台。按当前频道 URL 在新列表里重定位，找不到时钳制。
          // ref 优先（反映刷新期间用户切台），ref 未同步时用 step 1 记下的 URL。
          const currentUrl =
            channelsRef.current[currentChannelIndexRef.current]?.url ?? restoredUrl;
          if (currentUrl) {
            const newIdx = fresh.findIndex((c) => c.url === currentUrl);
            setCurrentChannelIndex(
              newIdx >= 0
                ? newIdx
                : Math.min(Math.max(0, currentChannelIndexRef.current), fresh.length - 1),
            );
          }
        }
      } else if (cached.length === 0) {
        logger.info("m3u load failed and no cache available");
      }
      setIsLoading(false);
    };
    loadChannels();
    return () => { cancelled = true; };
    // reloadSeq 只作重触发信号，effect 内不读它（与 retrySeq 同款用法）
  }, [m3uUrl, reloadSeq]);

  // 频道列表刷新后可能变短：当前索引越界时钳制到末尾，否则 currentChannel
  // 为 undefined，selectedChannelUrl 为 null，播放器黑屏
  useEffect(() => {
    if (channels.length > 0 && currentChannelIndex >= channels.length) {
      setCurrentChannelIndex(channels.length - 1);
    }
  }, [channels, currentChannelIndex]);

  // ---------- EPG 加载（与 m3u 同款：缓存秒显 + 后台刷新） ----------

  useEffect(() => {
    let cancelled = false;
    const loadEpg = async () => {
      const cached = await getCachedEpg(DEFAULT_EPG_URL);
      if (!cancelled && cached) setEpg(cached);
      // 缓存 6 小时内且仍含当前时刻的节目时跳过刷新：原来每次进直播页
      // 都无条件重下 + 全量解析整份 ~400KB 节目单，占着 JS 线程
      if (isEpgCacheFresh(DEFAULT_EPG_URL)) return;
      const fresh = await refreshEpg(DEFAULT_EPG_URL);
      if (!cancelled && fresh) setEpg(fresh);
    };
    loadEpg();
    return () => { cancelled = true; };
  }, []);

  // ---------- 当前频道与节目单 ----------

  const currentChannel = channels[currentChannelIndex];
  const selectedChannelUrl = currentChannel
    ? getPlayableUrl(currentChannel.urls[currentUrlIdx] ?? currentChannel.url)
    : null;

  // 相邻频道清单预取（2026-12-27 直播卡顿排查）：换台慢主因是取票
  // 冷启动（3–5 秒），落台 1.5 秒后把上下相邻台的清单拉一遍预热
  // 服务端取票，真切过去时已是热的。延迟 1.5 秒避开当前台起播抢
  // 带宽，也让快速连按换台时中间台不触发预取；去重/TTL/只拉
  // .m3u8（凤凰 FLV 不碰）在 prefetchLivePlaylists 内统一处理。
  useEffect(() => {
    if (channels.length < 2) return;
    const n = channels.length;
    const prev = channels[(currentChannelIndex - 1 + n) % n];
    const next = channels[(currentChannelIndex + 1) % n];
    const id = setTimeout(() => {
      prefetchLivePlaylists([prev?.urls[0] ?? prev?.url, next?.urls[0] ?? next?.url]);
    }, 1500);
    return () => clearTimeout(id);
  }, [channels, currentChannelIndex]);

  const currentEpgChannel = useMemo(
    () => (currentChannel ? findEpgForChannel(epg, currentChannel.tvgId, currentChannel.name) : null),
    [epg, currentChannel],
  );
  const currentProgrammesData = useMemo(
    () => currentProgrammes(currentEpgChannel, nowMs),
    [currentEpgChannel, nowMs],
  );

  /** 各频道正在播的节目（面板卡片用）：id → { 节目名， 进度 0..1 } */
  const epgNowById = useMemo(() => {
    const map: Record<string, { title: string; progress: number }> = {};
    if (!epg) return map;
    for (const ch of channels) {
      const e = findEpgForChannel(epg, ch.tvgId, ch.name);
      const cur = e ? currentProgrammes(e, nowMs) : null;
      if (cur?.now) {
        map[ch.id] = { title: cur.now.title, progress: programmeProgress(cur.now, nowMs) };
      }
    }
    return map;
  }, [epg, channels, nowMs]);

  // ---------- 选台 / 换台 / 切线路 ----------

  // 记住上次频道（V1.5）：换台/选台时保存
  const saveLastChannel = useCallback((channel: Channel) => {
    LiveChannelPrefsManager.saveLastChannel({ url: channel.url, name: channel.name }).catch(() => {});
  }, []);

  const selectChannelByIndex = useCallback((index: number, list: Channel[], isAutoSkip = false) => {
    if (index < 0 || index >= list.length) return;
    // 选了当前正在播的台（列表里重选之前失败的台、单频道列表自动跳台）：
    // index 没变，LivePlayer 的 streamUrl effect 不会重跑，坏台就卡在“加载失败”；
    // 换 key 重挂播放器才真正重试
    if (index === currentChannelIndex) {
      setRetrySeq((s) => s + 1);
    } else {
      setCurrentUrlIdx(0); // 换台回到主线路
      triedLinesRef.current.clear(); // 新频道：已试线路集合清空
    }
    setCurrentChannelIndex(index);
    // 只有手动换台才清零自动跳台计数：自动跳台走同一条路，清零会让
    // handlePlaybackError 的 MAX_AUTO_SKIP 上限永远到不了——全是坏源时
    // 无限循环跳台
    if (!isAutoSkip) failCountRef.current = 0;
    showChannelTempBar();
    saveLastChannel(list[index]);
  }, [currentChannelIndex, showChannelTempBar, saveLastChannel]);

  const handleSelectChannel = useCallback((channel: Channel) => {
    const globalIndex = channels.findIndex((c) => c.id === channel.id);
    if (globalIndex !== -1) {
      selectChannelByIndex(globalIndex, channels);
      closePanel();
    }
  }, [channels, selectChannelByIndex, closePanel]);

  const changeChannel = useCallback(
    (direction: "next" | "prev", isAutoSkip = false) => {
      const list = channelsRef.current;
      if (list.length === 0) return;
      const newIndex =
        direction === "next"
          ? (currentChannelIndex + 1) % list.length
          : (currentChannelIndex - 1 + list.length) % list.length;
      selectChannelByIndex(newIndex, list, isAutoSkip);
    },
    [currentChannelIndex, selectChannelByIndex]
  );

  /** 切线路（天光云影：左右键切同一频道的多条地址；单线路频道无动作） */
  const changeLine = useCallback((direction: "next" | "prev") => {
    const ch = channels[currentChannelIndex];
    if (!ch || ch.urls.length <= 1) return;
    const delta = direction === "next" ? 1 : -1;
    setCurrentUrlIdx((prev) => (prev + delta + ch.urls.length) % ch.urls.length);
    failCountRef.current = 0;
    triedLinesRef.current.clear(); // 手动切了新线路，自动备用尝试重新计
    showChannelTempBar();
  }, [channels, currentChannelIndex, showChannelTempBar]);

  // ---------- V1.5：数字键换台 ----------

  const commitDigits = useCallback(() => {
    const n = parseInt(digitBufRef.current, 10);
    digitBufRef.current = "";
    if (digitTimer.current) {
      clearTimeout(digitTimer.current);
      digitTimer.current = null;
    }
    const list = channelsRef.current;
    if (!isNaN(n) && n >= 1 && n <= list.length) {
      selectChannelByIndex(n - 1, list);
    } else if (!isNaN(n)) {
      showMessage(`无 ${n} 号频道`);
    }
  }, [selectChannelByIndex, showMessage]);

  const handleDigit = useCallback((digit: string) => {
    const next = (digitBufRef.current + digit).slice(-4); // 最多 4 位，超出丢最早
    digitBufRef.current = next;
    showMessage(`输入频道号：${next}`);
    // 唯一匹配立即切换：存在该号且不存在以它为前缀的更大号（如输入 5 但列表有 50+）
    const n = parseInt(next, 10);
    const list = channelsRef.current;
    // 以 n 为前缀的最小更大号是 n*10（如 5 → 50）：列表长度达到它才说明可能存在，
    // 原来用 (n+1)*10 高了一个量级——列表 55 个台时输 5 会直接切到 5 台，
    // 再也输不出 50-55
    const hasLonger = !isNaN(n) && list.length >= n * 10;
    if (!isNaN(n) && n >= 1 && n <= list.length && !hasLonger) {
      commitDigits();
      return;
    }
    if (digitTimer.current) clearTimeout(digitTimer.current);
    digitTimer.current = setTimeout(commitDigits, DIGIT_COMMIT_MS);
  }, [commitDigits, showMessage]);

  // ---------- V1.5：收藏当前频道 ----------

  const toggleFavCurrent = useCallback(async () => {
    const ch = channelsRef.current[currentChannelIndex];
    if (!ch) return;
    try {
      const added = await LiveChannelPrefsManager.toggleFavChannel({ url: ch.url, name: ch.name });
      setFavChannels(await LiveChannelPrefsManager.getFavChannels());
      showMessage(`${ch.name}  ${added ? "★ 已收藏" : "已取消收藏"}`);
    } catch {
      showMessage("收藏失败，请重试");
    }
  }, [currentChannelIndex, showMessage]);

  const toggleFavChannelItem = useCallback(async (channel: Channel) => {
    try {
      const added = await LiveChannelPrefsManager.toggleFavChannel({ url: channel.url, name: channel.name });
      const favs = await LiveChannelPrefsManager.getFavChannels();
      setFavChannels(favs);
      showMessage(`${channel.name}  ${added ? "★ 已收藏" : "已取消收藏"}`);
      pokePanelTimer();
    } catch {
      showMessage("收藏失败，请重试");
    }
  }, [showMessage, pokePanelTimer]);

  // ---------- V1.5：坏源自动跳台 ----------

  const handlePlaybackError = useCallback(() => {
    const list = channelsRef.current;
    if (list.length === 0) return;
    failCountRef.current += 1;
    if (failCountRef.current > MAX_AUTO_SKIP) {
      showMessage("连续切换失败，请按上下键手动换台");
      return;
    }
    // 频道面板打开时不自动跳台（用户正在浏览），只提示
    if (isPanelVisible) {
      showMessage("信号异常，请重新选择频道");
      return;
    }
    // 先试同频道备用线路：多线路频道主线路挂掉时直接跳下一频道会丢台。
    // 不直接调 changeLine——它会把 failCountRef 清零，MAX_AUTO_SKIP 上限
    // 永远到不了（全是坏源时无限循环）。这里只推进 currentUrlIdx，
    // failCountRef 继续累积；全部线路试完才跳台。
    // 用集合记已试线路（不用计数器）：计数器假设总是从线路 0 起步，
    // 但播放成功会清零，起步点可能是任意中间线路——从线路 1 起步时
    // 线路 0 在本轮从未被重试就直接跳台了（它只在数小时前的上一轮失败过）。
    const currentChannel = list[currentChannelIndexRef.current];
    const urlCount = currentChannel?.urls.length ?? 0;
    if (urlCount > 1) {
      triedLinesRef.current.add(currentUrlIdx);
      for (let i = 1; i < urlCount; i++) {
        const nextIdx = (currentUrlIdx + i) % urlCount;
        if (!triedLinesRef.current.has(nextIdx)) {
          setCurrentUrlIdx(nextIdx);
          showMessage(`信号异常，正在尝试备用线路 ${nextIdx + 1}/${urlCount}…`);
          return;
        }
      }
      // 全部线路都试过，往下跳台
    }
    // 先换台（会刷出新台的信息条），再盖上提示消息，用户才能看到原因
    changeChannel("next", true);
    showMessage("信号异常，自动切换下一频道…");
  }, [changeChannel, currentUrlIdx, isPanelVisible, showMessage]);

  const handlePlaybackStatus = useCallback((status: { isLoaded?: boolean; isPlaying?: boolean }) => {
    if (status.isLoaded && status.isPlaying) {
      failCountRef.current = 0; // 播放成功清零
      triedLinesRef.current.clear(); // 当前线路可用，已试线路集合清零
    }
  }, []);

  // ---------- 节目单弹窗：左右键切换频道 ----------

  const switchEpgDialogChannel = useCallback((direction: 1 | -1) => {
    if (!epgDialogChannel) return;
    const list = channelsRef.current;
    const idx = list.findIndex((c) => c.id === epgDialogChannel.id);
    if (idx < 0 || list.length === 0) return;
    setEpgDialogChannel(list[(idx + direction + list.length) % list.length]);
    // 换了频道节目单：旧频道的行焦点/反馈不能串过来，焦点等新列表
    // 首选行（正在播）onFocus 再记
    setEpgFocusedIndex(null);
    setEpgFeedback(null);
    pokePanelTimer();
  }, [epgDialogChannel, pokePanelTimer]);

  const closeEpgDialog = useCallback(() => {
    setEpgDialogChannel(null);
    setEpgFocusedIndex(null);
    setEpgFeedback(null);
    pokePanelTimer();
  }, [pokePanelTimer]);

  // ---------- 节目预约：切换 / 到时提醒 ----------

  /** 节目单行 OK/点按：未来节目切换预约（不关弹窗）；正在播/已播切到该台并关 */
  const handleEpgProgrammePress = useCallback(
    async (channel: Channel, programme: { title: string; startAt: number; endAt: number }) => {
      pokePanelTimer();
      if (programme.startAt > Date.now()) {
        try {
          const { list, added, rejected } = await LiveReservationManager.toggle({
            channelName: channel.name,
            channelUrl: channel.url,
            programmeTitle: programme.title,
            startAt: programme.startAt,
            endAt: programme.endAt,
          });
          setReservations(list);
          setEpgFeedback(
            rejected
              ? `预约已满（最多 ${MAX_LIVE_RESERVATIONS} 个），请先取消一些再预约《${programme.title}》`
              : added
                ? `✓ 已预约 ${formatProgrammeTime(programme.startAt)}《${programme.title}》，开始前 1 分钟在直播页提醒`
                : `已取消预约《${programme.title}》`,
          );
        } catch {
          setEpgFeedback("预约失败，请重试");
        }
        return;
      }
      // 正在播/已播：切到该台（已在该台就只关弹窗，不重载打断播放）
      if (channelsRef.current[currentChannelIndexRef.current]?.id === channel.id) {
        closePanel();
      } else {
        handleSelectChannel(channel);
      }
    },
    [pokePanelTimer, closePanel, handleSelectChannel],
  );

  // 到时检查：直播页内 15 秒一查。开始前 1 分钟至结束前弹提醒，
  // 弹的同时删掉该预约防重复弹；提醒开着时不叠弹，关掉后下一查
  // 再弹下一条到时的。关应用不提醒（无后台通知），下次进直播页
  // 节目还没结束会补弹、已结束的预约读出时已清理。
  useEffect(() => {
    const check = () => {
      if (reservationReminderRef.current) return;
      const now = Date.now();
      const due = dueReservation(reservationsRef.current, now);
      if (!due) return;
      // 先从本地表摘掉再落盘删除：落盘慢/失败也不重复弹
      setReservations((prev) => prev.filter((r) => reservationKey(r) !== reservationKey(due)));
      LiveReservationManager.remove(reservationKey(due)).then(setReservations).catch(() => {});
      if (panelTimer.current) clearTimeout(panelTimer.current);
      setIsPanelVisible(false);
      setEpgDialogChannel(null);
      setEpgFocusedIndex(null);
      setEpgFeedback(null);
      setReminderFocusedButton('goto');
      setReservationReminder({ reservation: due, started: now >= due.startAt });
    };
    check();
    const id = setInterval(check, RESERVATION_CHECK_MS);
    return () => clearInterval(id);
  }, [reservations]);

  // 提醒弹出后遥控焦点落“立即前往”：hasTVPreferredFocus 之外再显式
  // focus() 一次（面板/弹窗刚关时首选焦点常落空，与选台光标同坑）
  useEffect(() => {
    if (!reservationReminder || deviceType !== 'tv') return;
    const id = setTimeout(() => reminderGotoRef.current?.focus(), 120);
    return () => clearTimeout(id);
  }, [reservationReminder, deviceType]);

  // 节目单弹窗打开/左右切台后遥控焦点显式落首选行（正在播，无则首行）：
  // 只靠 hasTVPreferredFocus 时焦点已在面板卡片上，新挂载的行抢不到
  // （与选台光标/提醒按钮同坑，那两处都已显式 focus()，节目单漏了——
  // 用户反馈“预约那块光标聚焦不了”即此因）。节目单晚到（打开时为空、
  // EPG 随后才到）时 programmes 长度变化重跑补落；用户已在弹窗内移动
  // 光标（epgFocusedIndex 非空）则不抢。两次尝试兜 FlatList 首帧未挂载。
  const epgProgrammeCount = epgDialogChannel
    ? (findEpgForChannel(epg, epgDialogChannel.tvgId, epgDialogChannel.name)?.programmes.length ?? 0)
    : 0;
  useEffect(() => {
    if (!epgDialogChannel || deviceType !== 'tv' || epgProgrammeCount === 0) return;
    const timers = [120, 400].map((ms) => setTimeout(() => {
      if (epgFocusedIndexRef.current == null) epgPreferredRowRef.current?.focus();
    }, ms));
    return () => timers.forEach(clearTimeout);
  }, [epgDialogChannel, deviceType, epgProgrammeCount]);

  // 节目单关闭后焦点回面板当前台卡：弹窗行卸载后焦点无处落，
  // 面板打开 effect（key 只有 isPanelVisible）不会重跑补落。
  const prevEpgDialogRef = useRef<Channel | null>(null);
  useEffect(() => {
    const wasOpen = prevEpgDialogRef.current != null;
    prevEpgDialogRef.current = epgDialogChannel;
    if (!wasOpen || epgDialogChannel || !isPanelVisible || deviceType !== 'tv') return;
    const id = setTimeout(() => currentCardRef.current?.focus(), 120);
    return () => clearTimeout(id);
  }, [epgDialogChannel, isPanelVisible, deviceType]);

  const handleReminderGoto = useCallback(() => {
    const target = reservationReminder?.reservation;
    setReservationReminder(null);
    if (!target) return;
    const list = channelsRef.current;
    const idx = list.findIndex((c) => c.url === target.channelUrl);
    const byName = idx >= 0 ? idx : list.findIndex((c) => c.name === target.channelName);
    if (byName >= 0) {
      selectChannelByIndex(byName, list);
    } else {
      showMessage(`未找到频道 ${target.channelName}`);
    }
  }, [reservationReminder, selectChannelByIndex, showMessage]);

  const handleReminderIgnore = useCallback(() => {
    setReservationReminder(null);
  }, []);

  // ---------- 电视遥控器（天光云影映射） ----------
  // 播放界面：上/下换台，左/右切线路，OK 打开频道面板，菜单收藏当前台，数字键输台号
  // 面板打开时：方向键走原生焦点移动，菜单键打开焦点频道的节目单
  // 节目单弹窗：左/右切换频道节目单，OK 按聚焦行（预约/切台），返回关闭
  // 预约提醒：方向键选按钮，OK 按聚焦按钮，返回忽略

  const handleTVEvent = useCallback(
    (event: TVRemoteEvent) => {
      if (deviceType !== 'tv') return;
      const t = event.eventType ?? "";

      // 以下离散按键（含数字键、弹窗内的左右/确认）只响应松键
      // （eventKeyAction === 1）：原生层对同一按键在 ACTION_DOWN 与
      // ACTION_UP 各发一次事件（第 97 轮），不守会一次按键执行两次——
      // 左右换台一次连跳两台、菜单收藏刚加上就又被取消、节目单弹窗
      // 里左右切台一次跳两台。数字键走的是同一条 useTVEventHandler
      // 事件通道，原来数字分支在守卫之前先行返回，每按一位数字会输入
      // 两次（如按 5 变 55），现统一移到守卫之后。eventKeyAction 缺失
      // （NaN）的设备不受守卫影响，仍按原样处理。
      // TODO（需真机验证）：以上依据是代码分析（同一事件通道 + 原生层双发注释），
      // 未在真机上验证数字键是否确实双发；若真机上数字键只发按下事件，本分支需要
      // 改回守卫之前。
      const keyAction = Number(event.eventKeyAction);
      if (!Number.isNaN(keyAction) && keyAction !== 1) {
        return; // 按下那次不处理，只处理松键那次
      }

      // 预约提醒开着：全部放行给原生焦点（左右选按钮、OK 按聚焦的按钮），
      // 不能让 OK 落到下面的开面板/换台逻辑
      if (reservationReminder) return;

      // 节目单弹窗打开时：左右切台节目单；OK 交给聚焦行的 onPress
      // （未来节目切换预约、正在播/已播切台），不再无条件关闭；
      // 上下留给列表焦点，返回键关闭走 BackHandler
      if (epgDialogChannel) {
        if (t === "left") { switchEpgDialogChannel(-1); return; }
        if (t === "right") { switchEpgDialogChannel(1); return; }
        return;
      }

      // 面板打开时：菜单键打开焦点频道的节目单；其余事件放行给原生焦点移动
      if (isPanelVisible) {
        if (t === "menu") {
          const target = focusedChannel ?? channels[currentChannelIndex];
          if (target) {
            setEpgDialogChannel(target);
            setEpgFocusedIndex(null);
            setEpgFeedback(null);
            pokePanelTimer();
          }
        }
        return;
      }

      // 数字键换台（V1.5）
      const digit = /^[0-9]$/.test(t) ? t : DIGIT_KEY_MAP[t];
      if (digit) {
        handleDigit(digit);
        return;
      }
      if (t === "menu") {
        toggleFavCurrent();
        return;
      }
      // 失败页重试：当前台失败过且之后没成功过（failCount 未清零）时，
      // OK 键重选当前台（同台换 key 重挂播放器）；平时 OK 键打开频道面板。
      // 但自动跳台已耗尽（failCount > MAX_AUTO_SKIP）时同台重试无意义，
      // OK 改开面板让用户手动选台——否则 OK 永远被重试劫持，面板打不开。
      if (t === "select") {
        // 无频道时不处理：空态指引按钮（去设置/重试）自带焦点与 onPress，
        // 这里若同时 openPanel，两个通道都会触发（跳转/重载背后盖上空面板）
        if (channels.length === 0) return;
        if (failCountRef.current > 0 && failCountRef.current <= MAX_AUTO_SKIP) {
          selectChannelByIndex(currentChannelIndex, channels);
        } else {
          openPanel();
        }
        return;
      }
      if (t === "up") changeChannel("prev");
      else if (t === "down") changeChannel("next");
      else if (t === "left") changeLine("prev");
      else if (t === "right") changeLine("next");
    },
    [deviceType, epgDialogChannel, reservationReminder, isPanelVisible, focusedChannel, channels, currentChannelIndex,
      switchEpgDialogChannel, pokePanelTimer, handleDigit, toggleFavCurrent,
      selectChannelByIndex, openPanel, changeChannel, changeLine]
  );

  useTVEventHandler(deviceType === 'tv' ? handleTVEvent : () => {});

  // 动态样式：createResponsiveStyles 每 render 都重新 StyleSheet.create，
  // 用 useMemo memo 化，只随 deviceType/spacing/cardLayout 变化重建
  const dynamicStyles = useMemo(
    () => createResponsiveStyles(deviceType, spacing, cardLayout),
    [deviceType, spacing, cardLayout],
  );

  // ---------- 渲染：换台信息条 ----------

  const renderTempBar = () => {
    if (!tempBar) return null;
    // 面板打开时：频道信息条不显示（面板底部已有当前频道信息），但提示
    // 消息必须显示——handlePlaybackError 在面板打开时只发消息不跳台，
    // 原来这里直接 return null，消息被面板盖住用户永远看不到
    if (tempBar.kind === 'message') {
      return (
        <View style={dynamicStyles.tempBar}>
          <Text style={dynamicStyles.tempMessage}>{tempBar.text}</Text>
        </View>
      );
    }
    if (isPanelVisible) return null;
    if (!currentChannel) return null;
    const now = currentProgrammesData?.now ?? null;
    const next = currentProgrammesData?.next ?? null;
    return (
      <View style={dynamicStyles.tempBar}>
        <View style={dynamicStyles.tempChannelRow}>
          <Text style={dynamicStyles.tempChannelNo}>{channelNoText(currentChannelIndex)}</Text>
          <Text style={dynamicStyles.tempChannelName} numberOfLines={1}>{currentChannel.name}</Text>
          {currentChannel.urls.length > 1 && (
            <Text style={dynamicStyles.lineBadge}>{`${currentUrlIdx + 1}/${currentChannel.urls.length}`}</Text>
          )}
        </View>
        <Text style={dynamicStyles.tempProgramme} numberOfLines={1}>
          {`正在播放：${now?.title ?? "无节目"}`}
        </Text>
        <Text style={dynamicStyles.tempProgramme} numberOfLines={1}>
          {`稍后播放：${next?.title ?? "无节目"}`}
        </Text>
        {now && (
          <View style={dynamicStyles.progressTrack}>
            <View style={[dynamicStyles.progressFill, { width: `${programmeProgress(now, nowMs) * 100}%` }]} />
          </View>
        )}
      </View>
    );
  };

  // ---------- 渲染：面板底部当前频道信息 ----------

  const renderPanelCurrentInfo = () => {
    if (!currentChannel) return null;
    const now = currentProgrammesData?.now ?? null;
    const next = currentProgrammesData?.next ?? null;
    return (
      <TouchableOpacity
        activeOpacity={0.8}
        focusable={!epgDialogChannel}
        onPress={() => {
          setEpgDialogChannel(currentChannel);
          setEpgFocusedIndex(null);
          setEpgFeedback(null);
          // 与菜单键打开节目单同口径刷新 15 秒计时：触摸点开时 onFocus
          // 不一定触发，不刷新会在打开后不久被面板自动关闭连弹窗一起关掉
          pokePanelTimer();
        }}
        onFocus={pokePanelTimer}
        style={dynamicStyles.panelCurrentInfo}
      >
        <View style={dynamicStyles.panelCurrentNameRow}>
          <Text style={dynamicStyles.panelCurrentName} numberOfLines={1}>{currentChannel.name}</Text>
          {currentChannel.urls.length > 1 && (
            <Text style={dynamicStyles.lineBadge}>{`${currentUrlIdx + 1}/${currentChannel.urls.length}`}</Text>
          )}
        </View>
        <Text style={dynamicStyles.panelCurrentProgramme} numberOfLines={1}>
          {`正在播放：${now?.title ?? "无节目"}`}
        </Text>
        <Text style={dynamicStyles.panelCurrentProgramme} numberOfLines={1}>
          {`稍后播放：${next?.title ?? "无节目"}`}
        </Text>
        {now && (
          <View style={dynamicStyles.progressTrack}>
            <View style={[dynamicStyles.progressFill, { width: `${programmeProgress(now, nowMs) * 100}%` }]} />
          </View>
        )}
      </TouchableOpacity>
    );
  };

  // ---------- 渲染：频道卡片（台名 + 正在播的节目 + 进度条） ----------

  // 卡片获焦回调：稳定引用，ChannelCard memo 的 prop 之一（内联箭头会
  // 让 memo 每渲染都失效）。同时记下焦点所在行（收藏行/分组行），供
  // isFocused 判定——同一频道在两行都出现时只高亮获焦的那张卡。
  const handleFocusCard = useCallback((ch: Channel, isFavRow: boolean) => {
    setFocusedChannel(ch);
    setFocusedIsFavRow(isFavRow);
    pokePanelTimer();
  }, [pokePanelTimer]);

  // 频道卡片（memo）：面板每次焦点移动都会重渲染，旧 renderChannelCard 是
  // 普通函数，所有可见卡片跟着全量重渲染（遥控器按一下卡一下）。抽成 memo
  // 组件后只有 isFocused/isCurrent 变化的卡片重渲染；onPress 等内联箭头
  // 在组件内部，不影响 memo 的 props 比较。
  const renderChannelCard = useCallback(({ item, isFavRow }: { item: Channel; isFavRow: boolean }) => {
    return (
      <ChannelCard
        item={item}
        isFavRow={isFavRow}
        isCurrent={currentChannel?.id === item.id}
        isFocused={focusedChannel?.id === item.id && focusedIsFavRow === isFavRow}
        isFav={favUrlSet.has(item.url)}
        now={epgNowById[item.id]}
        styles={dynamicStyles}
        onSelect={handleSelectChannel}
        onToggleFav={toggleFavChannelItem}
        onFocusCard={handleFocusCard}
        cardRef={currentChannel?.id === item.id && !isFavRow ? currentCardRef : undefined}
        focusable={!epgDialogChannel}
      />
    );
  }, [currentChannel, focusedChannel, focusedIsFavRow, favUrlSet, epgNowById, dynamicStyles, handleSelectChannel, toggleFavChannelItem, handleFocusCard, epgDialogChannel]);

  // ---------- 渲染：频道面板（天光云影新面板同款） ----------
  // 全屏半透明遮罩；右上角台号 + 日期时间；底部当前频道信息 +
  // 按分组纵排、每组一横排频道卡片；15 秒无操作自动关闭

  const renderPanel = () => {
    if (!isPanelVisible) return null;
    return (
      <View style={dynamicStyles.panelOverlay}>
        {/* 触摸设备点遮罩空白处关闭面板；电视上不可聚焦，不抢焦点 */}
        <TouchableOpacity
          activeOpacity={1}
          focusable={false}
          onPress={closePanel}
          style={dynamicStyles.panelBackdrop}
        />
        <View style={dynamicStyles.panelTopRight}>
          <Text style={dynamicStyles.panelChannelNo}>{channelNoText(currentChannelIndex)}</Text>
          <View style={dynamicStyles.panelTopDivider} />
          <Text style={dynamicStyles.panelDateTime}>{formatDateTime(nowMs)}</Text>
        </View>
        <View style={dynamicStyles.panelBottom}>
          {renderPanelCurrentInfo()}
          {isLoading && channels.length === 0 ? (
            <ActivityIndicator size="large" color="#fff" style={dynamicStyles.panelLoading} />
          ) : (
            <ScrollView
              ref={panelScrollRef}
              style={dynamicStyles.panelGroupScroll}
              showsVerticalScrollIndicator={false}
              // 触摸滚动也是操作：不刷新计时，浏览中途会被 15 秒自动关闭
              // （电视上靠焦点移动 onFocus 刷新，触摸滚动没有焦点事件）
              onScrollBeginDrag={pokePanelTimer}
            >
              {channelGroups.map((group) => {
                const list = groupedChannels[group] ?? [];
                const currentIdxInGroup = list.findIndex((c) => c.id === currentChannel?.id);
                return (
                  <View
                    key={group}
                    style={dynamicStyles.panelGroupSection}
                    onLayout={(e) => {
                      groupOffsetRef.current.set(group, e.nativeEvent.layout.y);
                    }}
                  >
                    <View style={dynamicStyles.panelGroupHeader}>
                      <Text style={dynamicStyles.panelGroupName}>
                        {group === FAV_GROUP ? "★ 收藏" : group}
                      </Text>
                      <Text style={dynamicStyles.panelGroupCount}>{`${list.length}个频道`}</Text>
                    </View>
                    <FlatList
                      ref={(node) => {
                        if (node) rowListRefs.current.set(group, node);
                        else rowListRefs.current.delete(group);
                      }}
                      data={list}
                      horizontal
                      onScrollBeginDrag={pokePanelTimer}
                      showsHorizontalScrollIndicator={false}
                      keyExtractor={(item) => item.id}
                      initialScrollIndex={currentIdxInGroup > 0 ? currentIdxInGroup : 0}
                      initialNumToRender={32}
                      getItemLayout={(_data, index) => ({
                        length: cardLayout.width + cardLayout.gap,
                        offset: (cardLayout.width + cardLayout.gap) * index,
                        index,
                      })}
                      onScrollToIndexFailed={({ index }) => {
                        rowListRefs.current.get(group)?.scrollToOffset({
                          offset: (cardLayout.width + cardLayout.gap) * index,
                          animated: false,
                        });
                      }}
                      renderItem={({ item }) => renderChannelCard({ item, isFavRow: group === FAV_GROUP })}
                      contentContainerStyle={dynamicStyles.panelRowContent}
                    />
                  </View>
                );
              })}
            </ScrollView>
          )}
          <Text style={dynamicStyles.panelHint}>
            {deviceType === 'tv'
              ? "OK 选台 · 长按 OK 收藏 · 菜单键看节目单 · 15 秒无操作自动关闭"
              : "点选换台 · 长按收藏 · 点当前频道信息看节目单"}
          </Text>
        </View>
      </View>
    );
  };

  // ---------- 渲染：节目单弹窗 ----------

  const renderEpgDialog = () => {
    if (!epgDialogChannel) return null;
    const epgChannel = findEpgForChannel(epg, epgDialogChannel.tvgId, epgDialogChannel.name);
    const programmes = epgChannel?.programmes ?? [];
    const dialogIndex = channels.findIndex((c) => c.id === epgDialogChannel.id);
    const currentProgIndex = programmes.findIndex((p) => p.startAt <= nowMs && nowMs < p.endAt);
    return (
      <View style={dynamicStyles.dialogOverlay}>
        <TouchableOpacity
          activeOpacity={1}
          focusable={false}
          onPress={closeEpgDialog}
          style={dynamicStyles.panelBackdrop}
        />
        <TVFocusGuideView
          style={dynamicStyles.dialogBox}
          autoFocus
          trapFocusUp
          trapFocusDown
          trapFocusLeft
          trapFocusRight
        >
          <Text style={dynamicStyles.dialogTitle} numberOfLines={1}>
            {`${dialogIndex >= 0 ? channelNoText(dialogIndex) : ""} ${epgDialogChannel.name}`}
          </Text>
          {programmes.length === 0 ? (
            <Text style={dynamicStyles.dialogEmpty}>暂无节目单</Text>
          ) : (
            <FlatList
              // 换频道重挂列表：initialScrollIndex 与首选焦点（正在播行）
              // 只在挂载时生效，不重挂左右切台后焦点/滚动停在旧频道位置
              key={epgDialogChannel.id}
              data={programmes}
              // 焦点行/预约状态变化要重渲染行（FlatList 默认只看 data 引用）
              extraData={`${epgFocusedIndex}|${reservations.length}|${nowMs}`}
              keyExtractor={(item, index) => `${item.startAt}-${index}`}
              initialScrollIndex={currentProgIndex > 0 ? currentProgIndex : 0}
              initialNumToRender={50}
              getItemLayout={(_data, index) => ({ length: 44, offset: 44 * index, index })}
              onScrollBeginDrag={pokePanelTimer}
              showsVerticalScrollIndicator={false}
              renderItem={({ item, index }) => {
                const isCurrent = item.startAt <= nowMs && nowMs < item.endAt;
                const isFuture = item.startAt > nowMs;
                const isFocused = epgFocusedIndex === index;
                const reserved = isFuture && isReserved(reservations, {
                  channelName: epgDialogChannel.name,
                  programmeTitle: item.title,
                  startAt: item.startAt,
                  endAt: item.endAt,
                });
                const isPreferredRow = isCurrent || (currentProgIndex < 0 && index === 0);
                return (
                  <TouchableOpacity
                    ref={isPreferredRow ? epgPreferredRowRef : undefined}
                    focusable
                    onPress={() => handleEpgProgrammePress(epgDialogChannel, item)}
                    onFocus={() => {
                      setEpgFocusedIndex(index);
                      pokePanelTimer();
                    }}
                    onBlur={() => {
                      // 只清自己那行：焦点已移到下一行时旧行 blur 不能把新高亮抹掉
                      setEpgFocusedIndex((prev) => (prev === index ? null : prev));
                    }}
                    // 没有“正在播”的节目时（EPG 不覆盖当前时刻），焦点落第一行：
                    // 否则没有任何一行有首选焦点，电视上弹窗打开后焦点无处落
                    hasTVPreferredFocus={isPreferredRow}
                    activeOpacity={0.8}
                    style={[
                      dynamicStyles.dialogRow,
                      isCurrent && dynamicStyles.dialogRowCurrent,
                      reserved && dynamicStyles.dialogRowReserved,
                      // 焦点最后盖：绿底+白边，与普通行/正在播行/已预约行都拉开
                      isFocused && dynamicStyles.dialogRowFocused,
                    ]}
                  >
                    <Text style={[
                      dynamicStyles.dialogTime,
                      isCurrent && dynamicStyles.dialogTextCurrent,
                      isFocused && dynamicStyles.dialogTextFocused,
                    ]}>
                      {`${formatProgrammeTime(item.startAt)} - ${formatProgrammeTime(item.endAt)}`}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[
                        dynamicStyles.dialogProgramme,
                        isCurrent && dynamicStyles.dialogTextCurrent,
                        isFocused && dynamicStyles.dialogTextFocused,
                      ]}
                    >
                      {item.title}
                    </Text>
                    {isCurrent && (
                      <View style={dynamicStyles.dialogRowProgressTrack}>
                        <View style={[isFocused ? dynamicStyles.progressFillLight : dynamicStyles.progressFill, { width: `${programmeProgress(item, nowMs) * 100}%` }]} />
                      </View>
                    )}
                    {isFuture && (
                      <Text style={[
                        dynamicStyles.dialogReserveBadge,
                        reserved && dynamicStyles.dialogReserveBadgeOn,
                        isFocused && !reserved && dynamicStyles.dialogReserveBadgeFocused,
                      ]}>
                        {reserved ? "✓ 已预约" : "预约"}
                      </Text>
                    )}
                  </TouchableOpacity>
                );
              }}
            />
          )}
          {epgFeedback && (
            <Text style={dynamicStyles.dialogFeedback} numberOfLines={2}>{epgFeedback}</Text>
          )}
          <Text style={dynamicStyles.dialogHint}>
            {deviceType === 'tv'
              ? "上下选节目 · OK 预约/取消未来节目 · 左右切换频道 · 返回关闭"
              : "点未来节目预约/取消 · 点正在播节目切台 · 点空白处关闭"}
          </Text>
        </TVFocusGuideView>
      </View>
    );
  };

  // ---------- 渲染：预约到时提醒 ----------

  const renderReservationReminder = () => {
    if (!reservationReminder) return null;
    const { reservation, started } = reservationReminder;
    return (
      <View style={dynamicStyles.dialogOverlay}>
        <TVFocusGuideView
          style={dynamicStyles.reminderBox}
          autoFocus
          trapFocusUp
          trapFocusDown
          trapFocusLeft
          trapFocusRight
        >
          <Text style={dynamicStyles.reminderTitle}>
            {started ? "预约节目已开始" : "预约节目即将开始"}
          </Text>
          <Text style={dynamicStyles.reminderProgramme} numberOfLines={2}>
            {`${reservation.channelName} · ${formatProgrammeTime(reservation.startAt)}《${reservation.programmeTitle}》`}
          </Text>
          <View style={dynamicStyles.reminderButtonRow}>
            <TouchableOpacity
              ref={reminderGotoRef}
              hasTVPreferredFocus
              activeOpacity={0.8}
              onFocus={() => setReminderFocusedButton('goto')}
              onPress={handleReminderGoto}
              style={[
                dynamicStyles.reminderButton,
                reminderFocusedButton === 'goto' && dynamicStyles.reminderButtonFocused,
              ]}
            >
              <Text style={[
                dynamicStyles.reminderButtonText,
                reminderFocusedButton === 'goto' && dynamicStyles.reminderButtonTextFocused,
              ]}>
                立即前往
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              activeOpacity={0.8}
              onFocus={() => setReminderFocusedButton('ignore')}
              onPress={handleReminderIgnore}
              style={[
                dynamicStyles.reminderButton,
                reminderFocusedButton === 'ignore' && dynamicStyles.reminderButtonFocused,
              ]}
            >
              <Text style={[
                dynamicStyles.reminderButtonText,
                reminderFocusedButton === 'ignore' && dynamicStyles.reminderButtonTextFocused,
              ]}>
                忽略
              </Text>
            </TouchableOpacity>
          </View>
          <Text style={dynamicStyles.dialogHint}>
            {deviceType === 'tv' ? "左右选按钮 · OK 确认 · 返回忽略" : "点“立即前往”切到该频道"}
          </Text>
        </TVFocusGuideView>
      </View>
    );
  };

  const renderLiveContent = () => (
    <>
      {isLoading && channels.length === 0 ? (
        <View style={dynamicStyles.emptyContainer}>
          <ActivityIndicator size="large" color="#fff" />
          <Text style={dynamicStyles.emptyText}>正在加载直播源...</Text>
        </View>
      ) : channels.length === 0 ? (
        // 没配 m3u 或拉取失败且无缓存：原来只剩 LivePlayer 的“按 OK 键选择
        // 频道”，但一个频道都没有，OK 打开的也是空面板——给明确指引
        <View style={dynamicStyles.emptyContainer}>
          <Text style={dynamicStyles.emptyTitle}>
            {!m3uUrl ? "未配置直播源" : "直播源加载失败"}
          </Text>
          <Text style={dynamicStyles.emptyText}>
            {!m3uUrl
              ? "请在 设置 → 直播源 中填写 M3U 地址"
              : "请检查网络或 M3U 地址是否正确"}
          </Text>
          {!m3uUrl ? (
            <StyledButton
              text="去设置"
              variant="primary"
              onPress={() => router.push("/settings")}
              style={dynamicStyles.emptyButton}
              hasTVPreferredFocus
            />
          ) : (
            <StyledButton
              text="重试"
              variant="primary"
              onPress={() => setReloadSeq((s) => s + 1)}
              style={dynamicStyles.emptyButton}
              hasTVPreferredFocus
            />
          )}
        </View>
      ) : (
        <LivePlayer
          key={retrySeq}
          streamUrl={selectedChannelUrl}
          onPlaybackStatusUpdate={handlePlaybackStatus}
          onPlaybackError={handlePlaybackError}
          onRetry={() => selectChannelByIndex(currentChannelIndex, channels)}
        />
      )}
      {/* 触摸设备没有遥控器：右下角给一个开面板的按钮 */}
      {deviceType !== 'tv' && !isPanelVisible && (
        <TouchableOpacity onPress={openPanel} style={dynamicStyles.openPanelFab} activeOpacity={0.8}>
          <Text style={dynamicStyles.openPanelFabText}>频道</Text>
        </TouchableOpacity>
      )}
      {renderPanel()}
      {renderEpgDialog()}
      {renderReservationReminder()}
      {/* 提示消息放最后渲染，盖在面板之上（见 renderTempBar） */}
      {renderTempBar()}
    </>
  );

  const content = (
    <ThemedView style={[commonStyles.container, dynamicStyles.container]}>
      {renderLiveContent()}
    </ThemedView>
  );

  // 根据设备类型决定是否包装在响应式导航中
  if (deviceType === 'tv') {
    return content;
  }

  return (
    <ResponsiveNavigation>
      <ResponsiveHeader title="直播" showBackButton />
      {content}
    </ResponsiveNavigation>
  );
}


const createResponsiveStyles = (
  deviceType: string,
  spacing: number,
  cardLayout: { width: number; height: number; gap: number },
) => {
  const isMobile = deviceType === 'mobile';
  const isTV = deviceType === 'tv';

  return StyleSheet.create({
    container: {
      flex: 1,
    },
    // ---------- 换台信息条（左下角） ----------
    tempBar: {
      position: "absolute",
      left: isTV ? 48 : 16,
      bottom: isTV ? 48 : 24,
      maxWidth: isTV ? 720 : "85%",
      backgroundColor: "rgba(0, 0, 0, 0.75)",
      borderRadius: 10,
      paddingHorizontal: isTV ? 20 : 14,
      paddingVertical: isTV ? 14 : 10,
    },
    tempMessage: {
      color: "#fff",
      fontSize: isTV ? 20 : 16,
    },
    tempChannelRow: {
      flexDirection: "row",
      alignItems: "baseline",
    },
    tempChannelNo: {
      color: colors.primary,
      fontSize: isTV ? 30 : 22,
      fontWeight: "bold",
      marginRight: 12,
    },
    tempChannelName: {
      color: "#fff",
      fontSize: isTV ? 28 : 20,
      fontWeight: "bold",
      flexShrink: 1,
    },
    lineBadge: {
      color: "#fff",
      backgroundColor: "rgba(255, 255, 255, 0.25)",
      fontSize: isTV ? 14 : 12,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 4,
      marginLeft: 8,
      overflow: "hidden",
    },
    tempProgramme: {
      color: "rgba(255, 255, 255, 0.85)",
      fontSize: isTV ? 18 : 14,
      marginTop: 4,
    },
    progressTrack: {
      height: 4,
      backgroundColor: "rgba(255, 255, 255, 0.25)",
      borderRadius: 2,
      marginTop: 8,
      overflow: "hidden",
    },
    progressFill: {
      height: "100%",
      backgroundColor: colors.primary,
      borderRadius: 2,
    },
    progressFillLight: {
      height: "100%",
      backgroundColor: "#fff",
      borderRadius: 2,
    },
    // ---------- 频道面板 ----------
    panelOverlay: {
      ...StyleSheet.absoluteFill,
      backgroundColor: "rgba(0, 0, 0, 0.5)",
      justifyContent: "flex-end",
    },
    panelBackdrop: {
      ...StyleSheet.absoluteFill,
    },
    panelTopRight: {
      position: "absolute",
      top: isTV ? 32 : 16,
      right: isTV ? 48 : 16,
      flexDirection: "row",
      alignItems: "center",
    },
    panelChannelNo: {
      color: "#fff",
      fontSize: isTV ? 30 : 22,
      fontWeight: "bold",
    },
    panelTopDivider: {
      width: 2,
      height: 30,
      backgroundColor: "#fff",
      marginHorizontal: 12,
    },
    panelDateTime: {
      color: "#fff",
      fontSize: isTV ? 20 : 15,
    },
    panelBottom: {
      paddingHorizontal: isTV ? 48 : 16,
      paddingBottom: isTV ? 28 : 16,
      maxHeight: "72%",
    },
    panelCurrentInfo: {
      marginBottom: 16,
    },
    panelCurrentNameRow: {
      flexDirection: "row",
      alignItems: "baseline",
    },
    panelCurrentName: {
      color: "#fff",
      fontSize: isTV ? 34 : 24,
      fontWeight: "bold",
      flexShrink: 1,
    },
    panelCurrentProgramme: {
      color: "rgba(255, 255, 255, 0.85)",
      fontSize: isTV ? 19 : 15,
      marginTop: 4,
    },
    panelLoading: {
      paddingVertical: 40,
    },
    panelGroupScroll: {
      flexGrow: 0,
    },
    panelGroupSection: {
      marginBottom: 14,
    },
    panelGroupHeader: {
      flexDirection: "row",
      alignItems: "baseline",
      marginBottom: 8,
    },
    panelGroupName: {
      color: "#fff",
      fontSize: isTV ? 17 : 14,
      fontWeight: "bold",
    },
    panelGroupCount: {
      color: "rgba(255, 255, 255, 0.7)",
      fontSize: isTV ? 14 : 12,
      marginLeft: 8,
    },
    panelRowContent: {
      paddingRight: spacing,
    },
    panelHint: {
      color: "rgba(255, 255, 255, 0.6)",
      fontSize: isTV ? 14 : 12,
      textAlign: "center",
      marginTop: 12,
    },
    // ---------- 频道卡片 ----------
    channelCard: {
      width: cardLayout.width,
      height: cardLayout.height,
      marginRight: cardLayout.gap,
      backgroundColor: "rgba(0, 0, 0, 0.8)",
      borderRadius: 8,
      borderWidth: 2,
      borderColor: "transparent",
      paddingHorizontal: 10,
      paddingVertical: 8,
      justifyContent: "space-between",
      overflow: "hidden",
    },
    channelCardCurrent: {
      borderColor: colors.primary,
    },
    channelCardFocused: {
      backgroundColor: colors.primary,
      borderColor: colors.primary,
    },
    channelCardText: {
      flex: 1,
      justifyContent: "space-around",
    },
    channelCardName: {
      color: "#fff",
      fontSize: isTV ? 19 : 15,
      fontWeight: "500",
    },
    channelCardProgramme: {
      color: "rgba(255, 255, 255, 0.75)",
      fontSize: isTV ? 14 : 12,
    },
    channelCardTextFocused: {
      color: "#fff",
    },
    cardProgressTrack: {
      height: 3,
      backgroundColor: "rgba(255, 255, 255, 0.25)",
      borderRadius: 2,
      overflow: "hidden",
    },
    // ---------- 节目单弹窗 ----------
    dialogOverlay: {
      ...StyleSheet.absoluteFill,
      backgroundColor: "rgba(0, 0, 0, 0.6)",
      justifyContent: "center",
      alignItems: "center",
    },
    dialogBox: {
      width: isMobile ? "92%" : isTablet(deviceType) ? "70%" : "55%",
      maxHeight: "75%",
      backgroundColor: "rgba(20, 20, 20, 0.97)",
      borderRadius: 12,
      padding: isTV ? 24 : 16,
    },
    dialogTitle: {
      color: "#fff",
      fontSize: isTV ? 24 : 18,
      fontWeight: "bold",
      marginBottom: 12,
    },
    dialogEmpty: {
      color: "rgba(255, 255, 255, 0.7)",
      fontSize: isTV ? 17 : 14,
      textAlign: "center",
      paddingVertical: 32,
    },
    dialogRow: {
      height: 44,
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 10,
      borderRadius: 6,
      // 预留边框宽度：焦点行加白边时行高/文字不跳动
      borderWidth: 2,
      borderColor: "transparent",
    },
    dialogRowCurrent: {
      backgroundColor: "rgba(0, 187, 94, 0.25)",
    },
    // 已预约行（未聚焦）：淡橙底，一眼能数出预约了哪几档
    dialogRowReserved: {
      backgroundColor: "rgba(255, 149, 0, 0.18)",
    },
    // 焦点行强高亮：实绿底 + 白边（与频道卡片焦点同色系），
    // 普通行透明底、正在播淡绿底、已预约淡橙底，都不会混
    dialogRowFocused: {
      backgroundColor: colors.primary,
      borderColor: "#fff",
    },
    dialogTextFocused: {
      color: "#fff",
      fontWeight: "bold",
    },
    dialogReserveBadge: {
      color: "rgba(255, 255, 255, 0.65)",
      fontSize: isTV ? 15 : 13,
      fontWeight: "bold",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.4)",
      borderRadius: 4,
      paddingHorizontal: 8,
      paddingVertical: 2,
      marginLeft: 8,
      overflow: "hidden",
    },
    // 已预约徽标：实橙底白字，选没选不用猜
    dialogReserveBadgeOn: {
      color: "#fff",
      backgroundColor: "#ff9500",
      borderColor: "#ff9500",
    },
    dialogReserveBadgeFocused: {
      color: "#fff",
      borderColor: "#fff",
    },
    dialogFeedback: {
      color: "#ffb340",
      fontSize: isTV ? 16 : 14,
      fontWeight: "bold",
      textAlign: "center",
      marginTop: 12,
    },
    dialogTime: {
      color: "rgba(255, 255, 255, 0.7)",
      fontSize: isTV ? 16 : 13,
      width: isTV ? 150 : 120,
    },
    dialogProgramme: {
      color: "#fff",
      fontSize: isTV ? 17 : 14,
      flex: 1,
    },
    dialogTextCurrent: {
      color: colors.primary,
      fontWeight: "bold",
    },
    dialogRowProgressTrack: {
      width: 60,
      height: 3,
      backgroundColor: "rgba(255, 255, 255, 0.25)",
      borderRadius: 2,
      overflow: "hidden",
      marginLeft: 8,
    },
    dialogHint: {
      color: "rgba(255, 255, 255, 0.6)",
      fontSize: isTV ? 14 : 12,
      textAlign: "center",
      marginTop: 12,
    },
    // ---------- 预约到时提醒 ----------
    reminderBox: {
      width: isMobile ? "92%" : isTablet(deviceType) ? "60%" : "45%",
      backgroundColor: "rgba(20, 20, 20, 0.97)",
      borderRadius: 12,
      borderWidth: 2,
      borderColor: "#ff9500",
      padding: isTV ? 28 : 18,
      alignItems: "center",
    },
    reminderTitle: {
      color: "#ffb340",
      fontSize: isTV ? 26 : 20,
      fontWeight: "bold",
      textAlign: "center",
    },
    reminderProgramme: {
      color: "#fff",
      fontSize: isTV ? 20 : 16,
      textAlign: "center",
      marginTop: 10,
    },
    reminderButtonRow: {
      flexDirection: "row",
      marginTop: 20,
    },
    reminderButton: {
      minWidth: isTV ? 160 : 120,
      paddingHorizontal: 20,
      paddingVertical: isTV ? 12 : 10,
      borderRadius: 8,
      borderWidth: 2,
      borderColor: "rgba(255, 255, 255, 0.4)",
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      marginHorizontal: 8,
      alignItems: "center",
    },
    reminderButtonFocused: {
      backgroundColor: colors.primary,
      borderColor: "#fff",
    },
    reminderButtonText: {
      color: "#fff",
      fontSize: isTV ? 19 : 16,
      fontWeight: "bold",
    },
    reminderButtonTextFocused: {
      color: "#fff",
    },
    // ---------- 触摸设备开面板按钮 ----------
    openPanelFab: {
      position: "absolute",
      right: 16,
      bottom: 24,
      backgroundColor: "rgba(0, 0, 0, 0.7)",
      borderRadius: 22,
      paddingHorizontal: 20,
      height: 44,
      justifyContent: "center",
      alignItems: "center",
    },
    openPanelFabText: {
      color: "#fff",
      fontSize: 15,
      fontWeight: "bold",
    },
    // 无频道时的居中指引（未配 m3u / 拉取失败 / 加载中）
    emptyContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: "#000",
      paddingHorizontal: 32,
    },
    emptyTitle: {
      color: "#fff",
      fontSize: isTV ? 24 : 20,
      fontWeight: "bold",
      textAlign: "center",
      marginBottom: 12,
    },
    emptyText: {
      color: "#ccc",
      fontSize: isTV ? 18 : 15,
      textAlign: "center",
      marginBottom: 24,
    },
    emptyButton: {
      minWidth: 140,
    },
  });
};

// 辅助：modalContent 宽度判断（避免三元嵌套可读性差）
function isTablet(deviceType: string) {
  return deviceType === "tablet";
}
