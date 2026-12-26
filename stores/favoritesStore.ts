import { create } from "zustand";
import { Favorite, FavoriteManager } from "@/services/storage";

interface FavoritesState {
  favorites: (Favorite & { key: string })[];
  loading: boolean;
  error: string | null;
  fetchFavorites: () => Promise<void>;
}

// 刷新序号：收藏页每次聚焦都刷新，两次并发时只认最后一次的结果，
// 先发的慢请求后到（成功或报错）都不能覆盖新结果（第 16 轮）。
let fetchSeq = 0;

const useFavoritesStore = create<FavoritesState>((set) => ({
  favorites: [],
  loading: false,
  error: null,
  fetchFavorites: async () => {
    const seq = ++fetchSeq;
    set({ loading: true, error: null });
    try {
      const favoritesData = await FavoriteManager.getAll();
      if (seq !== fetchSeq) return;
      const favoritesArray = Object.entries(favoritesData).map(([key, value]) => ({
        ...value,
        key,
      }));
      // 最新收藏排在前面（save_time 缺失时按 0 算，顺序保持原样）
      favoritesArray.sort((a, b) => (b.save_time || 0) - (a.save_time || 0));
      set({ favorites: favoritesArray, loading: false });
    } catch (e) {
      if (seq !== fetchSeq) return;
      const error = e instanceof Error ? e.message : "获取收藏列表失败";
      set({ error, loading: false });
    }
  },
}));

export default useFavoritesStore;
