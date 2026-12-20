export interface ThemePreset {
  id: string;
  name: string;
  subtitle: string;
  mode: "dark" | "light";
  swatch: [string, string, string];
}

export const THEME_PRESETS: ThemePreset[] = [
  {
    id: "intimate-night",
    name: "微醺深夜",
    subtitle: "私密情侣 · 炭墨丝绒与暖玫瑰微光",
    mode: "dark",
    swatch: ["#130f15", "#8a3f54", "#d88a9a"],
  },
  {
    id: "intimate-day",
    name: "晨光奶油",
    subtitle: "私密情侣 · 暖珍珠白与枯玫瑰柔光",
    mode: "light",
    swatch: ["#faf6f3", "#b86678", "#e5c5cb"],
  },
  {
    id: "wechat-pure",
    name: "素简云白",
    subtitle: "中性极简 · 清爽社交经典浅色",
    mode: "light",
    swatch: ["#f4f5f7", "#2b9e63", "#ffffff"],
  },
  {
    id: "studio-slate",
    name: "曜夜极客",
    subtitle: "中性暗调 · 冷静石板灰与冰蓝强调",
    mode: "dark",
    swatch: ["#10141b", "#3b82f6", "#1e2633"],
  },
];
